import { describe, it, expect } from 'vitest';
import { tracePointerStore, tracePointers, TracePointerError } from './trace-pointer-store.js';
import type { JournalEntry } from './storage.js';

const SLICE = 'a'.repeat(64);
const entry = (id: string, handle: string, extra: Partial<JournalEntry> = {}) =>
  ({ id, handle, pseudonym: `pseudo-${handle}`, content: 'x', timestamp: 0, ...extra }) as JournalEntry;
const author = { pseudonym: 'pseudo-ann', handle: 'ann' };
const reader = { pseudonym: 'pseudo-bob', handle: 'bob' };
const stranger = { pseudonym: 'pseudo-eve', handle: 'eve' };

function setup(opts: { stored?: boolean | (() => Promise<boolean>); publicRepo?: (url: string) => Promise<boolean> } = {}) {
  const legacy = { id: 'old', pseudonym: 'pseudo-old', content: 'x', timestamp: 0 } as JournalEntry;
  const posts = new Map([['p1', entry('p1', 'ann')], ['p2', entry('p2', 'ann')], ['old', legacy]]);
  // bob may read every post; eve none; the author all of hers.
  const canRead = new Set(['ann', 'bob']);
  let t = 1000;
  const svc = tracePointers({
    store: tracePointerStore(),
    getEntry: async id => posts.get(id) ?? null,
    visible: async (id, actor) => posts.get(id) && actor.handle && canRead.has(actor.handle) ? posts.get(id)! : null,
    storedTrace: opts.stored === undefined ? undefined : typeof opts.stored === 'function' ? opts.stored : async () => opts.stored as boolean,
    publicRepo: opts.publicRepo,
    now: () => t++,
  });
  return svc;
}
const body = (entry_id: string, extra: Record<string, unknown> = {}) => ({ entry_id, agent: 'claude-code', slice_sha256: SLICE, ...extra });

describe('trace pointers', () => {
  it('lets the author register a pointer once; registering again changes nothing', async () => {
    const svc = setup();
    const first = await svc.register(author, body('p1'));
    expect(first).toMatchObject({ entry_id: 'p1', trace: 'held_locally', agent: 'claude-code', slice_sha256: SLICE, registered: true });
    const again = await svc.register(author, body('p1', { agent: 'codex', slice_sha256: 'b'.repeat(64) }));
    expect(again).toMatchObject({ trace: 'held_locally', agent: 'claude-code', slice_sha256: SLICE, registered: false, registered_at: (first as { registered_at?: number }).registered_at });
  });

  it('refuses anyone but the author, with the same answer as for a missing post', async () => {
    const svc = setup();
    const errorOf = (p: Promise<unknown>) => p.then(() => null, e => e as TracePointerError);
    const notYours = await errorOf(svc.register(reader, body('p1')));
    const missing = await errorOf(svc.register(author, body('nope')));
    expect(notYours).toBeInstanceOf(TracePointerError);
    expect([notYours!.status, notYours!.message]).toEqual([missing!.status, missing!.message]);
    expect(notYours!.status).toBe(404);
    expect((await svc.status(author, 'p1')).trace).toBeNull();
  });

  it('checks what is registered', async () => {
    const svc = setup();
    await expect(svc.register(author, body('p1', { agent: 'other' }))).rejects.toThrow(/agent must be/);
    await expect(svc.register(author, body('p1', { slice_sha256: 'XYZ' }))).rejects.toThrow(/slice_sha256/);
    await expect(svc.register(author, body('../p1'))).rejects.toThrow(/entry_id/);
  });

  it('an upload upgrades the pointer, and a pointer never downgrades an upload', async () => {
    const svc = setup();
    await svc.register(author, body('p1'));
    await svc.markUploaded(entry('p1', 'ann'));
    expect(await svc.status(author, 'p1')).toMatchObject({ trace: 'uploaded', agent: 'claude-code', slice_sha256: SLICE });
    expect((await svc.register(author, body('p1'))).trace).toBe('uploaded');
    // An upload with no pointer before it gets a record too.
    await svc.markUploaded(entry('p2', 'ann'));
    expect((await svc.register(author, body('p2'))).trace).toBe('uploaded');
    expect(await svc.stateOf('p2')).toBe('uploaded');
  });

  it('records a trace that is already in the author\'s storage as uploaded', async () => {
    expect((await setup({ stored: true }).register(author, body('p1'))).trace).toBe('uploaded');
    expect((await setup({ stored: false }).register(author, body('p1'))).trace).toBe('held_locally');
  });

  it('on a post with a handle, a different account with the same legacy name is refused', async () => {
    const svc = setup();
    // The author's legacy name, with another handle or none.
    for (const other of [{ pseudonym: 'pseudo-ann', handle: 'bob', registered: true }, { pseudonym: 'pseudo-ann', handle: null, registered: true }, { pseudonym: 'pseudo-ann' }]) {
      await expect(svc.register(other, body('p1'))).rejects.toMatchObject({ status: 404 });
    }
    await svc.register(author, body('p1'));
    // bob may read the post; he does not get the fingerprint.
    expect(await svc.status({ pseudonym: 'pseudo-ann', handle: 'bob', registered: true }, 'p1')).not.toHaveProperty('slice_sha256');
  });

  it('on a legacy post with no handle, accepts its legacy name only from a registered account', async () => {
    const svc = setup();
    await expect(svc.register({ pseudonym: 'pseudo-old' }, body('old'))).rejects.toMatchObject({ status: 404 });
    await expect(svc.register({ pseudonym: 'pseudo-old', registered: false }, body('old'))).rejects.toMatchObject({ status: 404 });
    await expect(svc.register({ pseudonym: 'pseudo-other', registered: true }, body('old'))).rejects.toMatchObject({ status: 404 });
    expect((await svc.register({ pseudonym: 'pseudo-old', registered: true }, body('old'))).registered).toBe(true);
  });

  it('records nothing when it cannot tell whether an older trace was uploaded, and tries again next time', async () => {
    let calls = 0;
    const svc = setup({ stored: async () => { if (calls++ === 0) throw new Error('storage unreachable'); return true; } });
    await expect(svc.register(author, body('p1'))).rejects.toMatchObject({ status: 503 });
    expect((await svc.status(author, 'p1')).trace).toBeNull();
    expect(await svc.register(author, body('p1'))).toMatchObject({ trace: 'uploaded', registered: true });
  });

  it('tells readers whether a trace exists and where, but not its fingerprint; tells others nothing', async () => {
    const svc = setup();
    await svc.register(author, body('p1'));
    const seen = await svc.status(reader, 'p1');
    expect(seen).toMatchObject({ entry_id: 'p1', trace: 'held_locally', agent: 'claude-code' });
    expect(seen).not.toHaveProperty('slice_sha256');
    expect(await svc.status(author, 'p1')).toHaveProperty('slice_sha256', SLICE);
    expect(await svc.status(reader, 'p2')).toEqual({ entry_id: 'p2', trace: null });
    const hidden = await svc.status(stranger, 'p1').then(() => null, e => e);
    const absent = await svc.status(stranger, 'nope').then(() => null, e => e);
    expect([hidden.status, hidden.message]).toEqual([absent.status, absent.message]);
  });
});

