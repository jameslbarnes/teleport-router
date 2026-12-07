import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  STORAGE_FULL_STALE_MS, STORAGE_MANAGE_URL, STORAGE_WARN_INTERVAL_MS, StorageFullError, StorageWatch,
  describeUsage, formatBytes, storageLine, storageNotice, storageRefusal, usageFromRefusal,
} from './tinycloud-storage.js';
import { groupStoreFromAccess, type DelegatedKv } from './group-store.js';
import { MemoryStorage, StagedStorage, type JournalEntry } from './storage.js';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

describe('storageRefusal', () => {
  it('recognises the SDK codes for a full store and for a write that does not fit', () => {
    const meta = { usedBytes: GB, limitBytes: GB, account: { usedBytes: GB, limitBytes: GB } };
    const full = storageRefusal({ code: 'STORAGE_QUOTA_EXCEEDED', meta }, 'space-a', 'posts/a');
    expect(full).toBeInstanceOf(StorageFullError);
    expect(full).toMatchObject({ space: 'space-a', tooLarge: false, usage: { usedBytes: GB, limitBytes: GB } });
    // Storage already full holds up every write, so which one hit it does not matter.
    expect(full?.key).toBeUndefined();
    const tooLarge = storageRefusal({ code: 'STORAGE_LIMIT_REACHED', meta }, 'space-a', 'posts/big');
    expect(tooLarge).toMatchObject({ tooLarge: true, key: 'posts/big' });
  });

  it('shows the account totals, which the owner pays for, and never the one space\'s share on its own', () => {
    expect(usageFromRefusal({ usedBytes: 10, limitBytes: 20, account: { usedBytes: GB, limitBytes: GB, plan: 'free' } }))
      .toEqual({ usedBytes: GB, limitBytes: GB, plan: 'free' });
    expect(usageFromRefusal({ usedBytes: 10, limitBytes: 20 })).toBeUndefined();
    expect(usageFromRefusal({ account: { usedBytes: -1, limitBytes: 'x' } })).toBeUndefined();
    expect(usageFromRefusal(undefined)).toBeUndefined();
  });

  it('ignores every other failure, including a bare 413 from a proxy', () => {
    expect(storageRefusal({ code: 'KV_NOT_FOUND' })).toBeNull();
    expect(storageRefusal({ code: 'NETWORK_ERROR', meta: { status: 413 } })).toBeNull();
    expect(storageRefusal(undefined)).toBeNull();
  });
});

describe('storage wording', () => {
  it('writes sizes as storage plans are sold', () => {
    expect(formatBytes(GB)).toBe('1 GB');
    expect(formatBytes(1.5 * GB)).toBe('1.5 GB');
    expect(formatBytes(820 * MB)).toBe('820 MB');
    expect(formatBytes(512)).toBe('512 bytes');
    expect(describeUsage({ usedBytes: 820 * MB, limitBytes: GB })).toBe('820 MB of 1 GB');
    expect(describeUsage({ usedBytes: 820 * MB, limitBytes: null })).toBe('');
  });

  it('says what is held up, what still works and where to make room', () => {
    const line = storageLine('full', { usedBytes: GB, limitBytes: GB });
    expect(line).toContain('Your TinyCloud storage is full (1 GB of 1 GB used)');
    expect(line).toContain('They stay waiting and publish once there is room');
    expect(line).toContain('can still be read');
    expect(line).toContain(STORAGE_MANAGE_URL);
    expect(storageLine('full')).toContain('Your TinyCloud storage is full, so Router');
    expect(storageLine('low', { usedBytes: 800 * MB, limitBytes: 1000 * MB })).toContain('80% full (800 MB of 1000 MB)');
  });

  it('says when one note is too large for what is left, rather than that storage is full', () => {
    const line = storageLine('full', { usedBytes: 99 * MB, limitBytes: 100 * MB }, true);
    expect(line).toContain('Your TinyCloud storage is nearly full (99 MB of 100 MB used)');
    expect(line).toContain('a note of yours does not fit in the space left');
    expect(line).not.toContain('storage is full');
    expect(line).toContain(STORAGE_MANAGE_URL);
  });
});

