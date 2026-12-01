// The private trace behind one Router post: find it in a Claude Code or Codex session log, clean it,
// and encrypt it so that only its owner's key opens it.
//
// A trace is normally the part of the session that led to the post: every kept record after the
// session's previous post (or its start) up to the result of this post's write call. These automatic
// slices split a session cleanly. An author can also bind a post to lines of an earlier session
// (bindCheck below, capture-traces.mjs --bind). A bound range may overlap an automatic slice or
// another bound range, so two traces can hold the same record; nothing here relies on slices being
// disjoint.
//
// The envelope is the same format as server/src/trace-envelope.ts; server/src/trace-capture.test.ts
// checks the two against each other. Node built-ins only, so the plugin needs no install step.
import { createCipheriv, createDecipheriv, createECDH, createHash, createPublicKey, hkdfSync, randomBytes, verify, ECDH } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { open } from 'node:fs/promises';

// ── Envelope ────────────────────────────────────────────────────────────────────────────

const b64 = b => Buffer.from(b).toString('base64url');
function unb64(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid trace envelope encoding');
  const out = Buffer.from(value, 'base64url');
  if (out.toString('base64url') !== value || (length !== undefined && out.length !== length)) throw new Error('Invalid trace envelope field');
  return out;
}
export const sha256Hex = b => createHash('sha256').update(b).digest('hex');

/** Compressed secp256k1 public key, 0x-prefixed. Accepts compressed or uncompressed input. */
export function compressPublicKey(publicKey) {
  const raw = Buffer.from(String(publicKey).replace(/^0x/, ''), 'hex');
  if (raw.length !== 33 && raw.length !== 65) throw new Error('Expected a secp256k1 public key');
  return '0x' + Buffer.from(ECDH.convertKey(raw, 'secp256k1', undefined, undefined, 'compressed')).toString('hex');
}
export function publicKeyOf(privateKey) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('Expected a 32-byte hex private key');
  const ecdh = createECDH('secp256k1'); ecdh.setPrivateKey(Buffer.from(privateKey.slice(2), 'hex'));
  return '0x' + ecdh.getPublicKey('hex', 'compressed');
}

/** Router relays this certificate. Only a signature under the locally pinned account
 * key authorizes capture to encrypt a second copy of the per-note key. */
export function verifiedAgentKey(cert, ownerDid, space, accountPublicKey) {
  if (!cert) return null;
  const account = compressPublicKey(accountPublicKey);
  if (!/^0x(?:02|03)[a-f0-9]{64}$/.test(cert.publicKey) || cert.publicKey === account || !/^0x[a-f0-9]{130}$/.test(cert.signature))
    throw Error('Invalid trace agent key certificate.');
  const point = ECDH.convertKey(Buffer.from(account.slice(2), 'hex'), 'secp256k1');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'secp256k1',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  const message = JSON.stringify(['teleport-router/trace-agent-public/v1', ownerDid.toLowerCase(), space, account, cert.publicKey]);
  if (!verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(cert.signature.slice(2, 130), 'hex')))
    throw Error('The trace agent key was not signed by your pinned account key.');
  return cert.publicKey;
}

const partAAD = (c, part) => Buffer.from(JSON.stringify(['teleport-router/trace/v1', c.ownerDid.toLowerCase(), c.entryId, part]));
const wrapAAD = (c, part, role, recipient, ephemeral) =>
  Buffer.from(JSON.stringify(['teleport-router/trace-wrap/v1', c.ownerDid.toLowerCase(), c.entryId, part, role, recipient, ephemeral]));
const kek = (secret, aad) => Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(32), aad, 32));

/** Encrypt one part of a trace and wrap its key for each recipient. Returns the record Router stores and the ciphertext. */
function sealFor(plaintext, context, part, recipients) {
  const contentKey = randomBytes(32), nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', contentKey, nonce, { authTagLength: 16 });
  cipher.setAAD(partAAD(context, part));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wraps = {};
  for (const [role, publicKey] of Object.entries(recipients)) {
    const recipient = compressPublicKey(publicKey);
    const ephemeral = createECDH('secp256k1'); ephemeral.generateKeys();
    const ephemeralPublicKey = '0x' + ephemeral.getPublicKey('hex', 'compressed');
    const aad = wrapAAD(context, part, role, recipient, ephemeralPublicKey);
    const wrapNonce = randomBytes(12);
    const wrapper = createCipheriv('aes-256-gcm', kek(ephemeral.computeSecret(Buffer.from(recipient.slice(2), 'hex')), aad), wrapNonce, { authTagLength: 16 });
    wrapper.setAAD(aad);
    const wrapped = Buffer.concat([wrapper.update(contentKey), wrapper.final()]);
    wraps[role] = { ephemeralPublicKey, nonce: b64(wrapNonce), ciphertext: b64(wrapped), tag: b64(wrapper.getAuthTag()) };
  }
  contentKey.fill(0);
  return { meta: { nonce: b64(nonce), tag: b64(tag), sha256: sha256Hex(ciphertext), bytes: ciphertext.length, wraps }, ciphertext };
}

/** Encrypt the full record for its owner and, if paired, the owner's dedicated trace key. */
export const sealFull = (plaintext, context, ownerPublicKey, agentPublicKey) =>
  sealFor(plaintext, context, 'full', { owner: ownerPublicKey, ...(agentPublicKey ? { agent: agentPublicKey } : {}) });

/** Encrypt the shorter extraction copy for its owner and for the insights enclave's release key. The enclave
 * opens it only in a run its owner authorizes, and the owner should wrap only to a key they checked. */
export const sealDerived = (plaintext, context, ownerPublicKey, releasePublicKey) =>
  sealFor(plaintext, context, 'derived', { owner: ownerPublicKey, release: releasePublicKey });

