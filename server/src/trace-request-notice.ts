/**
 * One email for a burst of trace requests, instead of one each.
 *
 * A request starts a short wait. Requests to the same owner during the wait join it. When it ends, the owner
 * gets one email with the number then waiting. After that email nothing more is sent until they look at their
 * requests, or a day passes and something new has arrived. The count at the start of their agent's next
 * session does not depend on any of this.
 */
export interface TraceNoticeOptions {
  /** How many requests wait on this owner now. */
  count: (owner: string) => Promise<number>;
  /** Send the email. Resolves whether or not one went out. */
  send: (owner: string, waiting: number) => Promise<void>;
  delayMs?: number;
  quietMs?: number;
  now?: () => number;
}

export function traceNoticeBatcher({ count, send, delayMs = 10 * 60_000, quietMs = 24 * 3_600_000, now = Date.now }: TraceNoticeOptions) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const sentAt = new Map<string, number>();

  async function fire(owner: string) {
    timers.delete(owner);
    try {
      const waiting = await count(owner);
      if (waiting < 1) return; // withdrawn or already handled during the wait
      sentAt.set(owner, now());
      await send(owner, waiting);
    } catch (err) {
      console.warn('[TraceAccess] request notice failed:', (err as Error)?.message);
    }
  }

  return {
    /** A new request reached this owner. */
    requested(owner: string) {
      if (timers.has(owner)) return;
      const last = sentAt.get(owner);
      const wait = last !== undefined && now() - last < quietMs ? last + quietMs - now() : delayMs;
      const timer = setTimeout(() => { void fire(owner); }, wait);
      timer.unref?.();
      timers.set(owner, timer);
    },
    /** The owner, or their agent, read their requests: the next new one may email again. */
    looked(owner: string) {
      sentAt.delete(owner);
      const timer = timers.get(owner);
      if (timer) { clearTimeout(timer); timers.delete(owner); }
    },
    /** Before a shutdown: send what is waiting now, so a restart does not lose it. */
    async flush() {
      const owners = [...timers.keys()];
      for (const owner of owners) clearTimeout(timers.get(owner)!);
      await Promise.all(owners.map(fire));
    },
    waiting: () => timers.size,
  };
}
