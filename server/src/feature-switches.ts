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
 * Quests: the private groups listed in ROUTER_QUEST_GROUPS (group IDs, separated by commas). Unset
 * or empty, quests are off everywhere. In a listed group, benchmark notes work even while
 * ROUTER_BENCHMARKS is off, because a quest climbs on a benchmark.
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
  return questGroups().has(groupId.trim().toLowerCase().replace(/^#/, ''));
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
  if (name === 'router_quests' && !questsOnAnywhere()) return QUESTS_OFF_MESSAGE;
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

/** The write schema without the fields of switched-off features. The schema passed in is not changed. */
export function writeSchemaFor(schema: Record<string, any>, opts: { benchmarkAllowed?: boolean } = {}): Record<string, any> {
  const off = switchedOffWriteFields(opts);
  if (off.length === 0) return schema;
  const properties = { ...(schema.properties || {}) };
  for (const { field } of off) delete properties[field];
  const removed = new Set(off.map(o => o.field));
  return { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.filter((r: string) => !removed.has(r)) } : {}) };
}