/** The owner opens their own record. Throws if the key, the post or the ciphertext does not match. */
export function openFull(meta, ciphertext, context, ownerPrivateKey) {
  if (sha256Hex(ciphertext) !== meta.sha256 || ciphertext.length !== meta.bytes) throw new Error('Trace ciphertext does not match its record');
  const wrap = meta.wraps?.owner;
  if (!wrap || !/^0x(?:02|03)[0-9a-f]{64}$/.test(wrap.ephemeralPublicKey || '')) throw new Error('This trace is not wrapped for an owner key');
  const ecdh = createECDH('secp256k1'); ecdh.setPrivateKey(Buffer.from(ownerPrivateKey.replace(/^0x/, ''), 'hex'));
  const recipient = '0x' + ecdh.getPublicKey('hex', 'compressed');
  const aad = wrapAAD(context, 'full', 'owner', recipient, wrap.ephemeralPublicKey);
  const unwrapper = createDecipheriv('aes-256-gcm', kek(ecdh.computeSecret(Buffer.from(wrap.ephemeralPublicKey.slice(2), 'hex')), aad), unb64(wrap.nonce, 12), { authTagLength: 16 });
  unwrapper.setAAD(aad); unwrapper.setAuthTag(unb64(wrap.tag, 16));
  const contentKey = Buffer.concat([unwrapper.update(unb64(wrap.ciphertext, 32)), unwrapper.final()]);
  try {
    const decipher = createDecipheriv('aes-256-gcm', contentKey, unb64(meta.nonce, 12), { authTagLength: 16 });
    decipher.setAAD(partAAD(context, 'full')); decipher.setAuthTag(unb64(meta.tag, 16));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally { contentKey.fill(0); }
}

// ── Finding posts in a session log ──────────────────────────────────────────────────────

const WRITE_TOOL = /(?:^|__)(?:router_write_entry|write_to_shared_notebook)$/;
const WRITE_HINTS = ['router_write_entry', 'write_to_shared_notebook', 'channel_', 'skill_'];
export const mentionsRouterWrite = text => WRITE_HINTS.some(h => text.includes(h));
// Router's generated skills create a post only when the agent submits a result.
function isWrite(name, args) {
  return WRITE_TOOL.test(name) || /^(?:mcp__[\w-]*(?:router|teleport)[\w-]*__)?(?:skill_|channel_)[\w-]+$/i.test(name)
    && typeof args?.result === 'string' && args.result.length > 0;
}
/**
 * Tools whose results are never uploaded, even encrypted: each owner lists their own, as tool-name
 * prefixes such as "mcp__diary__". Matched anywhere in the tool name. None by default.
 */
export const NEVER_UPLOAD_TOOLS = [];
/** Record types that carry the conversation. Bookkeeping records (request logs, file snapshots, queue state, token counts) are left out. */
const KEPT_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'summary']);
// Codex wraps everything in { type, payload }. Model input and output are response_item records; an MCP call and its
// result are one item_completed record. Command output appears in both, so only the response_item copy is kept.
const codexMcpCall = record => record?.type === 'event_msg' && record.payload?.type === 'item_completed' && record.payload.item?.type === 'McpToolCall' ? record.payload.item : null;
const keptRecord = record => KEPT_TYPES.has(record.type) || record.type === 'response_item' || record.type === 'compacted' || !!codexMcpCall(record);
const typeLabel = record => record.payload && typeof record.payload.type === 'string' ? `${record.type}/${record.payload.type}` : record.type || 'unknown';
/** "mcp__diary__" also names the Codex MCP server "diary". */
const serverOf = pattern => /^mcp__([A-Za-z0-9-]+)__/.exec(pattern)?.[1] || null;
const mentionsTool = (raw, pattern) => raw.includes(pattern) || (serverOf(pattern) !== null && raw.includes(`"server":"${serverOf(pattern)}"`));
/** Whether a log could contain a call to a never-upload tool. A cheap test before reading it line by line. */
export const mentionsNeverUpload = (text, patterns) => patterns.some(p => mentionsTool(text, p));

const parse = raw => { try { return JSON.parse(raw); } catch { return null; } };
const blocksOf = record => Array.isArray(record?.message?.content) ? record.message.content.filter(b => b && typeof b === 'object') : [];
const resultText = block => typeof block.content === 'string' ? block.content
  : Array.isArray(block.content) ? block.content.map(c => (c && typeof c.text === 'string') ? c.text : '').join('') : '';

// Router answers a write with a receipt. Depending on the client it arrives as structured content,
// as JSON text, or as a written notice with an "Entry ID:" line and a review link.
function entryIdFrom(text, structured) {
  const parsed = parse(text);
  for (const id of [structured?.receipt?.entry_id, structured?.entry_id, parsed?.receipt?.entry_id, parsed?.entry_id])
    if (typeof id === 'string' && /^[\w-]{1,160}$/.test(id)) return id;
  return /"entry_id"\s*:\s*"([\w-]{1,160})"/.exec(text)?.[1]
    || /^Entry ID:\s*([\w-]{1,160})\s*$/m.exec(text)?.[1]
    || /\/e\/([\w-]{1,160})#manage/.exec(text)?.[1] || null;
}

/**
 * One item per successful Router write in a session log, in order.
 * `lines` are the raw JSONL lines. A post's slice is lines [firstLine, lastLine], inclusive.
 *
 * `tool` is the full name of the write tool that made the post, for example
 * "mcp__plugin_teleport-router_router__router_write_entry" (Claude Code) or "mcp__router__router_write_entry" (Codex).
 * `withheld` marks posts whose trace must not be uploaded:
 *   - from the first call to a never-upload tool onward, because later slices may quote what it returned
 *   - the whole log, when it belongs to a session started by one that made such a call (`excludedSessions`)
 *   - the whole log, when it opens with a summary of an earlier session, whose history cannot be checked
 * `sessionId`, `parentSessionId` and `calledNeverUpload` let the caller carry exclusions from log to log.
 */
export function findPosts(lines, { neverUpload = NEVER_UPLOAD_TOOLS, excludedSessions = new Set(), fileName = '' } = {}) {
  const finder = postFinder({ neverUpload, excludedSessions, origin: sessionOrigin(lines, fileName) });
  for (let i = 0; i < lines.length; i++) finder.push(lines[i], i);
  return finder.result();
}

/**
 * findPosts one line at a time, for logs too large to hold: push every line in order (`i` counts from 0), then
 * call result(). `origin` is sessionOrigin of the same log (originReader gives it without holding the log).
 * `posts` grows as each post's last line is pushed.
 */
export function postFinder({ neverUpload = NEVER_UPLOAD_TOOLS, excludedSessions = new Set(), origin }) {
  const posts = [], pending = new Map();
  let withheld = origin.startsFromSummary ? 'the session log opens with a summary of an earlier session that cannot be checked'
    : origin.parentSessionId && excludedSessions.has(origin.parentSessionId) ? 'a session this one descends from called a tool whose results are never uploaded, or its log has not been read so that cannot be ruled out' : null;
  let first = 0, previous = null, failed = 0, unrecognized = 0, calledNeverUpload = false;
  const never = name => { const hit = neverUpload.find(p => name.includes(p)); if (hit) { calledNeverUpload = true; withheld ||= `the session called ${hit}, whose results are never uploaded`; } };
  const push = (raw, i) => {
    const mentionsWrite = mentionsRouterWrite(raw);
    const mentionsNever = !calledNeverUpload && neverUpload.some(p => mentionsTool(raw, p));
    let mentionsPending = false;
    if (pending.size) for (const id of pending.keys()) if (raw.includes(id)) { mentionsPending = true; break; }
    if (!mentionsWrite && !mentionsNever && !mentionsPending) return;
    const record = parse(raw);
    const call = codexMcpCall(record);
    if (call) {
      const name = `mcp__${call.server}__${call.tool}`;
      never(name);
      if (isWrite(name, typeof call.arguments === 'string' ? parse(call.arguments) : call.arguments)) {
        const text = (Array.isArray(call.result?.content) ? call.result.content : []).map(c => (c && typeof c.text === 'string') ? c.text : '').join('');
        const bad = call.status !== 'completed' || call.error || call.result?.isError || call.result?.is_error;
        const entryId = bad ? null : entryIdFrom(text, call.result?.structuredContent);
        if (!entryId) { bad ? failed++ : unrecognized++; return; }
        posts.push({ entryId, agent: 'codex', tool: name, firstLine: first, lastLine: i, previousEntryId: previous, sessionId: record.payload.thread_id || origin.sessionId,
          postedAt: record.timestamp || null, withheld });
        first = i + 1; previous = entryId;
      }
      return;
    }
    for (const block of blocksOf(record)) {
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        never(block.name);
        if (isWrite(block.name, block.input) && typeof block.id === 'string') pending.set(block.id, { line: i, tool: block.name });
      } else if (block.type === 'tool_result' && pending.has(block.tool_use_id)) {
        const tool = pending.get(block.tool_use_id).tool;
        pending.delete(block.tool_use_id);
        const entryId = block.is_error ? null : entryIdFrom(resultText(block), record.mcpMeta?.structuredContent ?? record.toolUseResult?.structuredContent);
        if (!entryId) { block.is_error ? failed++ : unrecognized++; continue; }
        posts.push({ entryId, agent: 'claude-code', tool, firstLine: first, lastLine: i, previousEntryId: previous, sessionId: record.sessionId || origin.sessionId,
          postedAt: record.timestamp || null, withheld });
        first = i + 1; previous = entryId;
      }
    }
  };
  const result = () => ({ posts, failedWrites: failed, unrecognizedResults: unrecognized, unanswered: pending.size,
    sessionId: origin.sessionId, logSessionId: origin.logSessionId, parentSessionId: origin.parentSessionId, calledNeverUpload, startsFromSummary: origin.startsFromSummary });
  return { push, result, posts };
}

