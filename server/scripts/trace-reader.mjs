// The requester's side of a trace request. Requests carry an app; the owner runs it and may release its answer,
// sealed to this device's key. readGrantedTrace still opens a trace under a read grant made before apps were required.
//
// An app that asks a model: --model <file> holds the JSON declaration {provider, model, calls, prompt_bytes,
// reply_tokens}, and --model-key-file <file> your own key at that provider (make one for this, with a small
// spending limit). The key is read from the file and sent only in the request; it is never printed.
//
// Requests to one author that serve one goal go together as a set, sent once and final: request-set --set <file.json>,
// where the file holds {objective, message, requests: [{entry_id, role, app: {code, purpose}, model?}, ...]}.
// A program several requests share goes once in apps, {name: {code, purpose, model?}}; a request then gives app as
// that name, and params for what differs (the program reads them as PARAMS).
// --reader-key-file and --model-key-file apply to every request in it; the file itself holds no key.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { Wallet } from 'ethers';
import { TinyCloudNode, deserializeDelegation } from '@tinycloud/node-sdk';
import { openPart } from '../dist/trace-envelope.js';
import { openReleased } from '../dist/trace-run.js';
import { sessionExpiryFor } from '../dist/tinycloud-group-store.js';

export async function readGrantedTrace(request, privateKey, host) {
  const { grant, entry_id: id } = request, d = deserializeDelegation(grant.delegation);
  const did = 'did:pkh:eip155:1:' + new Wallet(privateKey).address;
  if (!/^[\w-]{1,160}$/.test(id) || d.delegateDID.toLowerCase() !== did.toLowerCase() ||
      !d.expiry || d.expiry.getTime() <= Date.now() || grant.host !== host || (d.host && d.host !== host) ||
      d.spaceId.split(':').slice(1,5).join(':').toLowerCase() !== grant.ownerDid.slice(4).toLowerCase() ||
      d.path !== 'router/traces/' + id + '/' || d.actions.length !== 1 || d.actions[0] !== 'tinycloud.kv/get')
    throw Error('The read grant does not match this reader, trace, storage host or owner.');
  const node = new TinyCloudNode({ privateKey, host, autoCreateSpace: false, enablePublicSpace: false,
    autoBootstrapAccount: false, includeAccountRegistryPermissions: false });
  await node.signIn();
  try {
    const access = await node.useDelegation({ ...d, host, expiry: sessionExpiryFor(d.expiry) });
    return await openGrantedTrace(access, grant, id, privateKey);
  } finally { await node.signOut(); }
}

export async function openGrantedTrace(access, grant, id, privateKey) {
  const get = async path => {
    const r = await access.kv.get(path, { source: 'network' });
    if (!r.ok || r.data.data == null) throw Error('TinyCloud refused the read or this trace is incomplete.');
    return r.data.data;
  };
  const raw = await get('meta'), record = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const meta = record.full;
  if (record.v !== 1 || record.entryId !== id || record.ownerDid.toLowerCase() !== grant.ownerDid.toLowerCase() ||
      (record.upload && !/^[\w-]{1,160}$/.test(record.upload)) || !Number.isInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > 48)
    throw Error('The trace record is invalid.');
  const pieces = [];
  for (let i = 0; i < meta.chunks; i++) {
    const chunk = await get((record.upload ? record.upload + '/' : '') + 'full-' + String(i).padStart(3, '0'));
    if (typeof chunk !== 'string' || chunk.length > 180000) throw Error('Invalid trace chunk.');
    pieces.push(chunk);
  }
  const bytes = openPart({ ...meta, wraps: { reader: grant.wrap } }, Buffer.from(pieces.join(''), 'base64'),
    { ownerDid: record.sealedOwnerDid || record.ownerDid, entryId: id }, 'full', 'reader', privateKey);
  return gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 });
}

