/**
 * One email for a burst of trace requests, instead of one each, and one email for a set of requests.
 *
 * A request starts a short wait. Requests to the same owner during the wait join it. When it ends, the owner
 * gets one email with the number then waiting. After that email nothing more is sent until they look at their
 * requests, or a day passes and something new has arrived. The count at the start of their agent's next
 * session does not depend on any of this.
 *
 * A set of requests (trace-request-group.ts) is made all at once and is final, so it gets one email of its own,
 * sent straight away, and never another. Past a few set emails the owner has not read, a new set is announced
 * like requests without a set, by the burst email above.
 */
export interface TraceNoticeOptions {
  /** How many requests wait on this owner now: all of them, or, given a set's ID, that set's. */
  count: (owner: string, group?: string) => Promise<number>;
  /** Send the email. Resolves whether or not one went out. `group` is given for a set's email. */
  send: (owner: string, waiting: number, group?: string) => Promise<void>;
  delayMs?: number;
  quietMs?: number;
  /** How many set emails an owner may have unread, within the quiet time, before new sets stop getting their own. */
  maxUnreadSets?: number;
  now?: () => number;
}

export function traceNoticeBatcher({ count, send, delayMs = 10 * 60_000, quietMs = 24 * 3_600_000, maxUnreadSets = 3, now = Date.now }: TraceNoticeOptions) {
  const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; owner: string; group?: string }>();
  const sentAt = new Map<string, number>();
  /** Per set: when its email went, and whether the owner has looked since. */
  const sets = new Map<string, { owner: string; sentAt?: number; looked: boolean }>();
  /** Set emails being counted and sent right now, by key, with their owner. */
  const firing = new Map<string, string>();
  const keyOf =(owner: string, group?: string) => group ? `${owner}\n${group}` : owner;

  async function fire(owner: string, group?: string) {
    const key = keyOf(owner, group);
    timers.delete(key);
    if (group) firing.set(key, owner);
    try {
      const waiting = await count(owner, group);
      if (waiting < 1) return; // withdrawn or already handled during the wait
      if (group) sets.set(key, { owner, sentAt: now(), looked: false });
      else sentAt.set(owner, now());
      await send(owner, waiting, group);
    } catch (err) {
      console.warn('[TraceAccess] request notice failed:', (err as Error)?.message);
    } finally {
      firing.delete(key);
    }
  }
  const schedule = (owner: string, wait: number, group?: string) => {
    const timer = setTimeout(() => { void fire(owner, group); }, wait);
    timer.unref?.();
    timers.set(keyOf(owner, group), { timer, owner, group });
  };

  return {
    /** A new request reached this owner, as part of the set `group` when given. */
    requested(owner: string, group?: string) {
      const wait = (last?: number) => last !== undefined && now() - last < quietMs ? last + quietMs - now() : delayMs;
      if (group) {
        const key = keyOf(owner, group);
        // A set is final: its first request brings its one email, and the others, which arrive with it, add nothing.
        if (timers.has(key) || firing.has(key) || sets.has(key)) return;
        // A requester can make as many sets as they like. An owner's other sets that have an unread email, or one on
        // its way, are counted; past a few, this one is announced like a request without a set.
        const others = [...sets].filter(([k, s]) => k !== key && s.owner === owner && !s.looked && s.sentAt !== undefined && now() - s.sentAt < quietMs).length
          + [...timers.values()].filter(p => p.owner === owner && p.group).length
          + [...firing].filter(([k, o]) => o === owner && !sets.has(k)).length;
        if (others < maxUnreadSets) { schedule(owner, 0, group); return; }
        // Remember it as announced, so the set's other requests do not each count again.
        sets.set(key, { owner, looked: true });
      }
      if (timers.has(owner)) return;
      schedule(owner, wait(sentAt.get(owner)));
    },
    /** The owner, or their agent, read their requests: the next new one, in a set or not, may email again. */
    looked(owner: string) {
      sentAt.delete(owner);
      for (const set of sets.values()) if (set.owner === owner) set.looked = true;
      for (const [key, pending] of timers) if (pending.owner === owner) { clearTimeout(pending.timer); timers.delete(key); }
    },
    /** Before a shutdown: send what is waiting now, so a restart does not lose it. */
    async flush() {
      const pending = [...timers.values()];
      for (const p of pending) clearTimeout(p.timer);
      await Promise.all(pending.map(p => fire(p.owner, p.group)));
    },
    waiting: () => timers.size,
  };
}