// ── Finding a post by the write that carried it ──────────────────────────────────────────
// A post written through another Router connection can reach this Router as a copy, under an ID its session never
// saw: a connection that copies each post to several Router servers may send the copy only after its own wait. No
// receipt in the session names that ID, so the write that carried it is looked for instead: a call to a Router write
// tool, whatever its connection is called, that succeeded and whose answer is Router's receipt for the post or whose
// input holds the post's text. Text is evidence, not proof, and a post gets one trace, written once: the capture
// script only proposes such a write, for the person to bind (--bind) if it is the session that led to the post.

const CARRIER_TOOL = /(?:^|__)(?:router_write_entry|router_write|write_to_shared_notebook)$/;
const CARRIER_HINTS = ['router_write', 'write_to_shared_notebook', 'channel_', 'skill_'];
const carries = (name, args) => CARRIER_TOOL.test(name) || isWrite(name, args);
/**
 * When a write may have carried a post, relative to the time its ID gives: one holding its text from 14 days before
 * up to 10 minutes after (the copy can arrive after a wait); one answered with its receipt within 10 minutes either
 * side. A write or post whose time cannot be read carries nothing.
 */
export const CARRIER_WINDOW = { beforeMs: 14 * 86_400_000, afterMs: 10 * 60_000, idMs: 10 * 60_000 };
const squash = text => String(text).normalize('NFC').replace(/\s+/g, ' ').trim();
function stringsIn(value, out = [], depth = 0) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object' && depth < 8) for (const v of Object.values(value)) stringsIn(v, out, depth + 1);
  return out;
}
/** The time at the start of a Router entry ID (milliseconds, in base 36), or null when it does not read as one. */
export function entryIdTime(entryId) {
  const at = parseInt(String(entryId).split('-')[0], 36);
  return Number.isFinite(at) && at >= Date.UTC(2024, 0, 1) && at <= Date.now() + 86_400_000 ? at : null;
}
/**
 * The post a write's answer is Router's receipt for: only an entry ID at the top level of the answer's JSON or its
 * structured content (receipt.entry_id, or entry_id), never one nested deeper or merely written in the text, which
 * may name another post (one it replies to, say).
 */
function receiptOf(text, structured) {
  for (const r of [structured, parse(text)]) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const id = r.receipt && typeof r.receipt === 'object' ? r.receipt.entry_id : r.entry_id;
    if (typeof id === 'string' && /^[\w-]{1,160}$/.test(id)) return id;
  }
  return null;
}
/** The longest text a write's input shares with a (squashed) post, as {chars, text}; chars is 0 under the threshold. */
function carried(post, input) {
  let best = { chars: 0, text: '' };
  for (const s of stringsIn(input)) {
    const t = squash(s);
    if (t.length < 40) continue;
    const shared = post.includes(t) ? t : t.includes(post) ? post : '';
    if (shared.length > best.chars) best = { chars: shared.length, text: shared };
  }
  return best.chars >= 40 && (best.chars >= 200 || best.chars >= 0.6 * post.length) ? best : { chars: 0, text: '' };
}
/**
 * How many characters of a post's text one write carried word for word, any run of whitespace counting as one
 * space: the longest string in the write's input that the post's text contains, or the whole post when such a
 * string contains it. 0 when that is under 40 characters, or under both 200 characters and 60% of the post.
 */
export const textCarried = (postText, input) => carried(squash(postText), input).chars;

/**
 * The writes in one session log that may have carried any of several posts, given as {entryId, text}. Push every
 * line in order (`i` counts from 0), then result() maps each entry ID to its writes, in order: {how: 'id' when the
 * answer is Router's receipt for the post (see receiptOf), else 'text'; chars and excerpt, how much of its
 * text the input carried (see textCarried) and the start of that text; tool; callId; at, the timestamp of the record
 * that holds the answer, as the log wrote it; firstLine, lastLine}. A write that failed is none of them, and neither
 * is one whose answer only mentions the ID. The lines are what a trace of the post would hold: from the line after
 * the log's previous write that succeeded (or the first line) to the line of its answer.
 */
export function carrierFinder(targets) {
  const want = targets.map(t => ({ entryId: t.entryId, post: squash(t.text || ''), at: entryIdTime(t.entryId), found: [] }));
  const pending = new Map();
  let first = 0;
  function consider(w, line) {
    const when = Date.parse(w.at), receiptFor = receiptOf(w.answer, w.structured);
    for (const t of want) {
      if (t.at === null || !Number.isFinite(when)) continue;
      const named = receiptFor === t.entryId && Math.abs(when - t.at) <= CARRIER_WINDOW.idMs;
      const text = t.post && when >= t.at - CARRIER_WINDOW.beforeMs && when <= t.at + CARRIER_WINDOW.afterMs ? carried(t.post, w.input) : { chars: 0, text: '' };
      if (named || text.chars) t.found.push({ how: named ? 'id' : 'text', chars: text.chars, excerpt: text.text.slice(0, 160), tool: w.tool, callId: w.callId,
        at: String(w.at), firstLine: first, lastLine: line });
    }
    first = line + 1;
  }
  const push = (raw, i) => {
    let relevant = CARRIER_HINTS.some(h => raw.includes(h));
    if (!relevant && pending.size) for (const id of pending.keys()) if (raw.includes(id)) { relevant = true; break; }
    if (!relevant) return;
    const record = parse(raw);
    const call = codexMcpCall(record);
    if (call) {
      const name = `mcp__${call.server}__${call.tool}`, args = typeof call.arguments === 'string' ? parse(call.arguments) : call.arguments;
      if (!carries(name, args) || call.status !== 'completed' || call.error || call.result?.isError || call.result?.is_error) return;
      const answer = (Array.isArray(call.result?.content) ? call.result.content : []).map(c => (c && typeof c.text === 'string') ? c.text : '').join('');
      consider({ tool: name, callId: typeof call.id === 'string' ? call.id : null, at: record.timestamp, input: args,
        answer, structured: call.result?.structuredContent }, i);
      return;
    }
    for (const block of blocksOf(record)) {
      if (block.type === 'tool_use' && typeof block.name === 'string' && typeof block.id === 'string') {
        if (carries(block.name, block.input)) pending.set(block.id, { tool: block.name, input: block.input, at: record.timestamp });
      } else if (block.type === 'tool_result' && pending.has(block.tool_use_id)) {
        const w = pending.get(block.tool_use_id);
        pending.delete(block.tool_use_id);
        if (block.is_error) continue;
        consider({ ...w, at: record.timestamp ?? w.at, callId: block.tool_use_id, answer: resultText(block),
          structured: record.mcpMeta?.structuredContent ?? record.toolUseResult?.structuredContent }, i);
      }
    }
  };
  return { push, result: () => new Map(want.map(t => [t.entryId, t.found])) };
}

