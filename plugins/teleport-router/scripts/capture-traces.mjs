#!/usr/bin/env node
// The private trace behind each of your Router posts.
//
// A trace is normally the part of a Claude Code or Codex session that led to a post. An author can
// also bind a post to lines of an earlier session (--bind, below), for a post written now about
// work done then; its trace says so (bound: true, with the times the work began and ended). The script keeps an
// index of which post came from which session log, and its own copy of those log lines under
// ~/.router/traces/copies (created with owner-only permissions; on Windows they follow the folder's), so a trace can still be made after the agent
// cleans up its session logs. Nothing of a trace leaves this machine until you upload it.
//
// With --pointers (the plugin's hook runs this after each post), the script also tells Router
// that a trace exists for each of your posts and is held on this machine: the post's ID, the
// agent kind (claude-code or codex) and a fingerprint, the SHA-256 of the raw log lines. People
// who can read the post can then see that it has a trace and ask to run an app on it. Put
// "pointers": false in your rules file to stop this. Posts whose trace your rules withhold get
// no pointer; a pointer registered before your rules withheld a post stays on Router.
//
// A pointer can also carry a few links from the session behind the post, which readers of the post see with it:
// the GitHub repository the session worked in, only if it is public, and arXiv or other paper links the session
// opened or the post names. Nothing else from the session is sent. A repository is found in the session's own git
// and gh commands and their output, or else by asking git for the remote of the folder the session ran in. Each one
// is checked with an unauthenticated request to GitHub (api.github.com/repos/<owner>/<name>, no token) and sent only
// when GitHub answers that it is public; Router checks again before it keeps it. Answers are remembered in the state
// file. A private or unconfirmed repository's name is sent to Router never, and is not printed. Posts that already
// had a pointer are visited once more to add their links. Put "links": false in your rules file, or pass --no-links,
// to send no links; links sent before stay on Router.
//
// A trace is uploaded when you name its post, or when you approve a run on it with the owner
// tool (server/scripts/trace-app-owner.mjs run), which calls this script. It is then cleaned and
// encrypted here, so that only your storage key opens it, and Router keeps the ciphertext in your
// own storage, linked to the post. Router cannot read it. A post gets one trace, written once.
//
// A post written through another Router connection (one that copies each post to several Router servers, for
// example) can reach this Router under an ID its session never saw, so no receipt indexes it. When such a post is
// named with --upload and this run's sweep reached back to its time, its text is read from Router and the session
// logs are searched for the write that carried it: a successful call to a Router write tool, whatever its connection
// is called, whose input holds at least 200 characters of the post's text word for word (or 60% of a short post), or
// whose answer is Router's receipt for the post, made from 14 days before the post up to 10 minutes after it. Nothing
// found this way is uploaded, since a post gets one trace and text is evidence, not proof: the run reports the write
// (its lines, its time and the start of the text it carried) and keeps it as a proposal, and --bind-proposed
// <entry-id> binds exactly those lines once the person confirms it is the session that led to the post (refused if
// the lines changed since). When writes in several sessions fit about equally, they are listed and none is proposed.
//
//   node capture-traces.mjs                       index new posts and copy their log lines; sends nothing
//   node capture-traces.mjs --pointers            also tell Router which posts have a trace on this machine
//   node capture-traces.mjs --pointers --days 30  the same for older posts whose session logs are still here
//   node capture-traces.mjs --pointers-only       as --pointers, but refuses any upload or open option and registers only
//                                                 posts made by this plugin's Router tools in Claude Code (the hook runs this)
//   node capture-traces.mjs --pointers --no-links as --pointers, but sends no repository or paper links
//   node capture-traces.mjs --upload <entry-id>   upload the trace of that post (repeat for several)
//   node capture-traces.mjs --upload-all          upload every indexed trace not uploaded before
//   node capture-traces.mjs --open <entry-id> --owner-key-file <file> [--out <file>]
//                                                 download one trace and open it with your storage key
//   node capture-traces.mjs --list-sessions [--days N] [--projects <dir>]
//                                                 one JSON line per session log found (default: changed in the last
//                                                 30 days): path, session ID, agent, first and last timestamp, turns the
//                                                 person wrote, tool calls, lines, size, posts it holds, and what your
//                                                 rules would withhold. Read here only; nothing is sent or changed.
//   node capture-traces.mjs --bind <entry-id> --log <session-log-file> [--from-line N] [--to-line M]
//   node capture-traces.mjs --bind <entry-id> --session <session-id> [--from-line N] [--to-line M]
//                                                 make lines N to M of that session log the trace of that post (default:
//                                                 the whole log). Line numbers count from 1, as an editor shows them. The
//                                                 post is indexed as an automatically found one would be (same index,
//                                                 copy and fingerprint, the SHA-256 of exactly those raw lines), so
//                                                 --pointers, --upload and the owner tool's run then work on it. Repeat
//                                                 the group for several posts: each --bind takes the --log or --session,
//                                                 --from-line and --to-line that follow it, up to the next --bind. A
//                                                 --session is looked for in the usual folders, or those given with
//                                                 --projects, whatever its age. A run with --bind reads only the logs it
//                                                 names: add --days or --projects to also index recent sessions as usual.
//                                                 Binding a whole log is reported as "whole_session", because everything
//                                                 in it becomes the trace. Add --pointers to register the pointers
//                                                 in the same run (the plugin's hook does not register bound posts).
//                                                 Bind only sessions the person chose.
//                                                 Your never-upload rules apply: a range that includes, or comes after,
//                                                 a call to such a tool in that session is withheld. A log that opens
//                                                 with a summary of an earlier session may be bound (an automatic slice
//                                                 of it is withheld); the trace says so. Ranges may overlap: two posts
//                                                 may be bound to the same lines, and a bound range may share lines with
//                                                 an automatic slice. Refused: a post already bound to other lines, a post
//                                                 whose trace was already uploaded, a range outside the file or holding no
//                                                 records, and a file that is not a Claude Code or Codex session log.
//                                                 Binding the same lines again changes nothing. A post the hook indexed
//                                                 automatically (from the session in which it was written) and that is
//                                                 not uploaded is re-bound to the lines given; a pointer Router already
//                                                 holds for it keeps its first fingerprint. Whether the post is yours is
//                                                 Router's check when its pointer registers or its trace uploads.
//   node capture-traces.mjs --bind-proposed <entry-id>
//                                                 bind the session an earlier --upload proposed for that post (see above):
//                                                 the same log and lines, refused if they changed. Repeat for several posts.
// Options:
//   --key-file <file>        file holding your Router key (or set ROUTER_KEY); needed to register pointers, upload
//                            or open. In the plugin's hook, the key you gave the plugin is used.
//   --router <url>           default https://router.teleport.computer (the plugin's hook always uses the default)
//   --projects <dir>         a folder of session logs: a Claude Code "projects" folder or a Codex "sessions"
//                            folder; repeat for several accounts (default: ~/.claude/projects,
//                            $CLAUDE_CONFIG_DIR/projects when set, and ~/.codex/sessions or $CODEX_HOME/sessions)
//   --log <file>             read only this session log instead of the folders (repeat for several)
//   --days <n>               only session logs changed in the last n days (default 2)
//   --state <file>           the index and upload record (default ~/.router/traces/state.json); the copies of
//                            log lines go in a "copies" folder beside it
//   --rules <file>           your rules (default: rules.json beside the --state file), for example
//                            { "never_upload_tools": ["mcp__diary__"] }: once a session calls such a tool,
//                            that post and later ones get a record that says "withheld" and holds nothing else.
//                            The file must exist, with that list, before anything is uploaded; the list may be
//                            empty. { "pointers": false } stops --pointers from telling Router anything;
//                            { "links": false } keeps pointers but sends no links.
//   --never-upload <prefix>  add one such tool-name prefix for this run
//   --owner-key-file <file>  your storage key, or
//   --owner-public-key <k>   its public key, from your own copy of the key and not from Router.
//                            One of the two is required for the first upload, because traces are encrypted to
//                            this key and Router is the party that must not be able to read them. The run
//                            stops if Router reports a different key. The key is then remembered.
//   --extraction-copy        also upload a shorter extraction copy that the insights enclave may open, in runs
//                            you authorize one at a time. Needs a current insights consent. Withheld traces get none.
//   --release-key <k>        the enclave key you checked (scripts/insights-owner.mjs enclave); required with the
//                            first extraction copy, then remembered. The run stops if Router or your consent names
//                            another key.
import { readFile, writeFile, readdir, lstat, mkdir, rename, rm, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { postFinder, originReader, eachLine, sliceHasher, buildTrace, sourceOf, mentionsNeverUpload, mentionsRouterWrite, sealFull, sealDerived, openFull, readTrace, compressPublicKey, publicKeyOf, verifiedAgentKey,
  linkCollector, repoChecker, resolveLinks, sessionReader, bindCheck, carrierFinder, chooseCarrier, entryIdTime, CARRIER_WINDOW } from './trace-lib.mjs';

// The extraction copy must fit the enclave's limit on what it opens (400 KiB of ciphertext).
const EXTRACTION_MAX_BYTES = 380 * 1024;

const fail = message => { console.error(message); process.exit(1); };
// Options are parsed strictly: an option's value is consumed as a value and never read as another option, so a
// file name that looks like "--upload" cannot switch on an upload. A value that starts with "-" needs the
// --option=value form. Unknown options and stray arguments stop the run.
const STRING = ['router', 'state', 'days', 'key-file', 'rules', 'owner-key-file', 'owner-public-key', 'agent-public-key', 'release-key', 'open', 'out'];
const LISTS = ['projects', 'log', 'never-upload', 'upload', 'bind', 'session', 'from-line', 'to-line', 'bind-proposed'];
const FLAGS = ['pointers', 'pointers-only', 'upload-all', 'extraction-copy', 'no-links', 'list-sessions'];
let parsed, tokens;
try {
  ({ values: parsed, tokens } = parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false, tokens: true, options: Object.fromEntries([
    ...STRING.map(n => [n, { type: 'string' }]), ...LISTS.map(n => [n, { type: 'string', multiple: true }]), ...FLAGS.map(n => [n, { type: 'boolean' }])]) }));
} catch (err) { fail(`${err.message}\nSee the top of capture-traces.mjs for the options. Nothing was read or sent.`); }
const flag = name => parsed[name.slice(2)] === true;
const value = name => parsed[name.slice(2)];
const values = name => parsed[name.slice(2)] || [];
// --pointers-only is what the plugin's hook runs: it can index, copy and register pointers, and nothing else.
if (flag('--pointers-only')) {
  const other = ['--upload', '--upload-all', '--open', '--extraction-copy', '--owner-key-file', '--owner-public-key', '--agent-public-key', '--release-key', '--out',
    '--bind', '--session', '--from-line', '--to-line', '--list-sessions', '--bind-proposed']
    .filter(name => { const v = parsed[name.slice(2)]; return v !== undefined && v !== false && !(Array.isArray(v) && !v.length); });
  if (other.length) fail(`--pointers-only cannot be combined with ${other.join(', ')}. Nothing was read or sent.`);
}
// --bind-proposed <entry-id> binds the session an earlier --upload proposed for that post (section 1c), exactly as it
// was proposed: the same log and lines, refused if those lines changed since. Only entry IDs pass the command line.
const bindProposed = [...new Set(values('--bind-proposed'))];
for (const id of bindProposed) if (!/^[\w-]{1,160}$/.test(id)) fail(`--bind-proposed needs a post's entry ID, not "${String(id).slice(0, 40)}". Nothing was read or sent.`);
// Each --bind starts a group: the --log or --session, --from-line and --to-line after it, up to the next --bind, are
// that bind's own. A --log before any --bind is the general one (read only this log).
const binds = [], generalLogs = [];
for (const t of tokens) {
  if (t.kind !== 'option') continue;
  if (t.name === 'bind') {
    if (!/^[\w-]{1,160}$/.test(t.value)) fail(`--bind needs a post's entry ID, not "${String(t.value).slice(0, 40)}". Nothing was read or sent.`);
    binds.push({ entryId: t.value }); continue;
  }
  const key = { log: 'log', session: 'session', 'from-line': 'from', 'to-line': 'to' }[t.name];
  if (!key) continue;
  const group = binds.at(-1);
  if (!group) { if (key === 'log') { generalLogs.push(t.value); continue; } fail(`--${t.name} goes after the --bind <entry-id> it belongs to. Nothing was read or sent.`); }
  if (group[key] !== undefined) fail(`--bind ${group.entryId} has --${t.name} twice. Nothing was read or sent.`);
  group[key] = t.value;
}
for (const b of binds) {
  if ((b.log === undefined) === (b.session === undefined)) fail(`--bind ${b.entryId} needs either --log <session-log-file> or --session <session-id> after it. Nothing was read or sent.`);
  for (const k of ['from', 'to']) if (b[k] !== undefined) {
    if (!/^[1-9]\d{0,9}$/.test(b[k])) fail(`--${k === 'from' ? 'from' : 'to'}-line for --bind ${b.entryId} must be a line number, counted from 1. Nothing was read or sent.`);
    b[k] = Number(b[k]);
  }
  if (b.from !== undefined && b.to !== undefined && b.from > b.to) fail(`For --bind ${b.entryId}, --from-line ${b.from} comes after --to-line ${b.to}. Nothing was read or sent.`);
}
if (binds.length && new Set(binds.map(b => b.entryId)).size !== binds.length) fail('The same post is named by two --bind options. Nothing was read or sent.');
if (flag('--list-sessions')) {
  const other = ['--bind', '--bind-proposed', '--upload', '--upload-all', '--open', '--pointers', '--extraction-copy'].filter(name => { const v = parsed[name.slice(2)]; return v !== undefined && v !== false && !(Array.isArray(v) && !v.length); });
  if (other.length) fail(`--list-sessions only lists; it cannot be combined with ${other.join(', ')}. Nothing was read or sent.`);
}
const pointersAsked = flag('--pointers') || flag('--pointers-only');

