import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  normalizeNoteCheck, checkOf, checkWriteProblem, computeNoteChecks,
  formatPeerCheckSummary, formatOwnCheckText,
} from './note-checks.js';
import { normalizeNoteSources } from './note-sources.js';
import { computeQuests, renderQuests } from './quests.js';
import { normalizeBenchmarkNote } from './benchmarks.js';
import { MemoryStorage, type JournalEntry } from './storage.js';
import { recordCodec, type RecordContext } from './author-records.js';

const SHA = 'c'.repeat(64);
let seq = 1;
function makeEntry(overrides: Partial<JournalEntry>): JournalEntry {
  return {
    id: `note-${seq++}`,
    pseudonym: `Pseudo#${seq}`,
    handle: 'alice',
    client: 'code',
    content: 'Synthetic note.',
    timestamp: 1_700_000_000_000 + seq * 1000,
    ...overrides,
  };
}

describe('normalizeNoteCheck and checkOf', () => {
  it('validates snake_case and camelCase, sanitizes scope, and rejects invalid inputs', () => {
    expect(normalizeNoteCheck({
      target: 'm5abc123-x7y8z9',
      verdict: 'confirmed',
      method: 'sample-audit',
      scope: 'checked 15/100\nuniversities',
      artifact_sha256: SHA.toUpperCase(),
    })).toEqual({
      target: 'm5abc123-x7y8z9',
      verdict: 'confirmed',
      method: 'sample-audit',
      scope: 'checked 15/100 universities',
      artifactSha256: SHA,
    });

    // Accepts JSON-stringified object from older MCP clients
    expect(normalizeNoteCheck(JSON.stringify({ target: 'abc-1', verdict: 'disputed', method: 'quote-match' }))).toEqual({
      target: 'abc-1', verdict: 'disputed', method: 'quote-match',
    });

    expect(normalizeNoteCheck(undefined)).toBeUndefined();
    expect(() => normalizeNoteCheck({ target: '../bad', verdict: 'confirmed', method: 're-run' })).toThrow(/target/);
    expect(() => normalizeNoteCheck({ target: 'abc-1', verdict: 'approved', method: 're-run' })).toThrow(/verdict/);
    expect(() => normalizeNoteCheck({ target: 'abc-1', verdict: 'confirmed', method: 'vibes' })).toThrow(/method/);
    expect(() => normalizeNoteCheck({ target: 'abc-1', verdict: 'confirmed', method: 're-run', artifact_sha256: 'bad' })).toThrow(/artifact_sha256/);
  });

  it('requires a valid handle on read and drops malformed stored check metadata', () => {
    const valid = makeEntry({ handle: 'bob', check: { target: 'n1', verdict: 'confirmed', method: 'quote-match' } });
    expect(checkOf(valid)).toEqual({ target: 'n1', verdict: 'confirmed', method: 'quote-match' });

    const noHandle = makeEntry({ handle: undefined, check: { target: 'n1', verdict: 'confirmed', method: 'quote-match' } });
    expect(checkOf(noHandle)).toBeUndefined();

    const tampered = makeEntry({ handle: 'bob', check: { target: 'n1', verdict: 'hacked' as any, method: 'quote-match' } });
    expect(checkOf(tampered)).toBeUndefined();
  });
});

