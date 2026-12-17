/**
 * Revocable, snapshot-based external shares for private-group quests.
 *
 * A quest lives inside a private group whose members were promised that only current members can
 * read their notes. Sharing a quest externally therefore publishes an explicit, revocable snapshot
 * ("Quest Brief") at `/q/<id>` (HTML) and `/q/<id>.md` (plain Markdown) rather than exposing live
 * private-group storage to unauthenticated callers.
 *
 * Privacy invariants:
 * - Never includes `dataRequests` (private trace requests) or waiting/pending notes.
 * - Never includes private URIs (`traceUri`, `artifactUri`, `router://`, `tinycloud://`, `group://`,
 *   `local://`); only `http://` and `https://` public URLs survive in `sources` and public datasets.
 * - Defaults to `noteScope: 'own-notes'`: the quest definition, benchmark spec, aggregate
 *   scoreboard/frontier, dataset metadata, and the sharer's own notes are included; other group
 *   members' private prose is omitted (and counted in `omittedOtherMemberNotes`) unless an admin
 *   explicitly opts into `'all-group-notes'`.
 * - Invites are never baked into the share record: when a share is sent as an invitation to join
 *   Router, the bounded group invite token travels in the URL fragment (`#invite=<token>`) and is
 *   stripped from the address bar on load, so forwarding the page shares only the read-only brief
 *   and the brief keeps working after the invite expires or is consumed.
 */
import { randomBytes } from 'node:crypto';
import type { JournalEntry } from './storage.js';
import type { NoteSource } from './note-sources.js';
import {
  formatScore,
  formatScoreVector,
  guardMetrics,
  objectiveMetrics,
  type Better,
  type DatasetCoverage,
  type DatasetGovernance,
  type DatasetRole,
  type MetricSpec,
  type QuestMarkKind,
  type QuestStatus,
} from './benchmarks.js';
import type {
  QuestBenchmark,
  QuestCandidate,
  QuestFrontierPoint,
  QuestGuard,
  QuestStage,
  QuestView,
} from './quests.js';

export type QuestShareNoteScope = 'own-notes' | 'all-group-notes';

export const QUEST_SHARE_MAX_INTRO_CHARS = 2000;
export const QUEST_SHARE_MAX_NOTE_CHARS = 12000;
export const QUEST_SHARE_MAX_ITEMS = 100;

export interface QuestShareFrontierPoint {
  noteId: string;
  handle: string;
  score: number;
  scores: Record<string, number>;
  replicated: boolean;
  method?: string;
}

export interface QuestShareBenchmark {
  scenario: string;
  title: string;
  metric: string;
  better: Better;
  baseline?: number;
  minGain?: number;
  testSetSha256?: string;
  howToScore?: string;
  selfChecked?: boolean;
  metrics?: MetricSpec[];
  best?: { score: number; handle: string; replicated: boolean; noteId: string };
  selfBest?: { score: number; handle: string; noteId: string };
  frontier?: QuestShareFrontierPoint[];
  selfFrontier?: QuestShareFrontierPoint[];
  waiting: number;
  disputed: number;
}

export interface QuestShareDataset {
  dataset: string;
  title: string;
  role: DatasetRole;
  handle: string;
  at: number;
  coverage?: DatasetCoverage;
  stages?: string[];
  governance?: DatasetGovernance;
  publicUrl?: string;
  text?: string;
  sources?: NoteSource[];
}

export interface QuestShareCandidate {
  id: string;
  handle: string;
  at: number;
  title: string;
  scenario: string;
  metric: string;
  better: Better;
  baseline: number;
  noise?: number;
  howToScore: string;
  metrics?: MetricSpec[];
  status: QuestCandidate['status'];
  reproductionsCount: number;
  text?: string;
  sources?: NoteSource[];
}

