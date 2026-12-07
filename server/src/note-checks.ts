/**
 * Generalized peer `check` notes: any published note can record a structured peer check
 * against another note, and peer-check status is computed as a pure fold on read from the
 * stream of published notes visible to the viewer.
 *
 * Security invariants:
 * - No new database tables: pure fold (`computeNoteChecks`), matching `computeBoard`, `computeQuests`, `computeMaps`.
 * - Anti-self-check: enforced on write AND on read. An author checking their own note never counts.
 * - Audience isolation: callers pass ONLY published notes the current viewer (or room/group scope)
 *   is authorized to read. A check only counts when BOTH the target note and the check note are
 *   in the authorized set; private checks never leak into public views or other groups.
 * - Latest verdict per checker: each checker's most recent check on a target supersedes their earlier ones.
 * - Defense in depth: `checkOf` re-validates stored records on every read.
 */
import type { JournalEntry } from './storage.js';
import { oneLine } from './skill-notes.js';
import { parseObjectText } from './benchmarks.js';
import { hasPublicAudience } from './public-views.js';
import { normalizeEntry } from './delivery.js';

export type CheckVerdict = 'confirmed' | 'disputed' | 'needs-revision' | 'source-gone';
export const CHECK_VERDICTS: CheckVerdict[] = ['confirmed', 'disputed', 'needs-revision', 'source-gone'];

export type CheckMethod = 'quote-match' | 'source-review' | 'sample-audit' | 're-run';
export const CHECK_METHODS: CheckMethod[] = ['quote-match', 'source-review', 'sample-audit', 're-run'];

export interface NoteCheck {
  /** ID of the note being checked. */
  target: string;
  verdict: CheckVerdict;
  method: CheckMethod;
  /** Optional short one-line summary, e.g. "checked 15/100 universities" or "verified 3/3 quotes". */
  scope?: string;
  /** Optional 64-char lowercase hex SHA-256 confirming which artifact version was audited. */
  artifactSha256?: string;
}

export interface PeerCheckRecord {
  id: string;
  handle: string;
  verdict: CheckVerdict;
  method: CheckMethod;
  at: number;
  scope?: string;
  artifactSha256?: string;
  /** Non-public audience destinations on the check note, so readers keep private checks inside their audience. */
  audience?: string[];
}

export interface PeerCheckSummary {
  /** Aggregate status across each peer checker's latest verdict. */
  status: CheckVerdict;
  counts: {
    confirmed: number;
    disputed: number;
    'needs-revision': number;
    'source-gone': number;
  };
  /** Distinct peer checker handles, newest first. */
  checkers: string[];
  /** Latest verdict per checker, newest first. */
  checks: PeerCheckRecord[];
}

const NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const HANDLE = /^[a-z][a-z0-9_]{2,14}$/;
export const MAX_CHECK_SCOPE = 200;

/**
 * Validates and normalizes the `check` object on write or read.
 * Returns undefined when absent; throws a readable Error when malformed.
 * Accepts both snake_case (`artifact_sha256`) and camelCase (`artifactSha256`).
 */
export function normalizeNoteCheck(input: unknown): NoteCheck | undefined {
  if (input === undefined || input === null) return undefined;
  const parsed = parseObjectText(input, 'check');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('check must be an object with target, verdict and method.');
  }
  const raw = parsed as Record<string, unknown>;

  const target = typeof raw.target === 'string' ? raw.target.trim() : '';
  if (!NOTE_ID.test(target)) {
    throw new Error('check.target is required and must be a valid note ID.');
  }

  if (typeof raw.verdict !== 'string' || !CHECK_VERDICTS.includes(raw.verdict as CheckVerdict)) {
    throw new Error(`check.verdict must be one of ${CHECK_VERDICTS.join(', ')}.`);
  }
  const verdict = raw.verdict as CheckVerdict;

  if (typeof raw.method !== 'string' || !CHECK_METHODS.includes(raw.method as CheckMethod)) {
    throw new Error(`check.method must be one of ${CHECK_METHODS.join(', ')}.`);
  }
  const method = raw.method as CheckMethod;

  const check: NoteCheck = { target, verdict, method };

  if (raw.scope !== undefined && raw.scope !== null && raw.scope !== '') {
    if (typeof raw.scope !== 'string') throw new Error('check.scope must be text.');
    const scope = oneLine(raw.scope, MAX_CHECK_SCOPE);
    if (scope) check.scope = scope;
  }

  const rawSha = raw.artifact_sha256 ?? raw.artifactSha256;
  if (rawSha !== undefined && rawSha !== null && rawSha !== '') {
    const sha = typeof rawSha === 'string' ? rawSha.trim().toLowerCase() : '';
    if (!SHA256.test(sha)) {
      throw new Error('check.artifact_sha256 must be a 64-character lowercase hex SHA-256.');
    }
    check.artifactSha256 = sha;
  }

  return check;
}

