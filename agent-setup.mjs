#!/usr/bin/env node
// Router setup for an agent to run on a person's behalf, in place of the guided setup page.
// Needs Node.js 20 or later. Read it before running it: it is one file and does only what is listed here.
//
//   node agent-setup.mjs suggest-rules --invite <token or invitation link>
//       Prints the posting rules the group suggests, as JSON, to fill in with the person's own answers.
//       It creates nothing.
//   node agent-setup.mjs join --invite <token or invitation link> --handle <name> [--rules-file <rules.json> | --approve-rules group|group-only]
//       Creates the person's Router account, joins the group, creates their encrypted note storage
//       and saves their posting rules: with --rules-file, the rules the person approved, from that file;
//       with --approve-rules, the ones the group suggests ("group-only" posts to this group and never
//       publicly; "group" posts to this group and asks before anything public). Running the same
//       command again continues where an earlier run stopped. It exits with status 1 when storage could
//       not be connected (and --no-storage was not given), after printing the same summary.
//   node agent-setup.mjs status --handle <name>
//       What is set up: group membership, storage, posting rules, Discord. Also what this machine still lacks for
//       Router to work as the person chose (the plugin's version, auto-update, whether Claude Code may post, an
//       unverified email), with what to do about each. It also lists the person's notes that have not published
//       yet, and says when one is stuck because its sharing notice was never recorded. It reads three local
//       settings files and changes nothing.
//   node agent-setup.mjs discord --handle <name> --link "<private link from /router-link>" [--confirm]
//       Shows which Discord account asked to connect. With --confirm, connects it.
//   node agent-setup.mjs connect --handle <name>
//       Installs the Router plugin in Claude Code with this account. It changes nothing if Router is
//       already connected there, so it can never replace another account's connection.
//   node agent-setup.mjs tools --handle <name> [tool-name]
//       Lists Router's tools, or prints one tool's inputs.
//   node agent-setup.mjs call --handle <name> <tool-name> --args-file <file.json>
//       Calls one Router tool as the person, for example to search the group or post a first note
//       before Router is connected to the agent app.
//
// Options: --router <url> (default https://router.teleport.computer), --home <dir> (default ~/.router),
//          --name "<display name>", --no-storage, --group <id> (when the account is in several groups).
//
// What it writes, all under <home>/accounts/<handle>/:
//   router-key          the Router account key. Anyone who has it can post as the person.
//   storage-key         the key that owns their note storage. It never leaves this machine.
//   storage-grant.json  the one-year permission Router was given to its own folder in that storage.
//   account.json        handle, Router address and group. No secrets.
// Keys are never printed. The storage step installs two published packages, @tinycloud/node-sdk and
// ethers, into <home>/setup with npm. Nothing is posted by `join`.
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';

const SDK = '@tinycloud/node-sdk@3.9.1', ETHERS = 'ethers@6.17.0';
const [command, ...argv] = process.argv.slice(2);
const self = basename(process.argv[1] || 'agent-setup.mjs');   // hints name the file as it was saved
const flag = name => argv.includes(name);
const value = name => { const i = argv.indexOf(name); return i < 0 || argv[i + 1]?.startsWith('--') ? undefined : argv[i + 1]; };
let secrets = [];
const clean = text => secrets.reduce((t, s) => s ? t.split(s).join('[key removed]') : t, String(text));
const fail = message => { console.error(clean(message)); process.exit(1); };
const say = message => console.error(clean(message));   // progress goes to stderr; the result is one JSON object on stdout

if (Number(process.versions.node.split('.')[0]) < 20) fail('This script needs Node.js 20 or later.');
const router = new URL(value('--router') || 'https://router.teleport.computer');
if (router.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(router.hostname)) fail('Use an https Router address.');
const home = value('--home') || join(homedir(), '.router');

