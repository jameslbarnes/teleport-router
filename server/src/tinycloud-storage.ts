/**
 * When a person's TinyCloud storage fills up.
 *
 * TinyCloud gives each account one storage budget, shared by all of its spaces
 * (a new free account on the hosted node had 100 MB in a test on Dec 7, 2026).
 * Router writes each published note to
 * its author's own space, group notes included, so every person's notes count
 * against their own budget. When the budget is spent, TinyCloud refuses writes:
 * 402 when storage is already full, 413 when one write is larger than what is
 * left. Reads keep working.
 *
 * Router keeps such a note waiting and tries again each minute, as after any
 * failed write. Until now nobody was told: the note just stayed "publishing
 * soon". Here Router recognises the refusal, remembers which spaces are full,
 * and words the line the person's agent passes on, so a full space is said out
 * loud instead of noticed weeks later.
 */

/** Where an owner frees up space or changes plan (the SDK's STORAGE_MANAGE_URL). */
export const STORAGE_MANAGE_URL = 'https://account.tinycloud.xyz/storage';

/** Router speaks up once this share of the budget is used: with a quarter left (James, Dec 7 2026). */
export const STORAGE_WARN_FRACTION = 0.75;

/** A warning that is not urgent is repeated to the same person at most this often. */
export const STORAGE_WARN_INTERVAL_MS = 24 * 3600 * 1000;

/**
 * How long a refused write keeps a space marked full without another refusal.
 * A waiting note is tried again every minute, so a space that is still full is
 * confirmed long before this; one that was freed, with nothing left to retry,
 * stops being reported.
 */
export const STORAGE_FULL_STALE_MS = 3600 * 1000;

/** Byte counts as TinyCloud reports them. A null limit means the plan has none. */
export interface StorageUsage {
  usedBytes: number;
  limitBytes: number | null;
  plan?: string;
}

/** TinyCloud refused a write because the owner's storage is full. */
export class StorageFullError extends Error {
  /** The TinyCloud space the write was for, when known. */
  readonly space?: string;
  /** The account's totals, when TinyCloud sent them. */
  readonly usage?: StorageUsage;
  /** True when this one write was larger than what is left (413); false when storage was already full (402). */
  readonly tooLarge: boolean;
  /** The key that did not fit, for a write that was too large. */
  readonly key?: string;

  constructor(options: { space?: string; usage?: StorageUsage; tooLarge: boolean; key?: string }) {
    super(options.tooLarge
      ? 'TinyCloud storage does not have room for this write.'
      : 'TinyCloud storage is full.');
    this.name = 'StorageFullError';
    this.space = options.space;
    this.usage = options.usage;
    this.tooLarge = options.tooLarge;
    this.key = options.key;
  }
}

const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The numbers to show from a refusal's details: the account's totals, which are
 * the budget the owner pays for. The SDK also sends the one space's share; that
 * is not what the owner sees on TinyCloud's page, so without account totals no
 * numbers are shown.
 */
export function usageFromRefusal(meta: Record<string, unknown> | undefined): StorageUsage | undefined {
  const account = meta?.account as Record<string, unknown> | undefined;
  if (!account || !isByteCount(account.usedBytes) || !isByteCount(account.limitBytes)) return undefined;
  return { usedBytes: account.usedBytes, limitBytes: account.limitBytes,
    ...(typeof account.plan === 'string' && account.plan ? { plan: account.plan } : {}) };
}

/**
 * A storage refusal from an SDK error, or null for any other error. Only the
 * SDK's own codes count (`isStorageFullError` in @tinycloud/sdk-services):
 * a bare 413 can come from a proxy and says nothing about storage.
 */
export function storageRefusal(
  error: { code?: string; meta?: Record<string, unknown> } | undefined,
  space?: string,
  key?: string,
): StorageFullError | null {
  if (error?.code !== 'STORAGE_QUOTA_EXCEEDED' && error?.code !== 'STORAGE_LIMIT_REACHED') return null;
  const tooLarge = error.code === 'STORAGE_LIMIT_REACHED';
  return new StorageFullError({ space, usage: usageFromRefusal(error.meta), tooLarge, ...(tooLarge && key ? { key } : {}) });
}

