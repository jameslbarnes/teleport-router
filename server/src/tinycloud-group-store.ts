/**
 * TinyCloud-backed group stores. The Router signs in to TinyCloud with its own
 * key and acts on each group only through the grant (delegation) that group's
 * owner gave it: scoped to `groups/<id>/` in the owner's space, revocable by the
 * owner at any time. Loaded lazily, only when TINYCLOUD_GROUPS=tinycloud.
 */
import { TinyCloudNode, deserializeDelegation } from '@tinycloud/node-sdk';
import { GroupStoreRevokedError, groupStoreFromAccess, isRevokedGrant, type DelegatedKv, type GroupStore, type GroupStoreResolver } from './group-store.js';

export interface TinyCloudRouterConfig {
  privateKey: string; // the Router's own TinyCloud key (0x-prefixed hex)
  host: string;
}

/** What a serialized grant says, checked before a group is created with it. */
export interface GrantSummary {
  delegateDID: string;
  spaceId: string;
  path: string;
  actions: string[];
  expiry?: Date;
  delegatorDID?: string;
  host?: string;
}

export function inspectGrant(wire: string): GrantSummary {
  const d = deserializeDelegation(wire) as unknown as GrantSummary & { expiry?: Date | string };
  return {
    delegateDID: d.delegateDID,
    spaceId: d.spaceId,
    path: d.path,
    actions: d.actions ?? [],
    expiry: d.expiry ? new Date(d.expiry) : undefined,
    delegatorDID: d.delegatorDID,
    host: d.host,
  };
}

/**
 * When the Router's session under a grant should end: at the grant's own expiry, rounded down to
 * the whole second. The library otherwise asks for exactly the grant's expiry, milliseconds
 * included, while the grant itself is held to the second, so the storage node refuses it as
 * "child delegation expiry exceeds parent expiry".
 */
export function sessionExpiryFor(grantExpiry: Date | string | undefined): Date | undefined {
  if (grantExpiry === undefined) return undefined;
  const ms = new Date(grantExpiry).getTime();
  if (!Number.isFinite(ms)) return undefined;
  return new Date(Math.floor(ms / 1000) * 1000);
}

/**
 * Replace `@tinycloud/node-sdk`'s `combineSignals` on long-lived
 * `ServiceGraphLifetime` and `ServiceContext` objects.
 *
 * In `@tinycloud/node-sdk@3.9.1` / `@tinycloud/sdk-services@3.8.2`, both
 * implementations attach a `{ once: true }` abort listener to the session's
 * long-lived `AbortController.signal` on every `fetch()` call and never remove
 * it when the request finishes normally. On a long-running server polling
 * TinyCloud every 30 s, hundreds of thousands of `AbortController` + closure
 * chains accumulate permanently in V8 heap until GC stalls and OOM occur.
 *
 * This replacement registers a single listener on the parent signal and tracks
 * live per-request controllers via `WeakRef` + `FinalizationRegistry`, keeping
 * each controller alive only while its returned `combined.signal` is reachable.
 */
const combinedControllers = new WeakMap<AbortSignal, AbortController>();

export function patchCombineSignals(
  target: unknown,
  controllerProp: 'abortController' | '_abortController',
): boolean {
  if (!target || typeof target !== 'object') return false;
  const obj = target as Record<string, unknown>;
  const parent = obj[controllerProp] as AbortController | undefined;
  if (!parent?.signal || typeof obj.combineSignals !== 'function') return false;
  if (obj.__combineSignalsPatched) return true;

  const parentSignal = parent.signal;
  const active = new Set<WeakRef<AbortController>>();
  const registry = new FinalizationRegistry<WeakRef<AbortController>>((ref) => {
    active.delete(ref);
  });

  parentSignal.addEventListener(
    'abort',
    () => {
      for (const ref of active) {
        ref.deref()?.abort(parentSignal.reason);
      }
      active.clear();
    },
    { once: true },
  );

  obj.combineSignals = (signal?: AbortSignal): AbortSignal => {
    if (!signal) return parentSignal;
    if (signal.aborted) return signal;
    if (parentSignal.aborted) return parentSignal;
    const combined = new AbortController();
    combinedControllers.set(combined.signal, combined);
    const ref = new WeakRef(combined);
    active.add(ref);
    registry.register(combined.signal, ref);
    signal.addEventListener(
      'abort',
      () => {
        active.delete(ref);
        ref.deref()?.abort(signal.reason);
      },
      { once: true },
    );
    return combined.signal;
  };
  obj.__combineSignalsPatched = true;
  return true;
}

export function tinyCloudGroups(config: TinyCloudRouterConfig) {
  let signingIn: Promise<TinyCloudNode> | null = null;
  const signedIn = () => (signingIn ??= (async () => {
    const node = new TinyCloudNode({ privateKey: config.privateKey, host: config.host, autoCreateSpace: false, enablePublicSpace: false });
    await node.signIn();
    patchCombineSignals((node as unknown as Record<string, unknown>)._serviceGraph, 'abortController');
    return node;
  })().catch(err => { signingIn = null; throw err; }));

  const storeByGrant = new Map<string, GroupStore>();
  const pendingByGrant = new Map<string, Promise<GroupStore>>();

  const accessFor = async (wire: string): Promise<GroupStore> => {
    const cached = storeByGrant.get(wire);
    if (cached) return cached;
    const inflight = pendingByGrant.get(wire);
    if (inflight) return inflight;
    const task = (async () => {
      const node = await signedIn();
      let access: unknown;
      const delegation = deserializeDelegation(wire);
      try {
        if (delegation.host && new URL(delegation.host).origin !== new URL(config.host).origin)
          throw new Error('The TinyCloud grant uses a different host.');
        const expiry = sessionExpiryFor(delegation.expiry);
        access = await node.useDelegation({...delegation, ...(expiry ? { expiry } : {}), host: config.host});
      } catch (err) {
        if (isRevokedGrant((err as Error)?.message)) throw new GroupStoreRevokedError();
        throw err;
      }
      patchCombineSignals((access as Record<string, unknown>)?._serviceContext, '_abortController');
      const store = groupStoreFromAccess(access as DelegatedKv, delegation.path);
      storeByGrant.set(wire, store);
      return store;
    })();
    pendingByGrant.set(wire, task);
    try { return await task; } finally { if (pendingByGrant.get(wire) === task) pendingByGrant.delete(wire); }
  };

  return {
    resolver: (async (channel) => {
      if (!channel.store.delegation) throw new Error(`Group #${channel.id} has no TinyCloud grant.`);
      return accessFor(channel.store.delegation);
    }) as GroupStoreResolver,
    accessFor,
    routerDid: async () => (await signedIn()).did as string,
    host: config.host,
    inspectGrant,
  };
}