/**
 * Of the writes found for one post in all the logs read ({...write, path, mtimeMs}), the one to propose: the only
 * one answered with its receipt, or else the one that carried the most of its text, when that is at least half as
 * much again as the most any write in another log carried. Within one log, the first of equal writes, so that the
 * lines proposed hold the work that led to the text. The same call read in two logs (a resumed session repeats its
 * history) counts once, in the log that changed first.
 * Returns {write}, or {closest: up to three writes for the person to choose between}, or {} when none carried it.
 */
export function chooseCarrier(found) {
  const calls = new Map();
  for (const f of found) {
    const key = f.callId ? `call ${f.callId}` : `line ${f.path} ${f.lastLine}`, was = calls.get(key);
    if (!was || f.mtimeMs < was.mtimeMs) calls.set(key, f);
  }
  const all = [...calls.values()], named = all.filter(f => f.how === 'id');
  if (named.length === 1) return { write: named[0] };
  if (named.length > 1) return { closest: named.slice(0, 3) };
  const best = new Map();
  for (const f of all) {
    const was = best.get(f.path);
    if (!was || f.chars > was.chars || (f.chars === was.chars && f.lastLine < was.lastLine)) best.set(f.path, f);
  }
  const ranked = [...best.values()].sort((a, b) => b.chars - a.chars);
  if (!ranked.length) return {};
  if (ranked.length > 1 && ranked[0].chars < 1.5 * ranked[1].chars) return { closest: ranked.slice(0, 3) };
  return { write: ranked[0] };
}

/**
 * Which session a log belongs to, which session started it, and whether it opens with carried-over history.
 * `logSessionId` names this log itself; a caller that records it with `parentSessionId` for every log can
 * follow exclusions through any number of generations.
 */
export function sessionOrigin(lines, fileName = '') {
  const reader = originReader(fileName);
  if (!lines.length) reader.push('');
  for (let i = 0; i < lines.length && !reader.done; i++) reader.push(lines[i]);
  return reader.result();
}

/**
 * sessionOrigin one line at a time: push the log's lines in order until `done` (at most its first 5000), then
 * call result(). Only the first lines are read, so a caller can stop reading the log there.
 */
export function originReader(fileName = '') {
  let at = 0, codex = null, sessionId = null, startsFromSummary = false, conversation = false;
  const reader = {
    done: false,
    push(raw) {
      if (reader.done) return;
      const i = at++;
      if (i >= 5000) { reader.done = true; return; }
      if (i === 0) {
        const meta = parse(raw);
        if (meta?.type === 'session_meta') { codex = meta.payload || {}; return; }   // Codex
      }
      if (codex) {
        if (raw.includes('"type":"compacted"') && parse(raw)?.type === 'compacted') { startsFromSummary = true; reader.done = true; }
        else if (raw.includes('"type":"response_item"') && parse(raw)?.type === 'response_item') reader.done = true;
        return;
      }
      if (!sessionId && raw.includes('"sessionId"')) sessionId = parse(raw)?.sessionId || null;
      if (!/"type":"(?:user|assistant|summary)"/.test(raw)) return;
      const record = parse(raw);
      if (!record || !['user', 'assistant', 'summary'].includes(record.type)) return;
      sessionId ||= record.sessionId || null;
      startsFromSummary = record.type === 'summary' || record.isCompactSummary === true;
      conversation = true;
      reader.done = true;
    },
    // `kind` is 'codex', 'claude-code', or null for a file that is neither kind of session log.
    result() {
      if (codex) {
        const id = codex.id || codex.session_id || null;
        return { kind: 'codex', sessionId: id, logSessionId: id, parentSessionId: codex.parent_thread_id || null, startsFromSummary };
      }
      // A Claude Code subagent's log carries the session ID of the session that started it, under its own file name.
      const stem = fileName.replace(/\.jsonl$/, '');
      const subagent = !!(stem && sessionId && stem !== sessionId);
      return { kind: conversation && sessionId ? 'claude-code' : null, sessionId, logSessionId: subagent ? stem : sessionId, parentSessionId: subagent ? sessionId : null, startsFromSummary };
    },
  };
  return reader;
}

/**
 * Calls `onLine(line, i)` for each line of a file, the same lines as `(await readFile(path, 'utf8')).split('\n')`,
 * without holding the file: only the line being read is in memory. Stops early when `onLine` returns true (or a
 * promise of true, which is awaited before the next line). Returns the number of lines read. A file that cannot
 * be opened rejects with the open error (err.code ENOENT, ...).
 */
export async function eachLine(path, onLine) {
  const handle = await open(path, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    let parts = [], i = 0;
    const emit = tail => {
      const line = (parts.length ? Buffer.concat([...parts, tail]) : tail).toString('utf8');
      parts = [];
      return onLine(line, i++);
    };
    const stop = async r => (r && typeof r.then === 'function' ? await r : r) === true;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
        const r = emit(data.subarray(start, nl));
        start = nl + 1;
        if (r === true || (r && typeof r.then === 'function' && await stop(r))) return i;
      }
      if (start < bytesRead) parts.push(Buffer.from(data.subarray(start)));   // copied: the chunk is reused
    }
    await stop(emit(Buffer.alloc(0)));   // the last line, empty when the file ends with a newline
    return i;
  } finally { await handle.close(); }
}

/**
 * SHA-256 of lines [first, last] joined with "\n", for several such ranges, fed one line at a time
 * (the same digest as sha256(lines.slice(first, last + 1).join('\n'))). `digest(range)` once the last line is fed.
 */
export function sliceHasher(ranges) {
  const hashes = new Map(ranges.map(r => [r, createHash('sha256')]));
  const waiting = [...ranges].sort((a, b) => a.first - b.first), active = new Set();
  let next = 0;
  return {
    push(line, i) {
      while (next < waiting.length && waiting[next].first <= i) active.add(waiting[next++]);
      for (const r of active) {
        if (i > r.last) { active.delete(r); continue; }
        hashes.get(r).update(i > r.first ? '\n' + line : line);
      }
    },
    digest: r => hashes.get(r).digest('hex'),
  };
}

// ── Earlier sessions: listing them, and binding a post to some of their lines ───────────────