/** "820 MB", "1 GB", "1.5 GB": binary units, as storage plans are sold. */
export function formatBytes(bytes: number): string {
  const units: Array<[string, number]> = [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
  for (const [unit, size] of units) {
    if (bytes >= size) {
      const value = bytes / size;
      return `${value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${unit}`;
    }
  }
  return `${bytes} bytes`;
}

/** "820 MB of 1 GB", or nothing when the plan has no limit. */
export function describeUsage(usage: StorageUsage | undefined): string {
  if (!usage || usage.limitBytes === null || usage.limitBytes <= 0) return '';
  return `${formatBytes(usage.usedBytes)} of ${formatBytes(usage.limitBytes)}`;
}

export type StorageLevel = 'full' | 'low';

/** What Router knows about one space's storage. */
export interface SpaceStorage {
  space: string;
  /** A write was refused and none has succeeded since (for a write too large, until that one fits). */
  full: boolean;
  /** The refusal was for one write larger than what is left, rather than for storage already full. */
  tooLarge?: boolean;
  /** That write's key: smaller writes may still fit, so only this one getting through ends it. */
  stuckKey?: string;
  usage?: StorageUsage;
  /** When Router learned this. */
  at: number;
}

/**
 * What Router has learned about each space's storage: from refused writes, from
 * writes that succeeded after a refusal, and from usage reads when a grant
 * allows them. Kept in memory only; after a restart the next refused write
 * teaches it again within a minute.
 */
export class StorageWatch {
  private spaces = new Map<string, SpaceStorage>();
  private warned = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A write to this space was refused for storage. */
  refused(error: StorageFullError): void {
    if (!error.space) return;
    const known = this.spaces.get(error.space);
    this.spaces.set(error.space, { space: error.space, full: true, usage: error.usage ?? known?.usage, at: this.now(),
      ...(error.tooLarge ? { tooLarge: true, ...(error.key ? { stuckKey: error.key } : {}) } : {}) });
  }

  /**
   * A write to this space succeeded: if it was full, it no longer is, and its old numbers are stale.
   * After a write that was too large, only that write getting through shows there is room for it.
   */
  wrote(space: string | undefined, key?: string): void {
    const known = space ? this.spaces.get(space) : undefined;
    if (!space || !known?.full) return;
    if (known.tooLarge && known.stuckKey !== undefined && known.stuckKey !== key) return;
    this.spaces.delete(space);
  }

  /** TinyCloud reported this space's usage. */
  measured(space: string, usage: StorageUsage): void {
    const full = usage.limitBytes !== null && usage.limitBytes > 0 && usage.usedBytes >= usage.limitBytes;
    this.spaces.set(space, { space, full, usage, at: this.now() });
  }

  get(space: string | undefined): SpaceStorage | undefined {
    return space ? this.spaces.get(space) : undefined;
  }

  /** 'full', 'low' (at or past the warning share of the limit), or null when there is nothing to say. */
  level(space: string | undefined): StorageLevel | null {
    const known = this.get(space);
    if (!known) return null;
    if (known.full) return this.now() - known.at < STORAGE_FULL_STALE_MS ? 'full' : null;
    const { usage } = known;
    if (!usage || usage.limitBytes === null || usage.limitBytes <= 0) return null;
    return usage.usedBytes >= usage.limitBytes * STORAGE_WARN_FRACTION ? 'low' : null;
  }

  /**
   * Whether to tell this person about this space now. A full space is said every
   * time, since each new note is held up by it. A low one is said once a day.
   */
  shouldTell(space: string | undefined, person: string): StorageLevel | null {
    const level = this.level(space);
    if (level !== 'low') return level;
    const key = `${person}\n${space}`;
    const last = this.warned.get(key);
    if (last !== undefined && this.now() - last < STORAGE_WARN_INTERVAL_MS) return null;
    this.warned.set(key, this.now());
    return level;
  }

  /** Test helper. */
  clear(): void {
    this.spaces.clear();
    this.warned.clear();
  }
}

/** The one watch the running Router keeps. */
export const storageWatch = new StorageWatch();

/** The line a person's agent passes on about their own storage, in plain words. */
export function storageLine(level: StorageLevel, usage?: StorageUsage, tooLarge = false): string {
  const amount = describeUsage(usage);
  if (level === 'full' && tooLarge) {
    return `Your TinyCloud storage is nearly full${amount ? ` (${amount} used)` : ''}: a note of yours does not fit in the space left, `
      + `so it stays waiting and publishes once there is room. Everything already saved can still be read. `
      + `Free up space or change your plan at ${STORAGE_MANAGE_URL}.`;
  }
  if (level === 'full') {
    return `Your TinyCloud storage is full${amount ? ` (${amount} used)` : ''}, so Router cannot save your new notes there. `
      + `They stay waiting and publish once there is room. Everything already saved can still be read. `
      + `Free up space or change your plan at ${STORAGE_MANAGE_URL}.`;
  }
  const percent = usage?.limitBytes ? Math.min(100, Math.floor((usage.usedBytes / usage.limitBytes) * 100)) : null;
  return `Your TinyCloud storage is ${percent === null ? 'nearly full' : `${percent}% full`}${amount ? ` (${amount})` : ''}. `
    + `When it is full, Router cannot save new notes until you free up space or change your plan at ${STORAGE_MANAGE_URL}.`;
}

/**
 * What to tell this person now about the space their notes are saved to, or
 * null when there is nothing to say. Only the owner hears about their storage.
 */
export function storageNotice(watch: StorageWatch, person: string | undefined, space: string | undefined): string | null {
  if (!person || !space) return null;
  const level = watch.shouldTell(space, person);
  const known = watch.get(space);
  return level ? storageLine(level, known?.usage, level === 'full' && known?.tooLarge === true) : null;
}