async function api(path, { body, key, method } = {}) {
  const response = await fetch(new URL(path, router), { method: method || (body === undefined ? 'GET' : 'POST'), redirect: 'error',
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(`${path.split('?')[0]}: ${data.error || 'Router answered ' + response.status}`), { status: response.status, data });
  return data;
}

const handleArg = () => {
  const handle = (value('--handle') || '').replace(/^@/, '').toLowerCase();
  if (!/^[a-z][a-z0-9_]{2,14}$/.test(handle)) fail('Give --handle <name>: 3 to 15 lowercase letters, digits or underscores, starting with a letter.');
  return handle;
};
const accountDir = handle => join(home, 'accounts', handle);
const readText = path => readFile(path, 'utf8').then(t => t.trim(), err => err.code === 'ENOENT' ? null : Promise.reject(err));
async function writeSecret(path, text) { await writeFile(path, text + '\n', { mode: 0o600, flag: 'wx' }); await chmod(path, 0o600).catch(() => {}); }
async function account(handle) {
  const dir = accountDir(handle), key = await readText(join(dir, 'router-key'));
  if (!key) fail(`No account files for @${handle} under ${dir}. Run "join" first, or pass the --home used then.`);
  secrets.push(key);
  const info = JSON.parse(await readText(join(dir, 'account.json')) || '{}');
  if (info.router && info.router !== router.origin) fail(`@${handle} was set up on ${info.router}. Pass --router ${info.router}.`);
  return { dir, key, info };
}

// ── Owner recovery, the same check the setup page makes: before Router stores anything, prove that the
// person's storage key can open the key their notes are encrypted with. Matches server/src/author-records.ts.
const utf8 = text => new TextEncoder().encode(text);
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const unb64 = (text, length) => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Unreadable recovery record.');
  const bytes = new Uint8Array(Buffer.from(text, 'base64url'));
  if (b64(bytes) !== text || (length !== undefined && bytes.length !== length)) throw new Error('Unreadable recovery record.');
  return bytes;
};
const recoveryContext = b => [b.ownerDid.toLowerCase(), b.space, b.prefix];
const recoveryInfo = (domain, b, ...rest) => utf8(JSON.stringify([domain, ...recoveryContext(b), ...rest]));
async function recoverAuthorKey(ethers, privateKey, raw, binding) {
  const e = JSON.parse(raw), signing = new ethers.SigningKey(privateKey), recipient = signing.compressedPublicKey;
  if (binding.ownerDid.toLowerCase() !== 'did:pkh:eip155:1:' + ethers.computeAddress(privateKey).toLowerCase()
      || e.version !== 1 || e.suite !== 'secp256k1-hkdf-sha256-aes256gcm'
      || JSON.stringify(recoveryContext(e)) !== JSON.stringify(recoveryContext(binding)) || e.recipient !== recipient
      || !/^0x(?:02|03)[a-f0-9]{64}$/.test(e.ephemeralPublicKey || '')) throw new Error('The recovery record belongs to a different storage account.');
  const aad = recoveryInfo('teleport-router/owner-recovery/v1', binding, recipient, e.ephemeralPublicKey);
  const secret = ethers.getBytes(signing.computeSharedSecret(e.ephemeralPublicKey)).slice(1, 33);
  const hk = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const wrapping = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: aad }, hk, 256));
  try {
    const ciphertext = unb64(e.ciphertext), tag = unb64(e.tag, 16), joined = new Uint8Array(ciphertext.length + tag.length);
    joined.set(ciphertext); joined.set(tag, ciphertext.length);
    const aes = await crypto.subtle.importKey('raw', wrapping, 'AES-GCM', false, ['decrypt']);
    const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(e.nonce, 12), additionalData: aad, tagLength: 128 }, aes, joined));
    return unb64(new TextDecoder('utf-8', { fatal: true }).decode(opened), 32);
  } finally { secret.fill(0); wrapping.fill(0); }
}
async function recoveryProof(ethers, privateKey, prepared) {
  const bytes = await recoverAuthorKey(ethers, privateKey, prepared.recovery, prepared.context);
  try {
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return Buffer.from(await crypto.subtle.sign('HMAC', key, recoveryInfo('teleport-router/recovery-confirmation/v1', prepared.context, prepared.message, prepared.recovery))).toString('hex');
  } finally { bytes.fill(0); }
}

