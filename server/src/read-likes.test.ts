import { describe, it, expect, vi } from 'vitest';
import {
  applyRead,
  isSelfRead,
  normalizeReaderHandle,
  readLikes,
  readLikesStore,
  summarizeReadLikes,
  MAX_STORED_READERS,
  MAX_SUMMARY_READERS,
  type ReadLikeRecord,
} from './read-likes.js';

describe('read-likes pure helpers', () => {
  it('normalizes valid handles and rejects invalid ones', () => {
    expect(normalizeReaderHandle('@Alice')).toBe('alice');
    expect(normalizeReaderHandle('  bob_2 ')).toBe('bob_2');
    expect(normalizeReaderHandle('')).toBeNull();
    expect(normalizeReaderHandle('a')).toBeNull();
    expect(normalizeReaderHandle('bad handle!')).toBeNull();
    expect(normalizeReaderHandle(null)).toBeNull();
  });

  it('detects self-reads by handle or legacy pseudonym', () => {
    expect(isSelfRead({ handle: 'alice', pseudonym: 'Red Owl#111111' }, { handle: 'Alice', pseudonym: 'Other#222222' })).toBe(true);
    expect(isSelfRead({ pseudonym: 'Red Owl#111111' }, { handle: 'alice', pseudonym: 'Red Owl#111111' })).toBe(true);
    expect(isSelfRead({ handle: 'alice', pseudonym: 'Red Owl#111111' }, { handle: 'bob', pseudonym: 'Blue Fox#222222' })).toBe(false);
  });

  it('deduplicates repeat reads per reader while tracking totalReads and timestamps', () => {
    const first = applyRead(undefined, 'e1', 'bob', 1000);
    expect(first.isNewReader).toBe(true);
    expect(first.next.count).toBe(1);
    expect(first.next.totalReads).toBe(1);
    expect(first.next.readers.bob).toEqual({ handle: 'bob', firstAt: 1000, lastAt: 1000, reads: 1 });

    const repeat = applyRead(first.next, 'e1', 'bob', 2000);
    expect(repeat.isNewReader).toBe(false);
    expect(repeat.next.count).toBe(1);
    expect(repeat.next.totalReads).toBe(2);
    expect(repeat.next.readers.bob).toEqual({ handle: 'bob', firstAt: 1000, lastAt: 2000, reads: 2 });

    const second = applyRead(repeat.next, 'e1', 'carol', 3000);
    expect(second.isNewReader).toBe(true);
    expect(second.next.count).toBe(2);
    expect(second.next.totalReads).toBe(3);

    expect(summarizeReadLikes(second.next)).toEqual({
      count: 2,
      readers: ['carol', 'bob'],
      totalReads: 3,
    });
  });

  it('caps stored readers and summary readers cleanly', () => {
    let rec: ReadLikeRecord | undefined;
    for (let i = 0; i < MAX_STORED_READERS + 5; i++) {
      const handle = `u${String(i).padStart(4, '0')}`;
      rec = applyRead(rec, 'popular', handle, 1000 + i).next;
    }
    expect(rec!.count).toBe(MAX_STORED_READERS);
    expect(rec!.totalReads).toBe(MAX_STORED_READERS + 5);

    const summary = summarizeReadLikes(rec);
    expect(summary?.count).toBe(MAX_STORED_READERS);
    expect(summary?.readers).toHaveLength(MAX_SUMMARY_READERS);
    expect(summary?.readers[0]).toBe(`u${String(MAX_STORED_READERS - 1).padStart(4, '0')}`);
  });
});

describe('readLikes service', () => {
  it('ignores self-reads, pending entries, and handle-less readers', async () => {
    let clock = 10_000;
    const svc = readLikes({ store: readLikesStore(), now: () => ++clock });
    const entry = { id: 'note-1', handle: 'alice', pseudonym: 'Owl#111111' };

    expect((await svc.recordRead(entry, { handle: 'alice', pseudonym: 'Owl#111111' })).recorded).toBe(false);
    expect((await svc.recordRead(entry, { handle: undefined, pseudonym: 'Fox#222222' })).recorded).toBe(false);
    expect((await svc.recordRead(entry, { handle: 'bob', pseudonym: 'Fox#222222' }, true)).recorded).toBe(false);
    expect(await svc.summaryOf('note-1')).toBeUndefined();

    const ok = await svc.recordRead(entry, { handle: 'bob', pseudonym: 'Fox#222222' }, false);
    expect(ok).toEqual({ recorded: true, isNewReader: true, summary: { count: 1, readers: ['bob'], totalReads: 1 } });
  });

  it('deduplicates entries in recordReads, attaches summaries, and cleans up on remove', async () => {
    let clock = 20_000;
    const svc = readLikes({ store: readLikesStore(), now: () => ++clock });
    const e1 = { id: 'n1', handle: 'alice', pseudonym: 'A#1' };
    const e2 = { id: 'n2', handle: 'bob', pseudonym: 'B#2' };
    const e3 = { id: 'n3', handle: 'carol', pseudonym: 'C#3' };

    const recorded = await svc.recordReads([e1, e1, e2, e3], { handle: 'bob', pseudonym: 'B#2' }, id => id === 'n3');
    expect(recorded).toBe(true);

    const attached = await svc.attach([e1, e2, e3], id => id === 'n3');
    expect(attached[0].readLikes).toEqual({ count: 1, readers: ['bob'], totalReads: 1 });
    expect(attached[1].readLikes).toBeUndefined();
    expect(attached[2].readLikes).toBeUndefined();

    await svc.remove('n1');
    expect(await svc.summaryOf('n1')).toBeUndefined();
  });

  it('batches Firestore getMany and caches hits and misses', async () => {
    const docs = new Map<string, ReadLikeRecord>();
    const getAll = vi.fn(async (...refs: Array<{ id: string }>) =>
      refs.map(ref => ({
        exists: docs.has(ref.id),
        data: () => docs.get(ref.id),
      })),
    );
    const fakeDb = {
      collection: () => ({
        doc: (id: string) => ({
          id,
          get: async () => ({ exists: docs.has(id), data: () => docs.get(id) }),
          delete: async () => { docs.delete(id); },
        }),
      }),
      getAll,
      runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
        get: async (ref: { id: string }) => ({ exists: docs.has(ref.id), data: () => docs.get(ref.id) }),
        set: (ref: { id: string }, data: ReadLikeRecord) => { docs.set(ref.id, data); },
      }),
    } as any;

    let clock = 50_000;
    const store = readLikesStore(fakeDb, { cacheTtlMs: 10_000, now: () => clock });
    await store.record('e1', 'bob', clock);
    expect(getAll).toHaveBeenCalledTimes(0);

    // e1 is cached from write; only e2 should hit Firestore getAll
    const first = await store.getMany(['e1', 'e2']);
    expect(first.get('e1')?.count).toBe(1);
    expect(first.has('e2')).toBe(false);
    expect(getAll).toHaveBeenCalledTimes(1);

    // Second lookup within TTL hits cache for both e1 and negative-cached e2
    const second = await store.getMany(['e1', 'e2']);
    expect(second.get('e1')?.count).toBe(1);
    expect(getAll).toHaveBeenCalledTimes(1);

    // After TTL expires, fetches again
    clock += 11_000;
    await store.getMany(['e1', 'e2']);
    expect(getAll).toHaveBeenCalledTimes(2);
  });
});