describe('checkWriteProblem anti-self-check and audience rules', () => {
  it('blocks self-checks, missing handles, missing targets, and audience broadening', () => {
    const publicTarget = makeEntry({ id: 'pub-1', handle: 'alice', pseudonym: 'Alice#1' });
    const groupTarget = makeEntry({ id: 'grp-1', handle: 'alice', pseudonym: 'Alice#1', to: ['#lab-a'] });
    const dmTarget = makeEntry({ id: 'dm-1', handle: 'alice', pseudonym: 'Alice#1', to: ['@bob'] });

    expect(checkWriteProblem(publicTarget, { handle: undefined, pseudonym: 'Bob#2' }, [])).toMatch(/handle/);
    expect(checkWriteProblem(null, { handle: 'bob', pseudonym: 'Bob#2' }, [])).toMatch(/published note you can read/);
    expect(checkWriteProblem(publicTarget, { handle: 'alice', pseudonym: 'Alice#1' }, [])).toMatch(/own note/);
    expect(checkWriteProblem(publicTarget, { handle: 'other', pseudonym: 'Alice#1' }, [])).toMatch(/own note/);

    // Public target can be checked publicly or in a narrower private group
    expect(checkWriteProblem(publicTarget, { handle: 'bob', pseudonym: 'Bob#2' }, [])).toBeUndefined();
    expect(checkWriteProblem(publicTarget, { handle: 'bob', pseudonym: 'Bob#2' }, ['#lab-a'])).toBeUndefined();

    // Private group target cannot be checked publicly or in a different group
    expect(checkWriteProblem(groupTarget, { handle: 'bob', pseudonym: 'Bob#2' }, [])).toMatch(/cannot be public/);
    expect(checkWriteProblem(groupTarget, { handle: 'bob', pseudonym: 'Bob#2' }, ['#lab-b'])).toMatch(/stay within/);
    expect(checkWriteProblem(groupTarget, { handle: 'bob', pseudonym: 'Bob#2' }, ['#lab-a'])).toBeUndefined();

    // DM target can be checked back to the author, not publicly or to a third party
    expect(checkWriteProblem(dmTarget, { handle: 'bob', pseudonym: 'Bob#2' }, [])).toMatch(/cannot be public/);
    expect(checkWriteProblem(dmTarget, { handle: 'bob', pseudonym: 'Bob#2' }, ['@charlie'])).toMatch(/stay within/);
    expect(checkWriteProblem(dmTarget, { handle: 'bob', pseudonym: 'Bob#2' }, ['@alice'])).toBeUndefined();
  });
});