/** A record's own timestamp, parsed only from lines that may have one. */
const timestampOf = raw => { const t = raw.includes('"timestamp"') ? parse(raw)?.timestamp : null; return typeof t === 'string' ? t : null; };
/** The tool calls a record makes, as full tool names: a Claude Code tool_use, a Codex MCP call (mcp__server__tool)
 *  or a Codex function, custom tool or shell call. */
function toolCallsOf(record) {
  const call = codexMcpCall(record);
  if (call) return [`mcp__${call.server}__${call.tool}`];
  if (record?.type === 'response_item' && ['function_call', 'custom_tool_call', 'local_shell_call'].includes(record.payload?.type))
    return [String(record.payload.name || record.payload.type)];
  return blocksOf(record).filter(b => b.type === 'tool_use' && typeof b.name === 'string').map(b => b.name);
}
const CALL_HINTS = ['"tool_use"', 'McpToolCall', 'function_call', 'custom_tool_call', 'local_shell_call'];
/** The first never-upload pattern a line's tool calls match, read only when the line mentions one. */
function neverUploadIn(raw, neverUpload) {
  if (!neverUpload.length || !neverUpload.some(p => mentionsTool(raw, p))) return null;
  for (const name of toolCallsOf(parse(raw))) { const hit = neverUpload.find(p => name.includes(p)); if (hit) return hit; }
  return null;
}
/** A turn written by the person: Claude Code user text that is not a tool result, metadata or carried-over summary;
 *  in Codex, a user_message event. */
function personTurn(record) {
  if (record?.type === 'event_msg') return record.payload?.type === 'user_message';
  if (record?.type !== 'user' || record.isMeta || record.isCompactSummary) return false;
  const content = record.message?.content;
  return typeof content === 'string' ? content.length > 0 : blocksOf(record).some(b => b.type === 'text');
}

/**
 * What an agent choosing earlier sessions needs to know about one log, read one line at a time (push every line in
 * order, then result()). Computed locally; nothing is sent. Line numbers in the result count from 1.
 */
export function sessionReader(fileName = '', { neverUpload = NEVER_UPLOAD_TOOLS } = {}) {
  const origin = originReader(fileName);
  const finder = postFinder({ neverUpload: [], origin: { sessionId: null, logSessionId: null, parentSessionId: null, startsFromSummary: false } });
  let count = 0, lastEmpty = false, firstTimestamp = null, lastStamped = null, personTurns = 0, toolCalls = 0, never = null;
  return {
    push(raw, i) {
      origin.push(raw);
      finder.push(raw, i);
      count = i + 1;
      lastEmpty = raw.length === 0;
      // Only the first stamped record is parsed for its time here, and the last one at the end.
      if (raw.includes('"timestamp"')) { if (firstTimestamp === null) firstTimestamp = timestampOf(raw); lastStamped = raw; }
      const hit = never ? null : neverUploadIn(raw, neverUpload);
      if (hit) never = { line: i + 1, tool: hit };
      if (!CALL_HINTS.some(h => raw.includes(h)) && !/"type":"user"|user_message/.test(raw)) return;
      const record = parse(raw);
      if (!record) return;
      if (personTurn(record)) personTurns++;
      // An MCP call Codex also records as a function call is counted once, from its item_completed record.
      toolCalls += toolCallsOf(record).filter(name => !(record.type === 'response_item' && name.startsWith('mcp__'))).length;
    },
    result() {
      const o = origin.result();
      // The lines a person would count: a final empty line after the last newline is not one.
      return { ...o, lines: lastEmpty ? count - 1 : count, firstTimestamp, lastTimestamp: lastStamped === null ? null : timestampOf(lastStamped), personTurns, toolCalls,
        posts: finder.result().posts.map(p => p.entryId), neverUpload: never };
    },
  };
}

/**
 * Checks lines [first, last] (counted from 0, inclusive) of a session log that an author binds a post to. Push the
 * log's lines in order from line 0; push() returns true once `last` is read, and the rest of the log is not needed.
 * Returns the range's fingerprint (SHA-256 of the raw lines joined with "\n", as for an automatic slice), how many
 * lines in it hold a record, the timestamps of its first and last records, and the first call to a never-upload tool
 * in the range or anywhere before it, which withholds the post.
 */
export function bindCheck({ first, last, neverUpload = NEVER_UPLOAD_TOOLS }) {
  const hash = createHash('sha256');
  let records = 0, workFrom = null, lastStamped = null, never = null, reached = -1;
  return {
    push(raw, i) {
      if (i > last) return true;
      reached = i;
      const hit = never ? null : neverUploadIn(raw, neverUpload);
      if (hit) never = { line: i + 1, tool: hit };
      if (i >= first) {
        hash.update(i > first ? '\n' + raw : raw);
        const text = raw.trim();
        if (text.startsWith('{') && text.endsWith('}')) {
          records++;
          if (raw.includes('"timestamp"')) { if (workFrom === null) workFrom = timestampOf(raw); lastStamped = raw; }
        }
      }
      return i >= last;
    },
    result: () => ({ complete: reached >= last, sha256: hash.digest('hex'), records, workFrom, workTo: lastStamped === null ? null : timestampOf(lastStamped), neverUpload: never }),
  };
}

// ── Cleaning ────────────────────────────────────────────────────────────────────────────

const REMOVED = '[secret removed]';
// Best effort. Encryption to the owner's key is what protects the record; this keeps
// credentials out of it so that reading or later sharing a trace does not leak them.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bRD-PAIR-[A-Za-z0-9_-]{16,}/g,
  /\brdg1\.[A-Za-z0-9._-]{16,}/g,
  /\b0x[0-9a-fA-F]{64}\b/g,
];
// A name that says "this is a credential", then its value. Keeps the name, removes the value.
const NAMED_SECRET = /((?:secret[_-]?key|api[_-]?key|model[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token)\\?["']?\s*[:=]\s*\\?["']?)([^\s"'\\&,;<>)}\]]{8,})/gi;
const URL_SECRET = /([?&](?:key|secret_key|token|access_token|api_key|invite_token)=)([^&\s"'\\<>)]{8,})/gi;
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/g;

export function scrubText(text, extraSecrets = []) {
  let count = 0, out = text;
  for (const secret of extraSecrets) {
    if (typeof secret !== 'string' || secret.length < 12 || !out.includes(secret)) continue;
    count += out.split(secret).length - 1; out = out.split(secret).join(REMOVED);
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, () => { count++; return REMOVED; });
  for (const pattern of [NAMED_SECRET, URL_SECRET, BEARER]) out = out.replace(pattern, (m, lead, value) => value === REMOVED || value.startsWith('[secret') ? m : (count++, lead + REMOVED));
  return { text: out, count };
}

// A requester's own key at a model provider travels in router_trace_access's model_key field. Wherever the call is
// recorded (a Claude Code tool_use, a Codex MCP call or function call), the field is replaced, whatever the key looks like.
const TRACE_ACCESS_TOOL = /router_trace_access$/;
function withoutModelKey(value, stats) {
  const replace = args => {
    if (typeof args === 'string') {
      const parsed = parse(args);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.model_key === undefined) return args;
      stats.secrets_removed++;
      return JSON.stringify({ ...parsed, model_key: REMOVED });
    }
    if (!args || typeof args !== 'object' || Array.isArray(args) || args.model_key === undefined) return args;
    stats.secrets_removed++;
    return { ...args, model_key: REMOVED };
  };
  const named = name => typeof name === 'string' && TRACE_ACCESS_TOOL.test(name);
  if (value.type === 'tool_use' && named(value.name)) return { ...value, input: replace(value.input) };
  if (value.type === 'McpToolCall' && named(value.tool)) return { ...value, arguments: replace(value.arguments) };
  if (value.type === 'function_call' && named(value.name)) return { ...value, arguments: replace(value.arguments) };
  return value;
}

function deepStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(v => deepStrings(v, fn));
  if (value && typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[k] = deepStrings(v, fn); return out; }
  return value;
}