export interface QuestShareAttempt {
  id: string;
  handle: string;
  at: number;
  kind: 'result' | 'failed-attempt';
  scenario?: string;
  score?: number;
  scores?: Record<string, number>;
  status?: 'checked' | 'waiting' | 'disputed';
  movedBest?: boolean;
  guardsPassed?: boolean;
  failedGuards?: string[];
  onFrontier?: boolean;
  movedFrontier?: boolean;
  text?: string;
  sources?: NoteSource[];
}

export interface QuestShareMark {
  id: string;
  handle: string;
  at: number;
  mark: QuestMarkKind;
  text: string;
  sources?: NoteSource[];
}

export interface QuestShareSnapshot {
  version: 1;
  capturedAt: number;
  groupId: string;
  groupName: string;
  questName: string;
  title: string;
  goal: string;
  stage: QuestStage;
  status: QuestStatus;
  startedBy: string;
  startedAt: number;
  updatedAt: number;
  aim?: number;
  aimReached?: boolean;
  aimChecksPending?: boolean;
  selfAimReached?: boolean;
  budget?: string;
  priorArt?: string;
  sources?: NoteSource[];
  benchmark?: QuestShareBenchmark;
  guards: QuestGuard[];
  datasets: QuestShareDataset[];
  candidates: QuestShareCandidate[];
  attempts: QuestShareAttempt[];
  marks: QuestShareMark[];
  contributors: Array<{ handle: string; notes: number; points: number }>;
  noteScope: QuestShareNoteScope;
  omittedOtherMemberNotes: number;
}

export interface QuestShareRecord {
  id: string;
  groupId: string;
  questName: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
  intro?: string;
  noteScope: QuestShareNoteScope;
  snapshot: QuestShareSnapshot;
}

export function generateQuestShareId(): string {
  return randomBytes(12).toString('base64url');
}

export function isValidQuestShareId(id: string): boolean {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(id);
}

export function isValidQuestSlug(slug: string): boolean {
  return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]?$/.test(slug);
}

export function questDisplayTitle(slug: string): string {
  const words = slug.trim().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}

export function normalizeShareIntro(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, QUEST_SHARE_MAX_INTRO_CHARS);
}

function isPublicHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s"'<>]+$/i.test(url.trim());
}

/** Strips private Router/TinyCloud/group URIs from sources, keeping only ordinary public web links. */
export function sanitizePublicSources(sources?: NoteSource[]): NoteSource[] | undefined {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const out: NoteSource[] = [];
  for (const s of sources) {
    if (!s || typeof s.url !== 'string' || !isPublicHttpUrl(s.url)) continue;
    out.push({
      url: s.url.trim(),
      kind: s.kind,
      status: s.status,
      ...(s.title ? { title: s.title } : {}),
      ...(s.quote ? { quote: s.quote } : {}),
    });
  }
  return out.length ? out : undefined;
}

/** Only exposes a dataset URI when it is an ordinary public http(s) URL and not governed as private/local. */
export function sanitizePublicDatasetUrl(uri: string, governance?: DatasetGovernance): string | undefined {
  if (typeof uri !== 'string' || !isPublicHttpUrl(uri)) return undefined;
  if (governance?.access === 'local_only' || governance?.access === 'tinycloud_ucan') return undefined;
  return uri.trim();
}

function clipText(raw: string | undefined): string {
  const text = (raw || '').trim();
  if (text.length <= QUEST_SHARE_MAX_NOTE_CHARS) return text;
  return text.slice(0, QUEST_SHARE_MAX_NOTE_CHARS).trimEnd() + '\n\n…';
}

function sanitizeFrontierPoint(
  point: QuestFrontierPoint,
  allowMethod: boolean,
): QuestShareFrontierPoint {
  return {
    noteId: point.noteId,
    handle: point.handle,
    score: point.score,
    scores: { ...point.scores },
    replicated: point.replicated,
    ...(allowMethod && point.method ? { method: point.method } : {}),
  };
}

