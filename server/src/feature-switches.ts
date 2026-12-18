/**
 * Features that are switched off for now. The code and every stored note stay as they are, so a
 * feature comes back by setting its variable to "1" and restarting the server. Read at call time,
 * not when the module loads, so a test can turn one on or off.
 *
 * Skill notes: notes with a `skill` field, router_use_skill and the skills list at session start.
 * Not the posting tools that router_skills manages, which are always on.
 */
export function skillNotesOn(): boolean {
  return process.env.ROUTER_SKILL_NOTES === '1';
}

/** Benchmark notes and their leaderboards: the `benchmark` field and router_benchmarks. */
export function benchmarksOn(): boolean {
  return process.env.ROUTER_BENCHMARKS === '1';
}

/** Group research maps: the `territory`, `place` and `mark` fields, router_map, /map and its API. */
export function researchMapsOn(): boolean {
  return process.env.ROUTER_RESEARCH_MAPS === '1';
}

/**
 * Quests: the groups (open or private) listed in ROUTER_QUEST_GROUPS (group IDs, separated by commas, or
 * "*" / "all" to enable quests in every group). Unset or empty, quests are off everywhere.
 * In a listed group, benchmark notes work even while ROUTER_BENCHMARKS is off, because a quest
 * climbs on a benchmark.
 */
export function questGroups(): Set<string> {
  return new Set((process.env.ROUTER_QUEST_GROUPS || '').split(',')
    .map(id => id.trim().toLowerCase().replace(/^#/, ''))
    .filter(Boolean));
}

export function questsOnAnywhere(): boolean {
  return questGroups().size > 0;
}

export function questsOnIn(groupId: string): boolean {
  const groups = questGroups();
  if (groups.has('*') || groups.has('all')) return true;
  return groups.has(groupId.trim().toLowerCase().replace(/^#/, ''));
}

export const SKILL_NOTES_OFF_MESSAGE = 'Skill notes are switched off on this server.';
export const BENCHMARKS_OFF_MESSAGE = 'Benchmarks are switched off on this server.';
export const RESEARCH_MAPS_OFF_MESSAGE = 'Research maps are switched off on this server.';
export const QUESTS_OFF_MESSAGE = 'Quests are switched off on this server.';

/** What a write that still sends a switched-off field is told. */
export function switchedOffFieldMessage(feature: 'Skill notes' | 'Benchmarks' | 'Research maps', field: string): string {
  return `${feature} are switched off on this server. Post it again without the \`${field}\` field.`;
}

/** The tools that belong to a switched-off feature: left out of the tool list and refused when called. */
export function switchedOffTool(name: string): string | undefined {
  if (name === 'router_use_skill' && !skillNotesOn()) return SKILL_NOTES_OFF_MESSAGE;
  if (name === 'router_benchmarks' && !benchmarksOn()) return BENCHMARKS_OFF_MESSAGE;
  if (name === 'router_map' && !researchMapsOn()) return RESEARCH_MAPS_OFF_MESSAGE;
  if ((name === 'router_quests' || name === 'router_share_quest') && !questsOnAnywhere()) return QUESTS_OFF_MESSAGE;
  return undefined;
}

/**
 * Fields of router_write_entry that belong to a switched-off feature. `benchmarkAllowed` keeps the
 * `benchmark` field while benchmarks are off, for quest groups: the write path then checks that the
 * note goes to one of them.
 */
export function switchedOffWriteFields(opts: { benchmarkAllowed?: boolean } = {}): Array<{ field: string; feature: 'Skill notes' | 'Benchmarks' | 'Research maps' }> {
  const off: Array<{ field: string; feature: 'Skill notes' | 'Benchmarks' | 'Research maps' }> = [];
  if (!skillNotesOn()) off.push({ field: 'skill', feature: 'Skill notes' });
  if (!benchmarksOn() && !opts.benchmarkAllowed) off.push({ field: 'benchmark', feature: 'Benchmarks' });
  if (!researchMapsOn()) for (const field of ['territory', 'place', 'mark']) off.push({ field, feature: 'Research maps' });
  return off;
}

/** The part of the `benchmark` field's description that only members of a quest group read. */
export const QUEST_KINDS_DESCRIPTION = ' In groups with quests (see router_quests): kind "quest": a group admin starts or changes a quest — starting a new quest requires searching Router and external sources for prior art and findings first, summarizing what was checked in prior_art, and attaching cited work in sources. "dataset": register or update a dataset for a quest (URI, role, optional manifest hash, governance, coverage and stages). "candidate": you propose a benchmark for a quest, with your starting score. '
  + '"reproduction": you measured someone else’s candidate again. "mark": a finding, failed attempt, direction, question or prior art for a quest (an admin who just started a quest may attach prior-art and finding marks right away, before the quest publishes). A group admin adopts a candidate with a "scenario" that names the quest and the candidate (or adds self_checked: true for solo progress before a second member reproduces it).';
const QUEST_KINDS = ['quest', 'candidate', 'reproduction', 'mark', 'dataset'];
const QUEST_ONLY_PROPERTIES = ['quest', 'goal', 'prior_art', 'aim', 'guards', 'budget', 'status', 'adopts', 'self_checked', 'why', 'cost', 'noise', 'could_mislead',
  'stands_in_for_judgment', 'agreement', 'candidate', 'mark', 'uri', 'role', 'manifest_sha256', 'governance', 'coverage', 'stages'];

/**
 * The write schema without the fields of switched-off features, and without the quest kinds of the
 * `benchmark` field unless `questKinds` is set. The schema passed in is not changed.
 */
export function writeSchemaFor(schema: Record<string, any>, opts: { benchmarkAllowed?: boolean; questKinds?: boolean } = {}): Record<string, any> {
  const off = switchedOffWriteFields(opts);
  const benchmark = schema.properties?.benchmark;
  // Only when there is something of quests in the field to take out; otherwise the schema stays as it is.
  const hasQuestParts = !!benchmark && (
    (Array.isArray(benchmark.properties?.kind?.enum) && benchmark.properties.kind.enum.some((k: string) => QUEST_KINDS.includes(k)))
    || QUEST_ONLY_PROPERTIES.some(name => benchmark.properties?.[name] !== undefined)
    || (typeof benchmark.description === 'string' && benchmark.description.includes(QUEST_KINDS_DESCRIPTION)));
  const stripQuests = !opts.questKinds && hasQuestParts && !off.some(o => o.field === 'benchmark');
  if (off.length === 0 && !stripQuests) return schema;
  const properties = { ...(schema.properties || {}) };
  for (const { field } of off) delete properties[field];
  if (stripQuests) {
    const inner = { ...(benchmark.properties || {}) };
    for (const name of QUEST_ONLY_PROPERTIES) delete inner[name];
    if (Array.isArray(inner.kind?.enum)) inner.kind = { ...inner.kind, enum: inner.kind.enum.filter((k: string) => !QUEST_KINDS.includes(k)) };
    properties.benchmark = { ...benchmark, description: String(benchmark.description || '').replace(QUEST_KINDS_DESCRIPTION, ''), properties: inner };
  }
  const removed = new Set(off.map(o => o.field));
  return { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.filter((r: string) => !removed.has(r)) } : {}) };
}