/**
 * Clean the parsed records of one slice. Returns new records and counts; the input is not changed.
 *   - bookkeeping record types are left out
 *   - provider ciphertext (thinking signatures, redacted thinking, encrypted reasoning) is dropped
 *     wherever it is nested, including inside compacted history; nobody but the provider can read it
 *   - the duplicate copy of each tool result (toolUseResult) is dropped; the result itself stays
 *   - inline images and files are replaced by their size
 *   - credentials it recognises are replaced by a marker (best effort)
 *   - the model_key field of a call to router_trace_access is replaced by a marker, always
 */
export function cleanRecords(records, { extraSecrets = [] } = {}) {
  const stats = { records_in: records.length, records_kept: 0, left_out_by_type: {}, provider_ciphertext_bytes: 0,
    duplicate_result_bytes: 0, images_removed: 0, secrets_removed: 0 };
  const clean = value => {
    if (typeof value === 'string') {
      if (value.length > 200 && /^data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(value)) { stats.images_removed++; return `[removed: inline file, ${value.length} characters]`; }
      const r = scrubText(value, extraSecrets); stats.secrets_removed += r.count; return r.text;
    }
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    if (value.type === 'redacted_thinking') { stats.provider_ciphertext_bytes += String(value.data || '').length; return { type: 'redacted_thinking', removed: 'provider ciphertext' }; }
    if (value.type === 'image' && value.source && typeof value.source.data === 'string') { stats.images_removed++; return { type: 'image', removed: `image, ${value.source.data.length} base64 characters` }; }
    value = withoutModelKey(value, stats);
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'encrypted_content' || (key === 'signature' && value.type === 'thinking')) { stats.provider_ciphertext_bytes += String(child || '').length; continue; }
      out[key] = clean(child);
    }
    return out;
  };
  const out = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (!keptRecord(record)) { const label = typeLabel(record); stats.left_out_by_type[label] = (stats.left_out_by_type[label] || 0) + 1; continue; }
    const copy = { ...record };
    for (const key of ['toolUseResult', 'mcpMeta']) {
      if (copy[key] !== undefined) { stats.duplicate_result_bytes += JSON.stringify(copy[key]).length; delete copy[key]; }
    }
    out.push(clean(copy));
  }
  stats.records_kept = out.length;
  return { records: out, stats };
}

// ── Building the record ─────────────────────────────────────────────────────────────────

const clip = (s, limit) => s.length <= limit ? s
  : `${s.slice(0, Math.floor(limit * 0.6))}\n[… ${s.length - limit} characters left out to fit the size limit …]\n${s.slice(-Math.floor(limit * 0.4))}`;

/**
 * The plaintext of one post's trace: gzipped JSON. Long strings are shortened, longest first,
 * only when the record would not fit `maxBytes`; what was shortened is written in the record.
 */
export function buildTrace({ post, lines, source = {}, extraSecrets = [], maxBytes = 5_000_000 }) {
  const header = { v: 1, kind: 'router-post-trace', entry_id: post.entryId, agent: post.agent || 'claude-code', session_id: post.sessionId,
    posted_at: post.postedAt, previous_entry_id: post.previousEntryId, ...source,
    slice: { first_line: post.firstLine, last_line: post.lastLine },
    // A post its author bound to lines of an earlier session: written after the work, which ran from work_from to work_to.
    ...(post.bound ? { bound: true, bound_at: post.bound.at, work_from: post.bound.workFrom, work_to: post.bound.workTo,
      ...(post.bound.opensWithSummary ? { opens_with_summary: 'The session log opens with a summary of an earlier session, which could not be checked against the author\'s rules; the author chose these lines.' } : {}) } : {}) };
  if (post.withheld) {
    const doc = { ...header, withheld: `Not uploaded: ${post.withheld}.`, records: [] };
    return { plaintext: gzipSync(Buffer.from(JSON.stringify(doc))), summary: { withheld: true, records: 0, shortened_to: null } };
  }
  const parsed = [];
  for (let i = post.firstLine; i <= post.lastLine; i++) { const r = parse(lines[i]); if (r) parsed.push(r); }
  const cleaned = cleanRecords(parsed, { extraSecrets });
  let records = cleaned.records, shortenedTo = null, droppedOldest = 0;
  const pack = () => gzipSync(Buffer.from(JSON.stringify({ ...header,
    cleaning: { rules: 1, ...cleaned.stats, strings_shortened_to: shortenedTo, oldest_records_left_out: droppedOldest }, records })));
  let plaintext = pack();
  for (const limit of [200_000, 50_000, 10_000, 2_000]) {
    if (plaintext.length <= maxBytes) break;
    shortenedTo = limit; records = deepStrings(records, s => clip(s, limit)); plaintext = pack();
  }
  while (plaintext.length > maxBytes && records.length > 1) {
    const drop = Math.ceil(records.length / 4); droppedOldest += drop; records = records.slice(drop); plaintext = pack();
  }
  if (plaintext.length > maxBytes) throw new Error('The trace does not fit the size limit even after shortening');
  return { plaintext, summary: { withheld: false, records: records.length, shortened_to: shortenedTo, oldest_left_out: droppedOldest, ...cleaned.stats } };
}

/** Where a post's session ran: read from the log itself, never from outside it. */
export function sourceOf(lines, post) {
  if (post.agent === 'codex') {
    const meta = parse(lines[0] || '');
    const p = meta?.type === 'session_meta' ? meta.payload || {} : {};
    return { cwd: p.cwd || null, git_branch: null, agent_version: p.cli_version || null };
  }
  for (let i = post.firstLine; i <= post.lastLine; i++) {
    if (!lines[i].includes('"cwd"')) continue;
    const r = parse(lines[i]);
    if (r?.cwd) return { cwd: r.cwd, git_branch: r.gitBranch || null, agent_version: r.version || null };
  }
  return { cwd: null, git_branch: null, agent_version: null };
}

export const readTrace = plaintext => JSON.parse(gunzipSync(plaintext).toString('utf8'));

// ── Links ───────────────────────────────────────────────────────────────────────────────
//
// A pointer can carry a few links from the session behind a post, of two kinds only:
//   repo   the GitHub repository the session worked in, as https://github.com/<owner>/<name>
//   paper  a paper the session opened or the post names: arXiv, a DOI, or a page on a short list of paper hosts
// Router's copy of these rules is server/src/trace-links.ts; server/src/trace-links.test.ts checks the two agree.

