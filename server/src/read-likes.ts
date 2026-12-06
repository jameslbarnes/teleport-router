/**
 * Automatic read-likes: records when another person's agent reads a note via
 * `router_search` or `router_get_entry`.
 *
 * Each distinct reader (by registered Router handle) counts as one like per
 * note; repeat reads by the same reader still increment `totalReads` and
 * refresh `lastAt`. Self-reads and waiting (pending) notes are never recorded.
 *
 * Stored in Router's own `readLikes` collection (one document per note ID,
 * independent of whether the note itself lives in TinyCloud or Firestore) so
 * reading a note never mutates the author's encrypted record. Read-likes are
 * only attached to notes after the caller's existing visibility checks pass.
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { JournalEntry } from './storage.js';

export interface ReadLikeEntry {
  handle: string;
  firstAt: number;
  lastAt: number;
  reads: number;
}

export interface ReadLikeRecord {
  entryId: string;
  readers: Record<string, ReadLikeEntry>;
  count: number;
  totalReads: number;
  updatedAt: number;
}

export interface ReadLikesSummary {
  /** Number of unique people whose agents read this note. */
  count: number;
  /** Handles (without @) of those readers, most recent first. */
  readers: string[];
  /** Total times other people's agents received this note via search or get. */
  totalReads: number;
}

export interface ReadActor {
  handle?: string | null;
  pseudonym?: string | null;
}

export const MAX_STORED_READERS = 500;
export const MAX_SUMMARY_READERS = 50;
const MAX_CACHE_ENTRIES = 10_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const FIRESTORE_BATCH_SIZE = 100;

const VALID_ENTRY_ID = /^[\w-]{1,160}$/;
const VALID_HANDLE = /^[a-z][a-z0-9_]{2,14}$/;

export function isValidReadLikeEntryId(id: unknown): id is string {
  return typeof id === 'string' && VALID_ENTRY_ID.test(id);
}

export function normalizeReaderHandle(handle: unknown): string | null {
  if (typeof handle !== 'string') return null;
  const cleaned = handle.trim().toLowerCase().replace(/^@/, '');
  return VALID_HANDLE.test(cleaned) ? cleaned : null;
}

/** True when the reader is the author of the note (by handle or legacy pseudonym). */
export function isSelfRead(
  entry: Pick<JournalEntry, 'handle' | 'pseudonym'>,
  reader: ReadActor,
): boolean {
  const readerHandle = normalizeReaderHandle(reader.handle);
  if (entry.handle && readerHandle && entry.handle.toLowerCase() === readerHandle) return true;
  if (entry.pseudonym && reader.pseudonym && entry.pseudonym === reader.pseudonym) return true;
  return false;
}

/** Pure reducer: apply one non-author agent read to an existing or new record. */
export function applyRead(
  current: ReadLikeRecord | undefined,
  entryId: string,
  readerHandle: string,
  at: number,
): { next: ReadLikeRecord; isNewReader: boolean } {
  const readers: Record<string, ReadLikeEntry> = current?.readers ? { ...current.readers } : {};
  const existing = readers[readerHandle];
  let isNewReader = false;

  if (existing) {
    readers[readerHandle] = {
      handle: readerHandle,
      firstAt: Math.min(existing.firstAt, at),
      lastAt: Math.max(existing.lastAt, at),
      reads: (existing.reads || 0) + 1,
    };
  } else if (Object.keys(readers).length < MAX_STORED_READERS) {
    readers[readerHandle] = {
      handle: readerHandle,
      firstAt: at,
      lastAt: at,
      reads: 1,
    };
    isNewReader = true;
  }

  const count = Object.keys(readers).length;
  const totalReads = (current?.totalReads || 0) + 1;
  const updatedAt = Math.max(current?.updatedAt || 0, at);

  return {
    next: { entryId, readers, count, totalReads, updatedAt },
    isNewReader,
  };
}

