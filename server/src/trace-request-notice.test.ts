import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceNoticeBatcher } from './trace-request-notice.js';

describe('one email for a burst of trace requests', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const setup = (waiting: { n: number }) => {
    const sent: Array<[string, number]> = [];
    const batcher = traceNoticeBatcher({ count: async () => waiting.n, send: async (o, n) => { sent.push([o, n]); }, delayMs: 600_000, quietMs: 86_400_000 });
    return { sent, batcher };
  };

  it('sends one email with the number waiting when 27 requests arrive together', async () => {
    const waiting = { n: 0 }; const { sent, batcher } = setup(waiting);
    for (let i = 0; i < 27; i++) { waiting.n++; batcher.requested('@owner'); }
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toEqual([['@owner', 27]]);
  });

  it('sends nothing when every request was withdrawn during the wait', async () => {
    const waiting = { n: 1 }; const { sent, batcher } = setup(waiting);
    batcher.requested('@owner'); waiting.n = 0;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toEqual([]);
  });

  it('stays quiet after an email until the owner looks, then emails again', async () => {
    const waiting = { n: 1 }; const { sent, batcher } = setup(waiting);
    batcher.requested('@owner'); await vi.advanceTimersByTimeAsync(600_000);
    waiting.n = 2; batcher.requested('@owner'); await vi.advanceTimersByTimeAsync(3_600_000);
    expect(sent).toHaveLength(1);
    batcher.looked('@owner');
    waiting.n = 3; batcher.requested('@owner'); await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toEqual([['@owner', 1], ['@owner', 3]]);
  });

  it('reminds once, a day after the last email, when something new arrived and nobody looked', async () => {
    const waiting = { n: 1 }; const { sent, batcher } = setup(waiting);
    batcher.requested('@owner'); await vi.advanceTimersByTimeAsync(600_000);
    waiting.n = 5; batcher.requested('@owner'); batcher.requested('@owner');
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(sent).toEqual([['@owner', 1], ['@owner', 5]]);
  });

  it('keeps owners apart and sends what is waiting on a shutdown', async () => {
    const waiting = { n: 2 }; const { sent, batcher } = setup(waiting);
    batcher.requested('@a'); batcher.requested('@b');
    await batcher.flush();
    expect(sent.sort()).toEqual([['@a', 2], ['@b', 2]]);
    expect(batcher.waiting()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(2);
  });
});