export const MAX_LINK_REPOS = 2, MAX_LINK_PAPERS = 6;
const GITHUB_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
// GitHub paths that are pages of the site, not owners.
const GITHUB_NOT_OWNERS = new Set(['orgs', 'settings', 'features', 'marketplace', 'apps', 'sponsors', 'topics', 'collections', 'login', 'logout', 'about',
  'pricing', 'enterprise', 'explore', 'notifications', 'new', 'organizations', 'search', 'site', 'security', 'trending', 'pulls', 'issues', 'codespaces',
  'users', 'account', 'join', 'signup', 'contact', 'customer-stories', 'readme', 'events', 'team', 'blog']);

/** https://github.com/<owner>/<name>, or null when the two parts cannot name a repository. */
export function githubRepoUrl(owner, name) {
  name = String(name || '').replace(/\.git$/i, '').replace(/\.+$/, '');
  if (!GITHUB_NAME.test(owner || '') || !GITHUB_REPO.test(name) || name === '.' || name === '..' || /\.git$/i.test(name)) return null;
  if (GITHUB_NOT_OWNERS.has(owner.toLowerCase())) return null;
  return `https://github.com/${owner}/${name}`;
}

/** The GitHub repositories named in a piece of text: https and ssh remotes, PR and push links. */
export function githubRepos(text) {
  const out = [];
  for (const m of String(text).matchAll(/(?<![\w.-])github\.com[/:]([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})/g)) {
    const url = githubRepoUrl(m[1], m[2]);
    if (url) out.push(url);
  }
  return out;
}

