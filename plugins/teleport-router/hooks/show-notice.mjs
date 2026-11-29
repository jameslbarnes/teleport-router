// Claude Code hook, after a Router write: show the person the sharing notice, and tell Router it was shown.
//
// Router answers every write with a sharing receipt: the saved text, who can read it, when it publishes and a link to
// review or delete it. A new note stays private to its author until someone records that the notice was shown. Before
// this hook that was left to the agent. The hook does both without the agent:
//
//   1. It prints the notice as a message from the plugin to the person (`systemMessage`).
//   2. It records with Router that the plugin printed it, as `client_reported`, which starts the waiting period.
//
// What this does and does not show. The record means this plugin handed the notice to the app for display. It is not
// proof that the app drew it, or that anyone read it or agreed to anything. So the hook also tells the agent what it
// did, and the agent is still asked to show the receipt in its own reply.
//
// It reads the tool result Claude Code passes on standard input and sends Router only the notice's ID, its hash and a
// label for this tool call. The Router key is the one saved with the plugin (CLAUDE_PLUGIN_OPTION_ROUTER_KEY). The
// request never follows a redirect. On any failure it records nothing and says so to the agent, which can still
// record the notice with router_record_sharing_notice. It never fails the tool call.
//
// Codex does not run plugin hooks, so in Codex the agent shows and records the notice itself.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROUTER = 'https://router.teleport.computer';
export const TIMEOUT_MS = 6_000;
const ID = /^[\w-]{1,160}$/;
const MAX_SHOWN = 6_000;

/** The sharing receipt inside a tool result, wherever the app put it, or null. Looks no deeper than a few levels. */
export function findReceipt(value, depth = 0) {
  if (!value || depth > 6) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (depth < 4 && (text.startsWith('{') || text.startsWith('['))) {
      try { return findReceipt(JSON.parse(text), depth + 1); } catch { return null; }
    }
    return receiptFromText(text);
  }
  if (typeof value !== 'object') return null;
  if (!Array.isArray(value) && typeof value.entry_id === 'string' && typeof value.review_url === 'string'
    && typeof value.audience === 'string' && typeof value.content === 'string' && typeof value.state === 'string') return value;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    const found = findReceipt(item, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Claude Code may hand a hook only the text of the result. Router writes that text in a fixed layout; read it back. */
export function receiptFromText(text) {
  const start = text.lastIndexOf('Router sharing receipt\nAudience: ');
  if (start < 0) return null;
  const lines = text.slice(start).split('\n');
  const end = lines.findIndex(line => line.startsWith('[Review or delete]('));
  const quoteStart = lines.findIndex((line, i) => i > 1 && line.startsWith('> '));
  if (end < 0 || quoteStart < 0 || quoteStart > end || !lines[2]?.startsWith('Status: ')) return null;
  const after = name => lines.slice(end).find(line => line.startsWith(name))?.slice(name.length).trim();
  const entryId = after('Entry ID: '), status = lines[2].slice('Status: '.length);
  const reviewUrl = /^\[Review or delete\]\((\S+)\)$/.exec(lines[end])?.[1];
  if (!entryId || !ID.test(entryId) || !reviewUrl) return null;
  const quoted = lines.slice(quoteStart, end).filter(line => line.startsWith('>')).map(line => line.replace(/^> ?/, ''));
  const waiting = status.startsWith('Private until this notice is delivered');
  const minutes = /after (\d+(?:\.\d+)?) minutes/.exec(status)?.[1];
  const scheduled = lines.slice(3, quoteStart).find(line => line.startsWith('Scheduled publication: '))?.slice(23, 47);
  const publishAt = scheduled ? Date.parse(scheduled) : NaN;
  const noticeId = after('Notice ID: '), noticeHash = after('Notice SHA-256: ');
  return {
    entry_id: entryId, audience: lines[1].slice('Audience: '.length), content: quoted.join('\n'), review_url: reviewUrl,
    state: waiting ? 'awaiting_notice' : status.startsWith('Removed') ? 'removed' : status.startsWith('Held') ? 'held' : status.startsWith('Published') ? 'published' : 'pending',
    publish_at: Number.isFinite(publishAt) ? publishAt : null,
    notification_required: waiting && !!noticeId && !!noticeHash,
    ...(noticeId && noticeHash ? { notice_id: noticeId, notice_sha256: noticeHash } : {}),
    ...(minutes ? { delay_after_notice_ms: Number(minutes) * 60000 } : {}),
  };
}

/** Only an https link on Router itself is shown; anything else is left out. */
function reviewLink(receipt, base) {
  try {
    const url = new URL(receipt.review_url), home = new URL(base);
    return url.protocol === home.protocol && url.host === home.host ? url.href : '';
  } catch { return ''; }
}

/** The notice the person sees. Plain text, since an app may not render markdown here. */
export function noticeText(receipt, { base = ROUTER, recorded = false } = {}) {
  const when = typeof receipt.publish_at === 'number' ? new Date(receipt.publish_at) : null;
  const minutes = typeof receipt.delay_after_notice_ms === 'number' ? Math.round(receipt.delay_after_notice_ms / 60000) : null;
  const status = receipt.state === 'removed' ? 'Removed. It will not publish.'
    : receipt.state === 'held' ? 'Held for review. It will not publish on its own.'
    : receipt.state === 'published' ? 'Published.'
    : when ? `Waiting. It publishes at ${when.toLocaleString()} unless you delete it first.`
    : recorded && minutes !== null ? `Waiting. It publishes in about ${minutes} minutes unless you delete it first.`
    : 'Waiting. Only you can see it, and its waiting period has not started.';
  const text = receipt.content.length > MAX_SHOWN ? receipt.content.slice(0, MAX_SHOWN) + '\n[The rest is at the link below.]' : receipt.content;
  const link = reviewLink(receipt, base);
  return ['Router saved a note for you.', `Who can read it: ${receipt.audience}`, `Status: ${status}`, '',
    text.split('\n').map(line => `> ${line}`).join('\n'), '',
    link ? `Review or delete: ${link}` : `Review or delete it from your Router account. Note ID: ${receipt.entry_id}`].join('\n');
}

/** Tell Router the plugin printed the notice. True when Router accepted it. Never throws. */
export async function recordShown(receipt, { key, ref, base = ROUTER, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function' || !key || !ID.test(receipt.entry_id || '')) return false;
  if (typeof receipt.notice_id !== 'string' || typeof receipt.notice_sha256 !== 'string') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await fetchImpl(`${base.replace(/\/+$/, '')}/api/entries/${encodeURIComponent(receipt.entry_id)}/notice`, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ notice_id: receipt.notice_id, notice_sha256: receipt.notice_sha256,
        evidence_kind: 'client_reported', conversation_ref: String(ref).slice(0, 2000) }),
    });
    return answer.ok;
  } catch { return false; } finally { clearTimeout(timer); }
}