async function storagePackages() {
  const dir = join(home, 'setup');
  await mkdir(dir, { recursive: true });
  const require = createRequire(join(dir, 'package.json'));
  const load = () => ({ sdk: require('@tinycloud/node-sdk'), ethers: require('ethers') });
  try { return load(); } catch { /* not installed yet */ }
  if (!await readText(join(dir, 'package.json'))) await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'router-setup-packages', private: true }) + '\n');
  say(`Installing ${SDK} and ${ETHERS} into ${dir} (about a minute)…`);
  // One fixed command line with nothing from outside in it; npm is a script on Windows and needs the shell.
  const done = spawnSync(`npm install --no-audit --no-fund --save-exact ${SDK} ${ETHERS}`, { cwd: dir, shell: true, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`npm install failed in ${dir}: ${(done.stderr || done.error?.message || '').slice(-600)}`);
  return load();
}

async function connectStorage(dir, key) {
  const status = await api('/api/tinycloud/status', { body: { secret_key: key } });
  if (status.linked && status.available && status.encryption?.version === 2) return { state: 'already connected', space: status.space };
  const service = await api('/api/tinycloud/router');
  if (service.mode !== 'authors' || service.folder !== 'router/' || service.ownerRecovery !== 'secp256k1-v1'
      || service.recordEncryption !== 'aes-256-gcm-v2' || !service.recoveryConfirmationRequired) throw new Error('This Router does not offer the encrypted storage this setup expects.');
  // Router may only be given these four operations on its own folder, whatever the server asks for.
  const allowed = ['tinycloud.kv/get', 'tinycloud.kv/put', 'tinycloud.kv/list', 'tinycloud.kv/del'];
  if (!Array.isArray(service.actions) || !service.actions.length || service.actions.some(a => !allowed.includes(a))) throw new Error('This Router asked for storage permissions this setup does not grant.');
  if (new URL(service.host).protocol !== 'https:') throw new Error('Storage must use HTTPS.');
  const { sdk, ethers } = await storagePackages();
  let privateKey = await readText(join(dir, 'storage-key'));
  if (!privateKey) { privateKey = ethers.Wallet.createRandom().privateKey; await writeSecret(join(dir, 'storage-key'), privateKey); }
  if (!/^0x[\da-fA-F]{64}$/.test(privateKey)) throw new Error(`${join(dir, 'storage-key')} does not hold a storage key.`);
  secrets.push(privateKey, privateKey.slice(2));
  const year = 365 * 86400_000;
  const owner = new sdk.TinyCloudNode({ privateKey, host: service.host, prefix: 'router', autoCreateSpace: true, enablePublicSpace: false, sessionExpirationMs: year + 86400_000 });
  say('Opening the storage space…');
  await owner.signIn();
  const grantPath = join(dir, 'storage-grant.json');
  let grant, receipt = JSON.parse(await readText(grantPath) || 'null');
  if (receipt && receipt.ownerDid?.toLowerCase() === owner.did.toLowerCase() && receipt.routerDid?.toLowerCase() === service.did.toLowerCase()) {
    const prior = sdk.deserializeDelegation(receipt.delegation);
    if (new Date(prior.expiry).getTime() > Date.now() + 86400_000) grant = prior;   // an interrupted run keeps its grant
  }
  if (!grant) {
    grant = await owner.createDelegation({ delegateDID: service.did, path: service.folder, actions: service.actions, expiryMs: year, includePublicSpace: false });
    await writeFile(grantPath, JSON.stringify({ router: router.origin, ownerDid: owner.did, routerDid: service.did, cid: grant.cid, space: grant.spaceId,
      expiry: grant.expiry, delegation: sdk.serializeDelegation(grant) }, null, 1) + '\n', { mode: 0o600 });
  }
  const delegation = sdk.serializeDelegation(grant);
  say('Checking that the storage key can open the notes Router will keep…');
  const challenge = await api('/api/tinycloud/challenge', { body: { secret_key: key, delegation } });
  const signature = await new ethers.Wallet(privateKey).signMessage(challenge.message);
  const prepared = await api('/api/tinycloud/recovery', { body: { secret_key: key, delegation, signature } });
  if (prepared.message !== challenge.message || prepared.context.space !== grant.spaceId || prepared.context.prefix !== grant.path
      || prepared.context.ownerDid.toLowerCase() !== owner.did.toLowerCase()) throw new Error('Storage recovery did not match this account.');
  const recovery_proof = await recoveryProof(ethers, privateKey, prepared);
  await api('/api/tinycloud/link', { body: { secret_key: key, delegation, signature, recovery_proof } });
  for (const deadline = Date.now() + 180_000; ;) {
    const now = await api('/api/tinycloud/status', { body: { secret_key: key } });
    if (now.job?.status === 'failed') throw new Error('Storage setup did not finish. The keys on this machine are still valid; run the same command again.');
    if (now.job?.status === 'complete' || (!now.job && now.linked)) {
      if (!now.linked || !now.available || now.encryption?.version !== 2) throw new Error('Encrypted storage is not ready. Run the same command again.');
      // Read the stored recovery record back with the owner key before saying it worked.
      const check = await owner.kv.get('router/recovery-v1', { source: 'network' });
      if (!check.ok) throw new Error('Could not read the recovery record back. Run the same command again.');
      const raw = typeof check.data.data === 'string' ? check.data.data : JSON.stringify(check.data.data);
      (await recoverAuthorKey(ethers, privateKey, raw, prepared.context)).fill(0);
      return { state: 'connected', space: now.space, router_access_until: grant.expiry };
    }
    if (!now.job) throw new Error('Router restarted during storage setup. Run the same command again.');
    if (Date.now() > deadline) throw new Error('Storage is still being connected. Run "status" in a minute, then the same command again if it is not connected.');
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ── One Router tool call over MCP, so an agent can read and post before Router is connected to its app.
async function mcp(key, calls) {
  let session, id = 0;
  const send = async (method, params, notify = false) => {
    const response = await fetch(new URL('/mcp/http', router), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++id }) }) });
    session ||= response.headers.get('mcp-session-id');
    const text = await response.text();
    if (!response.ok) throw new Error(`Router's tool endpoint answered ${response.status}: ${text.slice(0, 300)}`);
    if (notify) return null;
    const messages = (response.headers.get('content-type') || '').includes('text/event-stream')
      ? text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5))) : [JSON.parse(text)];
    const reply = messages.find(m => m.id === id);
    if (!reply) throw new Error('Router did not answer the tool request.');
    if (reply.error) throw new Error(reply.error.message || 'Router refused the tool request.');
    return reply.result;
  };
  await send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'router-agent-setup', version: '1' } });
  await send('notifications/initialized', undefined, true);
  try { return await calls(send); }
  finally { await fetch(new URL('/mcp/http', router), { method: 'DELETE', headers: { Authorization: 'Bearer ' + key, 'Mcp-Session-Id': session || '' }, signal: AbortSignal.timeout(10_000) }).catch(() => {}); }
}