/** Convert a stored record to the compact public/API summary attached to entries. */
export function summarizeReadLikes(record: ReadLikeRecord | undefined): ReadLikesSummary | undefined {
  if (!record || record.count <= 0) return undefined;
  const readers = Object.values(record.readers || {})
    .filter(r => r && typeof r.handle === 'string' && VALID_HANDLE.test(r.handle))
    .sort((a, b) => (b.lastAt - a.lastAt) || a.handle.localeCompare(b.handle))
    .slice(0, MAX_SUMMARY_READERS)
    .map(r => r.handle);
  const count = Math.max(record.count, readers.length);
  if (count <= 0) return undefined;
  return {
    count,
    readers,
    totalReads: Math.max(record.totalReads || 0, count),
  };
}

export interface ReadLikesStore {
  get(entryId: string): Promise<ReadLikeRecord | undefined>;
  getMany(entryIds: string[]): Promise<Map<string, ReadLikeRecord>>;
  record(entryId: string, readerHandle: string, at: number): Promise<{ record: ReadLikeRecord; isNewReader: boolean }>;
  remove(entryId: string): Promise<void>;
}

/** One Firestore document per post (with in-memory caching), or an in-memory map when Firestore is absent. */
export function readLikesStore(
  db?: Firestore,
  opts: { cacheTtlMs?: number; now?: () => number } = {},
): ReadLikesStore {
  const memory = new Map<string, ReadLikeRecord>();
  const collection = db?.collection('readLikes');
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { value: ReadLikeRecord | null; expiresAt: number }>();

  const setCache = (entryId: string, value: ReadLikeRecord | null) => {
    if (cache.has(entryId)) cache.delete(entryId);
    else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(entryId, { value, expiresAt: now() + cacheTtlMs });
  };

  const getCached = (entryId: string): { hit: true; value: ReadLikeRecord | null } | { hit: false } => {
    const item = cache.get(entryId);
    if (!item) return { hit: false };
    if (item.expiresAt <= now()) {
      cache.delete(entryId);
      return { hit: false };
    }
    return { hit: true, value: item.value };
  };

  return {
    async get(entryId: string): Promise<ReadLikeRecord | undefined> {
      if (!isValidReadLikeEntryId(entryId)) return undefined;
      if (!db || !collection) return memory.get(entryId);

      const cached = getCached(entryId);
      if (cached.hit) return cached.value ?? undefined;

      const snap = await collection.doc(entryId).get();
      const data = snap.exists ? (snap.data() as ReadLikeRecord) : null;
      setCache(entryId, data);
      return data ?? undefined;
    },

    async getMany(entryIds: string[]): Promise<Map<string, ReadLikeRecord>> {
      const out = new Map<string, ReadLikeRecord>();
      const uniqueIds = Array.from(new Set(entryIds.filter(isValidReadLikeEntryId)));
      if (uniqueIds.length === 0) return out;

      if (!db || !collection) {
        for (const id of uniqueIds) {
          const rec = memory.get(id);
          if (rec) out.set(id, rec);
        }
        return out;
      }

      const missing: string[] = [];
      for (const id of uniqueIds) {
        const cached = getCached(id);
        if (cached.hit) {
          if (cached.value) out.set(id, cached.value);
        } else {
          missing.push(id);
        }
      }

      for (let i = 0; i < missing.length; i += FIRESTORE_BATCH_SIZE) {
        const chunk = missing.slice(i, i + FIRESTORE_BATCH_SIZE);
        const refs = chunk.map(id => collection.doc(id));
        const snaps = await db.getAll(...refs);
        for (let j = 0; j < chunk.length; j++) {
          const id = chunk[j];
          const snap = snaps[j];
          const data = snap?.exists ? (snap.data() as ReadLikeRecord) : null;
          setCache(id, data);
          if (data) out.set(id, data);
        }
      }

      return out;
    },

    async record(entryId: string, readerHandle: string, at: number): Promise<{ record: ReadLikeRecord; isNewReader: boolean }> {
      if (!db || !collection) {
        const { next, isNewReader } = applyRead(memory.get(entryId), entryId, readerHandle, at);
        memory.set(entryId, next);
        return { record: next, isNewReader };
      }

      const ref = collection.doc(entryId);
      const result = await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const current = snap.exists ? (snap.data() as ReadLikeRecord) : undefined;
        const { next, isNewReader } = applyRead(current, entryId, readerHandle, at);
        tx.set(ref, JSON.parse(JSON.stringify(next)));
        return { record: next, isNewReader };
      });
      setCache(entryId, result.record);
      return result;
    },

    async remove(entryId: string): Promise<void> {
      if (!isValidReadLikeEntryId(entryId)) return;
      if (!db || !collection) {
        memory.delete(entryId);
        return;
      }
      await collection.doc(entryId).delete();
      setCache(entryId, null);
    },
  };
}