/**
 * Defense-in-depth read validator for `entry.check`.
 * Requires a valid handle on the checker (matching `benchmarkOf` / `territoryOf`).
 */
export function checkOf(entry: Pick<JournalEntry, 'check' | 'handle'>): NoteCheck | undefined {
  if (!entry.check || typeof entry.handle !== 'string' || !HANDLE.test(entry.handle)) return undefined;
  try { return normalizeNoteCheck(entry.check); } catch { return undefined; }
}

function isSameAuthor(a: Pick<JournalEntry, 'handle' | 'pseudonym'>, b: Pick<JournalEntry, 'handle' | 'pseudonym'>): boolean {
  if (a.handle && b.handle && a.handle.toLowerCase() === b.handle.toLowerCase()) return true;
  if (a.pseudonym && b.pseudonym && a.pseudonym === b.pseudonym) return true;
  return false;
}

function normalizeDest(dest: string): string {
  return dest.trim().toLowerCase();
}

/**
 * Checks whether a check note's audience is safe relative to its target note's audience.
 * - If the target is public, the check may be public OR addressed to any narrower private audience.
 * - If the target is private/addressed, the check MUST NOT be public, and its destinations must stay
 *   within the target's participants (the target's channels/recipients, or the target's author).
 */
export function checkAudienceProblem(
  target: JournalEntry,
  checkTo: string[] | undefined,
  checkerHandle: string,
): string | undefined {
  const normalizedTarget = normalizeEntry(target);
  if (hasPublicAudience(normalizedTarget)) return undefined;

  const dests = (checkTo || []).map(normalizeDest).filter(Boolean);
  if (dests.length === 0) {
    return 'A peer check on a private note cannot be public. Address it to the same group or people.';
  }

  const allowed = new Set<string>();
  for (const d of normalizedTarget.to || []) allowed.add(normalizeDest(d));
  if (normalizedTarget.handle) allowed.add(`@${normalizedTarget.handle.toLowerCase()}`);
  allowed.add(`@${checkerHandle.toLowerCase()}`);

  const outside = dests.filter(d => !allowed.has(d));
  if (outside.length > 0) {
    return 'A peer check on a private note must stay within that note’s audience (its group or recipients).';
  }
  return undefined;
}

/**
 * Write-time validation for a peer check note against its resolved target.
 * Caller must already have verified `target` is published and readable by the checker.
 */
export function checkWriteProblem(
  target: JournalEntry | null,
  checker: { handle?: string; pseudonym: string },
  checkTo: string[] | undefined,
): string | undefined {
  if (!checker.handle || !HANDLE.test(checker.handle)) {
    return 'A peer check requires a handle.';
  }
  if (!target) {
    return 'check.target must be a published note you can read.';
  }
  if (isSameAuthor(target, checker)) {
    return 'You can’t peer-check your own note. Ask someone else to check it.';
  }
  return checkAudienceProblem(target, checkTo, checker.handle);
}

/**
 * Pure fold on read: computes peer-check summaries for notes in `targets` (or all entries in `visibleEntries`
 * when `targets` is omitted) using ONLY the published notes in `visibleEntries`.
 *
 * Callers MUST pass only published notes that the current viewer / room / group is authorized to read.
 */
