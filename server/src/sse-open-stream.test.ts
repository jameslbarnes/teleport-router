import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepEventStreamOpen } from './sse-open-stream.js';

function fakeResponse(overrides: Partial<{ headersSent: boolean; writableEnded: boolean; statusCode: number }> = {}) {
  let onClose: (() => void) | undefined;
  const res = {
    headersSent: true,
    writableEnded: false,
    statusCode: 200,
    ...overrides,
    writes: [] as string[],
    write(chunk: string) { this.writes.push(chunk); return true; },
    once(_event: 'close', listener: () => void) { onClose = listener; return this; },
    close() { onClose?.(); },
  };
  return res;
}

describe('keepEventStreamOpen', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends a comment at once and keepalives after, until the client goes', () => {
    vi.useFakeTimers();
    const res = fakeResponse();
    expect(keepEventStreamOpen(res, 1000)).toBe(true);
    expect(res.writes).toEqual([': stream open\n\n']);
    vi.advanceTimersByTime(2500);
    expect(res.writes).toEqual([': stream open\n\n', ': keepalive\n\n', ': keepalive\n\n']);
    res.close();
    vi.advanceTimersByTime(5000);
    expect(res.writes).toHaveLength(3);
  });

  it('stops when the response has ended', () => {
    vi.useFakeTimers();
    const res = fakeResponse();
    keepEventStreamOpen(res, 1000);
    res.writableEnded = true;
    vi.advanceTimersByTime(3000);
    expect(res.writes).toEqual([': stream open\n\n']);
  });

  it('leaves refusals and finished responses alone', () => {
    for (const res of [
      fakeResponse({ statusCode: 405 }),
      fakeResponse({ statusCode: 409 }),
      fakeResponse({ writableEnded: true }),
      fakeResponse({ headersSent: false }),
    ]) {
      expect(keepEventStreamOpen(res, 1000)).toBe(false);
      expect(res.writes).toEqual([]);
    }
  });

  it('stops cleanly if the response is destroyed or write throws', () => {
    vi.useFakeTimers();
    let calls = 0;
    const res = {
      headersSent: true,
      writableEnded: false,
      destroyed: false,
      statusCode: 200,
      write() {
        calls += 1;
        if (calls >= 2) throw new Error('socket closed');
        return true;
      },
      once() { return this; },
    };
    expect(keepEventStreamOpen(res, 1000)).toBe(true);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(3500);
    // Second write throws and clears the interval; no further writes occur
    expect(calls).toBe(2);
  });
});
