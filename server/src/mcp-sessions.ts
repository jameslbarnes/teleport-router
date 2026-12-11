/**
 * Bounded, idle-evicting store for active MCP server sessions.
 *
 * Streamable HTTP clients rarely send HTTP DELETE when they exit or crash,
 * so storing sessions in an unbounded Map leaks MCP Server + transport
 * instances until the process exhausts memory. This store tracks LRU order
 * in a JS Map, evicts idle sessions after a TTL (both lazily on lookup and on
 * a periodic sweep), enforces a hard session cap, and ensures each evicted or
 * closed session has its close() hook called at most once.
 */

export const DEFAULT_MCP_SESSION_IDLE_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const DEFAULT_MCP_MAX_SESSIONS = 250;
export const DEFAULT_MCP_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

export type McpSessionEvictionReason = 'idle' | 'capacity';

export interface ManagedMcpSession {
  close?: () => void | Promise<unknown>;
}

export interface McpSessionStoreOptions {
  idleTtlMs?: number;
  maxSessions?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  onEvict?: (id: string, reason: McpSessionEvictionReason) => void;
}

interface SessionRecord<T extends ManagedMcpSession> {
  session: T;
  createdAt: number;
  lastActiveAt: number;
  inFlight: number;
  closed: boolean;
}

export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function closeQuietly(session: ManagedMcpSession): void {
  if (!session.close) return;
  try {
    const result = session.close();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Ignore errors while tearing down an already-closing or disconnected session.
  }
}

export class McpSessionStore<T extends ManagedMcpSession> {
  private readonly records = new Map<string, SessionRecord<T>>();
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly onEvict?: (id: string, reason: McpSessionEvictionReason) => void;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: McpSessionStoreOptions = {}) {
    this.idleTtlMs = options.idleTtlMs && options.idleTtlMs > 0
      ? options.idleTtlMs
      : DEFAULT_MCP_SESSION_IDLE_TTL_MS;
    this.maxSessions = options.maxSessions && options.maxSessions > 0
      ? options.maxSessions
      : DEFAULT_MCP_MAX_SESSIONS;
    this.sweepIntervalMs = options.sweepIntervalMs && options.sweepIntervalMs > 0
      ? options.sweepIntervalMs
      : DEFAULT_MCP_SWEEP_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.onEvict = options.onEvict;
  }

  get size(): number {
    return this.records.size;
  }

  private isExpired(record: SessionRecord<T>, now: number): boolean {
    return record.inFlight === 0 && now - record.lastActiveAt >= this.idleTtlMs;
  }

  private moveToTail(id: string, record: SessionRecord<T>, now: number): void {
    record.lastActiveAt = now;
    this.records.delete(id);
    this.records.set(id, record);
  }

  private evictRecord(id: string, record: SessionRecord<T>, reason: McpSessionEvictionReason): void {
    this.records.delete(id);
    if (!record.closed) {
      record.closed = true;
      closeQuietly(record.session);
    }
    this.onEvict?.(id, reason);
  }

  add(id: string, session: T): void {
    const now = this.now();
    this.sweep(now);

    const existing = this.records.get(id);
    if (existing) {
      this.records.delete(id);
      if (existing.session !== session && !existing.closed) {
        existing.closed = true;
        closeQuietly(existing.session);
      }
    }

    while (this.records.size >= this.maxSessions) {
      let victimId: string | undefined;
      let victimRecord: SessionRecord<T> | undefined;

      // Prefer evicting the least-recently-used session that is not mid-request.
      for (const [candidateId, candidate] of this.records) {
        if (candidate.inFlight === 0) {
          victimId = candidateId;
          victimRecord = candidate;
          break;
        }
      }

      if (!victimId || !victimRecord) {
        const oldest = this.records.entries().next().value;
        if (!oldest) break;
        [victimId, victimRecord] = oldest;
      }

      this.evictRecord(victimId, victimRecord, 'capacity');
    }

    this.records.set(id, {
      session,
      createdAt: now,
      lastActiveAt: now,
      inFlight: 0,
      closed: false,
    });
  }

  get(id: string, options: { touch?: boolean } = {}): T | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;

    const now = this.now();
    if (this.isExpired(record, now)) {
      this.evictRecord(id, record, 'idle');
      return undefined;
    }

    if (options.touch !== false) {
      this.moveToTail(id, record, now);
    }
    return record.session;
  }

  touch(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    this.moveToTail(id, record, this.now());
    return true;
  }

  beginRequest(id: string): () => void {
    const record = this.records.get(id);
    if (!record) return () => {};

    record.inFlight += 1;
    this.moveToTail(id, record, this.now());

    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      record.inFlight = Math.max(0, record.inFlight - 1);
      if (this.records.get(id) === record) {
        this.moveToTail(id, record, this.now());
      }
    };
  }

  delete(id: string, options: { close?: boolean } = {}): boolean {
    const record = this.records.get(id);
    if (!record) return false;

    this.records.delete(id);
    const shouldClose = options.close === true && !record.closed;
    record.closed = true;
    if (shouldClose) {
      closeQuietly(record.session);
    }
    return true;
  }

  sweep(now = this.now()): number {
    let evicted = 0;
    const expired: Array<[string, SessionRecord<T>]> = [];

    for (const [id, record] of this.records) {
      if (now - record.lastActiveAt < this.idleTtlMs) {
        // Records are maintained in ascending lastActiveAt order.
        break;
      }
      if (record.inFlight === 0) {
        expired.push([id, record]);
      }
    }

    for (const [id, record] of expired) {
      if (this.records.get(id) !== record) continue;
      this.evictRecord(id, record, 'idle');
      evicted += 1;
    }

    return evicted;
  }

  startSweeping(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  stopSweeping(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  closeAll(): void {
    this.stopSweeping();
    const entries = Array.from(this.records.entries());
    this.records.clear();
    for (const [, record] of entries) {
      if (!record.closed) {
        record.closed = true;
        closeQuietly(record.session);
      }
    }
  }
}