export function readLikes({
  store,
  now = Date.now,
}: {
  store: ReadLikesStore;
  now?: () => number;
}) {
  const recordRead = async (
    entry: Pick<JournalEntry, 'id' | 'handle' | 'pseudonym'>,
    reader: ReadActor,
    isPending = false,
  ): Promise<{ recorded: boolean; isNewReader: boolean; summary?: ReadLikesSummary }> => {
    if (isPending || !isValidReadLikeEntryId(entry.id)) {
      return { recorded: false, isNewReader: false };
    }
    const readerHandle = normalizeReaderHandle(reader.handle);
    if (!readerHandle || isSelfRead(entry, { handle: readerHandle, pseudonym: reader.pseudonym })) {
      return { recorded: false, isNewReader: false };
    }
    const { record, isNewReader } = await store.record(entry.id, readerHandle, now());
    return { recorded: true, isNewReader, summary: summarizeReadLikes(record) };
  };

  return {
    recordRead,

    async recordReads(
      entries: Array<Pick<JournalEntry, 'id' | 'handle' | 'pseudonym'>>,
      reader: ReadActor,
      isPending: (entryId: string) => boolean = () => false,
    ): Promise<boolean> {
      const readerHandle = normalizeReaderHandle(reader.handle);
      if (!readerHandle || entries.length === 0) return false;
      const seen = new Set<string>();
      const targets = entries.filter(entry => {
        if (!isValidReadLikeEntryId(entry.id) || seen.has(entry.id)) return false;
        seen.add(entry.id);
        if (isPending(entry.id)) return false;
        return !isSelfRead(entry, { handle: readerHandle, pseudonym: reader.pseudonym });
      });
      if (targets.length === 0) return false;

      const settled = await Promise.allSettled(
        targets.map(entry => store.record(entry.id, readerHandle, now())),
      );
      let anyRecorded = false;
      for (const item of settled) {
        if (item.status === 'fulfilled') anyRecorded = true;
        else console.error('[ReadLikes] Failed to record read:', item.reason);
      }
      return anyRecorded;
    },

    async summaryOf(entryId: string): Promise<ReadLikesSummary | undefined> {
      try {
        return summarizeReadLikes(await store.get(entryId));
      } catch (err) {
        console.error('[ReadLikes] Failed to load read-likes:', err);
        return undefined;
      }
    },

    async attach<T extends { id: string }>(
      items: T[],
      skip: (entryId: string) => boolean = () => false,
    ): Promise<Array<T & { readLikes?: ReadLikesSummary }>> {
      if (items.length === 0) return items;
      const ids = items.filter(item => !skip(item.id)).map(item => item.id);
      if (ids.length === 0) return items;
      try {
        const records = await store.getMany(ids);
        if (records.size === 0) return items;
        return items.map(item => {
          if (skip(item.id)) return item;
          const summary = summarizeReadLikes(records.get(item.id));
          return summary ? { ...item, readLikes: summary } : item;
        });
      } catch (err) {
        console.error('[ReadLikes] Failed to attach read-likes:', err);
        return items;
      }
    },

    async remove(entryId: string): Promise<void> {
      try {
        await store.remove(entryId);
      } catch (err) {
        console.error('[ReadLikes] Failed to remove read-likes:', err);
      }
    },
  };
}
