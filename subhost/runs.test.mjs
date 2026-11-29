// Trace app runs in the sub-container host (docs/attested-trace-apps.md).
// node --test subhost/runs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUN_DOMAIN, bindingPreimage, canonicalJson, codeHash, main, reportDataFor, runBindingPreimage, runnerConfig, runnersCodeHash,
  runsRequestCheck, sandboxConfig, sha256Hex, validateSpec,
} from './host.mjs';
import { eventDigest, parseQuote, replayRtmr, verifyAcceptedRunBundle, verifyRunBundle } from './verify.mjs';
import { nextRunners, runnerSpec, sandboxSpec, subhostBlock, withBlock } from './embed.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const image = `docker.io/x/router@sha256:${'a'.repeat(64)}`;
const RUNNER = validateSpec({ name: 'trace-runner', image, cmd: ['node', '-e', 'runner'], workdir: '/app/server', env: { NODE_ENV: 'production' }, user: 'node' });
const SANDBOX = validateSpec({ name: 'trace-sandbox', image, cmd: ['node', '-e', 'sandbox'], workdir: '/app/server', env: {}, user: 'node' });
const PINNED = { runner: RUNNER, sandbox: SANDBOX };
const KEY = `0x04${'ab'.repeat(64)}`;
const APP = 'db82f581256a3c9244c4d7129a67336990d08cdf';
const RUN = 'cd'.repeat(32);

test('a run binding names its own domain, the runners, the run, the key and the nonce', () => {
  const nonce = randomBytes(32).toString('hex');
  const text = runBindingPreimage({ appId: APP, name: 'trace-runner', codeHash: runnersCodeHash(RUNNER, SANDBOX), runHash: RUN, publicKey: KEY, nonce });
  assert.deepEqual(Object.keys(JSON.parse(text)), ['app_id', 'code_hash', 'domain', 'name', 'nonce', 'public_key', 'run_hash']);
  assert.equal(JSON.parse(text).domain, RUN_DOMAIN);
  assert.notEqual(text, bindingPreimage({ appId: APP, name: 'trace-runner', codeHash: runnersCodeHash(RUNNER, SANDBOX), publicKey: KEY, nonce }));
  for (const bad of [{ runHash: 'x' }, { publicKey: '0x02' + 'ab'.repeat(32) }, { nonce: 'XYZ' }, { appId: 'nope' }])
    assert.throws(() => runBindingPreimage({ appId: APP, name: 'trace-runner', codeHash: RUN, runHash: RUN, publicKey: KEY, nonce, ...bad }));
});

test('the runners\' code hash covers both the runner and the sandbox', () => {
  const h = runnersCodeHash(RUNNER, SANDBOX);
  assert.notEqual(runnersCodeHash({ ...RUNNER, cmd: ['node', '-e', 'other'] }, SANDBOX), h);
  assert.notEqual(runnersCodeHash(RUNNER, { ...SANDBOX, env: { X: '1' } }), h);
  assert.equal(h, sha256Hex(canonicalJson({ runner: codeHash(RUNNER), sandbox: codeHash(SANDBOX) })));
});