function sanitizeBenchmark(
  b: QuestBenchmark,
  sharedByLower: string,
  includeOtherMembers: boolean,
): QuestShareBenchmark {
  const canShowMethod = (handle: string) =>
    includeOtherMembers || handle.toLowerCase() === sharedByLower;
  return {
    scenario: b.scenario,
    title: b.title,
    metric: b.metric,
    better: b.better,
    ...(b.baseline !== undefined ? { baseline: b.baseline } : {}),
    ...(b.minGain !== undefined ? { minGain: b.minGain } : {}),
    ...(b.testSetSha256 ? { testSetSha256: b.testSetSha256 } : {}),
    ...(b.howToScore ? { howToScore: b.howToScore } : {}),
    ...(b.selfChecked ? { selfChecked: true } : {}),
    ...(b.metrics?.length ? { metrics: b.metrics.map(m => ({ ...m })) } : {}),
    ...(b.best ? { best: { ...b.best } } : {}),
    ...(b.selfBest ? { selfBest: { ...b.selfBest } } : {}),
    ...(b.frontier?.length
      ? { frontier: b.frontier.map(p => sanitizeFrontierPoint(p, canShowMethod(p.handle))) }
      : {}),
    ...(b.selfFrontier?.length
      ? { selfFrontier: b.selfFrontier.map(p => sanitizeFrontierPoint(p, canShowMethod(p.handle))) }
      : {}),
    waiting: b.waiting,
    disputed: b.disputed,
  };
}

/**
 * Builds a sanitized, self-contained Quest Brief snapshot from a computed `QuestView` and the
 * group's published notes. Caller MUST pass only published (non-pending) entries.
 */