async function main() {
  const { values: v, positionals: [action, id] } = parseArgs({ allowPositionals: true, options: {
    'reader-key-file': {type:'string'}, 'router-key-file':{type:'string'}, router:{type:'string', default:'https://router.teleport.computer'},
    app:{type:'string'}, purpose:{type:'string'}, out:{type:'string'}, model:{type:'string'}, 'model-key-file':{type:'string'},
    set:{type:'string'},
  } });
  // Without --reader-key-file, Router hands the released answer back; with it, the answer is sealed to that key.
  const keyFile = v['reader-key-file'];
  if (action === 'keygen') {
    if (!keyFile) throw Error('Give --reader-key-file <new local key file>.');
    const wallet = Wallet.createRandom(); await writeFile(keyFile, wallet.privateKey, { flag:'wx', mode:0o600 });
    console.log(wallet.signingKey.compressedPublicKey); return;
  }
  const isSet = action === 'request-set';
  if (!['request','request-set','read','status'].includes(action) || (!id && !isSet) || !v['router-key-file'])
    throw Error('Use keygen, request <post-id> --app <file.js> --purpose <one line>, request-set --set <file.json>, status <request-id>, or read <request-id> --out <new file>.');
  if (action === 'request' && (!v.app || !v.purpose)) throw Error('A request carries an app: give --app <file.js> defining analyze(trace, info), and --purpose <one line>.');
  if (isSet && (!v.set || v.app || v.model)) throw Error('A set comes from one file: give --set <file.json> holding {objective, message, requests}, with each app and model declaration inside it.');
  if (action === 'read' && !v.out) throw Error('Use --out <new file> for the released answer.');
  if (!isSet && !!v.model !== !!v['model-key-file']) throw Error('An app that asks a model needs both --model <declaration.json> and --model-key-file <file with your key at the provider>.');
  let model, set;
  if (v.model) try { model = JSON.parse(await readFile(v.model, 'utf8')); } catch { throw Error(`${v.model} must hold the model declaration as JSON.`); }
  if (isSet) {
    try { set = JSON.parse(await readFile(v.set, 'utf8')); } catch { throw Error(`${v.set} must hold the set as JSON: {objective, message, requests}.`); }
    if (!set || typeof set !== 'object' || Array.isArray(set)) throw Error(`${v.set} must hold one JSON object: {objective, message, requests}.`);
    for (const field of Object.keys(set)) if (!['objective','message','apps','requests'].includes(field))
      throw Error(`${v.set} has a field this tool does not send: ${field}. Keys go in --reader-key-file and --model-key-file, never in the file.`);
    const shared = set.apps && typeof set.apps === 'object' ? set.apps : {};
    const declares = Array.isArray(set.requests) && set.requests.some(item => item?.model || (typeof item?.app === 'string' && shared[item.app]?.model));
    if (declares !== !!v['model-key-file']) throw Error(declares ? 'Apps in this set ask a model: give --model-key-file <file with your key at the provider>.' : '--model-key-file goes only with a set whose apps declare a model.');
  }
  const modelKey = v['model-key-file'] ? (await readFile(v['model-key-file'], 'utf8')).trim() : undefined;
  const privateKey = keyFile ? (await readFile(keyFile,'utf8')).trim() : null;
  const key = (await readFile(v['router-key-file'],'utf8')).trim();
  const base = new URL(v.router);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost','127.0.0.1'].includes(base.hostname))) throw Error('Use an HTTPS Router.');
  const answerKey = privateKey ? {answer_public_key:new Wallet(privateKey).signingKey.compressedPublicKey} : {};
  const body = isSet ? {action:'request_set', objective:set.objective, message:set.message, ...(set.apps ? {apps:set.apps} : {}), requests:set.requests, ...answerKey, ...(modelKey ? {model_key:modelKey} : {})}
    : action === 'request'
    ? {action, entry_id:id, app:{code:await readFile(v.app,'utf8'), purpose:v.purpose}, ...answerKey, ...(model ? {model, model_key:modelKey} : {})}
    : {action:'status', request_id:id};
  const r = await fetch(new URL('/api/trace-access',base), {method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body: JSON.stringify(body)});
  const request = await r.json();
  if (!r.ok) throw Error(request.error || 'Router did not accept the request.');
  if (isSet) {
    console.log(JSON.stringify({group_id:request.group?.group_id, size:request.group?.size,
      requests:(request.requests || []).map(q => ({request_id:q.request_id, entry_id:q.entry_id, state:q.state, app_hash:q.app?.hash}))}));
    return;
  }
  if (action === 'read') {
    if (request.state !== 'released') throw Error('The trace request is ' + request.state + '.');
    if (request.answer_via === 'router') {
      if (typeof request.answer_text !== 'string') throw Error('Router could not open the released answer.');
      await writeFile(v.out, request.answer_text, { flag:'wx', mode:0o600 });
    } else {
      if (!privateKey) throw Error('This answer is sealed to your key: give --reader-key-file.');
      await writeFile(v.out, openReleased(request.answer, request.run, privateKey, request.sealed_sha256), { flag:'wx', mode:0o600 });
    }
  }
  console.log(JSON.stringify({request_id:request.request_id, state:request.state, entry_id:request.entry_id, app_hash:request.app?.hash, answer_via:request.answer_via,
    ...(request.model ? {model:request.model} : {})}));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(e => { console.error(e.message); process.exitCode=1; });