describe('StorageWatch', () => {
  it('marks a space full on a refusal and clears it when a write gets through', () => {
    const watch = new StorageWatch();
    watch.refused(new StorageFullError({ space: 's', tooLarge: false, usage: { usedBytes: GB, limitBytes: GB } }));
    expect(watch.level('s')).toBe('full');
    watch.wrote('s');
    expect(watch.level('s')).toBeNull();
  });

  it('after a note too large for what is left, only that note getting through shows there is room', () => {
    const watch = new StorageWatch();
    watch.refused(new StorageFullError({ space: 's', tooLarge: true, key: 'posts/big' }));
    expect(watch.level('s')).toBe('full');
    // A smaller note fitting says nothing about the large one.
    watch.wrote('s', 'posts/small');
    expect(watch.level('s')).toBe('full');
    watch.wrote('s', 'posts/big');
    expect(watch.level('s')).toBeNull();
  });

  it('after storage was already full, any write that gets through shows there is room', () => {
    const watch = new StorageWatch();
    watch.refused(new StorageFullError({ space: 's', tooLarge: true, key: 'posts/big' }));
    watch.refused(new StorageFullError({ space: 's', tooLarge: false }));
    watch.wrote('s', 'posts/small');
    expect(watch.level('s')).toBeNull();
  });

  it('stops reporting a full space an hour after its last refusal, and each refusal renews it', () => {
    let now = 0;
    const watch = new StorageWatch(() => now);
    watch.refused(new StorageFullError({ space: 's', tooLarge: false }));
    now += STORAGE_FULL_STALE_MS - 1;
    expect(watch.level('s')).toBe('full');
    watch.refused(new StorageFullError({ space: 's', tooLarge: false }));
    now += STORAGE_FULL_STALE_MS - 1;
    expect(watch.level('s')).toBe('full');
    now += 1;
    expect(watch.level('s')).toBeNull();
  });

  it('warns from three quarters used, and keeps measurements across writes', () => {
    const watch = new StorageWatch();
    watch.measured('s', { usedBytes: 700 * MB, limitBytes: 1000 * MB });
    expect(watch.level('s')).toBeNull();
    watch.measured('s', { usedBytes: 750 * MB, limitBytes: 1000 * MB });
    expect(watch.level('s')).toBe('low');
    watch.wrote('s');
    expect(watch.level('s')).toBe('low');
    watch.measured('s', { usedBytes: 1000 * MB, limitBytes: 1000 * MB });
    expect(watch.level('s')).toBe('full');
    watch.measured('t', { usedBytes: 999 * GB, limitBytes: null });
    expect(watch.level('t')).toBeNull();
  });

  it('says a low space to each person once a day, and a full one every time', () => {
    let now = 0;
    const watch = new StorageWatch(() => now);
    watch.measured('s', { usedBytes: 800, limitBytes: 1000 });
    expect(watch.shouldTell('s', 'ann')).toBe('low');
    expect(watch.shouldTell('s', 'ann')).toBeNull();
    expect(watch.shouldTell('s', 'bob')).toBe('low');
    now += STORAGE_WARN_INTERVAL_MS;
    expect(watch.shouldTell('s', 'ann')).toBe('low');
    watch.measured('s', { usedBytes: 1000, limitBytes: 1000 });
    expect(watch.shouldTell('s', 'ann')).toBe('full');
    expect(watch.shouldTell('s', 'ann')).toBe('full');
  });
});

describe('storageNotice', () => {
  it('says nothing for a space Router knows nothing about, or without a person or space', () => {
    const watch = new StorageWatch();
    expect(storageNotice(watch, 'ann', 'ann-space')).toBeNull();
    watch.refused(new StorageFullError({ space: 'ann-space', tooLarge: false }));
    expect(storageNotice(watch, undefined, 'ann-space')).toBeNull();
    expect(storageNotice(watch, 'ann', undefined)).toBeNull();
  });

  it('tells the owner their storage is full, with the numbers TinyCloud sent', () => {
    const watch = new StorageWatch();
    watch.refused(new StorageFullError({ space: 'ann-space', tooLarge: false, usage: { usedBytes: GB, limitBytes: GB } }));
    expect(storageNotice(watch, 'ann', 'ann-space')).toContain('Your TinyCloud storage is full (1 GB of 1 GB used)');
    expect(storageNotice(watch, 'ann', 'ann-space')).not.toBeNull();
  });

  it('tells the owner when one of their notes does not fit', () => {
    const watch = new StorageWatch();
    watch.refused(new StorageFullError({ space: 'ann-space', tooLarge: true, key: 'posts/big' }));
    expect(storageNotice(watch, 'ann', 'ann-space')).toContain('a note of yours does not fit in the space left');
  });
});