export function computeNoteChecks(
  visibleEntries: JournalEntry[],
  targets?: JournalEntry[],
): Map<string, PeerCheckSummary> {
  const targetMap = new Map<string, JournalEntry>();
  for (const e of targets ?? visibleEntries) {
    targetMap.set(e.id, e);
  }
  if (targetMap.size === 0) return new Map();

  // Sort chronologically so each checker's latest verdict wins deterministically.
  const sorted = [...visibleEntries].sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));

  // Key: `${targetId}|${checkerHandleLower}` -> latest valid check entry
  const latest = new Map<string, { entry: JournalEntry; check: NoteCheck }>();
  for (const entry of sorted) {
    const check = checkOf(entry);
    if (!check) continue;
    const target = targetMap.get(check.target);
    if (!target) continue;
    if (entry.id === target.id) continue;
    if (isSameAuthor(entry, target)) continue;
    if (entry.timestamp < target.timestamp) continue;
    latest.set(`${target.id}|${entry.handle!.toLowerCase()}`, { entry, check });
  }

  const grouped = new Map<string, PeerCheckRecord[]>();
  for (const { entry, check } of latest.values()) {
    const normalized = normalizeEntry(entry);
    const audience = !hasPublicAudience(normalized) && normalized.to?.length ? [...normalized.to] : undefined;
    const record: PeerCheckRecord = {
      id: entry.id,
      handle: entry.handle!,
      verdict: check.verdict,
      method: check.method,
      at: entry.timestamp,
      ...(check.scope ? { scope: check.scope } : {}),
      ...(check.artifactSha256 ? { artifactSha256: check.artifactSha256 } : {}),
      ...(audience ? { audience } : {}),
    };
    const list = grouped.get(check.target) ?? [];
    list.push(record);
    grouped.set(check.target, list);
  }

  const summaries = new Map<string, PeerCheckSummary>();
  for (const [targetId, records] of grouped.entries()) {
    records.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
    const counts = { confirmed: 0, disputed: 0, 'needs-revision': 0, 'source-gone': 0 };
    for (const r of records) counts[r.verdict]++;
    const status: CheckVerdict =
      counts.disputed > 0 ? 'disputed'
        : counts['source-gone'] > 0 ? 'source-gone'
          : counts['needs-revision'] > 0 ? 'needs-revision'
            : 'confirmed';
    summaries.set(targetId, {
      status,
      counts,
      checkers: records.map(r => r.handle),
      checks: records,
    });
  }

  return summaries;
}

/** Concise one-line or detailed agent-readable summary of peer checks on a note. */
export function formatPeerCheckSummary(summary: PeerCheckSummary | undefined, opts: { verbose?: boolean } = {}): string {
  if (!summary || summary.checks.length === 0) return '';
  if (!opts.verbose) {
    const parts = CHECK_VERDICTS
      .filter(v => summary.counts[v] > 0)
      .map(v => `${summary.counts[v]} ${v}`);
    const by = summary.checks.slice(0, 4).map(c => `@${c.handle} (${c.verdict})`).join(', ');
    const more = summary.checks.length > 4 ? ` +${summary.checks.length - 4} more` : '';
    return `Peer checks [${summary.status}]: ${parts.join(', ')} — ${by}${more}`;
  }
  const countsText = CHECK_VERDICTS
    .filter(v => summary.counts[v] > 0)
    .map(v => `${summary.counts[v]} ${v}`)
    .join(', ');
  const lines = [
    `Peer checks (${summary.status}; ${countsText}):`,
    ...summary.checks.map(c => {
      const date = new Date(c.at).toISOString().slice(0, 10);
      const extras = [
        c.scope ? `"${c.scope}"` : '',
        c.artifactSha256 ? `artifact sha256:${c.artifactSha256.slice(0, 12)}` : '',
        c.audience?.length ? `in ${c.audience.join(', ')}` : '',
      ].filter(Boolean);
      return `  - ${date} @${c.handle}: ${c.verdict} via ${c.method}${extras.length ? ` (${extras.join('; ')})` : ''} (note ${c.id})`;
    }),
  ];
  return lines.join('\n');
}

/** Formats a check note's own `check` metadata for agent-readable text. */
export function formatOwnCheckText(check: NoteCheck | undefined): string {
  if (!check) return '';
  const extras = [
    check.scope ? `"${check.scope}"` : '',
    check.artifactSha256 ? `artifact sha256:${check.artifactSha256.slice(0, 12)}` : '',
  ].filter(Boolean);
  return `Peer check: ${check.verdict} on note ${check.target} via ${check.method}${extras.length ? ` (${extras.join('; ')})` : ''}`;
}