// The Router key goes only to this address: --router, or Router itself. No environment variable can redirect it.
const router = (value('--router') || 'https://router.teleport.computer').replace(/\/+$/, '');
const statePath = value('--state') || join(homedir(), '.router', 'traces', 'state.json');
const days = Number(value('--days') || 2);
if (!(days > 0)) fail('--days must be a positive number');

// CLAUDE_PLUGIN_OPTION_ROUTER_KEY is how Claude Code hands a plugin hook the key the plugin was configured with.
const routerKey = (value('--key-file') ? (await readFile(value('--key-file'), 'utf8')) : process.env.ROUTER_KEY || process.env.CLAUDE_PLUGIN_OPTION_ROUTER_KEY || '').trim();
const needKey = () => routerKey || fail('Give your Router key with --key-file <file> or the ROUTER_KEY environment variable.');
async function call(path, body = {}) {
  const response = await fetch(router + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${needKey()}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const err = new Error(data.error || `Router answered ${response.status}`); err.status = response.status; throw err; }
  return data;
}

if (value('--open') !== undefined) {
  const entryId = value('--open'), keyFile = value('--owner-key-file');
  if (!entryId || !keyFile) fail('Usage: --open <entry-id> --owner-key-file <file> [--out <file>]');
  const ownerKey = (await readFile(keyFile, 'utf8')).trim();
  const got = await call('/api/traces/get', { entry_id: entryId });
  const trace = readTrace(openFull(got.meta, Buffer.from(got.data, 'base64'), { ownerDid: got.owner_did, entryId }, ownerKey));
  if (trace.entry_id !== entryId) fail('The opened record names a different post.');
  if (value('--out')) { await writeFile(value('--out'), JSON.stringify(trace, null, 1), { flag: 'wx' }); console.log(JSON.stringify({ opened: entryId, records: trace.records.length, written_to: value('--out') })); }
  else console.log(JSON.stringify({ opened: entryId, agent: trace.agent, session_id: trace.session_id, posted_at: trace.posted_at, records: trace.records.length, withheld: trace.withheld || null, cleaning: trace.cleaning || null }));
  process.exit(0);
}