describe('a refused write through a TinyCloud grant', () => {
  const ok = <T>(data: T) => ({ ok: true as const, data });
  const refusal = { ok: false as const, error: { code: 'STORAGE_QUOTA_EXCEEDED', message: 'Storage is full.', meta: { usedBytes: GB, limitBytes: GB } } };
  const SPACE = 'tinycloud:pkh:eip155:1:0xabc:router';

  it('throws a StorageFullError for the grant\'s space and remembers it until a write succeeds', async () => {
    const watch = new StorageWatch();
    let full = true;
    const access: DelegatedKv = {
      spaceId: SPACE,
      kv: {
        put: async () => (full ? refusal : ok(null)),
        get: async () => ok({ data: null }),
        list: async () => ok({ keys: [] }),
        delete: async () => ok(null),
      },
    };
    const store = groupStoreFromAccess(access, 'router/', watch);
    const error = await store.put('posts/a', '{}').catch(e => e);
    expect(error).toBeInstanceOf(StorageFullError);
    expect(error.space).toBe(SPACE);
    expect(watch.level(SPACE)).toBe('full');
    full = false;
    await store.put('posts/a', '{}');
    expect(watch.level(SPACE)).toBeNull();
  });

  it('remembers which note did not fit, and clears it only when that note is saved', async () => {
    const watch = new StorageWatch();
    let roomMade = false;
    const tooLarge = { ok: false as const, error: { code: 'STORAGE_LIMIT_REACHED', message: 'Write exceeds storage limit.' } };
    const access: DelegatedKv = {
      spaceId: SPACE,
      kv: {
        put: async (key: string) => (key === 'posts/big' && !roomMade ? tooLarge : ok(null)),
        get: async () => ok({ data: null }),
        list: async () => ok({ keys: [] }),
        delete: async () => ok(null),
      },
    };
    const store = groupStoreFromAccess(access, 'router/', watch);
    const error = await store.put('posts/big', '{}').catch(e => e);
    expect(error).toMatchObject({ tooLarge: true, key: 'posts/big', space: SPACE });
    expect(watch.level(SPACE)).toBe('full');
    await store.put('posts/small', '{}');
    expect(watch.level(SPACE)).toBe('full');
    roomMade = true;
    await store.put('posts/big', '{}');
    expect(watch.level(SPACE)).toBeNull();
  });

  it('still reports other failures as before', async () => {
    const access: DelegatedKv = {
      kv: {
        put: async () => ({ ok: false as const, error: { code: 'NETWORK_ERROR', message: 'socket hang up' } }),
        get: async () => ok({ data: null }),
        list: async () => ok({ keys: [] }),
        delete: async () => ok(null),
      },
    };
    await expect(groupStoreFromAccess(access, '', new StorageWatch()).put('k', 'v')).rejects.toThrow('TinyCloud put failed: NETWORK_ERROR socket hang up');
  });
});

describe('a waiting note whose storage is full', () => {
  afterEach(() => vi.useRealTimers());

  it('stays waiting, says why, and publishes once there is room', async () => {
    vi.useFakeTimers();
    const base = new MemoryStorage();
    let full = true;
    const published = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'addEntry') return async (entry: Omit<JournalEntry, 'id'>) => {
          if (full) throw new StorageFullError({ space: 's', tooLarge: false });
          return target.addEntry(entry);
        };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const staged = new StagedStorage(1, published);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const note = await staged.addEntry({ content: 'hello', timestamp: Date.now(), pseudonym: 'p', handle: 'ann' } as Omit<JournalEntry, 'id'>);
      await vi.advanceTimersByTimeAsync(60000);
      expect(staged.isPending(note.id)).toBe(true);
      expect(staged.publishFailure(note.id)).toBeInstanceOf(StorageFullError);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('because TinyCloud storage is full'));
      full = false;
      await vi.advanceTimersByTimeAsync(60000);
      expect(staged.isPending(note.id)).toBe(false);
      expect(staged.publishFailure(note.id)).toBeUndefined();
    } finally {
      staged.stop();
      logged.mockRestore();
    }
  });
});
