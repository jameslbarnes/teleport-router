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
