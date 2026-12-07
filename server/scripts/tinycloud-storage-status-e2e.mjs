// Live check: can the Router read how full a person's TinyCloud storage is?
//
// Creates a throwaway owner and a throwaway Router identity on TinyCloud (random
// keys, test data only) and checks, step by step:
//   1. whether the owner's own session can read its storage status
//      (`storage.status()`, which needs `tinycloud.space/info` on the space);
//   2. whether the owner can add that read to its own session at run time;
//   3. whether a grant from the owner can give the Router that read alongside
//      its folder access, and the Router can then read the owner's status.
// Each step prints what TinyCloud answered; nothing here changes a real account.
//
// Usage (from server/): node scripts/tinycloud-storage-status-e2e.mjs
import { TinyCloudNode } from '@tinycloud/node-sdk';
import { randomBytes } from 'node:crypto';

const HOST = process.env.TINYCLOUD_HOST || 'https://tee.node.tinycloud.xyz';
const hexKey = () => '0x' + randomBytes(32).toString('hex');
const summary = r => r?.ok
  ? { ok: true, data: r.data }
  : { ok: false, code: r?.error?.code, message: String(r?.error?.message ?? r).slice(0, 300) };
const step = async (label, fn) => {
  try {
    const result = await fn();
    console.log(label, JSON.stringify(result && typeof result === 'object' && 'ok' in result ? summary(result) : result ?? 'done'));
    return result;
  } catch (err) {
    console.log(label, 'threw', String(err?.message ?? err).slice(0, 300));
    return undefined;
  }
};

const owner = new TinyCloudNode({ privateKey: hexKey(), host: HOST, prefix: 'router', autoCreateSpace: true });
await owner.signIn();
const space = owner.spaceId;
console.log('owner space', space);

await step('1. owner status, default session:', () => owner.storage.status());

await step('2a. owner adds space/info at run time:', async () => {
  const grants = await owner.grantRuntimePermissions([{ service: 'tinycloud.space', space, path: '', actions: ['tinycloud.space/info'] }]);
  return { grants: grants.length };
});
await step('2b. owner status after that:', () => owner.storage.status());

const spaceInfo = { service: 'tinycloud.space', space, path: '', actions: ['tinycloud.space/info'] };
const folder = { service: 'tinycloud.kv', space, path: 'router/', actions: ['tinycloud.kv/get', 'tinycloud.kv/put', 'tinycloud.kv/list', 'tinycloud.kv/del'] };
const shape = d => ({ path: d?.path, actions: d?.actions, resources: d?.resources?.map(r => ({ service: r.service, path: r.path, actions: r.actions })) });
const routerNode = async () => {
  const node = new TinyCloudNode({ privateKey: hexKey(), host: HOST, autoCreateSpace: false, enablePublicSpace: false });
  await node.signIn();
  return node;
};

// 3. A grant for the usage read alone, beside the folder grant the Router already holds. The Router's
// folder grants name its account (did:pkh); a run-time grant must name its current session key instead.
for (const [label, audience] of [['account', n => n.did], ['session key', n => n.sessionDid]]) {
  const router = await routerNode();
  let infoGrant;
  await step(`3a. owner grants the usage read alone, to the Router's ${label}:`, async () => {
    const result = await owner.delegateTo(audience(router), [spaceInfo], { forceWalletSign: true, expiry: '1h' });
    infoGrant = result?.delegation ?? result;
    return shape(infoGrant);
  });
  if (infoGrant) {
    await step('3b. Router installs it:', () => router.useRuntimeDelegation(infoGrant));
    await step('3c. Router reads the owner status:', () => router.storage.status({ space }));
  }
  router.cleanup?.();
}

// 4. The usage read and the folder access in one grant.
const router2 = await routerNode();
let both;
await step('4a. owner grants folder access and the usage read together:', async () => {
  const result = await owner.delegateTo(router2.did, [folder, spaceInfo], { forceWalletSign: true, expiry: '1h' });
  both = result?.delegation ?? result;
  return shape(both);
});
if (both) {
  await step('4b. Router installs it:', () => router2.useRuntimeDelegation(both));
  await step('4c. Router reads the owner status:', () => router2.storage.status({ space }));
  await step('4d. Router writes to the folder through the same grant:', async () => {
    const access = await router2.useDelegation(both);
    return access.kv.put('storage-check', 'test');
  });
}
router2.cleanup?.();
owner.cleanup?.();
router.cleanup?.();
process.exit(0);