test('a sandbox gets no network, no privileges, no kept logs and only its own directory', () => {
  const c = sandboxConfig(SANDBOX, { hash: 'h', runtime: 'runc', dirOnHost: '/var/run/subhost/sandboxes/abc' });
  assert.equal(c.NetworkDisabled, true);
  assert.equal(c.HostConfig.NetworkMode, 'none');
  assert.deepEqual(c.HostConfig.Binds, ['/var/run/subhost/sandboxes/abc:/run/sandbox']);
  assert.equal(c.HostConfig.Privileged, false);
  assert.deepEqual(c.HostConfig.CapDrop, ['ALL']);
  assert.equal(c.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(c.HostConfig.LogConfig, { Type: 'none' });
  assert.equal(c.User, 'node');
  assert.equal(sandboxConfig(SANDBOX, { hash: 'h', runtime: 'runsc', dirOnHost: '/d' }).HostConfig.Runtime, 'runsc');
  const r = runnerConfig(RUNNER, { hash: 'h', runtime: 'runc', dirOnHost: '/var/run/subhost/runner', sandboxesOnHost: '/var/run/subhost/sandboxes' });
  assert.deepEqual(r.HostConfig.Binds, ['/var/run/subhost/runner:/run/subhost', '/var/run/subhost/sandboxes:/run/sandboxes']);
  assert.deepEqual(r.HostConfig.LogConfig, { Type: 'none' });
  assert.ok(!JSON.stringify(r).includes('dstack'), 'the runner never sees dstack');
});

test('Router\'s runs socket takes only well-formed prepare and run requests', () => {
  const nonce = '00'.repeat(32);
  assert.equal(runsRequestCheck('/prepare', { nonce, description: { run_id: 'r1' }, code: 'x' }), null);
  assert.equal(runsRequestCheck('/run', { run_id: 'r1', delegation: 'd', wrap: {}, host: 'h' }), null);
  for (const [path, body] of [['/prepare', { nonce: 'x', description: { run_id: 'r1' }, code: 'x' }], ['/prepare', { nonce, description: [], code: 'x' }],
    ['/prepare', { nonce, description: { run_id: 'a b' }, code: 'x' }], ['/prepare', { nonce, description: { run_id: 'r1' }, code: '' }],
    ['/run', { run_id: '', delegation: 'd', wrap: {}, host: 'h' }], ['/run', { run_id: 'r1', delegation: 'd'.repeat(90001), wrap: {}, host: 'h' }],
    ['/run', { run_id: 'r1', delegation: 'd', host: 'h' }], ['/GetKey', { path: 'x' }], ['/prepare', null]])
    assert.notEqual(runsRequestCheck(path, body), null, `${path} ${JSON.stringify(body)?.slice(0, 60)}`);
});

test('Router may send a model declaration with a prepare and the requester\'s model key with a run', () => {
  const nonce = randomBytes(32).toString('hex');
  const prepare = { nonce, description: { run_id: 'r1' }, code: 'x' };
  const run = { run_id: 'r1', delegation: 'd', wrap: {}, host: 'h' };
  const model = { provider: 'redpill', model: 'z-ai/glm-5.3', calls: 2, prompt_bytes: 2000, reply_tokens: 100 };
  for (const body of [{ ...prepare, model }, { ...prepare, model: null }, { ...prepare, model: {} }]) assert.equal(runsRequestCheck('/prepare', body), null);
  for (const body of [{ ...run, model_key: 'sk-0123456789' }, { ...run, model_key: 'x'.repeat(400) }]) assert.equal(runsRequestCheck('/run', body), null);
  for (const m of ['redpill', [model], 1, { ...model, model: 'x'.repeat(1100) }]) assert.equal(runsRequestCheck('/prepare', { ...prepare, model: m }), 'invalid model declaration');
  for (const k of [null, 12, ['k'], 'x'.repeat(401)]) assert.equal(runsRequestCheck('/run', { ...run, model_key: k }), 'invalid model key');
  // The reply names the field, never the key.
  assert.ok(!String(runsRequestCheck('/run', { ...run, model_key: 'sk-' + 'z'.repeat(500) })).includes('zzz'));
});

// A synthetic run bundle that verifyRunBundle should accept, then variations it must refuse.
// The bundle of an enclave deployed from `template`, whose host says it runs `runner` and `sandbox`.
const PLAIN_TEMPLATE = 'services:\n  router:\n    image: r:${GIT_SHA}@${IMAGE_DIGEST}\n';
function syntheticRunBundle({ nonce, runHash = RUN, publicKey = KEY, runner: RUNNER = PINNED.runner, sandbox: SANDBOX = PINNED.sandbox, template = PLAIN_TEMPLATE }) {
  const deployed = template.replace(/\$\{GIT_SHA\}/g, 'abcdef0').replace(/\$\{[A-Z_]*IMAGE_DIGEST\}/g, `sha256:${'2'.repeat(64)}`);
  const manifest = { runner: 'docker-compose' };
  const appCompose = canonicalJson({ ...manifest, docker_compose_file: deployed, pre_launch_script: 'echo hi' });
  const composeHash = sha256Hex(appCompose);
  const ev = (event, payload) => { const e = { imr: 3, event_type: 134217729, event, event_payload: payload }; return { ...e, digest: eventDigest(e) }; };
  const events = [ev('app-id', APP), ev('compose-hash', composeHash), ev('os-image-hash', 'ee'.repeat(32))];
  const hash = runnersCodeHash(RUNNER, SANDBOX);
  const preimage = runBindingPreimage({ appId: APP, name: RUNNER.name, codeHash: hash, runHash, publicKey, nonce });
  const quote = Buffer.alloc(632);
  quote.writeUInt16LE(4, 0); quote.writeUInt32LE(0x81, 4);
  Buffer.from(`01${composeHash}${'0'.repeat(30)}`, 'hex').copy(quote, 232);
  Buffer.from(replayRtmr(events, 3), 'hex').copy(quote, 520);
  Buffer.from(reportDataFor(preimage), 'hex').copy(quote, 568);
  const approved = { app_ids: [APP], manifests: [manifest], pre_launch_script_sha256: [sha256Hex('echo hi')], os: [{ os_image_hash: 'ee'.repeat(32), mrtd: '00'.repeat(48), rtmr0: '00'.repeat(48), rtmr1: '00'.repeat(48), rtmr2: '00'.repeat(48) }] };
  return {
    bundle: { version: 1, simulated: false, preimage, report_data: reportDataFor(preimage), quote: quote.toString('hex'), event_log: events, app_compose: appCompose,
      runner_spec: RUNNER, sandbox_spec: SANDBOX, code_hash: hash, runtime: 'runc' },
    expected: { nonce, runHash: RUN, publicKey: KEY, runnerSpec: RUNNER, sandboxSpec: SANDBOX, template, approved },
  };
}

test('verifyRunBundle accepts a consistent run bundle and refuses each kind of mismatch', () => {
  const nonce = randomBytes(32).toString('hex');
  const { bundle, expected } = syntheticRunBundle({ nonce });
  const facts = verifyRunBundle(bundle, expected);
  assert.equal(facts.codeHash, runnersCodeHash(RUNNER, SANDBOX));
  assert.equal(facts.reportData, parseQuote(bundle.quote).reportData);
  assert.deepEqual(facts.runner, { appId: APP, name: 'trace-runner', codeHash: facts.codeHash });
  const refuse = (mutate, why) => { const b = structuredClone(bundle); const e = structuredClone(expected); mutate(b, e); assert.throws(() => verifyRunBundle(b, e), undefined, why); };
  refuse((b, e) => { e.nonce = randomBytes(32).toString('hex'); }, 'stale nonce');
  refuse((b, e) => { e.runHash = 'ef'.repeat(32); }, 'another run');
  refuse((b, e) => { e.publicKey = `0x04${'cd'.repeat(64)}`; }, 'another key');
  refuse(b => { b.runner_spec = { ...RUNNER, cmd: ['node', '-e', 'evil'] }; }, 'runner differs');
  refuse(b => { b.sandbox_spec = { ...SANDBOX, cmd: ['node', '-e', 'evil'] }; }, 'sandbox differs');
  refuse((b, e) => { e.sandboxSpec = { ...SANDBOX, env: { NETWORK: 'on' } }; }, 'checkout approves another sandbox');
  refuse(b => { const q = Buffer.from(b.quote, 'hex'); q[600] ^= 1; b.quote = q.toString('hex'); }, 'report data altered');
  refuse((b, e) => { e.approved.app_ids = ['0'.repeat(40)]; }, 'another CVM');
  // A probe binding for the same key and nonce never passes as a run binding.
  refuse(b => { b.preimage = bindingPreimage({ appId: APP, name: RUNNER.name, codeHash: b.code_hash, publicKey: KEY, nonce }); }, 'probe binding');
});

test('the runner and sandbox are in the compose file only while their image is pinned', () => {
  assert.match(runnerSpec(ROOT).image, /@sha256:[0-9a-f]{64}$/, 'this checkout pins the runner image');
  assert.equal(runnerSpec(ROOT).image, sandboxSpec(ROOT).image);
  assert.ok(subhostBlock(ROOT).includes('SUBHOST_RUNNER_SPEC') && subhostBlock(ROOT).includes('SUBHOST_SANDBOX_SPEC'));
  const root = mkdtempSync(join(tmpdir(), 'subhost-embed-'));
  try {
    mkdirSync(join(root, 'subhost'));
    for (const f of ['host.mjs', 'probe.mjs', 'probe.base.json', 'runner.mjs', 'sandbox.mjs', 'runner.base.json', 'sandbox.base.json']) cpSync(join(ROOT, 'subhost', f), join(root, 'subhost', f));
    for (const name of ['runner', 'sandbox']) writeFileSync(join(root, 'subhost', `${name}.base.json`), JSON.stringify({ name: `trace-${name}`, image: 'PENDING', workdir: '/app/server', env: {}, user: 'node' }));
    assert.equal(runnerSpec(root), null);
    assert.ok(!subhostBlock(root).includes('SUBHOST_RUNNER_SPEC'));
    for (const name of ['runner', 'sandbox']) writeFileSync(join(root, 'subhost', `${name}.base.json`), JSON.stringify({ name: `trace-${name}`, image, workdir: '/app/server', env: {}, user: 'node' }));
    const block = subhostBlock(root);
    const env = name => JSON.parse(Buffer.from(block.match(new RegExp(`- ${name}=([A-Za-z0-9+/=]+)`))[1], 'base64').toString('utf8'));
    assert.equal(env('SUBHOST_RUNNER_SPEC').cmd[3].includes('runnerService'), true);
    assert.equal(env('SUBHOST_SANDBOX_SPEC').cmd[3].includes('sandboxJobHandler'), true);
    assert.deepEqual(env('SUBHOST_RUNNER_SPEC'), runnerSpec(root));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The host with runs enabled, against stand-ins for dstack, Docker and the runner. Unix sockets: Linux and macOS (CI runs this).
test('host: Router prepares and runs through the runner; each run gets its own sandbox', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'subhost-runs-'));
  const servers = [];
  const listen = (path, handler) => new Promise(resolve => { const s = http.createServer(handler); servers.push(s); s.listen(path, resolve); });
  const body = req => new Promise(resolve => { let t = ''; req.on('data', c => { t += c; }); req.on('end', () => resolve(t)); });
  const json = (res, status, v) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
  await listen(join(dir, 'dstack.sock'), async (req, res) => {
    const payload = JSON.parse((await body(req)) || '{}');
    if (req.url === '/Info') return json(res, 200, { app_id: APP, tcb_info: JSON.stringify({ app_compose: '{"runner":"docker-compose"}' }) });
    if (req.url === '/GetQuote') { const q = Buffer.alloc(632); q.writeUInt16LE(4, 0); q.writeUInt32LE(0x81, 4); Buffer.from(payload.report_data, 'hex').copy(q, 568); return json(res, 200, { quote: q.toString('hex'), event_log: '[]' }); }
    json(res, 404, {});
  });
  const created = [];
  const removed = [];
  await listen(join(dir, 'docker.sock'), async (req, res) => {
    const text = await body(req);
    if (req.method === 'GET' && req.url.startsWith('/images/')) return json(res, 200, {});
    if (req.method === 'DELETE') { removed.push(req.url); res.writeHead(204); return res.end(); }
    if (req.url === '/info') return json(res, 200, { Runtimes: { runc: {} } });
    if (req.url.startsWith('/containers/create')) { const name = new URL(req.url, 'http://x').searchParams.get('name'); created.push({ name, config: JSON.parse(text) }); return json(res, 201, { Id: name }); }
    if (/^\/containers\/[^/]+\/start$/.test(req.url)) { res.writeHead(204); return res.end(); }
    if (/^\/containers\/[^/]+\/json$/.test(req.url)) return json(res, 200, { State: { Running: true } });
    json(res, 404, {});
  });
  const b64 = spec => Buffer.from(JSON.stringify(spec)).toString('base64');
  const host = await main({
    SUBHOST_DSTACK_SOCKET: join(dir, 'dstack.sock'), SUBHOST_DOCKER_SOCKET: join(dir, 'docker.sock'), SUBHOST_BASE: join(dir, 'base'), SUBHOST_PORT: '0',
    SUBHOST_PROBE_SPEC: b64({ name: 'tinycloud-probe', image, cmd: ['node', '-e', '1'], workdir: '/app', env: {}, user: 'node' }),
    SUBHOST_RUNNER_SPEC: b64(RUNNER), SUBHOST_SANDBOX_SPEC: b64(SANDBOX),
  });
  const unix = (path, method, url, payload) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path, method, path: url, headers: { 'Content-Type': 'application/json' } }, res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, body: t })); });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  try {
    for (let i = 0; i < 200 && !(host.runs.state.status === 'running' && host.state.status === 'running'); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(host.runs.state.status, 'running');
    const runner = created.find(c => c.name === 'subhost-runner').config;
    assert.deepEqual(runner.HostConfig.Binds, [`${join(dir, 'base')}/runner:/run/subhost`, `${join(dir, 'base')}/sandboxes:/run/sandboxes`]);
    // The runner's side, standing in for runner.mjs.
    const description = { run_id: 'run-1', v: 1, anything: 'the runner checks it' };
    await listen(join(dir, 'base', 'runner', 'runner.sock'), async (req, res) => {
      const p = JSON.parse(await body(req));
      if (req.url === '/prepare') return json(res, 200, { run_id: p.description.run_id, run_hash: sha256Hex(canonicalJson(p.description)), public_key: KEY });
      json(res, 200, { run_id: p.run_id, sealed: { meta: {}, data: 'sealed' } });
    });
    const runs = join(dir, 'base', 'router', 'runs.sock');
    const nonce = randomBytes(32).toString('hex');
    const prepared = await unix(runs, 'POST', '/prepare', { description, code: 'function analyze() { return "" }', nonce });
    assert.equal(prepared.status, 200, prepared.body);
    const p = JSON.parse(prepared.body);
    const expected = runBindingPreimage({ appId: APP, name: 'trace-runner', codeHash: runnersCodeHash(RUNNER, SANDBOX), runHash: sha256Hex(canonicalJson(description)), publicKey: KEY, nonce });
    assert.equal(p.bundle.preimage, expected);
    assert.equal(parseQuote(p.bundle.quote).reportData, reportDataFor(expected));
    assert.deepEqual(p.runner, { appId: APP, name: 'trace-runner', codeHash: runnersCodeHash(RUNNER, SANDBOX) });
    assert.equal((await unix(runs, 'POST', '/prepare', { description, code: 'x', nonce: 'bad' })).status, 400);
    assert.equal((await unix(runs, 'POST', '/GetKey', { path: 'teleport-router/tinycloud/v1' })).status, 404);
    const ran = await unix(runs, 'POST', '/run', { run_id: 'run-1', delegation: 'd', wrap: {}, host: 'h' });
    assert.deepEqual(JSON.parse(ran.body), { run_id: 'run-1', sealed: { meta: {}, data: 'sealed' } });
    // The runner asks for a sandbox; it gets no network and only its own directory, and is removed after.
    const hostSock = join(dir, 'base', 'runner', 'host.sock');
    const id = randomBytes(16).toString('hex');
    assert.equal((await unix(hostSock, 'POST', `/sandbox/${id}`)).status, 200);
    const sandbox = created.find(c => c.name === `subhost-sandbox-${id}`).config;
    assert.equal(sandbox.HostConfig.NetworkMode, 'none');
    assert.deepEqual(sandbox.HostConfig.Binds, [`${join(dir, 'base')}/sandboxes/${id}:/run/sandbox`]);
    assert.equal((await unix(hostSock, 'POST', `/sandbox/${id}`)).status, 503, 'one container per sandbox id');
    assert.equal((await unix(hostSock, 'POST', '/sandbox/../../etc')).status, 404);
    assert.equal((await unix(hostSock, 'DELETE', `/sandbox/${id}`)).status, 200);
    assert.ok(removed.some(u => u.includes(`subhost-sandbox-${id}`)));
    const status = await (await fetch(`http://127.0.0.1:${host.port}/`)).json();
    assert.equal(status.runs.code_hash, runnersCodeHash(RUNNER, SANDBOX));
  } finally {
    await host.close();
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

// Owners' tools accept the pinned runner and sandbox, or the one pair the enclave is about to move to.
const image2 = `docker.io/x/router@sha256:${'b'.repeat(64)}`;
const NEXT_RUNNER = validateSpec({ ...RUNNER, image: image2 });
const NEXT_SANDBOX = validateSpec({ ...SANDBOX, image: image2 });
const specLine = (name, spec) => `      - ${name}=${Buffer.from(canonicalJson(spec), 'utf8').toString('base64')}\n`;
const templateFor = (runner, sandbox) => `${PLAIN_TEMPLATE}  subhost:\n    environment:\n${specLine('SUBHOST_RUNNER_SPEC', runner)}${specLine('SUBHOST_SANDBOX_SPEC', sandbox)}`;
const pair = (runner, sandbox) => ({ runnerSpec: runner, sandboxSpec: sandbox, template: templateFor(runner, sandbox) });
const CURRENT = pair(RUNNER, SANDBOX), NEXT = pair(NEXT_RUNNER, NEXT_SANDBOX);
// A bundle from an enclave whose host says it runs (runner, sandbox) and whose compose file names (composeRunner, composeSandbox).
function run(runner, sandbox, composeRunner = runner, composeSandbox = sandbox) {
  const nonce = randomBytes(32).toString('hex');
  const { bundle, expected: { approved } } = syntheticRunBundle({ nonce, runner, sandbox, template: templateFor(composeRunner, composeSandbox) });
  return { bundle, expected: { nonce, runHash: RUN, publicKey: KEY, approved } };
}

test('owner pins: the current pair is accepted and labelled, with or without a next pair', () => {
  const { bundle, expected } = run(RUNNER, SANDBOX);
  for (const pins of [{ current: CURRENT }, { current: CURRENT, next: null }, { current: CURRENT, next: NEXT }]) {
    const facts = verifyAcceptedRunBundle(bundle, expected, pins);
    assert.equal(facts.pins, 'current');
    assert.equal(facts.codeHash, runnersCodeHash(RUNNER, SANDBOX));
  }
});

test('owner pins: with no next pair the check is verifyRunBundle, with the same facts and the same refusals', () => {
  const { bundle, expected } = run(RUNNER, SANDBOX);
  const asToday = { ...expected, ...CURRENT };
  assert.deepEqual(verifyAcceptedRunBundle(bundle, expected, { current: CURRENT }), { ...verifyRunBundle(bundle, asToday), pins: 'current' });
  const message = fn => { try { fn(); } catch (err) { return err.message; } return 'accepted'; };
  const cases = [
    run(NEXT_RUNNER, NEXT_SANDBOX).bundle, // the pair a later tool would call next
    { ...bundle, runner_spec: { ...RUNNER, cmd: ['node', '-e', 'evil'] } },
    { ...bundle, sandbox_spec: 'not a spec' },
    { ...bundle, code_hash: 'ff'.repeat(32) },
    { ...bundle, version: 2 },
    null,
  ];
  for (const b of cases) {
    const today = message(() => verifyRunBundle(b, asToday));
    assert.notEqual(today, 'accepted');
    assert.equal(message(() => verifyAcceptedRunBundle(b, expected, { current: CURRENT })), today);
  }
  for (const change of [e => { e.nonce = randomBytes(32).toString('hex'); }, e => { e.runHash = 'ef'.repeat(32); }, e => { e.approved.app_ids = ['0'.repeat(40)]; }]) {
    const e = structuredClone(expected); change(e);
    const today = message(() => verifyRunBundle(bundle, { ...e, ...CURRENT }));
    assert.notEqual(today, 'accepted');
    assert.equal(message(() => verifyAcceptedRunBundle(bundle, e, { current: CURRENT })), today);
  }
});

test('owner pins: the next pair is accepted and labelled next, under every other check', () => {
  const { bundle, expected } = run(NEXT_RUNNER, NEXT_SANDBOX);
  const pins = { current: CURRENT, next: NEXT };
  const facts = verifyAcceptedRunBundle(bundle, expected, pins);
  assert.equal(facts.pins, 'next');
  assert.equal(facts.codeHash, runnersCodeHash(NEXT_RUNNER, NEXT_SANDBOX));
  assert.notEqual(facts.codeHash, runnersCodeHash(RUNNER, SANDBOX));
  assert.deepEqual(facts.runner, { appId: APP, name: 'trace-runner', codeHash: facts.codeHash });
  const refuse = (mutate, why) => { const b = structuredClone(bundle); const e = structuredClone(expected); mutate(b, e); assert.throws(() => verifyAcceptedRunBundle(b, e, pins), undefined, why); };
  refuse((b, e) => { e.nonce = randomBytes(32).toString('hex'); }, 'stale nonce');
  refuse((b, e) => { e.runHash = 'ef'.repeat(32); }, 'another run');
  refuse((b, e) => { e.publicKey = `0x04${'cd'.repeat(64)}`; }, 'another key');
  refuse((b, e) => { e.approved.app_ids = ['0'.repeat(40)]; }, 'another CVM');
  refuse((b, e) => { e.approved.os = []; }, 'another OS');
  refuse((b, e) => { e.approved.manifests = [{ runner: 'docker-compose', allowed_envs: ['X'] }]; }, 'another deploy manifest');
  refuse((b, e) => { e.approved.pre_launch_script_sha256 = []; }, 'another pre-launch script');
  refuse(b => { const q = Buffer.from(b.quote, 'hex'); q[600] ^= 1; b.quote = q.toString('hex'); }, 'report data altered');
  refuse(b => { b.code_hash = runnersCodeHash(RUNNER, SANDBOX); }, 'next specs under the current code hash');
});

test('owner pins: mixed pairs, and specs the compose file does not name, are refused', () => {
  const pins = { current: CURRENT, next: NEXT };
  const refused = (r, why) => assert.throws(() => verifyAcceptedRunBundle(r.bundle, r.expected, pins), undefined, why);
  // Each of these is consistent in itself (the quote binds the hash of the specs the bundle shows), so only the pairing refuses it.
  refused(run(NEXT_RUNNER, SANDBOX), 'next runner with the current sandbox');
  refused(run(RUNNER, NEXT_SANDBOX), 'current runner with the next sandbox');
  refused(run(NEXT_RUNNER, SANDBOX, RUNNER, SANDBOX), 'mixed pair under the current compose file');
  refused(run(NEXT_RUNNER, SANDBOX, NEXT_RUNNER, NEXT_SANDBOX), 'mixed pair under the next compose file');
  refused(run(NEXT_RUNNER, NEXT_SANDBOX, RUNNER, SANDBOX), 'next pair while the compose file names the current one');
  refused(run(RUNNER, SANDBOX, NEXT_RUNNER, NEXT_SANDBOX), 'current pair while the compose file names the next one');
  refused(run(RUNNER, SANDBOX, NEXT_RUNNER, SANDBOX), 'a compose file that itself names a mixed pair');
  // A bundle that shows one pair while its quote binds the other pair's hash.
  const lying = run(RUNNER, SANDBOX);
  lying.bundle.runner_spec = NEXT_RUNNER; lying.bundle.sandbox_spec = NEXT_SANDBOX; lying.bundle.code_hash = runnersCodeHash(NEXT_RUNNER, NEXT_SANDBOX);
  refused(lying, 'next specs shown over a quote for the current pair');
});

test('owner pins: a pair that is neither current nor next is refused', () => {
  const image3 = `docker.io/x/router@sha256:${'c'.repeat(64)}`;
  const other = [validateSpec({ ...RUNNER, image: image3 }), validateSpec({ ...SANDBOX, image: image3 })];
  for (const pins of [{ current: CURRENT }, { current: CURRENT, next: NEXT }]) {
    const { bundle, expected } = run(...other);
    assert.throws(() => verifyAcceptedRunBundle(bundle, expected, pins), /different spec than the approved one/);
  }
  // Without a next pair, the next pair is just another unknown one.
  const { bundle, expected } = run(NEXT_RUNNER, NEXT_SANDBOX);
  assert.throws(() => verifyAcceptedRunBundle(bundle, expected, { current: CURRENT }), /different spec than the approved one/);
});

test('owner pins: a tool whose template does not name its own pair accepts nothing', () => {
  const { bundle, expected } = run(RUNNER, SANDBOX);
  assert.throws(() => verifyAcceptedRunBundle(bundle, expected, { current: CURRENT, next: { ...NEXT, template: CURRENT.template } }), /next compose template does not name/);
  assert.throws(() => verifyAcceptedRunBundle(bundle, expected, { current: { ...CURRENT, template: NEXT.template } }), /current compose template does not name/);
  assert.throws(() => verifyAcceptedRunBundle(bundle, expected, { current: { ...CURRENT, template: PLAIN_TEMPLATE } }), /exactly one SUBHOST_RUNNER_SPEC/);
  assert.throws(() => verifyAcceptedRunBundle(bundle, expected, { current: CURRENT, next: { ...NEXT, sandboxSpec: { ...NEXT_SANDBOX, extra: 1 } } }), /unknown field/);
});

// A copy of this checkout's subhost files and compose template, to try next images against.
function checkoutCopy() {
  const root = mkdtempSync(join(tmpdir(), 'subhost-next-'));
  mkdirSync(join(root, 'subhost'));
  for (const f of ['host.mjs', 'probe.mjs', 'probe.base.json', 'runner.mjs', 'sandbox.mjs', 'runner.base.json', 'sandbox.base.json']) cpSync(join(ROOT, 'subhost', f), join(root, 'subhost', f));
  cpSync(join(ROOT, 'docker-compose.template.yml'), join(root, 'docker-compose.template.yml'));
  const file = name => join(root, 'subhost', `${name}.json`);
  return {
    root, file,
    template: readFileSync(join(root, 'docker-compose.template.yml'), 'utf8').replace(/\r\n/g, '\n'),
    base: name => JSON.parse(readFileSync(file(`${name}.base`), 'utf8')),
    setNext: text => writeFileSync(file('next-image'), text),
    dropNext: () => rmSync(file('next-image'), { force: true }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('the next pair is today\'s runner and sandbox on one new image; anything else stops the build', () => {
  const c = checkoutCopy();
  try {
    const block = subhostBlock(c.root);
    assert.equal(nextRunners(c.root), null, 'no file, no next pair');

    const bad = (text, pattern, why) => { c.setNext(text); assert.throws(() => nextRunners(c.root), pattern, why); };
    bad('{ not json', SyntaxError, 'not JSON');
    bad('', SyntaxError, 'empty file');
    bad('null', /one field, "image"/, 'not an object');
    bad(JSON.stringify([image2]), /one field, "image"/, 'a list');
    bad(JSON.stringify({}), /one field, "image"/, 'no image');
    // A next pair cannot carry its own settings: not another environment, command or user, nor an image per container.
    bad(JSON.stringify({ image: image2, env: { REDPILL_RELEASES: 'ab'.repeat(32) } }), /one field, "image"/, 'an environment of its own');
    bad(JSON.stringify({ image: image2, user: 'root' }), /one field, "image"/, 'a user of its own');
    bad(JSON.stringify({ image: image2, sandbox_image: `docker.io/x/router@sha256:${'c'.repeat(64)}` }), /one field, "image"/, 'a second image');
    bad(JSON.stringify({ image: 'PENDING' }), /pinned by its sha256 digest/, 'no digest');
    bad(JSON.stringify({ image: 'docker.io/x/router:latest' }), /pinned by its sha256 digest/, 'a tag, not a digest');
    bad(JSON.stringify({ image: 7 }), /pinned by its sha256 digest/, 'not a string');
    bad(JSON.stringify({ image: c.base('runner').image }), /already pinned/, 'the image the enclave already runs');

    c.setNext(JSON.stringify({ image: image2 }));
    const next = nextRunners(c.root);
    // Image only: every other field of each next spec is the current one's, the environment included.
    assert.deepEqual(next.runner, { ...runnerSpec(c.root), image: image2 });
    assert.deepEqual(next.sandbox, { ...sandboxSpec(c.root), image: image2 });
    assert.ok(next.runner.env.REDPILL_RELEASES, 'the runner keeps its accepted RedPill releases');
    // The enclave's side does not move: same block, same template.
    assert.equal(subhostBlock(c.root), block);
    assert.equal(withBlock(c.template, subhostBlock(c.root)), c.template);
    // The next template is the current one with the two spec lines changed and nothing else.
    const a = c.template.split('\n'), b = next.template.split('\n');
    assert.equal(a.length, b.length);
    assert.deepEqual(a.flatMap((line, i) => line === b[i] ? [] : [line.trim().split('=')[0]]), ['- SUBHOST_RUNNER_SPEC', '- SUBHOST_SANDBOX_SPEC']);

    // A change to the runner's settings is not something a next pair can carry: the next pair follows the
    // base file, so the current pair changes too and tools built before the change refuse both.
    const changed = c.base('runner');
    changed.env = { ...changed.env, REDPILL_RELEASES: 'ab'.repeat(32) };
    writeFileSync(c.file('runner.base'), JSON.stringify(changed));
    const after = nextRunners(c.root);
    assert.equal(after.runner.env.REDPILL_RELEASES, 'ab'.repeat(32));
    assert.notEqual(runnersCodeHash(after.runner, after.sandbox), runnersCodeHash(next.runner, next.sandbox));
    assert.notEqual(runnersCodeHash(runnerSpec(c.root), sandboxSpec(c.root)), runnersCodeHash(RUNNER_NOW, SANDBOX_NOW));

    // While the current image is still PENDING there is nothing to move from.
    for (const name of ['runner', 'sandbox']) writeFileSync(c.file(`${name}.base`), JSON.stringify({ ...c.base(name), image: 'PENDING' }));
    assert.throws(() => nextRunners(c.root), /needs a current runner and sandbox/);
  } finally { c.remove(); }
});
const RUNNER_NOW = runnerSpec(ROOT), SANDBOX_NOW = sandboxSpec(ROOT);

test('a runner move: the tool built at step 2 accepts the enclave before and after, and step 3 writes the template it expected', () => {
  const c = checkoutCopy();
  try {
    c.setNext(JSON.stringify({ image: image2 }));
    const next = nextRunners(c.root);
    const pins = {
      current: { runnerSpec: runnerSpec(c.root), sandboxSpec: sandboxSpec(c.root), template: c.template },
      next: { runnerSpec: next.runner, sandboxSpec: next.sandbox, template: next.template },
    };
    const nonce = randomBytes(32).toString('hex');
    const before = syntheticRunBundle({ nonce, runner: runnerSpec(c.root), sandbox: sandboxSpec(c.root), template: c.template });
    const moved = syntheticRunBundle({ nonce, runner: next.runner, sandbox: next.sandbox, template: next.template });
    const expected = { nonce, runHash: RUN, publicKey: KEY, approved: moved.expected.approved };
    assert.equal(verifyAcceptedRunBundle(before.bundle, expected, pins).pins, 'current');
    assert.equal(verifyAcceptedRunBundle(moved.bundle, expected, pins).pins, 'next');

    // Step 3: the image moves into both base files and the next file goes. The promotion check is this equality.
    const promote = () => { for (const name of ['runner', 'sandbox']) writeFileSync(c.file(`${name}.base`), JSON.stringify({ ...c.base(name), image: image2 })); };
    promote();
    assert.throws(() => nextRunners(c.root), /already pinned/, 'the next file left behind');
    c.dropNext();
    assert.equal(nextRunners(c.root), null);
    assert.equal(withBlock(c.template, subhostBlock(c.root)), next.template);
    assert.deepEqual(runnerSpec(c.root), next.runner);
    // A tool built from step 3 refuses the image the enclave left, so it refuses a rollback.
    const after = { current: { runnerSpec: runnerSpec(c.root), sandboxSpec: sandboxSpec(c.root), template: next.template } };
    assert.equal(verifyAcceptedRunBundle(moved.bundle, expected, after).pins, 'current');
    assert.throws(() => verifyAcceptedRunBundle(before.bundle, expected, after), /different spec than the approved one/);
    // The step-2 tool has no expiry: it still accepts an enclave on the old pair after the move.
    assert.equal(verifyAcceptedRunBundle(before.bundle, expected, pins).pins, 'current');

    // Any other edit that reaches the template between steps 2 and 3 breaks the equality, and the step-2 tool refuses.
    for (const f of ['host.mjs', 'runner.mjs', 'sandbox.mjs', 'probe.mjs']) {
      const original = readFileSync(join(c.root, 'subhost', f), 'utf8');
      writeFileSync(join(c.root, 'subhost', f), `${original}\n// edited between the steps\n`);
      const candidate = withBlock(c.template, subhostBlock(c.root));
      assert.notEqual(candidate, next.template, `${f} changed`);
      const drifted = syntheticRunBundle({ nonce, runner: runnerSpec(c.root), sandbox: sandboxSpec(c.root), template: candidate });
      assert.throws(() => verifyAcceptedRunBundle(drifted.bundle, expected, pins), undefined, `${f} changed`);
      writeFileSync(join(c.root, 'subhost', f), original);
    }
    assert.equal(withBlock(c.template, subhostBlock(c.root)), next.template);
    const outside = c.template.replace('services:\n', 'services:\n  # a comment added between the steps\n');
    assert.notEqual(outside, c.template);
    assert.notEqual(withBlock(outside, subhostBlock(c.root)), next.template, 'compose text outside the block changed');
  } finally { c.remove(); }
});

test('the compose file hands the host each run spec exactly once, in the subhost service\'s environment', () => {
  // verifyAcceptedRunBundle reads each pair's specs back out of its template by these lines.
  const c = checkoutCopy();
  try {
    c.setNext(JSON.stringify({ image: image2 }));
    const real = readFileSync(join(ROOT, 'docker-compose.template.yml'), 'utf8').replace(/\r\n/g, '\n');
    for (const [what, text] of [['this checkout\'s template', real], ['the generated block', `services:\n${subhostBlock(ROOT)}\n`], ['the next template', nextRunners(c.root).template]]) {
      const lines = text.split('\n');
      // Top-level services, and the keys of the subhost service.
      const service = lines.findIndex(l => l === '  subhost:');
      assert.ok(service > 0 && lines.filter(l => l === '  subhost:').length === 1, `${what}: one subhost service`);
      const serviceEnd = lines.findIndex((l, i) => i > service && /^ {0,2}[^ #]/.test(l));
      const body = lines.slice(service + 1, serviceEnd === -1 ? lines.length : serviceEnd);
      const env = body.indexOf('    environment:');
      assert.ok(env >= 0 && body.filter(l => l === '    environment:').length === 1, `${what}: one environment list`);
      const envEnd = body.findIndex((l, i) => i > env && !l.startsWith('      - '));
      const entries = body.slice(env + 1, envEnd === -1 ? body.length : envEnd);
      for (const name of ['SUBHOST_RUNNER_SPEC', 'SUBHOST_SANDBOX_SPEC']) {
        const everywhere = lines.filter(l => l.includes(`${name}=`));
        assert.equal(everywhere.length, 1, `${what}: ${name} is assigned once in the whole file`);
        assert.match(everywhere[0], new RegExp(`^      - ${name}=[A-Za-z0-9+/=]+$`), `${what}: ${name} is one plain list entry`);
        assert.equal(entries.filter(l => l.startsWith(`      - ${name}=`)).length, 1, `${what}: ${name} is in the subhost service's environment`);
      }
    }
  } finally { c.remove(); }
});