/** What the hook prints for one tool result: an object for Claude Code, or null when there is nothing to show. */
export async function showNotice(input, { key, base, fetchImpl, timeoutMs } = {}) {
  const receipt = findReceipt(input?.tool_response);
  if (!receipt) return null;
  let recorded = false;
  if (receipt.notification_required === true) {
    const ref = `claude-code-plugin:${input.session_id || 'session'}:${input.tool_use_id || receipt.entry_id}`;
    recorded = await recordShown(receipt, { key, ref, base, fetchImpl, timeoutMs });
  }
  const told = receipt.notification_required !== true
    ? 'The Router plugin printed this note\'s sharing notice to the person as a plugin message. No record was needed for it.'
    : recorded
      ? 'The Router plugin printed this note\'s sharing notice to the person as a plugin message and recorded that with Router as client_reported, so its waiting period has started. You do not need to call router_record_sharing_notice for it.'
      : 'The Router plugin printed this note\'s sharing notice to the person as a plugin message, but could not record that with Router. The note stays private until you record it with router_record_sharing_notice.';
  return {
    systemMessage: noticeText(receipt, { base, recorded }),
    hookSpecificOutput: { hookEventName: 'PostToolUse',
      additionalContext: `${told} Some apps do not display plugin messages, so still show the receipt in your reply as Router asks.` },
  };
}

async function readInput() {
  if (process.stdin.isTTY) return {};
  let text = '';
  process.stdin.setEncoding('utf8');
  const done = new Promise(resolve => { process.stdin.on('data', d => { text += d; if (text.length > 4_000_000) resolve(); }); process.stdin.on('end', resolve); process.stdin.on('error', resolve); });
  await Promise.race([done, new Promise(resolve => setTimeout(resolve, 3_000))]);
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

/** True when this file was run directly (compares real paths, so a linked plugin folder still runs). */
export function isEntry(argv1 = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(self); } catch { return false; }
}

if (isEntry()) {
  const quit = () => process.exit(0);
  setTimeout(quit, TIMEOUT_MS + 4_000).unref();
  process.on('uncaughtException', quit);
  process.on('unhandledRejection', quit);
  readInput().then(input => showNotice(input, { key: process.env.CLAUDE_PLUGIN_OPTION_ROUTER_KEY || process.env.ROUTER_KEY }))
    .then(out => { if (out) process.stdout.write(JSON.stringify(out) + '\n', quit); else quit(); }, quit);
}