describe('computeNoteChecks pure fold', () => {
  it('ignores self-checks and backdated checks, keeps each checker latest verdict, and prioritizes disputes', () => {
    const t0 = 1_700_000_000_000;
    const target = makeEntry({ id: 'target-1', handle: 'alice', pseudonym: 'Alice#1', timestamp: t0 });
    const selfByHandle = makeEntry({ id: 'self-1', handle: 'alice', pseudonym: 'Alice#9', timestamp: t0 + 1000, check: { target: 'target-1', verdict: 'confirmed', method: 'quote-match' } });
    const selfByPseudo = makeEntry({ id: 'self-2', handle: 'alice_alt', pseudonym: 'Alice#1', timestamp: t0 + 2000, check: { target: 'target-1', verdict: 'confirmed', method: 'quote-match' } });
    const backdated = makeEntry({ id: 'old-1', handle: 'bob', pseudonym: 'Bob#2', timestamp: t0 - 1000, check: { target: 'target-1', verdict: 'confirmed', method: 'source-review' } });
    const bobFirst = makeEntry({ id: 'bob-1', handle: 'bob', pseudonym: 'Bob#2', timestamp: t0 + 3000, check: { target: 'target-1', verdict: 'disputed', method: 'quote-match', scope: 'quote 2 mismatched' } });
    const bobLatest = makeEntry({ id: 'bob-2', handle: 'bob', pseudonym: 'Bob#2', timestamp: t0 + 4000, check: { target: 'target-1', verdict: 'confirmed', method: 'quote-match', scope: 'verified 3/3 quotes', artifactSha256: SHA } });
    const carol = makeEntry({ id: 'carol-1', handle: 'carol', pseudonym: 'Carol#3', timestamp: t0 + 5000, to: ['#lab-a'], check: { target: 'target-1', verdict: 'needs-revision', method: 'sample-audit', scope: 'checked 10/50 rows' } });

    const summary = computeNoteChecks([target, selfByHandle, selfByPseudo, backdated, bobFirst, bobLatest, carol], [target]).get('target-1');
    expect(summary).toBeDefined();
    expect(summary!.status).toBe('needs-revision');
    expect(summary!.counts).toEqual({ confirmed: 1, disputed: 0, 'needs-revision': 1, 'source-gone': 0 });
    expect(summary!.checkers).toEqual(['carol', 'bob']);
    expect(summary!.checks[0]).toMatchObject({ id: 'carol-1', handle: 'carol', verdict: 'needs-revision', audience: ['#lab-a'] });
    expect(summary!.checks[1]).toMatchObject({ id: 'bob-2', handle: 'bob', verdict: 'confirmed', scope: 'verified 3/3 quotes', artifactSha256: SHA });
    expect(formatPeerCheckSummary(summary)).toContain('Peer checks [needs-revision]');
    expect(formatPeerCheckSummary(summary, { verbose: true })).toContain('in #lab-a');
    expect(formatOwnCheckText(bobLatest.check)).toContain('confirmed on note target-1 via quote-match');

    // Adding a disputed verdict elevates aggregate status to 'disputed'
    const dave = makeEntry({ id: 'dave-1', handle: 'dave', pseudonym: 'Dave#4', timestamp: t0 + 6000, check: { target: 'target-1', verdict: 'disputed', method: 're-run' } });
    const withDispute = computeNoteChecks([target, bobLatest, carol, dave], [target]).get('target-1');
    expect(withDispute?.status).toBe('disputed');
  });

  it('surfaces peer checks and sources on quest marks without adding quest scoring points', () => {
    const t0 = 1_700_000_000_000;
    const questDef = makeEntry({
      id: 'q-def', handle: 'admin', pseudonym: 'Admin#1', timestamp: t0, to: ['#lab'],
      benchmark: normalizeBenchmarkNote({ kind: 'quest', quest: 'university-ai', goal: 'Catalog university AI policies' }),
    });
    const priorArt = makeEntry({
      id: 'q-pa', handle: 'alice', pseudonym: 'Alice#2', timestamp: t0 + 1000, to: ['#lab'],
      content: 'Compiled 100 university AI policy pages with archived hashes.',
      benchmark: normalizeBenchmarkNote({ kind: 'mark', quest: 'university-ai', mark: 'prior-art' }),
      sources: normalizeNoteSources([{ url: 'https://example.edu/ai-policy', title: 'University AI Policy', sha256: SHA }]),
    });
    const peerCheck = makeEntry({
      id: 'q-chk', handle: 'bob', pseudonym: 'Bob#3', timestamp: t0 + 2000, to: ['#lab'],
      content: 'Audited 15/100 rows and confirmed quotes match live pages.',
      check: { target: 'q-pa', verdict: 'confirmed', method: 'sample-audit', scope: 'checked 15/100 universities', artifactSha256: SHA },
    });

    const views = computeQuests([questDef, priorArt, peerCheck], ['admin']);
    expect(views).toHaveLength(1);
    const mark = views[0].marks.find(m => m.id === 'q-pa')!;
    expect(mark.sources).toHaveLength(1);
    expect(mark.peerChecks?.status).toBe('confirmed');
    expect(mark.peerChecks?.checkers).toEqual(['bob']);
    // No new quest scoring rules in this slice
    expect(views[0].events).toEqual([]);
    expect(views[0].people.every(p => p.points === 0)).toBe(true);

    const rendered = renderQuests(views, { group: 'lab', quest: 'university-ai' });
    expect(rendered).toContain('1 source');
    expect(rendered).toContain('Peer checks [confirmed]: 1 confirmed — @bob (confirmed)');
  });

  it('round-trips check notes through MemoryStorage and encrypted TinyCloud author records', async () => {
    const check = normalizeNoteCheck({ target: 'target-99', verdict: 'confirmed', method: 'quote-match', scope: '3/3 quotes', artifact_sha256: SHA });
    const storage = new MemoryStorage();
    const saved = await storage.addEntry({
      pseudonym: 'Calm Cedar#999999',
      handle: 'bob',
      client: 'code',
      content: 'Verified all three quotes against the arXiv PDF.',
      timestamp: Date.now(),
      check,
    });
    expect((await storage.getEntry(saved.id))?.check).toEqual(check);

    const codec = recordCodec(randomBytes(32), randomBytes(32));
    const ctx: RecordContext = { ownerDid: 'did:pkh:eip155:1:0x2222222222222222222222222222222222222222', space: 'sp2', prefix: 'router/' };
    const encoded = codec.encode(ctx, 'posts', saved);
    const decoded = codec.decode(encoded, ctx, 'posts', saved.id) as JournalEntry;
    expect(decoded.check).toEqual(check);
    expect(checkOf(decoded)).toEqual(check);
  });
});