describe('links on trace pointers', () => {
  const PUB = { kind: 'repo', url: 'https://github.com/octo/pub' }, PRIV = { kind: 'repo', url: 'https://github.com/octo/priv' };
  const PAPER = { kind: 'paper', url: 'https://arxiv.org/abs/2401.01234' }, DOI = { kind: 'paper', url: 'https://doi.org/10.1145/3292500.3330701' };
  const checked: string[] = [];
  const publicRepo = async (url: string) => { checked.push(url); return url === PUB.url; };

  it('stores papers, and repositories only after its own check says they are public', async () => {
    const svc = setup({ publicRepo });
    const first = await svc.register(author, body('p1', { links: [PUB, PRIV, PAPER] }));
    expect(first).toMatchObject({ registered: true, links: [PUB, PAPER], links_dropped: 1 });
    expect(checked).toEqual([PUB.url, PRIV.url]);
    expect(JSON.stringify(await svc.status(reader, 'p1'))).not.toContain('priv');
    // With no check at all, no repository is stored.
    expect(await setup().register(author, body('p2', { links: [PUB, PAPER] }))).toMatchObject({ links: [PAPER], links_dropped: 1 });
  });

  it('adds or replaces the links of an existing pointer without changing anything else on it', async () => {
    const svc = setup({ publicRepo });
    const first = await svc.register(author, body('p1')) as any;
    expect(first).not.toHaveProperty('links');
    const added = await svc.register(author, body('p1', { agent: 'codex', slice_sha256: 'b'.repeat(64), links: [PUB, PAPER] })) as any;
    expect(added).toMatchObject({ registered: false, trace: 'held_locally', agent: 'claude-code', slice_sha256: SLICE, registered_at: first.registered_at, links: [PUB, PAPER] });
    const replaced = await svc.register(author, body('p1', { links: [DOI] }));
    expect(replaced).toMatchObject({ links: [DOI], slice_sha256: SLICE, agent: 'claude-code' });
    // Registering again without links leaves them as they are; an uploaded pointer keeps its links and can gain new ones.
    expect(await svc.register(author, body('p1'))).toMatchObject({ links: [DOI] });
    await svc.markUploaded(entry('p1', 'ann'));
    expect(await svc.status(author, 'p1')).toMatchObject({ trace: 'uploaded', links: [DOI] });
    expect(await svc.register(author, body('p1', { links: [PAPER] }))).toMatchObject({ trace: 'uploaded', links: [PAPER] });
  });

  it('refuses malformed links before anything is stored or checked', async () => {
    checked.length = 0;
    const svc = setup({ publicRepo });
    for (const links of [[{ kind: 'site', url: 'https://example.com' }], [{ kind: 'paper', url: 'https://example.com/x.pdf' }], 'x', [PAPER, PAPER],
      [PUB, { kind: 'repo', url: 'https://github.com/a/b' }, { kind: 'repo', url: 'https://github.com/a/c' }]])
      await expect(svc.register(author, body('p1', { links }))).rejects.toMatchObject({ status: 400 });
    expect(checked).toEqual([]);
    expect((await svc.status(author, 'p1')).trace).toBeNull();
  });

  it('lets only the author add links, and shows them only to people who can read the post', async () => {
    checked.length = 0;
    const svc = setup({ publicRepo });
    await svc.register(author, body('p1', { links: [PAPER] }));
    // Someone else, even a reader of the post, cannot change them, and nothing is checked on their behalf.
    await expect(svc.register(reader, body('p1', { links: [PUB] }))).rejects.toMatchObject({ status: 404 });
    expect(checked).toEqual([]);
    expect(await svc.status(reader, 'p1')).toMatchObject({ links: [PAPER] });
    const hidden = await svc.status(stranger, 'p1').then(() => null, e => e);
    expect(hidden).toBeInstanceOf(TracePointerError);
    expect(hidden.status).toBe(404);
    expect(await svc.infoOf('p1')).toEqual({ state: 'held_locally', links: [PAPER] });
  });
});
