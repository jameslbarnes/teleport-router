import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpSessionStore, parsePositiveIntEnv } from './mcp-sessions.js';

function makeSession(label: string) {
  let closeCount = 0;
  return {
    label,
    get closeCount() { return closeCount; },
    close: vi.fn(async () => { closeCount += 1; }),
  };
}

describe('McpSessionStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('evicts idle sessions on sweep and calls close() once', () => {
    let clock = 1_000;
    const evicted: Array<[string, string]> = [];
    const store = new McpSessionStore({
      idleTtlMs: 1_000,
      maxSessions: 10,
      now: () => clock,
      onEvict: (id, reason) => evicted.push([id, reason]),
    });

    const a = makeSession('a');
    const b = makeSession('b');
    store.add('a', a);
    clock += 600;
    store.add('b', b);

    // At t=1999: a is 999ms old (still alive), b is 399ms old
    clock = 1_999;
    expect(store.sweep()).toBe(0);
    expect(store.size).toBe(2);

    // At t=2000: a hits TTL (1000ms), b is 400ms old
    clock = 2_000;
    expect(store.sweep()).toBe(1);
    expect(store.size).toBe(1);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).not.toHaveBeenCalled();
    expect(evicted).toEqual([['a', 'idle']]);
  });

  it('lazily evicts an expired session on get() even before sweep runs', () => {
    let clock = 1_000;
    const store = new McpSessionStore({ idleTtlMs: 500, now: () => clock });
    const s = makeSession('s');
    store.add('s', s);

    clock = 1_500;
    expect(store.get('s')).toBeUndefined();
    expect(store.size).toBe(0);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('refreshes lastActiveAt on get() (unless touch: false) and maintains LRU order', () => {
    let clock = 0;
    const store = new McpSessionStore({ idleTtlMs: 1_000, maxSessions: 2, now: () => clock });
    const a = makeSession('a');
    const b = makeSession('b');
    const c = makeSession('c');

    store.add('a', a);
    clock = 100;
    store.add('b', b);

    // Peek without touching must not refresh a
    clock = 200;
    expect(store.get('a', { touch: false })).toBe(a);
    // Touching a moves it after b
    clock = 300;
    expect(store.get('a')).toBe(a);

    // Adding c at capacity=2 evicts b (now least-recently-used), not a
    clock = 400;
    store.add('c', c);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')).toBe(a);
    expect(store.get('c')).toBe(c);
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(a.close).not.toHaveBeenCalled();
  });

  it('does not evict a session with an in-flight request during sweep or capacity eviction when an idle victim exists', () => {
    let clock = 0;
    const store = new McpSessionStore({ idleTtlMs: 500, maxSessions: 2, now: () => clock });
    const busy = makeSession('busy');
    const idle = makeSession('idle');
    const incoming = makeSession('incoming');

    store.add('busy', busy);
    const endBusy = store.beginRequest('busy');
    clock = 100;
    store.add('idle', idle);

    // Past idleTtlMs for busy, but it is in-flight
    clock = 550;
    expect(store.sweep()).toBe(0);
    expect(store.size).toBe(2);

    // Capacity eviction prefers idle over older in-flight session
    store.add('incoming', incoming);
    expect(store.get('idle', { touch: false })).toBeUndefined();
    expect(store.get('busy', { touch: false })).toBe(busy);
    expect(idle.close).toHaveBeenCalledTimes(1);
    expect(busy.close).not.toHaveBeenCalled();

    // Once the request finishes, lastActiveAt refreshes and future idle TTL applies
    clock = 700;
    endBusy();
    endBusy(); // idempotent
    clock = 1_199;
    // incoming (added at t=550) is now past idleTtlMs=500, while busy (ended at t=700) is only 499ms idle
    expect(store.sweep()).toBe(1);
    expect(incoming.close).toHaveBeenCalledTimes(1);
    expect(busy.close).not.toHaveBeenCalled();
    clock = 1_200;
    expect(store.sweep()).toBe(1);
    expect(busy.close).toHaveBeenCalledTimes(1);
  });

  it('supports delete with close: false (explicit SDK close) without double-closing', () => {
    const store = new McpSessionStore({ idleTtlMs: 1_000 });
    const s = makeSession('s');
    store.add('s', s);

    expect(store.delete('s', { close: false })).toBe(true);
    expect(store.size).toBe(0);
    expect(s.close).not.toHaveBeenCalled();
    expect(store.delete('s', { close: true })).toBe(false);
    expect(s.close).not.toHaveBeenCalled();
  });

  it('runs periodic sweep timer and cleans up everything on closeAll()', () => {
    vi.useFakeTimers();
    const store = new McpSessionStore({
      idleTtlMs: 1_000,
      sweepIntervalMs: 400,
    });
    store.startSweeping();

    const a = makeSession('a');
    const b = makeSession('b');
    store.add('a', a);
    vi.advanceTimersByTime(600);
    store.add('b', b);

    // At t=1200ms, sweep fires and evicts a (1200ms idle) while b (600ms) remains
    vi.advanceTimersByTime(600);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).not.toHaveBeenCalled();
    expect(store.size).toBe(1);

    // closeAll() closes remaining sessions and stops the timer
    store.closeAll();
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it('swallows synchronous and asynchronous close() errors', () => {
    let clock = 0;
    const store = new McpSessionStore({ idleTtlMs: 100, now: () => clock });
    store.add('sync-throw', { close: () => { throw new Error('boom'); } });
    store.add('async-reject', { close: () => Promise.reject(new Error('async boom')) });

    clock = 200;
    expect(() => store.sweep()).not.toThrow();
    expect(store.size).toBe(0);
  });

  it('parses positive integer env overrides safely', () => {
    expect(parsePositiveIntEnv(undefined, 42)).toBe(42);
    expect(parsePositiveIntEnv('', 42)).toBe(42);
    expect(parsePositiveIntEnv('0', 42)).toBe(42);
    expect(parsePositiveIntEnv('-5', 42)).toBe(42);
    expect(parsePositiveIntEnv('abc', 42)).toBe(42);
    expect(parsePositiveIntEnv('120', 42)).toBe(120);
  });
});