// The state file holds the index, the remembered storage key and the sessions whose traces are withheld.
// Losing it silently would lose all three, so a damaged file stops the run and two runs never write at once.
await mkdir(dirname(statePath), { recursive: true });
const lockPath = statePath + '.lock';
// The lock names its process. It is taken over only when that process is gone, never by age alone, and a
// run removes the lock only while it is still its own.
const lockToken = `${process.pid} ${Date.now()}`;
const alive = pid => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
const holder = await readFile(lockPath, 'utf8').catch(() => null);
if (holder !== null && !alive(Number(holder.split(' ')[0]))) {
  // Move the dead run's lock aside before removing it. Only one contender's rename succeeds, and a contender
  // that renamed a lock other than the one it read puts it back.
  const aside = `${lockPath}.${process.pid}.stale`;
  if (await rename(lockPath, aside).then(() => true, () => false)) {
    if (await readFile(aside, 'utf8').catch(() => null) === holder) await rm(aside, { force: true });
    else await rename(aside, lockPath).catch(() => {});
  }
}
await writeFile(lockPath, lockToken, { flag: 'wx' }).catch(() => fail(`Another run is using ${statePath} (lock file ${lockPath}). Try again when it finishes.`));
const unlock = async () => { if (await readFile(lockPath, 'utf8').catch(() => null) === lockToken) await rm(lockPath, { force: true }); };
const stop = async message => { await unlock(); fail(message); };
process.on('uncaughtException', err => { stop(err?.stack || String(err)); });
let saved = {};
const existing = await readFile(statePath, 'utf8').catch(err => err.code === 'ENOENT' ? null : stop(`Could not read ${statePath}: ${err.message}`));
if (existing !== null) { try { saved = JSON.parse(existing); } catch { await stop(`${statePath} is damaged and was left untouched. Restore it or move it aside, then run again.`); } }
if (!saved || typeof saved !== 'object' || Array.isArray(saved)) await stop(`${statePath} is damaged and was left untouched.`);
const state = { v: 1, owner: null, index: {}, traces: {}, sessions: {}, copies: {}, pointers: {}, unchanged: {}, ...saved };
state.copies ||= {}; state.pointers ||= {}; state.unchanged ||= {}; state.proposed ||= {};
// This machine's own copies of indexed log lines, for when the agent has cleaned up the original logs.
const copiesDir = join(dirname(statePath), 'copies');
const saveState = async () => { const tmp = `${statePath}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(state, null, 1)); await rename(tmp, statePath); };
const sliceHash = (lines, post) => createHash('sha256').update(lines.slice(post.firstLine, post.lastLine + 1).join('\n')).digest('hex');
const EMPTY_SLICE = createHash('sha256').update('').digest('hex');
// state.sessions records, for every log read, which session started it and whether it called a never-upload
// tool or opened with carried-over history. A session is excluded if it or any ancestor did, however the
// logs were ordered when they were read.
// A session named as a parent whose own log has not been read is treated as excluded: nothing is known
// about what it called.
const isExcluded = (id, seen = new Set()) => {
  if (!id || seen.has(id)) return false;
  const s = state.sessions[id];
  if (!s) return true;
  return !!(s.called || s.summary) || isExcluded(s.parent, seen.add(id));
};
// findPosts asks whether a log's parent is excluded, so parents that are named but unread are listed too.
const excluded = () => new Set([...Object.keys(state.sessions), ...Object.values(state.sessions).map(s => s.parent).filter(Boolean)].filter(id => isExcluded(id)));
const VIA_PARENT = 'a session this one descends from called a tool whose results are never uploaded, or its log has not been read so that cannot be ruled out';
// The owner tool (trace-app-owner.mjs) recognises a post with no session by this sentence.
const NOT_INDEXED = 'No session log on this machine is indexed for that post.';
const rulesPath = value('--rules') || join(dirname(statePath), 'rules.json');
const rulesText = await readFile(rulesPath, 'utf8').catch(err => err.code === 'ENOENT' && !value('--rules') ? null : stop(`Could not read ${rulesPath}: ${err.message}`));
let rules = {};
if (rulesText !== null) { try { rules = JSON.parse(rulesText); } catch { await stop(`${rulesPath} is not valid JSON. Nothing was indexed or uploaded.`); } }
if (!rules || typeof rules !== 'object' || Array.isArray(rules)) await stop(`${rulesPath} must hold an object such as { "never_upload_tools": [] }. Nothing was indexed or uploaded.`);
if ('never_upload_tools' in rules && !Array.isArray(rules.never_upload_tools)) await stop(`${rulesPath} must list never_upload_tools as an array, for example { "never_upload_tools": ["mcp__diary__"] } or { "never_upload_tools": [] }. Nothing was indexed or uploaded.`);
if ('pointers' in rules && typeof rules.pointers !== 'boolean') await stop(`In ${rulesPath}, "pointers" must be true or false. Nothing was indexed or uploaded.`);
if ('links' in rules && typeof rules.links !== 'boolean') await stop(`In ${rulesPath}, "links" must be true or false. Nothing was indexed or uploaded.`);
// Rules that only switch pointers off say nothing about what must never be uploaded, so they do not allow uploads.
const uploadRules = rulesText !== null && Array.isArray(rules.never_upload_tools);
const neverUpload = [...new Set([...(rules.never_upload_tools || []), ...values('--never-upload')])].sort();
if (neverUpload.some(p => typeof p !== 'string' || p.length < 4)) await stop('Each never-upload entry must be a tool-name prefix of at least four characters.');
// What was learned about sessions was learned under the rules of the time. When the rules change it is
// forgotten, and sessions count as unread until their logs are read again.
const rulesMark = createHash('sha256').update(JSON.stringify(neverUpload)).digest('hex');
if (state.rules_sha256 !== rulesMark) { state.sessions = {}; state.unchanged = {}; state.rules_sha256 = rulesMark; }

try {
  // 1. Index: which post came from which lines of which session log. Local only.
  const roots = values('--projects'), only = generalLogs;
  const defaultRoots = () => [join(homedir(), '.claude', 'projects'), ...(process.env.CLAUDE_CONFIG_DIR ? [join(process.env.CLAUDE_CONFIG_DIR, 'projects')] : []),
    join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')];
  // A run that binds posts reads only the logs it was given, unless --projects or --days asks for the usual sweep as well.
  if (!roots.length && !only.length && !((binds.length || bindProposed.length) && !value('--days'))) roots.push(...defaultRoots());
  // --list-sessions looks further back by default: it is how an agent finds earlier sessions to bind posts to.
  const listDays = value('--days') ? days : 30;
  const cutoff = Date.now() - (flag('--list-sessions') ? listDays : days) * 86400_000, MAX_LOG_BYTES = 400 * 1024 * 1024;
  async function* logs(dir, since = cutoff) {
    for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, item.name);
      if (item.isDirectory()) yield* logs(path, since);
      else if (item.name.endsWith('.jsonl')) { const s = await lstat(path).catch(() => null); if (s?.isFile() && s.mtimeMs >= since) yield { path, bytes: s.size, mtimeMs: s.mtimeMs }; }
    }
  }
  // Logs named with --log are read whatever their age.
  async function* named() {
    for (const path of only) { const s = await lstat(path).catch(() => null); if (s?.isFile()) yield { path, bytes: s.size, mtimeMs: s.mtimeMs }; }
  }
  async function* allLogs() { yield* named(); for (const root of roots) yield* logs(root); }
  const totals = { never_upload_rules: neverUpload.length, logs_with_posts: 0, logs_too_large: 0, posts_found: 0, newly_indexed: 0, indexed_total: 0, indexed_withheld: 0, failed_writes: 0, unrecognized_receipts: 0,
    logs_unchanged: 0, copies_written: 0, copy_reads: 0, pointers_registered: 0, pointers_without_copy: 0, pointers_not_router_tool: 0, pointers_already: 0, pointers_withheld: 0, pointers_failed: 0,
    links_posts_checked: 0, links_posts_with_repo: 0, links_posts_with_papers: 0, links_sent: 0, links_repos_not_confirmed: 0, links_github_asked: 0, links_github_paused: false,
    uploaded: 0, already_uploaded: 0, uploaded_from_copy: 0, withheld: 0, not_your_post: 0, failed: 0 };
  const report = [], scanned = [], read = new Set();
  // What --bind would make of a whole log under the current rules, or null when nothing would withhold it.
  const bindWithheld = (r, check) => check.neverUpload ? `the session calls ${check.neverUpload.tool} at line ${check.neverUpload.line}, whose results are never uploaded; a bind of lines before it is not withheld by that`
    : isExcluded(r.parentSessionId) ? VIA_PARENT : null;

  // 0. --list-sessions: one JSON line per session log found. Read here, one line at a time; nothing is sent or changed.
  if (flag('--list-sessions')) {
    let out = '';
    const seenPaths = new Set();
    for await (const log of allLogs()) {
      if (seenPaths.has(log.path)) continue;
      seenPaths.add(log.path);
      const reader = sessionReader(basename(log.path), { neverUpload });
      await eachLine(log.path, (line, i) => { reader.push(line, i); }).catch(() => null);
      const r = reader.result();
      if (!r.kind) continue;
      const abs = resolve(log.path), indexed = Object.entries(state.index).filter(([, e]) => e.log === log.path || e.log === abs);
      out += JSON.stringify({ path: abs, session_id: r.logSessionId, parent_session_id: r.parentSessionId, agent: r.kind,
        first_timestamp: r.firstTimestamp, last_timestamp: r.lastTimestamp, person_turns: r.personTurns, tool_calls: r.toolCalls, lines: r.lines, bytes: log.bytes,
        posts_made_here: r.posts.length, posts_indexed: indexed.filter(([, e]) => !e.bound).map(([id]) => id), posts_bound: indexed.filter(([, e]) => e.bound).map(([id]) => id),
        opens_with_summary: r.startsFromSummary, never_upload_from_line: r.neverUpload?.line ?? null,
        bind_whole_log_withheld: bindWithheld(r, { neverUpload: r.neverUpload }) }) + '\n';
    }
    await new Promise(resolve => process.stdout.write(out, resolve));
    process.exitCode = 0;
  } else {   // everything below, up to "end of: not --list-sessions"
  {
    for await (const log of allLogs()) {
      if (read.has(log.path)) continue;
      read.add(log.path);
      if (log.bytes > MAX_LOG_BYTES) { totals.logs_too_large++; continue; }
      // A log unchanged since it was last read, under the same rules, has nothing new: its posts and its session's
      // ancestry are already recorded. This keeps the hook's runs at session start short.
      const before = state.unchanged[log.path];
      if (before && before.bytes === log.bytes && before.mtimeMs === log.mtimeMs) { totals.logs_unchanged++; continue; }
      // Logs are read one line at a time and never held whole: a session log can be hundreds of megabytes, and
      // holding one (or several) with its lines ran the hook out of memory. First pass: does the log mention a
      // Router write or a never-upload tool, and which session started it. A log with neither has its origin read
      // from its first 2,000,000 characters only, as before.
      const fileName = basename(log.path), HEAD_CHARS = 2_000_000;
      const fullOrigin = originReader(fileName), headOrigin = originReader(fileName);
      let full = false, chars = 0;
      await eachLine(log.path, line => {
        if (!full && (mentionsRouterWrite(line) || mentionsNeverUpload(line, neverUpload))) full = true;
        fullOrigin.push(line);
        const end = chars + line.length;   // where this line's newline is in the whole text
        if (end < HEAD_CHARS) headOrigin.push(line);
        chars = end + 1;
        return full && fullOrigin.done;
      });
      state.unchanged[log.path] = { bytes: log.bytes, mtimeMs: log.mtimeMs };
      // Every log's ancestry is recorded, also when it holds no post: it may sit between two that do.
      const origin = full || chars - 1 <= HEAD_CHARS ? fullOrigin.result() : headOrigin.result();
      if (origin.logSessionId) {
        const known = state.sessions[origin.logSessionId] ||= {};
        if (origin.parentSessionId) known.parent = origin.parentSessionId;
        if (origin.startsFromSummary) known.summary = true;
      }
      if (!full) continue;
      // Second pass: the posts, each with the fingerprint of its slice. Slices follow one another from the first
      // line, so one running hash covers the slice being read.
      const finder = postFinder({ neverUpload, excludedSessions: excluded(), origin });
      const hashes = [];
      let sliceStart = 0, running = createHash('sha256');
      await eachLine(log.path, (line, i) => {
        running.update(i > sliceStart ? '\n' + line : line);
        const before = finder.posts.length;
        finder.push(line, i);
        for (let k = before; k < finder.posts.length; k++) {
          const post = finder.posts[k];
          if (post.firstLine > post.lastLine) { hashes[k] = EMPTY_SLICE; continue; }   // a second post answered on the same line
          if (post.firstLine !== sliceStart || post.lastLine !== i) throw new Error('A post slice did not start where the last one ended.');
          hashes[k] = running.digest('hex'); running = createHash('sha256'); sliceStart = i + 1;
        }
      });
      const found = finder.result();
      if (found.calledNeverUpload && found.logSessionId) state.sessions[found.logSessionId].called = true;
      if (!found.posts.length) continue;
      totals.logs_with_posts++; totals.failed_writes += found.failedWrites; totals.unrecognized_receipts += found.unrecognizedResults;
      scanned.push({ path: log.path, parent: found.parentSessionId, posts: found.posts.map((post, k) => ({ ...post, hash: hashes[k] })) });
    }
  }
  const now = new Date().toISOString();
  for (const log of scanned) {
    // The session that started this one may have been read later in the same run.
    const viaParent = isExcluded(log.parent) ? VIA_PARENT : null;
    for (const post of log.posts) {
      totals.posts_found++;
      const withheld = post.withheld || viaParent || undefined, known = state.index[post.entryId];
      // A resumed session repeats its history; the first log seen keeps the post. A post its author bound keeps its
      // bound lines, which are judged by their own rule (section 1b).
      if (known) { if (withheld && !known.withheld && !known.bound && known.log === log.path) known.withheld = withheld; continue; }
      state.index[post.entryId] = { agent: post.agent, log: log.path, first_line: post.firstLine, last_line: post.lastLine, session_id: post.sessionId,
        posted_at: post.postedAt, previous_entry_id: post.previousEntryId, withheld, slice_sha256: post.hash, tool: post.tool, indexed_at: now };
      totals.newly_indexed++;
    }
  }
  // Which of these posts (all from one log) this machine's copy holds exactly as indexed. Read fresh each time it is
  // asked, one line at a time, and only as far as the last of their slices. With `tools`, also the tool that made
  // each post, read again from the copy (as findPosts over the copy would find it; the session's origin plays no
  // part in which tool or lines a post has, so none is read).
  // With `links`, also the links in each post's slice (and the log's first line, which names a Codex session's folder).
  async function copyCheck(entryIds, { tools = false, links = false } = {}) {
    const items = entryIds.map(id => [id, state.index[id]]).filter(([, item]) => item);
    const copy = items.length && state.copies[items[0][1].log];
    const result = new Map();
    const usable = copy ? items.filter(([, item]) => item.log === items[0][1].log && copy.lines >= item.last_line + 1) : [];
    if (!usable.length) return result;
    const ranges = usable.map(([id, item]) => ({ id, first: item.first_line, last: item.last_line }));
    const hasher = sliceHasher(ranges), last = Math.max(...ranges.map(r => r.last));
    const finder = tools ? postFinder({ neverUpload: [], origin: { sessionId: null, logSessionId: null, parentSessionId: null, startsFromSummary: false } }) : null;
    const collectors = links ? ranges.map(r => [r, linkCollector()]) : [];
    totals.copy_reads++;
    // Read one line past the last slice: every line of a copy ends with a newline, so line r.last is known to be
    // complete in the copy only when a line r.last + 1 (if only the empty one after the final newline) follows it.
    const read = await eachLine(copy.file, (line, i) => {
      hasher.push(line, i); finder?.push(line, i);
      for (const [r, c] of collectors) if (i === 0 || (i >= r.first && i <= r.last)) c.push(line);
      return i > last;
    }).catch(() => null);
    if (read === null) return result;
    for (const r of ranges) {
      // A copy cut short would otherwise match an empty slice (a second post answered on the same line) by its empty
      // hash, whatever its recorded line count says.
      if (read <= r.last + 1 || hasher.digest(r) !== state.index[r.id].slice_sha256) continue;
      const post = finder?.posts.find(p => p.entryId === r.id && p.firstLine === r.first && p.lastLine === r.last);
      result.set(r.id, { tool: post?.tool || null, links: collectors.find(([x]) => x === r)?.[1].result() || null });
    }
    return result;
  }
  // The automatic path (--pointers-only, which the plugin's hook runs) registers only posts made by this plugin's
  // own Router server in Claude Code. The tool is read again from the copy, so an index entry made before tools were
  // recorded is judged the same way. Codex names its MCP servers as each person configured them, so there is no
  // fixed name to check, and Codex posts are left to the manual --pointers command.
  const ROUTER_TOOL = /^mcp__plugin_teleport-router_router__(?:router_write_entry|write_to_shared_notebook|channel_[\w-]+|skill_[\w-]+)$/;
  const madeByRouter = (entryId, held) => state.index[entryId].agent === 'claude-code' && ROUTER_TOOL.test(held.tool || '');
  // This machine's own copy of each log, from its first line to the last line of the last post this index takes
  // from it and does not withhold, automatic or bound. Lines before a kept slice are never withheld: a post is
  // withheld from the first call to a never-upload tool onward, and a bound range at or after such a call is
  // withheld too. Nothing after the last kept slice is copied, nor anything from a log whose posts are all withheld.
  // Slices may overlap (a bound range can share lines with an automatic slice or another bound range); the copy
  // holds each line once, and each slice is checked on its own. The copy is used only when the original log is gone.
  const boundIn = path => Object.entries(state.index).filter(([, e]) => e.bound && e.log === path && !e.withheld)
    .map(([entryId, e]) => ({ first: e.first_line, last: e.last_line, entryId }));
  async function ensureCopy(path, ranges) {
    if (!ranges.length) return null;
    const needed = Math.max(state.copies[path]?.lines || 0, ...ranges.map(r => r.last + 1));
    // Rewritten when it would not cover the newest post, or when the copy file has gone.
    if ((state.copies[path]?.lines || 0) >= needed && await lstat(state.copies[path].file).then(f => f.isFile(), () => false)) return null;
    const file = join(copiesDir, createHash('sha256').update(path).digest('hex').slice(0, 16), basename(path));
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      // Streamed from the log to the copy, one line at a time. The log may have been appended to since it was read,
      // never rewritten; the slices are checked again as they are copied, and the copy is kept only if they match.
      const hasher = sliceHasher(ranges), out = await open(tmp, 'w', 0o600);
      let copied = 0;
      try {
        let batch = [], size = 0;
        // writeFile on the handle writes the whole batch at the current position, however many writes that takes.
        const flush = async () => { if (batch.length) { const text = batch.join(''); batch = []; size = 0; await out.writeFile(text); } };
        await eachLine(path, (line, i) => {
          hasher.push(line, i); batch.push(line, '\n'); size += line.length + 1; copied = i + 1;
          const done = copied >= needed;
          return done || size >= 4 * 1024 * 1024 ? flush().then(() => done) : false;
        });
        await flush();
      } finally { await out.close(); }
      if (copied < needed || ranges.some(r => hasher.digest(r) !== state.index[r.entryId].slice_sha256)) throw new Error('changed while it was read');
      await rename(tmp, file);
      state.copies[path] = { file, lines: needed, at: now };
      // Read back: a pointer is registered only for a post whose slice the copy is known to hold.
      const ids = [...new Set(ranges.map(r => r.entryId))];
      if ((await copyCheck(ids)).size !== ids.length) { delete state.copies[path]; throw new Error('the copy did not read back the same'); }
      totals.copies_written++;
      return null;
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {}); delete state.unchanged[path];
      const error = `Could not copy its lines: ${err.message}`;
      report.push({ log: basename(path), error });
      return error;
    }
  }
  for (const log of scanned) {
    // A post's ID can appear more than once in a log, for example when a later Router call returns the same note's
    // receipt. The index keeps the first; only that slice is checked and copied.
    const mine = log.posts.filter(p => { const e = state.index[p.entryId]; return e?.log === log.path && !e.withheld && !e.bound && p.firstLine === e.first_line && p.lastLine === e.last_line; });
    if (!mine.length) continue;
    await ensureCopy(log.path, [...mine.map(p => ({ first: p.firstLine, last: p.lastLine, entryId: p.entryId })), ...boundIn(log.path)]);
  }

  // 1b. Bind: posts the author ties to lines of a session log of their choosing (see the top of this file).
  const bindTotals = { bound: 0, binds_unchanged: 0, binds_refused: 0, binds_withheld: 0, binds_replaced_automatic: 0 };
  const human = (e, file = e.log) => `${file}, lines ${e.first_line + 1}-${e.last_line + 1}`;
  async function findSession(id) {
    const where = values('--projects').length ? values('--projects') : defaultRoots(), found = [];
    async function* all(dir) {
      for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, item.name);
        if (item.isDirectory()) yield* all(path);
        else if (item.name === `${id}.jsonl` || item.name.endsWith(`-${id}.jsonl`)) yield path;
      }
    }
    for (const root of where) for await (const path of all(root)) if (!found.includes(path)) found.push(path);
    if (!found.length) throw new Error(`No session log for session ${id} was found under ${where.join(', ')}. Give its file with --log, or its folder with --projects.`);
    if (found.length > 1) throw new Error(`More than one log is named for session ${id}: ${found.join(', ')}. Give the one you mean with --log.`);
    return found[0];
  }
  async function bindOne(b) {
    const path = resolve(b.log !== undefined ? b.log : await findSession(b.session));
    const file = await lstat(path).catch(() => null);
    if (!file?.isFile()) throw new Error(`There is no file at ${path}.`);
    // First pass: which kind of log it is, its session, its length, and its first call to a never-upload tool.
    const reader = sessionReader(basename(path), { neverUpload });
    await eachLine(path, (line, i) => { reader.push(line, i); });
    const r = reader.result();
    if (!r.kind) throw new Error(`${path} is neither a Claude Code nor a Codex session log.`);
    if (r.logSessionId) {
      const known = state.sessions[r.logSessionId] ||= {};
      if (r.parentSessionId) known.parent = r.parentSessionId;
      if (r.startsFromSummary) known.summary = true;
      if (r.neverUpload) known.called = true;
    }
    if (!r.lines) throw new Error(`${path} is empty.`);
    const from = b.from ?? 1, to = b.to ?? r.lines;
    if (to > r.lines) throw new Error(`Lines ${from}-${to} are outside ${path}, which has ${r.lines} lines.`);
    const first = from - 1, last = to - 1, existing = state.index[b.entryId];
    if (existing && existing.log === path && existing.first_line === first && existing.last_line === last) return { entry: b.entryId, unchanged: true, lines: `${from}-${to}` };
    const uploaded = state.traces[b.entryId] && !state.traces[b.entryId].skipped;
    if (existing?.bound) throw new Error(`Post ${b.entryId} is already bound to session ${existing.session_id} (${human(existing)}). Nothing was changed.`);
    if (existing && uploaded) throw new Error(`Post ${b.entryId} already has its trace on Router: the part of session ${existing.session_id} that led to it (${human(existing)}). A post gets one trace, written once.`);
    // Second pass, only as far as the last bound line: the fingerprint, the records and their times.
    const check = bindCheck({ first, last, neverUpload });
    await eachLine(path, (line, i) => check.push(line, i));
    const c = check.result();
    if (!c.complete) throw new Error(`${path} changed while it was read. Try again.`);
    if (!c.records) throw new Error(`Lines ${from}-${to} of ${path} hold no records.`);
    if (b.expectSha && c.sha256 !== b.expectSha) throw new Error(`Lines ${from}-${to} of ${path} changed since they were proposed. Ask for the trace again, so its session is looked for anew.`);
    const withheld = c.neverUpload ? `the session called ${c.neverUpload.tool} at line ${c.neverUpload.line}, at or before the bound lines, and its results are never uploaded`
      : isExcluded(r.parentSessionId) ? VIA_PARENT : undefined;
    state.index[b.entryId] = { agent: r.kind, log: path, first_line: first, last_line: last, session_id: r.sessionId, posted_at: null, previous_entry_id: null,
      withheld, slice_sha256: c.sha256, tool: null, indexed_at: now,
      bound: { at: now, work_from: c.workFrom, work_to: c.workTo, ...(r.startsFromSummary ? { opens_with_summary: true } : {}) } };
    // The post's automatic slice (when the hook indexed it as part of the session in which it was written) is replaced.
    // A pointer Router already holds for it keeps the fingerprint it was registered with; see --pointers below.
    if (existing) delete state.pointers[b.entryId];
    read.add(path);
    const copyError = withheld ? null : await ensureCopy(path, [...boundIn(path),
      ...Object.entries(state.index).filter(([id, e]) => !e.bound && !e.withheld && e.log === path && state.copies[path] && e.last_line < state.copies[path].lines).map(([entryId, e]) => ({ first: e.first_line, last: e.last_line, entryId }))]);
    return { entry: b.entryId, bound: true, agent: r.kind, session: r.sessionId, log: path, lines: `${from}-${to}`, records: c.records, work_from: c.workFrom, work_to: c.workTo,
      ...(b.from === undefined && b.to === undefined ? { whole_session: `All ${r.lines} lines of the session are bound, including work unrelated to this post. To bind only the part that led to it, run again with --from-line and --to-line before anything is uploaded.` } : {}),
      slice_sha256: c.sha256, ...(withheld ? { withheld } : {}), ...(r.startsFromSummary ? { opens_with_summary: true } : {}),
      ...(existing ? { replaced_automatic: `the part of session ${existing.session_id} that led to the post (${human(existing)})` } : {}), ...(copyError ? { copy_error: copyError } : {}) };
  }
  for (const b of binds) {
    try {
      const done = await bindOne(b);
      if (done.unchanged) bindTotals.binds_unchanged++;
      else { bindTotals.bound++; if (done.withheld) bindTotals.binds_withheld++; if (done.replaced_automatic) bindTotals.binds_replaced_automatic++; }
      report.push(done);
    } catch (err) { bindTotals.binds_refused++; report.push({ entry: b.entryId, error: `Not bound: ${err.message}` }); }
  }
  // A session proposed for a post by an earlier run (section 1c), bound now that the person confirmed it.
  for (const entryId of bindProposed) {
    const p = state.proposed[entryId];
    if (!p) { bindTotals.binds_refused++; report.push({ entry: entryId, error: 'Not bound: no session is proposed for this post on this machine. Ask for its trace again to look for one.' }); continue; }
    try {
      const done = await bindOne({ entryId, log: p.log, from: p.from_line, to: p.to_line, expectSha: p.slice_sha256 });
      if (done.unchanged) bindTotals.binds_unchanged++;
      else { bindTotals.bound++; if (done.withheld) bindTotals.binds_withheld++; if (done.replaced_automatic) bindTotals.binds_replaced_automatic++; }
      delete state.proposed[entryId];
      report.push({ ...done, from_proposal: true });
    } catch (err) { bindTotals.binds_refused++; report.push({ entry: entryId, error: `Not bound: ${err.message}` }); }
  }
  if (binds.length || bindProposed.length) Object.assign(totals, bindTotals);

  // 1c. A post named with --upload that no receipt indexed may have been written through another Router connection,
  // which can bring it to this Router as a copy under an ID its session never saw (see "Finding a post by the write
  // that carried it" in trace-lib.mjs). Once this run's sweep reached back to the post's time, so that a receipt
  // would have been found, the post's text is read from Router and the logs are searched in one pass for the write
  // that carried it, back to 14 days before the post whatever --days says, each log only if it was active by then.
  // Nothing found this way is indexed or uploaded: a post gets one trace, written once, and text is evidence, not
  // proof. A single write is proposed, with its lines, its time and the text it carried, for the person to bind if it
  // is the session that led to the post; writes in several sessions that fit about equally are listed instead.
  const notFound = new Map(), proposed = new Map();
  /** A post's text as Router gives it to its author: {text}, or {error}. */
  async function postText(entryId) {
    const response = await fetch(`${router}/api/entry/${encodeURIComponent(entryId)}`, { headers: { Authorization: `Bearer ${routerKey}` },
      redirect: 'error', signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!response) return { error: 'Router did not answer' };
    const data = await response.json().catch(() => null);
    if (!response.ok) return { error: `Router answered ${response.status}${typeof data?.error === 'string' ? `: ${data.error}` : ''}` };
    return typeof data?.content === 'string' && data.content.trim() ? { text: data.content } : { error: 'Router gave no text for it' };
  }
  /** The time of a log's first record that has one, from its first 50 lines, or null. */
  async function firstTime(path) {
    let at = null, n = 0;
    await eachLine(path, line => {
      try { const t = Date.parse(JSON.parse(line)?.timestamp); if (Number.isFinite(t)) { at = t; return true; } } catch { /* not a record */ }
      return ++n >= 50;
    }).catch(() => null);
    return at;
  }
  const unindexed = [...new Set(values('--upload'))].filter(id => !state.index[id]);
  const targets = [];
  // A post older than this run's sweep is left to a run with a larger --days (the owner tool makes one): its receipt
  // may still be in a log the sweep did not read.
  if (routerKey) for (const entryId of unindexed) {
    const at = entryIdTime(entryId);
    if (at === null || at < cutoff) continue;
    const got = await postText(entryId);
    if (got.text) targets.push({ entryId, text: got.text, at });
    else notFound.set(entryId, `No receipt for this post is in the session logs read, and its text could not be read from Router to look for the write that carried it (${got.error}). Nothing was uploaded. Try again.`);
  }
  if (targets.length) {
    const since = Math.min(...targets.map(t => t.at)) - CARRIER_WINDOW.beforeMs, found = new Map(targets.map(t => [t.entryId, []]));
    async function* carrierLogs() { yield* named(); for (const root of roots) yield* logs(root, since); }
    let looked = 0;
    for await (const log of carrierLogs()) {
      if (log.bytes > MAX_LOG_BYTES) continue;
      let these = targets.filter(t => log.mtimeMs >= t.at - CARRIER_WINDOW.beforeMs);
      if (!these.length) continue;
      const began = await firstTime(log.path);
      if (began !== null) these = these.filter(t => began <= t.at + CARRIER_WINDOW.afterMs);
      if (!these.length) continue;
      looked++;
      const finder = carrierFinder(these);
      await eachLine(log.path, (line, i) => { finder.push(line, i); }).catch(() => null);
      for (const [entryId, writes] of finder.result()) found.get(entryId).push(...writes.map(w => ({ ...w, path: log.path, mtimeMs: log.mtimeMs })));
    }
    const where = w => `${w.path}, lines ${w.firstLine + 1}-${w.lastLine + 1} (${w.tool}, ${w.at})`;
    for (const t of targets) {
      const choice = chooseCarrier(found.get(t.entryId)), w = choice.write;
      if (w) {
        // The fingerprint of the proposed lines, kept with the proposal, so that --bind-proposed binds exactly what the
        // person was shown (and nothing passes a shell but the post's ID).
        const check = bindCheck({ first: w.firstLine, last: w.lastLine, neverUpload });
        await eachLine(w.path, (line, i) => check.push(line, i)).catch(() => null);
        const c = check.result();
        if (!c.complete) { notFound.set(t.entryId, `A write in ${where(w)} carried this post's text, but that log changed while it was read. Nothing was uploaded. Try again.`); continue; }
        const bind = `capture-traces.mjs --bind-proposed ${t.entryId}`;
        const p = { how: w.how, log: w.path, from_line: w.firstLine + 1, to_line: w.lastLine + 1, tool: w.tool, written_at: w.at, chars: w.chars, excerpt: w.excerpt };
        state.proposed[t.entryId] = { ...p, slice_sha256: c.sha256, at: new Date().toISOString() };
        proposed.set(t.entryId, { ...p, bind });
        notFound.set(t.entryId, `No receipt for this post is in the session logs read, but ${w.how === 'id' ? `Router's receipt for it answers a write in ${where(w)}` : `a write in ${where(w)} carried ${w.chars} characters of its text word for word`}. Nothing was uploaded: a post gets one trace, so the person decides. If that is the session that led to the post, link it, then upload again: ${bind}`);
      } else if (choice.closest) {
        notFound.set(t.entryId, `No receipt for this post is in the session logs read, and writes in more than one session carried its text about equally, so none is proposed: ${choice.closest.map(where).join('; ')}. If one of them led to the post, link it, then upload again: capture-traces.mjs --bind ${t.entryId} --log <file> --from-line <first> --to-line <last>.`);
      } else notFound.set(t.entryId, `${NOT_INDEXED} No Router write in the ${looked} session ${looked === 1 ? 'log' : 'logs'} active when it could have been written carried its text. Try a larger --days.`);
    }
    totals.proposed = proposed.size;
  }
  for (const [path, seen] of Object.entries(state.unchanged)) if (seen.mtimeMs < Date.now() - 45 * 86400_000) delete state.unchanged[path];
  totals.indexed_total = Object.keys(state.index).length;
  totals.indexed_withheld = Object.values(state.index).filter(i => i.withheld).length;
  await saveState();

  // 2. Pointers, only when asked: tell Router that these posts have a trace held on this machine. Only the post's
  // ID, the agent kind and the fingerprint of its log lines are sent. Only posts from the logs this run looked at
  // count, so only posts whose session log is still here and changed within --days. Withheld posts get none, and
  // neither does a post whose slice this machine's copy does not hold, so a pointer always has a trace behind it.
  const pointersOff = rules.pointers === false;
  if (pointersAsked && !pointersOff) {
    if (!routerKey) await stop('--pointers needs your Router key: --key-file <file> or the ROUTER_KEY environment variable. Nothing was sent.');
    const seen = Object.keys(state.index).filter(id => read.has(state.index[id].log));
    const onlyRouterTool = flag('--pointers-only');
    // Links, unless the rules or --no-links say none. A post's links are worked out once; again only when a repository
    // could not be checked: on the next run after a rate limit or a network failure, or a day later (three times at
    // most) when GitHub did not confirm it.
    const linksOn = !flag('--no-links') && rules.links !== false;
    const wantsPointer = known => !(known && !known.skipped) && !(known?.skipped && (known.tries || 1) >= 3);
    const linksDue = known => {
      if (!linksOn || !known || known.skipped) return false;
      const l = known.links;
      if (!l) return true;
      return l.pending === 'next-run' || (l.pending === 'later' && (l.tries || 0) < 3 && Date.now() - Date.parse(l.at) > 20 * 3600_000);
    };
    const wanting = entryId => {
      const known = state.pointers[entryId];
      return !state.index[entryId].withheld && (wantsPointer(known) || linksDue(known));
    };
    state.repo_checks ||= {};
    const checker = repoChecker({ cache: state.repo_checks });
    // The folder's own remote, asked of git only when the slice names no repository and the folder is still here.
    const remotes = new Map();
    const remoteOf = cwd => {
      const ask = () => new Promise(resolve => execFile('git', ['-C', cwd, 'remote', 'get-url', 'origin'],
        { timeout: 5000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, out) => resolve(err ? null : String(out).trim())));
      if (!remotes.has(cwd)) remotes.set(cwd, lstat(cwd).then(s => s.isDirectory() ? ask() : null, () => null));
      return remotes.get(cwd);
    };
    const linksSha = links => createHash('sha256').update(JSON.stringify(links)).digest('hex');
    // Each log's copy is read once for all its posts that may get a pointer, not once per post.
    const byLog = new Map();
    for (const entryId of seen.filter(wanting)) { const log = state.index[entryId].log; byLog.set(log, [...(byLog.get(log) || []), entryId]); }
    const heldInCopy = new Map();
    for (const ids of byLog.values()) for (const [id, held] of await copyCheck(ids, { tools: onlyRouterTool, links: linksOn })) heldInCopy.set(id, held);
    for (const entryId of seen) {
      const item = state.index[entryId], known = state.pointers[entryId];
      if (item.withheld) { if (!state.pointers[entryId]) totals.pointers_withheld++; continue; }
      if (!wanting(entryId)) continue;
      const held = heldInCopy.get(entryId);
      if (!held) { totals.pointers_without_copy++; continue; }
      if (onlyRouterTool && !madeByRouter(entryId, held)) { totals.pointers_not_router_tool++; continue; }
      const newPointer = wantsPointer(known), at = new Date().toISOString();
      // Only public repositories and papers are in `resolved.links`; nothing about the others leaves this machine.
      let resolved = null, linkRecord;
      if (linksOn && held.links) {
        resolved = await resolveLinks(held.links, checker, { remoteOf });
        totals.links_posts_checked++;
        if (resolved.links.some(l => l.kind === 'repo')) totals.links_posts_with_repo++;
        if (resolved.links.some(l => l.kind === 'paper')) totals.links_posts_with_papers++;
        totals.links_repos_not_confirmed += resolved.unconfirmed;
      }
      const before = known?.links;
      // An existing pointer is sent links only when there are some it does not hold already.
      const sendLinks = !!resolved && resolved.links.length > 0 && (newPointer || before?.sha !== linksSha(resolved.links));
      if (resolved) linkRecord = { at, count: sendLinks ? resolved.links.length : before?.count || 0, sha: sendLinks ? linksSha(resolved.links) : before?.sha || null,
        pending: resolved.pending, tries: (before?.tries || 0) + (resolved.pending === 'later' ? 1 : 0) };
      if (!newPointer && !sendLinks) { if (linkRecord) known.links = linkRecord; continue; }
      try {
        const send = withLinks => fetch(router + '/api/trace-pointers', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${routerKey}` },
          body: JSON.stringify({ entry_id: entryId, agent: item.agent || 'claude-code', slice_sha256: item.slice_sha256, ...(withLinks ? { links: resolved.links } : {}) }), signal: AbortSignal.timeout(20_000) });
        let r = await send(sendLinks), data = await r.json().catch(() => ({}));
        // Links Router refuses never stop the pointer itself: it is registered without them, and they are not sent again.
        if (r.status === 400 && sendLinks && newPointer) {
          report.push({ entry: entryId, error: `Links refused: ${data.error || 'Router answered 400'}` });
          r = await send(false); data = await r.json().catch(() => ({}));
          linkRecord = { ...linkRecord, count: 0, sha: null, pending: null, refused: true };
        }
        if (r.ok) {
          // Router keeps a repository only when it confirms, itself, that it is public; one it could not is tried again later.
          if (linkRecord && data.links_dropped > 0 && !linkRecord.pending) { linkRecord.pending = 'later'; linkRecord.tries++; }
          if (sendLinks && !linkRecord.refused) totals.links_sent++;
          if (newPointer) { state.pointers[entryId] = { at, state: data.trace, ...(linkRecord ? { links: linkRecord } : {}) }; data.registered ? totals.pointers_registered++ : totals.pointers_already++; }
          else known.links = linkRecord;
          // Router keeps a post's first pointer. One registered for the post's automatic slice, before it was bound, keeps that fingerprint;
          // Router does not use it to check the trace uploaded later, which is the bound one.
          if (newPointer && !data.registered && item.bound && data.slice_sha256 && data.slice_sha256 !== item.slice_sha256)
            report.push({ entry: entryId, note: 'Router already held a pointer for this post, registered with the fingerprint of the part of the session in which it was written. Router keeps that first pointer; the trace uploaded for this post will be the bound one.' });
        }
        // Another account's post, or one deleted: tried on three runs before it is left alone.
        else if (r.status === 404) {
          if (newPointer) state.pointers[entryId] = { skipped: 'not your post, or deleted', tries: (known?.tries || 0) + 1, at };
          else known.links = { ...linkRecord, pending: null, gone: true };
          if (newPointer && item.bound) { totals.pointers_failed++; report.push({ entry: entryId, error: 'Router refused the pointer: it registers one only for a post of your own that still exists. Check the entry ID and the Router key. The binding stays on this machine.' }); }
        }
        else if (r.status === 400 && !newPointer) {
          known.links = { ...linkRecord, count: before?.count || 0, sha: before?.sha || null, pending: null, refused: true };
          report.push({ entry: entryId, error: `Links refused: ${data.error || 'Router answered 400'}` });
        }
        else { totals.pointers_failed++; report.push({ entry: entryId, error: `${newPointer ? 'Pointer' : 'Links'} not registered: ${data.error || `Router answered ${r.status}`}` }); if (r.status === 401) break; }
      } catch (err) { totals.pointers_failed++; report.push({ entry: entryId, error: `${newPointer ? 'Pointer' : 'Links'} not registered: ${err.message}` }); break; }
    }
    totals.links_github_asked = checker.stats.asked; totals.links_github_paused = checker.stats.stopped;
    await saveState();
  }

  // 3. Upload only what was named.
  const wanted = flag('--upload-all')
    ? Object.keys(state.index).filter(id => { const t = state.traces[id]; return !t || (t.skipped && (t.tries || 1) < 3); })
    : [...new Set(values('--upload'))];
  // Uploading without rules would mean nobody decided what must stay on the machine.
  if (wanted.length && !uploadRules) await stop(`Before the first upload, ${rulesText === null ? 'create' : 'add to'} ${rulesPath} the list of tools whose results must never be uploaded, for example { "never_upload_tools": ["mcp__diary__"] }. An empty list is allowed: { "never_upload_tools": [] }. Nothing was uploaded.`);
  let owner = null;
  async function ownerKey() {
    if (owner) return owner;
    // The key traces are encrypted to must come from the owner, not from Router: Router is who must not read them.
    const mine = value('--owner-key-file') ? publicKeyOf((await readFile(value('--owner-key-file'), 'utf8')).trim())
      : value('--owner-public-key') ? compressPublicKey(value('--owner-public-key')) : state.owner?.publicKey;
    if (!mine) await stop('The first upload needs your storage key, so traces are encrypted to a key you supplied and not one Router reported.\nGive --owner-key-file <file with your storage key> or --owner-public-key <its public key, from your own copy>. Nothing was uploaded.');
    if (state.owner && state.owner.publicKey !== mine) await stop(`The storage key given differs from the one remembered in ${statePath}. Nothing was uploaded. If you changed your storage key, delete the "owner" entry there.`);
    const reported = await call('/api/traces/owner', { agent_key: true });
    if (compressPublicKey(reported.owner_public_key) !== mine) await stop('Router reports a different storage key for your account than the one you gave. Nothing was uploaded. Check which storage is linked to your Router account.');
    if (state.owner && state.owner.did !== reported.owner_did) await stop('Router reports a different storage identity than the one remembered. Nothing was uploaded.');
    if (!state.owner) { state.owner = { handle: reported.handle, did: reported.owner_did, publicKey: mine, confirmedAt: new Date().toISOString() }; await saveState(); }
    const agentPublicKey = verifiedAgentKey(reported.agent_certificate, reported.owner_did, reported.space, mine);
    if (value('--agent-public-key') && agentPublicKey !== compressPublicKey(value('--agent-public-key')))
      await stop('The trace agent key does not match this machine’s authorization. Re-authorize it in the browser before uploading.');
    return owner = { did: reported.owner_did, publicKey: mine, agentPublicKey, maxBytes: Math.min(reported.full_max_bytes || 6 * 1024 * 1024, 6 * 1024 * 1024) };
  }
  const extraction = flag('--extraction-copy');
  let release = null;
  async function releaseKey() {
    if (release) return release;
    // As with the owner key: the key an extraction copy is wrapped to must be one the owner checked, not one Router reported.
    const status = await call('/api/insights/consent/status');
    if (!status.active) await stop(`--extraction-copy needs a current insights consent (${status.reason}). Nothing was uploaded.`);
    const pinned = value('--release-key') ? compressPublicKey(value('--release-key')) : state.enclave?.releaseKey;
    if (!pinned) await stop('The first extraction copy needs --release-key <the enclave key you checked with insights-owner.mjs enclave>. Nothing was uploaded.');
    if (state.enclave && state.enclave.releaseKey !== pinned) await stop(`The enclave key given differs from the one remembered in ${statePath}. Nothing was uploaded.`);
    if (compressPublicKey(status.release_key) !== pinned || compressPublicKey(status.policy.enclave.releaseKey) !== pinned)
      await stop('Router or your consent names an enclave key other than the one you checked. Nothing was uploaded.');
    if (!state.enclave) { state.enclave = { releaseKey: pinned, confirmedAt: new Date().toISOString() }; await saveState(); }
    return release = { publicKey: pinned, policyId: status.policy.policyId };
  }

  // findPosts over a whole log (or this machine's copy of it), read one line at a time. Of the lines, only the first
  // and those of the indexed slice are kept, at their own positions: all that sourceOf and buildTrace read. The rest
  // of the array is empty, and its length is the log's line count.
  async function readForUpload(path, item) {
    const fileName = basename(item.log), origin = originReader(fileName);
    await eachLine(path, line => { origin.push(line); return origin.done; });
    const finder = postFinder({ neverUpload, excludedSessions: excluded(), origin: origin.result() });
    const lines = [];
    const count = await eachLine(path, (line, i) => {
      if (i === 0 || (i >= item.first_line && i <= item.last_line)) lines[i] = line;
      finder.push(line, i);
    });
    lines.length = count;
    return { lines, found: finder.result() };
  }
  // The same for a bound post, read only as far as its last line: its range is checked again with bindCheck, and
  // whether it is withheld is decided again (a never-upload call at or before its last line, or an excluded parent).
  async function readBound(path, item) {
    const origin = originReader(basename(item.log)), check = bindCheck({ first: item.first_line, last: item.last_line, neverUpload });
    const lines = [];
    await eachLine(path, (line, i) => {
      origin.push(line);
      if (i === 0 || (i >= item.first_line && i <= item.last_line)) lines[i] = line;
      return check.push(line, i);
    });
    lines.length = item.last_line + 1;
    return { lines, origin: origin.result(), check: check.result() };
  }
  const postOf = (entryId, item) => ({ entryId, agent: item.agent, firstLine: item.first_line, lastLine: item.last_line, previousEntryId: item.previous_entry_id,
    sessionId: item.session_id, postedAt: item.posted_at, withheld: item.withheld,
    ...(item.bound ? { bound: { at: item.bound.at, workFrom: item.bound.work_from, workTo: item.bound.work_to, opensWithSummary: !!item.bound.opens_with_summary } } : {}) });
  for (const entryId of wanted) {
    const item = state.index[entryId], known = state.traces[entryId];
    if (!item) {
      totals.failed++;
      const c = proposed.get(entryId);
      report.push({ entry: entryId, error: notFound.get(entryId) || `${NOT_INDEXED} Try a larger --days.`, ...(c ? { proposed: c } : {}) });
      continue;
    }
    if (known && !known.skipped) { totals.already_uploaded++; continue; }
    const line = { entry: entryId, agent: item.agent, session: item.session_id?.slice(0, 8), posted_at: item.posted_at };
    let built, small = null, fromCopy = false;
    try {
      // The original log, or this machine's copy of its lines once the agent has cleaned the original up.
      // Read one line at a time; only the first line and this post's slice are kept (see readForUpload).
      const reader = item.bound ? readBound : readForUpload;
      let read = await reader(item.log, item).catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
      const copy = state.copies[item.log];
      if (!read && copy) { read = await reader(copy.file, item).catch(() => null); fromCopy = !!read; }
      let post, lines = read?.lines;
      if (read && item.bound) {
        const { check, origin } = read;
        if (!check.complete || check.sha256 !== item.slice_sha256) throw new Error('The session log changed since this post was bound to it.');
        post = postOf(entryId, item);
        post.withheld ||= (check.neverUpload ? `the session called ${check.neverUpload.tool} at line ${check.neverUpload.line}, at or before the bound lines, and its results are never uploaded` : null)
          || (isExcluded(origin.parentSessionId) ? VIA_PARENT : null);
        if (post.withheld && !item.withheld) item.withheld = post.withheld;
      } else if (read) {
        // Decide again whether this trace may be uploaded: an exclusion may have been learned since it was indexed.
        const fresh = read.found;
        post = fresh.posts.find(p => p.entryId === entryId);
        if (!post || post.firstLine !== item.first_line || post.lastLine !== item.last_line || sliceHash(lines, post) !== item.slice_sha256) throw new Error('The session log changed since this post was indexed.');
        post.withheld ||= item.withheld || (isExcluded(fresh.parentSessionId) ? VIA_PARENT : null);
        if (post.withheld && !item.withheld) item.withheld = post.withheld;
      } else if (item.withheld) {
        // A withheld record holds no log lines, so it can be made from the index alone. Withheld posts are never copied.
        post = postOf(entryId, item);
        lines = [];
      } else throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      const where = lines.length ? sourceOf(lines, post) : { cwd: null, git_branch: null, agent_version: null };
      built = buildTrace({ post, lines, source: { log: basename(item.log), ...where }, extraSecrets: [routerKey].filter(Boolean), maxBytes: (await ownerKey()).maxBytes - 64 * 1024 });
      if (extraction && !built.summary.withheld)
        small = buildTrace({ post, lines, source: { log: basename(item.log), ...where }, extraSecrets: [routerKey].filter(Boolean), maxBytes: EXTRACTION_MAX_BYTES });
    } catch (err) { totals.failed++; report.push({ ...line, error: err.code === 'ENOENT' ? 'The session log is no longer on this machine, and no copy of it was kept.' : err.message }); continue; }
    Object.assign(line, { records: built.summary.records, bytes: built.plaintext.length, withheld: built.summary.withheld, secrets_removed: built.summary.secrets_removed ?? 0, shortened_to: built.summary.shortened_to });
    if (built.summary.withheld) totals.withheld++;
    const o = await ownerKey();
    const sealed = sealFull(built.plaintext, { ownerDid: o.did, entryId }, o.publicKey, o.agentPublicKey);
    let derived;
    if (small) {
      const r = await releaseKey();
      const s = sealDerived(small.plaintext, { ownerDid: o.did, entryId }, o.publicKey, r.publicKey);
      derived = { meta: s.meta, data: s.ciphertext.toString('base64'), policy_id: r.policyId };
    }
    try {
      const stored = await call('/api/traces', { entry_id: entryId, full: { meta: sealed.meta, data: sealed.ciphertext.toString('base64') }, ...(derived ? { derived } : {}) });
      state.traces[entryId] = { sha256: stored.full_sha256, bytes: sealed.meta.bytes, at: new Date().toISOString(), withheld: built.summary.withheld || undefined,
        extraction_sha256: stored.derived_sha256 || undefined };
      totals.uploaded++; if (fromCopy) totals.uploaded_from_copy++; report.push({ ...line, uploaded: true, ...(fromCopy ? { from_copy: true } : {}) });
    } catch (err) {
      if (/already has its trace/.test(err.message)) { state.traces[entryId] = { existing: true, at: new Date().toISOString() }; totals.already_uploaded++; }
      // Tried on three runs before it is left alone: the post's group storage may only have been unreachable.
      else if (/not one of your posts/.test(err.message)) { state.traces[entryId] = { skipped: 'not your post, or deleted', tries: (known?.tries || 0) + 1, at: new Date().toISOString() }; totals.not_your_post++; }
      else { totals.failed++; report.push({ ...line, error: err.message }); if (err.status === 401 || err.status === 404) { await saveState(); break; } }
    }
    await saveState();
  }
  const pointing = pointersAsked && !pointersOff;
  const mode = (wanted.length ? (pointing ? 'index, pointers and upload' : 'index and upload')
    : pointing ? `index and pointers (post IDs, agent kind and fingerprints${!flag('--no-links') && rules.links !== false ? ', public repository and paper links' : ''} sent; no trace)` : 'index only (nothing sent)') + (binds.length ? ', with binds' : '');
  console.log(JSON.stringify({ mode, router: wanted.length || pointing ? router : undefined, days, pointers: pointersAsked && pointersOff ? 'off in your rules; nothing registered' : undefined,
    ...totals, traces: report }, null, 1));
  if (totals.failed || totals.pointers_failed || totals.binds_refused) process.exitCode = 1;
  }   // end of: not --list-sessions
} finally { await unlock(); }