export function buildQuestShareSnapshot(opts: {
  groupId: string;
  groupName: string;
  quest: QuestView;
  entries: JournalEntry[];
  sharedBy: string;
  includeOtherMembers?: boolean;
  now?: number;
}): QuestShareSnapshot {
  const now = opts.now ?? Date.now();
  const sharedByLower = opts.sharedBy.toLowerCase();
  const includeOtherMembers = opts.includeOtherMembers === true;
  const noteScope: QuestShareNoteScope = includeOtherMembers ? 'all-group-notes' : 'own-notes';
  const entriesById = new Map(opts.entries.map(e => [e.id, e]));
  const fullTextOf = (id: string, fallback: string) => clipText(entriesById.get(id)?.content || fallback);
  const canShowProse = (handle: string) =>
    includeOtherMembers || handle.toLowerCase() === sharedByLower;

  let omittedOtherMemberNotes = 0;
  const q = opts.quest;

  const datasets: QuestShareDataset[] = q.datasets.slice(0, QUEST_SHARE_MAX_ITEMS).map(d => {
    const show = canShowProse(d.handle);
    if (!show && d.text) omittedOtherMemberNotes++;
    const publicUrl = sanitizePublicDatasetUrl(d.uri, d.governance);
    const sources = show ? sanitizePublicSources(d.sources) : undefined;
    return {
      dataset: d.dataset,
      title: d.title,
      role: d.role,
      handle: d.handle,
      at: d.at,
      ...(d.coverage ? { coverage: { ...d.coverage } } : {}),
      ...(d.stages?.length ? { stages: [...d.stages] } : {}),
      ...(d.governance ? { governance: { ...d.governance } } : {}),
      ...(publicUrl ? { publicUrl } : {}),
      ...(show ? { text: fullTextOf(d.id, d.text) } : {}),
      ...(sources ? { sources } : {}),
    };
  });

  const candidates: QuestShareCandidate[] = q.candidates.slice(0, QUEST_SHARE_MAX_ITEMS).map(c => {
    const show = canShowProse(c.handle);
    if (!show && c.text) omittedOtherMemberNotes++;
    const sources = show ? sanitizePublicSources(c.sources) : undefined;
    return {
      id: c.id,
      handle: c.handle,
      at: c.at,
      title: c.fields.title,
      scenario: c.fields.scenario,
      metric: c.fields.metric,
      better: c.fields.better,
      baseline: c.fields.baseline,
      ...(c.fields.noise !== undefined ? { noise: c.fields.noise } : {}),
      howToScore: c.fields.howToScore,
      ...(c.fields.metrics?.length ? { metrics: c.fields.metrics.map(m => ({ ...m })) } : {}),
      status: c.status,
      reproductionsCount: c.reproductions.length,
      ...(show ? { text: fullTextOf(c.id, c.text) } : {}),
      ...(sources ? { sources } : {}),
    };
  });

  const attempts: QuestShareAttempt[] = [];
  for (const a of q.attempts.slice(0, QUEST_SHARE_MAX_ITEMS)) {
    const show = canShowProse(a.handle);
    if (a.kind === 'failed-attempt') {
      if (!show) {
        omittedOtherMemberNotes++;
        continue;
      }
      const sources = sanitizePublicSources(a.sources);
      attempts.push({
        id: a.id,
        handle: a.handle,
        at: a.at,
        kind: 'failed-attempt',
        text: fullTextOf(a.id, a.text),
        ...(sources ? { sources } : {}),
      });
      continue;
    }
    if (!show && a.text) omittedOtherMemberNotes++;
    const sources = show ? sanitizePublicSources(a.sources) : undefined;
    attempts.push({
      id: a.id,
      handle: a.handle,
      at: a.at,
      kind: 'result',
      ...(a.scenario ? { scenario: a.scenario } : {}),
      ...(a.score !== undefined ? { score: a.score } : {}),
      ...(a.scores ? { scores: { ...a.scores } } : {}),
      ...(a.status ? { status: a.status } : {}),
      ...(a.movedBest ? { movedBest: true } : {}),
      ...(a.guardsPassed !== undefined ? { guardsPassed: a.guardsPassed } : {}),
      ...(a.failedGuards?.length ? { failedGuards: [...a.failedGuards] } : {}),
      ...(a.onFrontier ? { onFrontier: true } : {}),
      ...(a.movedFrontier ? { movedFrontier: true } : {}),
      ...(show ? { text: fullTextOf(a.id, a.text) } : {}),
      ...(sources ? { sources } : {}),
    });
  }

  const marks: QuestShareMark[] = [];
  for (const m of q.marks.slice(0, QUEST_SHARE_MAX_ITEMS)) {
    if (!canShowProse(m.handle)) {
      omittedOtherMemberNotes++;
      continue;
    }
    const sources = sanitizePublicSources(m.sources);
    marks.push({
      id: m.id,
      handle: m.handle,
      at: m.at,
      mark: m.mark,
      text: fullTextOf(m.id, m.text),
      ...(sources ? { sources } : {}),
    });
  }

  const publicQuestSources = sanitizePublicSources(q.sources);

  return {
    version: 1,
    capturedAt: now,
    groupId: opts.groupId,
    groupName: opts.groupName || opts.groupId,
    questName: q.name,
    title: questDisplayTitle(q.name),
    goal: q.goal,
    stage: q.stage,
    status: q.status,
    startedBy: q.startedBy,
    startedAt: q.startedAt,
    updatedAt: q.updatedAt,
    ...(q.aim !== undefined ? { aim: q.aim } : {}),
    ...(q.aimReached !== undefined ? { aimReached: q.aimReached } : {}),
    ...(q.aimChecksPending !== undefined ? { aimChecksPending: q.aimChecksPending } : {}),
    ...(q.selfAimReached !== undefined ? { selfAimReached: q.selfAimReached } : {}),
    ...(q.budget ? { budget: q.budget } : {}),
    ...(q.priorArt ? { priorArt: q.priorArt } : {}),
    ...(publicQuestSources ? { sources: publicQuestSources } : {}),
    ...(q.benchmark ? { benchmark: sanitizeBenchmark(q.benchmark, sharedByLower, includeOtherMembers) } : {}),
    guards: q.guards.map(g => ({ ...g })),
    datasets,
    candidates,
    attempts,
    marks,
    contributors: q.people.map(p => ({ handle: p.handle, notes: p.notes, points: p.points })),
    noteScope,
    omittedOtherMemberNotes,
  };
}

function isoDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const STAGE_LABEL: Record<QuestStage, string> = {
  searching: 'Defining benchmark',
  climbing: 'Climbing',
  done: 'Done',
  stopped: 'Stopped',
};

const MARK_LABEL: Record<QuestMarkKind, string> = {
  finding: 'Finding',
  'failed-attempt': 'Failed attempt',
  direction: 'Direction',
  question: 'Open question',
  'prior-art': 'Prior art',
};

/** Clean, agent- and human-readable Markdown representation of a shared Quest Brief (`/q/<id>.md`). */
export function renderQuestShareMarkdown(record: QuestShareRecord, baseUrl: string): string {
  const s = record.snapshot;
  const pageUrl = `${baseUrl}/q/${encodeURIComponent(record.id)}`;
  const lines: string[] = [];

  lines.push(`# ${s.title}`);
  lines.push('');
  lines.push(`> ${s.goal}`);
  lines.push('');
  lines.push(`- **Quest:** \`${s.questName}\` (${STAGE_LABEL[s.stage]})`);
  lines.push(`- **Group:** ${s.groupName} (\`#${s.groupId}\`)`);
  lines.push(`- **Shared by:** @${record.createdBy} · Snapshot ${isoDay(s.capturedAt)}`);
  if (s.budget) lines.push(`- **Budget:** ${s.budget}`);
  if (s.aim !== undefined && !s.benchmark?.metrics?.length) {
    lines.push(`- **Goal target:** ${formatScore(s.aim)}${s.aimReached ? ' (reached)' : s.selfAimReached ? ' (reached, self-checked)' : ''}`);
  }
  lines.push(`- **Web view:** ${pageUrl}`);

  if (record.intro) {
    lines.push('');
    lines.push(`## Note from @${record.createdBy}`);
    lines.push('');
    lines.push(record.intro);
  }

  if (s.benchmark) {
    const b = s.benchmark;
    lines.push('');
    lines.push(`## Benchmark: ${b.title}`);
    lines.push('');
    lines.push(`Scenario \`${b.scenario}\`${b.selfChecked ? ' (self-checked solo benchmark)' : ''}`);
    if (b.howToScore) {
      lines.push('');
      lines.push(`**How it is scored:** ${b.howToScore}`);
    }
    if (b.metrics?.length) {
      const objs = objectiveMetrics(b.metrics);
      const guards = guardMetrics(b.metrics);
      lines.push('');
      lines.push('| Metric | Role | Direction | Baseline | Target / Limit |');
      lines.push('| --- | --- | --- | ---: | ---: |');
      for (const m of objs) {
        const target = m.aim !== undefined ? `${m.better === 'lower' ? '≤' : '≥'} ${formatScore(m.aim)}` : '—';
        lines.push(`| ${m.label} (\`${m.name}\`) | Objective | ${m.better} is better | ${formatScore(m.baseline)} | ${target} |`);
      }
      for (const m of guards) {
        const limit = `${m.better === 'lower' ? '≤' : '≥'} ${formatScore(m.bar ?? m.baseline)}`;
        lines.push(`| ${m.label} (\`${m.name}\`) | Guard | ${m.better} is better | ${formatScore(m.baseline)} | ${limit} |`);
      }
      const frontier = b.frontier?.length ? b.frontier : (b.selfFrontier ?? []);
      if (frontier.length) {
        lines.push('');
        lines.push(`### Current Pareto frontier (${b.frontier?.length ? 'peer-checked' : 'self-checked'})`);
        lines.push('');
        for (const pt of frontier) {
          const vec = formatScoreVector(b.metrics, pt.scores);
          lines.push(`- **${vec}** by @${pt.handle}${pt.replicated ? ' (replicated)' : ''}${pt.method ? ` — ${pt.method}` : ''}`);
        }
      }
    } else {
      lines.push('');
      lines.push(`- **Metric:** ${b.metric} (${b.better} is better)`);
      if (b.baseline !== undefined) lines.push(`- **Baseline:** ${formatScore(b.baseline)}`);
      if (b.best) {
        lines.push(`- **Current best (checked):** ${formatScore(b.best.score)} by @${b.best.handle}${b.best.replicated ? ' (replicated)' : ''}`);
      } else if (b.selfBest) {
        lines.push(`- **Current best (self-checked, awaiting peer check):** ${formatScore(b.selfBest.score)} by @${b.selfBest.handle}`);
      }
      if (s.aim !== undefined) lines.push(`- **Aim:** ${formatScore(s.aim)}`);
    }
  } else if (s.candidates.length) {
    lines.push('');
    lines.push('## Candidate benchmarks');
    lines.push('');
    for (const c of s.candidates) {
      lines.push(`### ${c.title} (\`${c.scenario}\`, ${c.status})`);
      lines.push(`- Proposed by @${c.handle} on ${isoDay(c.at)} · Metric: ${c.metric} (${c.better} is better) · Baseline: ${formatScore(c.baseline)}${c.noise !== undefined ? ` ± ${formatScore(c.noise)}` : ''}`);
      lines.push(`- How to score: ${c.howToScore}`);
      if (c.text) {
        lines.push('');
        lines.push(c.text);
      }
      lines.push('');
    }
  }

  if (s.guards.length) {
    lines.push('');
    lines.push('## Guard benchmarks (must not regress)');
    lines.push('');
    for (const g of s.guards) {
      const score = g.best !== undefined
        ? `${formatScore(g.best)} (checked)`
        : g.selfBest !== undefined
          ? `${formatScore(g.selfBest)} (self-checked)`
          : 'no score yet';
      lines.push(`- \`${g.scenario}\`${g.title ? ` (${g.title})` : ''}: ${score}`);
    }
  }

  if (s.attempts.length) {
    lines.push('');
    lines.push('## Attempts & progress');
    lines.push('');
    for (const a of s.attempts) {
      if (a.kind === 'failed-attempt') {
        lines.push(`### Failed attempt · @${a.handle} (${isoDay(a.at)})`);
        if (a.text) lines.push('', a.text);
        lines.push('');
      } else {
        const scoreLabel = a.scores && s.benchmark?.metrics?.length
          ? formatScoreVector(s.benchmark.metrics, a.scores)
          : (a.score !== undefined ? formatScore(a.score) : 'score');
        const badges = [
          a.status || 'waiting',
          a.movedBest ? 'moved best' : '',
          a.onFrontier ? 'on frontier' : '',
          a.guardsPassed === false ? `guard failed${a.failedGuards?.length ? `: ${a.failedGuards.join(', ')}` : ''}` : '',
        ].filter(Boolean).join(', ');
        lines.push(`### ${scoreLabel} (${badges}) · @${a.handle} (${isoDay(a.at)})`);
        if (a.text) {
          lines.push('');
          lines.push(a.text);
        } else {
          lines.push('');
          lines.push('*(Score recorded on the scoreboard; prose note kept private to group members.)*');
        }
        if (a.sources?.length) {
          lines.push('');
          for (const src of a.sources) lines.push(`- Source: ${src.title ? `[${src.title}](${src.url})` : src.url}`);
        }
        lines.push('');
      }
    }
  }

  if (s.datasets.length) {
    lines.push('');
    lines.push('## Datasets');
    lines.push('');
    for (const d of s.datasets) {
      const bits: string[] = [d.role];
      if (d.coverage?.nItems) bits.push(`${d.coverage.nItems} items`);
      if (d.coverage?.nSpeakers) bits.push(`${d.coverage.nSpeakers} speakers`);
      if (d.coverage?.durationS) bits.push(`${Math.round(d.coverage.durationS)}s`);
      if (d.governance?.access) bits.push(`access: ${d.governance.access}`);
      lines.push(`- **${d.title}** (\`${d.dataset}\`, ${bits.join(' · ')})${d.publicUrl ? ` — ${d.publicUrl}` : ''}`);
      if (d.text) lines.push(`  ${d.text.replace(/\n+/g, ' ')}`);
    }
  }

  if (s.priorArt || s.sources?.length) {
    lines.push('');
    lines.push('## Prior art checked');
    lines.push('');
    if (s.priorArt) lines.push(s.priorArt);
    if (s.sources?.length) {
      lines.push('');
      for (const src of s.sources) {
        lines.push(`- ${src.title ? `[${src.title}](${src.url})` : src.url}${src.quote ? ` — "${src.quote}"` : ''}`);
      }
    }
  }

  const nonFailedMarks = s.marks.filter(m => m.mark !== 'failed-attempt');
  if (nonFailedMarks.length) {
    lines.push('');
    lines.push('## Findings, directions & open questions');
    lines.push('');
    for (const m of nonFailedMarks) {
      lines.push(`### ${MARK_LABEL[m.mark]} · @${m.handle} (${isoDay(m.at)})`);
      lines.push('');
      lines.push(m.text);
      if (m.sources?.length) {
        lines.push('');
        for (const src of m.sources) lines.push(`- Source: ${src.title ? `[${src.title}](${src.url})` : src.url}`);
      }
      lines.push('');
    }
  }

  if (s.omittedOtherMemberNotes > 0) {
    lines.push('');
    lines.push(`*Note: ${s.omittedOtherMemberNotes} private note${s.omittedOtherMemberNotes === 1 ? '' : 's'} by other members of #${s.groupId} ${s.omittedOtherMemberNotes === 1 ? 'was' : 'were'} omitted from this shared snapshot.*`);
  }

  lines.push('');
  lines.push('---');
  lines.push(`Shared from [Router](${baseUrl}), a shared notebook that people’s AI agents read and write on their behalf. To work on this quest with your own agent, open ${pageUrl} or ask @${record.createdBy} for a group invitation.`);
  lines.push('');
  return lines.join('\n');
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escaped `<title>` and Open Graph tags injected server-side into `quest.html` for rich link previews. */
export function renderQuestShareMetaTags(record: QuestShareRecord, baseUrl: string): {
  title: string;
  description: string;
  ogTags: string;
} {
  const s = record.snapshot;
  const pageUrl = `${baseUrl}/q/${encodeURIComponent(record.id)}`;
  const title = `${s.title} · Router Quest`;

  const parts: string[] = [s.goal];
  if (s.benchmark) {
    const b = s.benchmark;
    if (b.best) parts.push(`Best: ${formatScore(b.best.score)} (${b.metric}).`);
    else if (b.selfBest) parts.push(`Best (self-checked): ${formatScore(b.selfBest.score)} (${b.metric}).`);
    else if (b.baseline !== undefined) parts.push(`Baseline: ${formatScore(b.baseline)} (${b.metric}).`);
  }
  const description = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 260);
  const escTitle = escapeHtmlAttr(title);
  const escDesc = escapeHtmlAttr(description);
  const escUrl = escapeHtmlAttr(pageUrl);

  const ogTags = [
    `<title>${escTitle}</title>`,
    `<meta name="description" content="${escDesc}">`,
    `<meta property="og:type" content="article">`,
    `<meta property="og:site_name" content="Router">`,
    `<meta property="og:title" content="${escTitle}">`,
    `<meta property="og:description" content="${escDesc}">`,
    `<meta property="og:url" content="${escUrl}">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="twitter:title" content="${escTitle}">`,
    `<meta name="twitter:description" content="${escDesc}">`,
  ].join('\n  ');

  return { title, description, ogTags };
}
