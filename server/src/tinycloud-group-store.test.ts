import { describe, it, expect, vi } from 'vitest';
import { TinyCloudNode } from '@tinycloud/node-sdk';
import { patchCombineSignals, sessionExpiryFor } from './tinycloud-group-store.js';

describe('the session the Router asks for under a grant', () => {
  it('ends at the grant’s expiry rounded down to the whole second, never after it', () => {
    const grant = new Date('2027-11-15T23:12:08.053Z');
    const session = sessionExpiryFor(grant)!;
    expect(session.toISOString()).toBe('2027-11-15T23:12:08.000Z');
    expect(session.getTime()).toBeLessThanOrEqual(grant.getTime());
    expect(session.getTime() % 1000).toBe(0);
  });

  it('leaves a grant already held to the second unchanged', () => {
    expect(sessionExpiryFor(new Date('2027-01-01T00:00:00.000Z'))!.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('accepts the expiry as text, and passes over a missing or unreadable one', () => {
    expect(sessionExpiryFor('2027-11-15T23:12:08.999Z')!.toISOString()).toBe('2027-11-15T23:12:08.000Z');
    expect(sessionExpiryFor(undefined)).toBeUndefined();
    expect(sessionExpiryFor('not a date')).toBeUndefined();
  });
});

describe('patchCombineSignals', () => {
  it('propagates child and parent aborts while attaching only one listener to the parent signal across thousands of calls', () => {
    const parent = new AbortController();
    const addSpy = vi.spyOn(parent.signal, 'addEventListener');
    const target = {
      _abortController: parent,
      combineSignals(signal?: AbortSignal) {
        return signal ?? parent.signal;
      },
    };

    expect(patchCombineSignals(target, '_abortController')).toBe(true);
    // Idempotent second call must not add another listener.
    expect(patchCombineSignals(target, '_abortController')).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);

    // Child abort propagates with exact reason.
    const child = new AbortController();
    const combinedChild = target.combineSignals(child.signal);
    expect(combinedChild.aborted).toBe(false);
    child.abort('request-timeout');
    expect(combinedChild.aborted).toBe(true);
    expect(combinedChild.reason).toBe('request-timeout');

    // Thousands of request signal combinations never add more listeners to parent.signal.
    for (let i = 0; i < 5000; i++) {
      const req = new AbortController();
      target.combineSignals(req.signal);
    }
    expect(addSpy).toHaveBeenCalledTimes(1);

    // Parent abort still propagates to a live in-flight request signal.
    const liveReq = new AbortController();
    const liveCombined = target.combineSignals(liveReq.signal);
    expect(liveCombined.aborted).toBe(false);
    parent.abort('session-retired');
    expect(liveCombined.aborted).toBe(true);
    expect(liveCombined.reason).toBe('session-retired');

    // Once parent is aborted, subsequent calls return an already-aborted signal.
    const afterReq = new AbortController();
    const afterCombined = target.combineSignals(afterReq.signal);
    expect(afterCombined.aborted).toBe(true);
    expect(afterCombined.reason).toBe('session-retired');
  });

  it('works with ServiceGraphLifetime-shaped abortController property and returns false for invalid targets', () => {
    const parent = new AbortController();
    const graph = {
      abortController: parent,
      combineSignals(signal?: AbortSignal) {
        return signal ?? parent.signal;
      },
    };
    expect(patchCombineSignals(null, 'abortController')).toBe(false);
    expect(patchCombineSignals({}, 'abortController')).toBe(false);
    expect(patchCombineSignals(graph, 'abortController')).toBe(true);

    const req = new AbortController();
    const sig = graph.combineSignals(req.signal);
    parent.abort('graph-retired');
    expect(sig.aborted).toBe(true);
    expect(sig.reason).toBe('graph-retired');
  });

  it('patches a real TinyCloudNode _serviceGraph so repeated combineSignals calls attach only one listener', () => {
    const node = new TinyCloudNode({
      privateKey: '0x' + '11'.repeat(32),
      host: 'https://tee.node.tinycloud.xyz',
      autoCreateSpace: false,
      enablePublicSpace: false,
    });
    const graph = (node as unknown as Record<string, any>)._serviceGraph;
    expect(graph).toBeTruthy();
    const addSpy = vi.spyOn(graph.abortController.signal, 'addEventListener');
    expect(patchCombineSignals(graph, 'abortController')).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 1000; i++) {
      graph.combineSignals(new AbortController().signal);
    }
    expect(addSpy).toHaveBeenCalledTimes(1);
  });
});