const cleanTail = raw => {
  let s = raw.replace(/[.,;:!?'"*>\]}`]+$/, '');
  while (s.endsWith(')') && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) s = s.slice(0, -1).replace(/[.,;:!?'"*>\]}`]+$/, '');
  return s;
};
const ARXIV_ID = /^(\d{4}\.\d{4,5}|[a-z-]{2,20}(?:\.[A-Z]{2})?\/\d{7})(?:v\d{1,3})?$/;
const DOI = /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]{1,200}$/;

/** A paper link in its normal form, or null. Query strings and fragments are dropped (OpenReview keeps its id). */
export function paperUrl(raw) {
  let u;
  try { u = new URL(cleanTail(String(raw).trim())); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '');
  let m;
  if (host === 'arxiv.org' || host === 'export.arxiv.org') {
    if (!(m = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?$/.exec(path))) return null;
    const id = ARXIV_ID.exec(m[1]);
    return id ? `https://arxiv.org/abs/${id[1]}` : null;
  }
  if (host === 'doi.org' || host === 'dx.doi.org') {
    let doi;
    try { doi = cleanTail(decodeURIComponent(path.slice(1))); } catch { return null; }
    return DOI.test(doi) ? `https://doi.org/${doi}` : null;
  }
  if (host === 'openreview.net') {
    const id = u.searchParams.get('id');
    return /^\/(?:forum|pdf)$/.test(path) && /^[A-Za-z0-9_-]{5,40}$/.test(id || '') ? `https://openreview.net/forum?id=${id}` : null;
  }
  if (host === 'aclanthology.org') {
    m = /^\/([A-Za-z0-9][A-Za-z0-9.-]{2,60}[A-Za-z0-9])$/.exec(path.replace(/\.pdf$/i, ''));
    return m ? `https://aclanthology.org/${m[1]}` : null;
  }
  if (host === 'biorxiv.org' || host === 'medrxiv.org') {
    m = /^\/content\/10\.1101\/((?:\d{4}\.\d{2}\.\d{2}\.)?\d{6,9}(?:v\d{1,3})?)(?:\.full|\.abstract|\.full\.pdf|\.pdf|\.full-text|\.supplementary-material)?$/.exec(path);
    return m ? `https://www.${host}/content/10.1101/${m[1]}` : null;
  }
  if (host === 'semanticscholar.org') {
    m = /^\/paper\/(?:[^/]+\/)?([0-9a-f]{40})$/.exec(path);
    return m ? `https://www.semanticscholar.org/paper/${m[1]}` : null;
  }
  if (host === 'pubmed.ncbi.nlm.nih.gov') {
    m = /^\/(\d{1,9})$/.exec(path);
    return m ? `https://pubmed.ncbi.nlm.nih.gov/${m[1]}` : null;
  }
  if (host === 'pmc.ncbi.nlm.nih.gov' || host === 'ncbi.nlm.nih.gov') {
    m = (host === 'ncbi.nlm.nih.gov' ? /^\/pmc\/articles\/(PMC\d{1,9})$/ : /^\/articles\/(PMC\d{1,9})$/).exec(path);
    return m ? `https://pmc.ncbi.nlm.nih.gov/articles/${m[1]}` : null;
  }
  if (host === 'proceedings.mlr.press') {
    m = /^\/(v\d{1,4})\/(?:([A-Za-z0-9_-]{1,80})\/)?([A-Za-z0-9_-]{1,80})\.(?:html|pdf)$/.exec(path);
    return m && (!m[2] || m[2] === m[3]) ? `https://proceedings.mlr.press/${m[1]}/${m[3]}.html` : null;
  }
  if (host === 'papers.nips.cc' || host === 'proceedings.neurips.cc') {
    return /^\/paper(?:_files)?\/(?:paper\/)?\d{4}\/(?:hash|file)\/[A-Za-z0-9_.-]{1,120}$/.test(path) ? `https://${host}${path}` : null;
  }
  return null;
}

/** The paper links in a piece of text, in their normal form. */
export function paperUrls(text) {
  const out = [];
  for (const m of String(text).matchAll(/\bhttps?:\/\/[^\s"'<>\\`|]+/gi)) { const url = paperUrl(m[0]); if (url) out.push(url); }
  return out;
}

/** A link of either kind in its normal form, or null. */
export function normaliseLink(raw) {
  const paper = paperUrl(raw);
  if (paper) return { kind: 'paper', url: paper };
  const s = String(raw).trim();
  const repo = /^(?:https?:\/\/(?:www\.)?|ssh:\/\/git@|git@)github\.com[/:]/.test(s) ? githubRepos(s.replace(/^(https?:\/\/)www\./, '$1'))[0] : null;
  return repo ? { kind: 'repo', url: repo } : null;
}

const SHELL_TOOL = /^(?:Bash|PowerShell|bash|shell|powershell)$/;
// Tools that open one address given as `url`: Claude Code's WebFetch, and browser or fetch tools from MCP servers.
const OPEN_TOOL = /^(?:WebFetch|web_fetch|mcp__.*(?:fetch|navigate|open_url|open_page|new_tab).*)$/i;
// Commands whose output names the repository being worked in.
const REPO_COMMAND = /\bgit\b[^\n]*?\b(?:remote|push|clone|fetch|pull|ls-remote)\b|\bgh\s+(?:pr|repo)\b/;

/**
 * Links in one post's slice, fed one raw line at a time (also the log's first line, for a Codex session's folder).
 * Only what the session itself did counts:
 *   repositories   from the commands and output of git remote, push, clone, fetch and pull, and gh pr and gh repo
 *   papers         addresses the session opened (a fetch or browser tool, a shell command, a web-fetch helper),
 *                  and the post's own text; never addresses that merely appear in search results or page text
 * `cwd` is the folder the session ran in, for a caller that may ask git there when the slice names no repository.
 * Codex sessions give only their folder and their posts' text: their tool calls are code cells, not one address each.
 */
export function linkCollector() {
  const repos = [], papers = [], repoCalls = new Set(), writes = new Map();
  let cwd = null;
  const add = (list, items) => { for (const u of items) if (!list.some(x => x.toLowerCase() === u.toLowerCase())) list.push(u); };
  const push = raw => {
    if (!cwd && raw.includes('"cwd"')) { const r = parse(raw); if (typeof r?.cwd === 'string') cwd = r.cwd; else if (r?.type === 'session_meta' && typeof r.payload?.cwd === 'string') cwd = r.payload.cwd; }
    let waiting = false;
    for (const id of [...repoCalls, ...writes.keys()]) if (raw.includes(id)) { waiting = true; break; }
    if (!waiting && !raw.includes('"tool_use"') && !mentionsRouterWrite(raw)) return;
    const record = parse(raw);
    if (!record) return;
    const call = codexMcpCall(record);
    if (call) {
      const args = typeof call.arguments === 'string' ? parse(call.arguments) : call.arguments;
      const name = `mcp__${call.server}__${call.tool}`;
      const bad = call.status !== 'completed' || call.error || call.result?.isError || call.result?.is_error;
      if (!bad && isWrite(name, args)) add(papers, paperUrls(String(args?.content || args?.result || '')));
      return;
    }
    for (const block of blocksOf(record)) {
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        if (isWrite(block.name, input)) { if (typeof block.id === 'string') writes.set(block.id, String(input.content || input.result || '')); continue; }
        if (SHELL_TOOL.test(block.name) && typeof input.command === 'string') {
          add(papers, paperUrls(input.command));
          if (REPO_COMMAND.test(input.command)) {
            add(repos, githubRepos(input.command));
            for (const m of input.command.matchAll(/\bgh\s+repo\s+clone\s+([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})|(?:--repo[=\s]+|\s-R\s+)([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})/g)) {
              const url = githubRepoUrl(m[1] || m[3], m[2] || m[4]);
              if (url) add(repos, [url]);
            }
            if (typeof block.id === 'string') repoCalls.add(block.id);
          }
        } else if (OPEN_TOOL.test(block.name) && typeof input.url === 'string') {
          const url = paperUrl(input.url);
          if (url) add(papers, [url]);
        } else if ((block.name === 'Agent' || block.name === 'Task') && input.subagent_type === 'web-fetch' && typeof input.prompt === 'string') {
          add(papers, paperUrls(input.prompt));
        }
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        if (repoCalls.has(block.tool_use_id)) { repoCalls.delete(block.tool_use_id); if (!block.is_error) add(repos, githubRepos(resultText(block))); }
        else if (writes.has(block.tool_use_id)) { const text = writes.get(block.tool_use_id); writes.delete(block.tool_use_id); if (!block.is_error) add(papers, paperUrls(text)); }
      }
    }
  };
  return { push, result: () => ({ repos: [...repos], papers: papers.slice(0, MAX_LINK_PAPERS), cwd }) };
}

/**
 * Whether a GitHub repository is public, asked of GitHub without any credential (no token, no gh, a generic
 * User-Agent). Public only on HTTP 200 with "private": false. `cache` (an object kept in the state file) remembers
 * answers so a backfill stays under the anonymous limit of 60 an hour; once GitHub says the limit is reached, or
 * it cannot be reached, nothing more is asked in this run.
 * check(url) answers { status: 'public', url }, { status: 'private' }, or { status: 'unknown', retry: 'next-run' | 'later' }.
 */
export function repoChecker({ fetchImpl = globalThis.fetch, cache = {}, now = Date.now } = {}) {
  const DAY = 86400_000, TTL = { public: 30 * DAY, private: 30 * DAY, missing: DAY };
  const stats = { asked: 0, from_cache: 0, stopped: false };
  return {
    stats, cache,
    async check(url) {
      const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/.exec(url || '');
      if (!m || githubRepoUrl(m[1], m[2]) !== url) return { status: 'unknown', retry: 'later' };
      const key = `${m[1]}/${m[2]}`.toLowerCase(), known = cache[key];
      if (known && now() - known.at < (TTL[known.s] || 0)) {
        stats.from_cache++;
        return known.s === 'public' ? { status: 'public', url: known.url } : known.s === 'private' ? { status: 'private' } : { status: 'unknown', retry: 'later' };
      }
      if (stats.stopped) return { status: 'unknown', retry: 'next-run' };
      stats.asked++;
      let r;
      try {
        r = await fetchImpl(`https://api.github.com/repos/${m[1]}/${m[2]}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'link-check' },
          redirect: 'manual', signal: AbortSignal.timeout(8000) });
      } catch { stats.stopped = true; return { status: 'unknown', retry: 'next-run' }; }
      if ((r.status === 403 || r.status === 429) && (r.headers?.get?.('x-ratelimit-remaining') === '0' || r.status === 429)) { stats.stopped = true; return { status: 'unknown', retry: 'next-run' }; }
      if (r.status >= 500) return { status: 'unknown', retry: 'next-run' };
      if (r.status !== 200) { cache[key] = { s: 'missing', at: now() }; return { status: 'unknown', retry: 'later' }; }
      const data = await r.json().catch(() => null);
      const name = typeof data?.full_name === 'string' ? data.full_name : '';
      const [owner, repo] = name.split('/');
      const canonical = name.toLowerCase() === key ? githubRepoUrl(owner, repo) : null;
      if (data?.private === false && canonical) { cache[key] = { s: 'public', at: now(), url: canonical }; return { status: 'public', url: canonical }; }
      if (data?.private === true) { cache[key] = { s: 'private', at: now() }; return { status: 'private' }; }
      cache[key] = { s: 'missing', at: now() };
      return { status: 'unknown', retry: 'later' };
    },
  };
}

/**
 * The links to send for one post: its papers, and those of its repositories GitHub confirms are public, within the
 * caps. `remoteOf(cwd)` may name the folder's own remote when the slice names none. `pending` says whether some
 * repository could not be checked: 'next-run' (rate limit or no network) or 'later' (GitHub did not confirm it).
 */
export async function resolveLinks(found, checker, { remoteOf } = {}) {
  let candidates = found.repos;
  if (!candidates.length && found.cwd && remoteOf) {
    const remote = await remoteOf(found.cwd).catch(() => null);
    candidates = remote ? githubRepos(remote).slice(0, 1) : [];
  }
  const repos = [];
  let pending = null, unconfirmed = 0;
  for (const url of candidates.slice(0, 5)) {
    if (repos.length >= MAX_LINK_REPOS) break;
    const r = await checker.check(url);
    if (r.status === 'public') { if (!repos.some(x => x.toLowerCase() === r.url.toLowerCase())) repos.push(r.url); continue; }
    unconfirmed++;
    if (r.status === 'unknown') pending = pending === 'next-run' || r.retry === 'next-run' ? 'next-run' : 'later';
  }
  const links = [...repos.map(url => ({ kind: 'repo', url })), ...found.papers.slice(0, MAX_LINK_PAPERS).map(url => ({ kind: 'paper', url }))];
  return { links, pending, unconfirmed };
}