async function overview(handle, key, groupId) {
  const out = { handle: '@' + handle, router: router.origin };
  if (groupId) {
    const view = await api('/api/group-onboarding?group=' + encodeURIComponent(groupId), { key }).catch(err => ({ error: err.message }));
    out.group = view.error ? { id: groupId, member: false, problem: view.error }
      : { id: view.group.id, name: view.group.name, private: view.group.private, who_can_read: view.group.audience, member: view.member, notes: view.group_url };
    const discord = await api('/api/discord/link/status', { key, body: { groupId } }).catch(() => null);
    out.discord = !discord?.configured ? { available: false } : { available: true, connected: !!discord.linked, channel: discord.channelUrl, account: discord.username || undefined };
  }
  const storage = await api('/api/tinycloud/status', { body: { secret_key: key } }).catch(() => null);
  out.storage = storage?.linked && storage.available ? 'connected' : 'not connected';
  const rules = await api('/api/posting-rules', { key });
  out.posting_rules = rules.rules ? { saved: true, mode: rules.rules.mode, audience: rules.rules.audience === 'selected' ? rules.rules.destinations.join(', ') : rules.rules.audience, revision: rules.revision }
    : { saved: false };
  return out;
}

// ── What this machine and account still lack, for `status`. It only reads: the account record, Router's public
// plugin version, Claude Code's plugin list, and three local files. Setup can look finished while each of these
// quietly stops Router working: an old plugin, a post Claude Code refuses, an address nobody verified.
const WRITE_TOOL = 'mcp__plugin_teleport-router_router__router_write_entry';
const readJson = path => readFile(path, 'utf8').then(JSON.parse, () => null);
async function machineChecks(key, postingMode) {
  const out = {}, todo = [];
  const who = await api('/api/identity/lookup', { body: { secret_key: key } }).catch(() => null);
  out.email = !who ? 'unknown' : !who.email ? 'not set' : who.emailVerified ? 'verified' : 'unverified';
  if (out.email === 'unverified') todo.push('The email address is not verified. The person opens the link Router emailed them; saving the address again with router_settings sends another.');
  const listed = spawnSync('claude plugin list', { shell: true, encoding: 'utf8', timeout: 60_000 });
  if (listed.status !== 0) out.claude_code = 'not found on this machine';
  else {
    const installed = /teleport-router@\S+\s+Version:\s*(\d+\.\d+\.\d+)/.exec(clean((listed.stdout || '') + (listed.stderr || '')))?.[1] || null;
    const current = (await api('/api/plugin-version').catch(() => ({}))).version || null;
    const settings = await readJson(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')) || {};
    const autoUpdate = settings.extraKnownMarketplaces?.['teleport-router']?.autoUpdate === true;
    const mayPost = Array.isArray(settings.permissions?.allow) && settings.permissions.allow.includes(WRITE_TOOL);
    out.claude_code = { plugin: installed || 'not installed', router_is_on: current || 'unknown', auto_update: autoUpdate, post_tool_allowed: mayPost };
    if (!installed) todo.push(`Router is not connected to Claude Code. Run: node ${self} connect --handle <name>`);
    else {
      if (current && installed !== current) todo.push(`The plugin is ${installed} and Router is on ${current}. Run: claude plugin marketplace update teleport-router, then claude plugin update teleport-router@teleport-router. Sessions already running keep the old version until they are restarted.`);
      if (!autoUpdate) todo.push('Plugin auto-update is off. Add "autoUpdate": true to the teleport-router entry under extraKnownMarketplaces in ~/.claude/settings.json.');
      if (postingMode === 'automatic' && !mayPost) todo.push(`The posting rules say automatic, but Claude Code has no allow rule for Router's post tool, so in auto mode it can refuse posts without telling the person. Add "${WRITE_TOOL}" to permissions.allow in ~/.claude/settings.json.`);
    }
  }
  const local = await readJson(join(home, 'privacy.json'));
  out.where_router_works = local ? { default: local.default || 'on', folder_rules: Object.keys(local.folders || {}).length } : { default: 'on', folder_rules: 0 };
  out.trace_upload_rules = (await readJson(join(home, 'traces', 'rules.json')))?.never_upload_tools ? 'set' : 'not set (asked for at the first upload)';
  return { this_machine: out, still_to_do: todo };
}

// ── The person's notes that have not published yet, for `status`. A new note stays private to its author until its
// sharing notice has been shown to the person and recorded, and only then does its waiting time start. Nothing else
// reports a note stuck at that step, so a first note posted through this script can sit unpublished while setup
// looks finished. The state of each note is the one Router gives in its sharing receipt.
async function waitingNotes(key, handle) {
  const inbox = await api('/api/inbox?limit=1', { key }).catch(() => null);
  if (!Array.isArray(inbox?.pending)) return { notes: 'unknown', todo: [] };
  const notes = [], todo = [];
  for (const { id } of inbox.pending.slice(0, 20)) {
    const receipt = (await api('/api/entry/' + encodeURIComponent(id), { key }).catch(() => null))?.sharingReceipt;
    if (!receipt || !['awaiting_notice', 'pending', 'held'].includes(receipt.state)) continue;
    const text = String(receipt.content || '').replace(/\s+/g, ' ').trim();
    const note = { id, for: receipt.audience, starts: text.length > 80 ? text.slice(0, 80) + '…' : text };
    if (receipt.state === 'awaiting_notice') {
      note.state = 'private to the person: its sharing notice is not recorded, so its waiting time has not started';
      todo.push(`Note ${id} will not publish, because its sharing notice was never recorded. Get its receipt (node ${self} call --handle ${handle} router_get_entry --args-file get.json, with {"entry_id":"${id}"}), show the person the text, who can read it and the review link, then record that with router_record_sharing_notice. Delete the note instead if it should not go out.`);
    } else if (receipt.state === 'held') note.state = 'held for review by Router; it will not publish by itself';
    else Object.assign(note, { state: 'waiting; the person can still delete it', publishes: receipt.publish_at ? new Date(receipt.publish_at).toISOString() : 'unknown' });
    notes.push({ ...note, review_or_delete: receipt.review_url });
  }
  return { notes, todo };
}

async function run() {
  if (command === 'suggest-rules') {
    const invite = (value('--invite') || '').replace(/^.*(?:[?&]channelinvite=|\/agent-invite\/)([^&#/]+).*$/, (_, t) => decodeURIComponent(t));
    if (!/^[\w-]{6,80}$/.test(invite)) fail('Give --invite <token>, or the whole invitation link.');
    const view = await api('/api/group-onboarding?channelinvite=' + encodeURIComponent(invite));
    console.log(JSON.stringify(view.suggested_rules, null, 1));
    return;
  }

  if (command === 'join') {
    const handle = handleArg(), dir = accountDir(handle);
    const invite = (value('--invite') || '').replace(/^.*(?:[?&]channelinvite=|\/agent-invite\/)([^&#/]+).*$/, (_, t) => decodeURIComponent(t));
    if (!/^[\w-]{6,80}$/.test(invite)) fail('Give --invite <token>, or the whole invitation link.');
    const approve = value('--approve-rules');
    const rulesFile = value('--rules-file');
    if (flag('--rules-file') && !rulesFile) fail('--rules-file takes the path of a JSON file holding the rules the person approved.');
    if (rulesFile && flag('--approve-rules')) fail('Give --rules-file or --approve-rules, not both.');
    let ownRules;
    if (rulesFile) {
      try { ownRules = JSON.parse(await readFile(rulesFile, 'utf8')); } catch { fail('Could not read ' + rulesFile + ' as JSON.'); }
      if (!ownRules || typeof ownRules !== 'object' || Array.isArray(ownRules)) fail(rulesFile + ' must hold one JSON object of posting rules.');
    }
    if (flag('--approve-rules') && !['group', 'group-only'].includes(approve)) fail('--approve-rules takes "group-only" (post to this group, never publicly) or "group" (post to this group, and ask before anything public). Leave it out to choose rules later.');
    // Look at the invitation before creating anything, so a dead link leaves no account behind.
    let view = await api('/api/group-onboarding?channelinvite=' + encodeURIComponent(invite));
    await mkdir(dir, { recursive: true });
    const steps = {};

    // 1. Account. The key is written to disk before Router hears of it, so a crash cannot lose the account.
    let key = await readText(join(dir, 'router-key'));
    if (!key) { key = randomBytes(32).toString('base64url'); await writeSecret(join(dir, 'router-key'), key); }
    secrets.push(key);
    const known = await api('/api/identity/lookup', { body: { secret_key: key } }).catch(() => ({}));
    if (known.handle && known.handle !== handle) fail(`The key in ${dir} already belongs to @${known.handle}.`);
    if (known.handle) steps.account = 'already existed';
    else {
      try { await api('/api/identity/register', { body: { secret_key: key, handle, ...(value('--name') ? { displayName: value('--name').slice(0, 60) } : {}) } }); }
      catch (err) { if (err.status === 409) fail(`@${handle} is taken. Ask the person for another handle and run again with it.`); throw err; }
      steps.account = 'created';
    }

    // 2. Group.
    view = await api('/api/group-onboarding?channelinvite=' + encodeURIComponent(invite), { key });
    const groupId = view.group.id;
    await writeFile(join(dir, 'account.json'), JSON.stringify({ handle, router: router.origin, group: groupId, set_up_at: new Date().toISOString() }, null, 1) + '\n');
    if (view.member) steps.group = 'already a member';
    else {
      await api(`/api/channels/${encodeURIComponent(groupId)}/join`, { body: { secret_key: key, invite_token: invite } });
      view = await api('/api/group-onboarding?group=' + encodeURIComponent(groupId), { key });
      if (!view.member) throw new Error('Router did not confirm the group membership.');
      steps.group = 'joined';
    }

    // 3. Storage.
    if (flag('--no-storage')) steps.storage = 'skipped (--no-storage)';
    else {
      try { steps.storage = (await connectStorage(dir, key)).state; }
      catch (err) { steps.storage = 'not connected: ' + clean(err.message); }
    }

    // 4. Posting rules: saved only when the person approved them, and never over rules they already have.
    const current = await api('/api/posting-rules', { key });
    if (current.rules) steps.posting_rules = 'kept the rules already saved';
    else if (ownRules) {
      await api('/api/posting-rules', { key, body: { rules: ownRules, confirmed: true, expected_revision: current.revision || 0 } });
      steps.posting_rules = 'saved the rules the person approved';
    } else if (approve) {
      const chosen = approve === 'group-only' ? view.group_only_rules : view.suggested_rules;
      if (!chosen) throw new Error('This group is public, so there are no group-only rules for it. Use --approve-rules group, or leave it out.');
      await api('/api/posting-rules', { key, body: { rules: chosen, confirmed: true, expected_revision: current.revision || 0 } });
      steps.posting_rules = approve === 'group-only' ? 'saved: this group only, never public' : 'saved the group’s suggested rules';
    } else steps.posting_rules = 'not saved: choose them with the person, then save with router_posting_rules';

    const state = await overview(handle, key, groupId);
    const next = [];
    if (state.storage !== 'connected') next.push('Storage is not connected. Run the same join command again.');
    if (!state.posting_rules.saved) next.push('Choose posting rules with the person and save them.');
    if (state.discord?.available && !state.discord.connected) next.push(`Discord: the person joins the server, types /router-link in ${state.discord.channel} and gives you the private link it returns. Then run: node ${self} discord --handle ${handle} --link "<that link>"`);
    console.log(JSON.stringify({ done: steps, ...state,
      keys: { folder: dir, files: ['router-key', ...(state.storage === 'connected' ? ['storage-key', 'storage-grant.json'] : [])],
        note: 'These files are the account. Router cannot recover them. Tell the person to back this folder up somewhere private. Never print or post their contents.' },
      rules_in_words: (await api('/api/posting-rules', { key })).rules?.instructions || 'none saved', next }, null, 1));
    // A run that leaves storage unconnected has not finished. Say so in the exit status too, so that a caller which
    // checks only that does not go on to post notes that would be kept unencrypted. --no-storage is a choice.
    if (!flag('--no-storage') && state.storage !== 'connected') process.exitCode = 1;
    return;
  }

  if (command === 'status') {
    const handle = handleArg(), { key, info } = await account(handle);
    const state = await overview(handle, key, value('--group') || info.group);
    const checks = await machineChecks(key, state.posting_rules.mode);
    const waiting = await waitingNotes(key, handle);
    checks.still_to_do.unshift(...waiting.todo);
    if (state.storage !== 'connected') checks.still_to_do.unshift('Storage is not connected, so notes would be kept unencrypted in Router\'s older database. Run the join command again before posting.');
    console.log(JSON.stringify({ ...state, waiting_notes: waiting.notes, ...checks }, null, 1));
    return;
  }

  if (command === 'discord') {
    const handle = handleArg(), { key, info } = await account(handle);
    const link = value('--link') || '';
    const pairing = /RD-PAIR-[A-Za-z0-9_-]{32}/.exec(link)?.[0];
    if (!pairing) fail('Give --link "<the private link Discord showed after /router-link>". It is valid for ten minutes.');
    secrets.push(pairing);
    const groupId = /[?&]group=([a-z0-9-]+)/.exec(link)?.[1] || value('--group') || info.group;
    const body = { pairing, groupId };
    const pair = flag('--confirm') ? await api('/api/discord/pair/confirm', { key, body: { ...body, confirmed: true } }) : await api('/api/discord/pair/info', { key, body });
    let status = pair.status;
    // After confirming, the bot collects the permission and Discord shows the person that it worked.
    for (let i = 0; flag('--confirm') && status === 'approved' && i < 20; i++) {
      await new Promise(r => setTimeout(r, 3000));
      status = (await api('/api/discord/pair/info', { key, body }).catch(() => ({ status }))).status;
    }
    console.log(JSON.stringify({ discord_account: pair.username ? '@' + pair.username : pair.discordUserId, discord_display_name: pair.displayName || undefined,
      router_account: '@' + handle, group: '#' + groupId,
      state: status === 'connected' ? 'connected' : status === 'approved' ? 'confirmed; Discord is finishing the connection' : 'waiting for confirmation',
      next: status === 'waiting' ? 'Tell the person which Discord account this is. Only if it is theirs, run the same command with --confirm.' : undefined }, null, 1));
    return;
  }

  if (command === 'connect') {
    const handle = handleArg(), { key } = await account(handle);
    const sh = line => { const r = spawnSync(line, { shell: true, encoding: 'utf8', timeout: 180_000 }); return { ok: r.status === 0, text: clean((r.stdout || '') + (r.stderr || '')) }; };
    const other = `For Codex or another app, follow ${router.origin}/connect.`;
    if (!sh('claude --version').ok) { console.log(JSON.stringify({ claude_code: 'not found on this machine', changed: false, next: other }, null, 1)); return; }
    // Decided here and not by the agent: an existing connection may belong to another account, and replacing
    // it would make every later conversation on this machine post as someone else.
    const plugins = sh('claude plugin list'), servers = sh('claude mcp list');
    const existing = [/teleport-router/i.test(plugins.text) && 'the Router plugin is installed',
      servers.text.split(/\r?\n/).some(l => !/^plugin:teleport-router/i.test(l.trim()) && (l.includes(router.host) || /router\.teleport\.computer|phala\.network\/mcp/.test(l))) && 'a server entry points at Router'].filter(Boolean);
    if (!plugins.ok || existing.length) {
      console.log(JSON.stringify({ claude_code: plugins.ok ? 'Router is already connected: ' + existing.join('; ') : 'could not list plugins', changed: false,
        next: `Nothing was changed. Tell the person. If the existing connection is another account of theirs, they choose which account this app uses; this script will not replace it. ${other}` }, null, 1));
      return;
    }
    let done = sh(`claude plugin install teleport-router --marketplace jameslbarnes/teleport-router --config router_key=${key}`);
    if (!done.ok) { sh('claude plugin marketplace add jameslbarnes/teleport-router'); done = sh(`claude plugin install teleport-router@teleport-router --config router_key=${key}`); }
    console.log(JSON.stringify({ claude_code: done.ok ? 'Router plugin installed for @' + handle : 'install failed', changed: done.ok,
      detail: done.ok ? undefined : done.text.slice(-400), next: done.ok ? `Router is available from the next conversation in Claude Code. ${other}` : other }, null, 1));
    if (!done.ok) process.exitCode = 1;
    return;
  }

  if (command === 'tools' || command === 'call') {
    const handle = handleArg(), { key } = await account(handle);
    const takesValue = ['--handle', '--router', '--home', '--args-file', '--group', '--link', '--invite', '--name', '--approve-rules', '--rules-file'];
    const name = argv.find((a, i) => !a.startsWith('--') && !takesValue.includes(argv[i - 1]));
    if (command === 'tools') {
      const { tools } = await mcp(key, send => send('tools/list', {}));
      if (!name) { console.log(JSON.stringify(tools.map(t => ({ name: t.name, does: (t.description || '').split('\n')[0].slice(0, 160) })), null, 1)); return; }
      const tool = tools.find(t => t.name === name) || fail(`No Router tool named ${name}.`);
      console.log(JSON.stringify(tool, null, 1));
      return;
    }
    if (!name || !value('--args-file')) fail('Usage: call --handle <name> <tool-name> --args-file <file.json>');
    const args = JSON.parse(await readFile(value('--args-file'), 'utf8'));
    const result = await mcp(key, send => send('tools/call', { name, arguments: args }));
    for (const part of result.content || []) console.log(clean(part.type === 'text' ? part.text : JSON.stringify(part)));
    // Some tools also return fields an agent must act on, such as a notice to record. Print them, not only the text.
    if (result.structuredContent) { console.log(''); console.log('Fields returned with this result:'); console.log(clean(JSON.stringify(result.structuredContent, null, 1))); }
    if (result.isError) process.exitCode = 1;
    return;
  }

  fail(`Usage: node ${self} <join|status|discord|connect|tools|call> … (the comment at the top of this file lists each one)`);
}

run().catch(err => fail(err?.message || String(err)));
