// Router's privacy settings on this computer: where Router works, and what it must never be sent.
//
// The person keeps them in ~/.router/privacy.json, which this plugin reads and never sends anywhere:
//
//   {
//     "default": "on",
//     "folders": { "~/agents/research": "off", "~/clients": "off", "~/clients/site": "on", "~/src/acme": "read" },
//     "never_send": ["Project Falcon"]
//   }
//
// Each session is on (Router as usual), read (search and read only) or off (Router stays out). The folder a session
// started in decides: the most specific folder rule that contains it, else "default", and without the file every
// session is on. "default": "off" lets Router in only where a folder rule says so. A rule can also say "attended":
// Router is then on in a session a person is using and off in any other, such as a scheduled run (see attendedBy).
// A launch script can set ROUTER_SESSION=read or off for the sessions it starts; that can only make a session
// stricter, never looser. ROUTER_SESSION=attended marks a session as one a person is using, which matters only where
// a rule says "attended". A file that cannot be read turns Router off until it is fixed, since the person's exclusions
// are then unknown.
//
// Claude Code runs this file as two hooks:
//
//   node privacy.mjs session-start   prints the start message for the session's level (session-start.md when on)
//   node privacy.mjs pre-tool-use    stops a Router tool call the settings do not allow, before it leaves the computer
//
// The second also stops any Router call whose input holds a word from never_send, the person's own Router key, or a
// credential in a common format ("check_credentials": false turns off the last). That check is deterministic and best
// effort: it knows the formats listed below, not every secret, and it reads only what a call sends, so it cannot tell
// where a sentence came from. Without the settings file or ROUTER_SESSION, Router works as before apart from that check.
//
// Keeping Router's tools and skill out of a session's context altogether is Claude Code's own setting, enabledPlugins:
// for one run, claude --settings '{"enabledPlugins":{"teleport-router@teleport-router":false}}', and for sessions
// started in one folder, scripts/router-privacy.mjs writes it when it sets that folder to off. These hooks are what
// still apply everywhere else: sessions started in a subfolder, sessions started with ROUTER_SESSION, read-only folders.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEVELS = ['on', 'read', 'off'];
export const PREFIX = 'mcp__plugin_teleport-router_router__';
export const ENV_NAME = 'ROUTER_SESSION';

/** Where the settings live for this home folder. */
export function settingsPath(home = homedir()) {
  return path.join(home, '.router', 'privacy.json');
}

/** The stricter of two levels. */
export function stricter(a, b) {
  return LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b;
}

export const isLevel = value => typeof value === 'string' && LEVELS.includes(value);
// A rule can also say "attended": on in a session a person is attending, off in any other (see attendedBy).
export const ATTENDED = 'attended';
export const isRuleValue = value => isLevel(value) || value === ATTENDED;
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const emptySettings = (level = 'on') => ({ default: level, folders: {}, never_send: [], check_credentials: true });
const RULE_VALUES = '"on", "read", "off" or "attended"';

/**
 * Check a parsed settings file. Returns { settings } or { error } with a plain reason. Keys this version does not know
 * are ignored, so a newer plugin's file still works here.
 */
export function checkSettings(raw) {
  if (!plainObject(raw)) return { error: 'it is not a JSON object' };
  const settings = emptySettings();
  if (raw.default !== undefined) {
    if (!isRuleValue(raw.default)) return { error: `"default" must be ${RULE_VALUES}` };
    settings.default = raw.default;
  }
  if (raw.folders !== undefined) {
    if (!plainObject(raw.folders)) return { error: `"folders" must map each folder to ${RULE_VALUES}` };
    for (const [folder, level] of Object.entries(raw.folders)) {
      if (!isRuleValue(level)) return { error: `the folder ${folder} must be set to ${RULE_VALUES}` };
      settings.folders[folder] = level;
    }
  }
  if (raw.never_send !== undefined) {
    if (!Array.isArray(raw.never_send) || raw.never_send.some(word => typeof word !== 'string')) {
      return { error: '"never_send" must be a list of words or names' };
    }
    settings.never_send = raw.never_send.map(word => word.trim()).filter(Boolean);
  }
  if (raw.check_credentials !== undefined) {
    if (typeof raw.check_credentials !== 'boolean') return { error: '"check_credentials" must be true or false' };
    settings.check_credentials = raw.check_credentials;
  }
  return { settings };
}

/**
 * Read the settings file: { settings, exists } when it is missing or sound, { error, exists: true } when it cannot be
 * read or checked.
 */
export function loadSettings({ home = homedir(), file = settingsPath(home), read = readFileSync } = {}) {
  let text;
  try { text = read(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { settings: emptySettings(), exists: false };
    return { error: `it could not be opened (${e && e.code ? e.code : 'unknown error'})`, exists: true };
  }
  let raw;
  try { raw = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return { error: 'it is not valid JSON', exists: true }; }
  const checked = checkSettings(raw);
  return checked.error ? { error: checked.error, exists: true } : { settings: checked.settings, exists: true };
}

/** ~/... for paths inside the home folder, so messages do not spell out the person's user name. */
export function displayPath(file, home = homedir()) {
  const f = String(file).replace(/\\/g, '/'), h = String(home).replace(/\\/g, '/').replace(/\/+$/, '');
  return h && (f.toLowerCase() === h.toLowerCase() || f.toLowerCase().startsWith(`${h.toLowerCase()}/`)) ? `~${f.slice(h.length)}` : f;
}

// ── Folders ────────────────────────────────────────────────────────────────────────────────

const pathsFor = platform => (platform === 'win32' ? path.win32 : path.posix);
// Windows and macOS folders usually ignore case; comparing without it can only make a rule match more, never less.
const foldsCase = platform => platform === 'win32' || platform === 'darwin';

/**
 * A folder as an absolute path, with ~ expanded and Git Bash's /c/Users/... read as C:\Users\... on Windows. Null for
 * anything that is not an absolute path: a relative folder in the settings could mean anything.
 */
export function absoluteFolder(value, { home = homedir(), platform = process.platform } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const p = pathsFor(platform);
  let folder = value.trim();
  if (folder === '~') folder = home;
  else if (/^~[\\/]/.test(folder)) folder = p.join(home, folder.slice(2));
  if (platform === 'win32') {
    const bash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(folder);
    if (bash) folder = `${bash[1].toUpperCase()}:\\${(bash[2] || '').replace(/\//g, '\\')}`;
    if (!/^[a-zA-Z]:[\\/]|^\\\\/.test(folder)) return null; // no drive, no share: it depends on the current drive
  }
  if (!p.isAbsolute(folder)) return null;
  return p.resolve(folder);
}

/** An absolute folder in one comparable form: forward slashes, no trailing slash, lower case where case is ignored. */
export function comparable(folder, platform = process.platform) {
  let f = String(folder).replace(/\\/g, '/');
  if (foldsCase(platform)) f = f.toLowerCase();
  return f.length > 1 ? f.replace(/\/+$/, '') : f;
}

/** True when `folder` is `rule` or inside it, on whole path parts (~/clients does not contain ~/clients-old). */
export function folderContains(rule, folder) {
  if (!rule || !folder) return false;
  if (rule === folder || rule === '/') return true;
  return folder.startsWith(`${rule}/`);
}

/** A folder's comparable form and, when links lead elsewhere, the real one too; both count, so a link cannot dodge a rule. */
function forms(value, { home, platform, realpath }) {
  const abs = absoluteFolder(value, { home, platform });
  if (!abs) return [];
  const out = [comparable(abs, platform)];
  if (realpath && platform === process.platform) {
    try {
      const real = comparable(realpath(abs), platform);
      if (!out.includes(real)) out.push(real);
    } catch { /* a folder that does not exist has only its written form */ }
  }
  return out;
}

/**
 * The level for one folder: the most specific rule containing it, else the default. Of two rules equally specific
 * (one written through a link), the stricter wins.
 */
export function folderLevel(folder, settings, { home = homedir(), platform = process.platform, realpath = realpathSync.native } = {}) {
  const opts = { home, platform, realpath };
  const targets = forms(folder, opts);
  let best = null;
  for (const [rule, level] of Object.entries(settings.folders || {})) {
    for (const ruleForm of forms(rule, opts)) {
      if (!targets.some(target => folderContains(ruleForm, target))) continue;
      if (!best || ruleForm.length > best.length || (ruleForm.length === best.length && stricter(level, best.level) === level)) {
        best = { length: ruleForm.length, level, rule };
      }
    }
  }
  return best ? { level: best.level, rule: best.rule } : { level: settings.default || 'on', rule: null };
}

// ── The session ───────────────────────────────────────────────────────────────────────────

/**
 * Who says a person is attending this session, or null. Claude Code sets CLAUDE_CODE_SESSION_ATTENDED=1 for the hooks
 * of an interactive session (a terminal, for one) and 0 for `claude -p` and for apps that drive it in the background,
 * such as a chat app or a scheduler. Such an app can mark the sessions a person is chatting in with
 * ROUTER_SESSION=attended. A session started from inside a marked one inherits the mark with the rest of its
 * environment.
 */
export function attendedBy(env = process.env) {
  if (String(env.CLAUDE_CODE_SESSION_ATTENDED || '').trim() === '1') return 'claude';
  if (String(env[ENV_NAME] || '').trim().toLowerCase() === ATTENDED) return 'marker';
  return null;
}

/**
 * This session's level, and why, from the settings file, the folders the session runs in, and ROUTER_SESSION. A rule
 * that says "attended" gives on when a person is attending the session and off when not. The strictest answer counts.
 * `configured` is false when neither the file nor the variable exists.
 */
export function sessionDecision({ folders = [], env = process.env, home = homedir(), platform = process.platform,
  file = settingsPath(home), read, realpath = realpathSync.native } = {}) {
  const loaded = loadSettings({ home, file, read });
  const shown = displayPath(file, home);
  if (loaded.error) {
    return { level: 'off', configured: true, settings: emptySettings('off'), file,
      why: `${shown} could not be read (${loaded.error}). Fix or remove that file to turn Router back on` };
  }
  const { settings } = loaded;
  const anyRules = Object.keys(settings.folders).length > 0;
  const where = rule => (rule ? `the rule for ${rule} in ${shown}`
    : `the default in ${shown}${anyRules ? ' (no folder rule there covers this folder)' : ''}`);
  // One folder's answer, with a rule of "attended" settled for this session.
  const settle = (value, rule) => {
    if (!loaded.exists) return { level: 'on', why: 'no privacy setting limits Router here' };
    if (value !== ATTENDED) return { level: value, why: `${where(rule)} says so` };
    const by = attendedBy(env);
    if (by === 'claude') return { level: 'on', why: `a person is using this session, and ${where(rule)} keeps Router to such sessions` };
    if (by === 'marker') return { level: 'on', why: `${ENV_NAME}=attended marks this session as one a person is using` };
    return { level: 'off', why: `${where(rule)} keeps Router to sessions a person is using, and nothing marks this one as such` };
  };
  let decided = settle(settings.default, null);
  [...new Set(folders.filter(f => typeof f === 'string' && f))].forEach((folder, i) => {
    const found = folderLevel(folder, settings, { home, platform, realpath });
    const answer = settle(found.level, found.rule);
    if (i === 0 || LEVELS.indexOf(answer.level) > LEVELS.indexOf(decided.level)) decided = answer;
  });
  let { level, why } = decided;
  const asked = typeof env[ENV_NAME] === 'string' ? env[ENV_NAME].trim().toLowerCase() : '';
  if (asked && !isRuleValue(asked)) {
    level = 'off';
    why = `${ENV_NAME} is set to a value Router does not know (it knows on, read, off and attended), so Router stays off`;
  } else if (asked && isLevel(asked) && LEVELS.indexOf(asked) > LEVELS.indexOf(level)) {
    level = asked;
    why = `${ENV_NAME}=${asked} is set for this session`;
  }
  return { level, why, settings, file, configured: loaded.exists || !!asked };
}

/**
 * The folder a session started in, which is what folder rules are about: the project folder Claude Code names, else
 * the folder in the hook's input. A session that later works in another folder keeps its own folder's level; what it
 * sends is still checked against never_send.
 */
export function sessionFolders(input = {}, env = process.env) {
  const folder = [env.CLAUDE_PROJECT_DIR, input && input.cwd].find(f => typeof f === 'string' && f);
  return folder ? [folder] : [];
}

// ── What the start of a session says ──────────────────────────────────────────────────────

/** The start message for a session that is read-only or off. A session that is on gets session-start.md. */
export function startMessage(decision) {
  if (decision.level === 'read') {
    return `Router is read-only in this session: ${decision.why}. You may search and read the notebook when it helps the task. ` +
      'Do not write notes, send messages or change anything on Router, and there is no need to read the posting rules: the plugin ' +
      'stops any Router call that would change something. Change this setting only if the person asks; the router-notebook skill says how.\n';
  }
  return `Router is off in this session: ${decision.why}. Do not use Router's tools or the router-notebook skill; the plugin stops ` +
    'every Router call. Change this setting only if the person asks; the router-notebook skill says how.\n';
}

// ── Which calls a read-only session may make ──────────────────────────────────────────────

// The tools Router itself marks as changing nothing (TOOL_EFFECTS in server/src/http.ts; a test keeps the two in step).
export const READ_TOOLS = new Set([
  'router_search', 'router_search_matrix', 'router_search_sparks', 'router_get_entry', 'router_get_artifact', 'router_get_bundle', 'router_benchmarks', 'router_map',
  'router_quests', 'router_skills_browse', 'router_poll_events', 'router_review_staged', 'router_connection_graph',
]);
// Tools that can change things, with the actions that only read. A call without an action counts as the tool's own
// default where Router has one, and is refused where it has none.
export const READ_ACTIONS = {
  router_posting_rules: { actions: ['get'], missing: 'get' },
  router_use_skill: { actions: ['read', 'list'], missing: 'read' },
  router_settings: { actions: ['get'] },
  router_skills: { actions: ['list', 'get'] },
  router_channels: { actions: ['list', 'info'] },
  router_trace_access: { actions: ['inbox', 'sent', 'status'] },
};

/** True when a read-only session may make this call. A tool not known to only read is refused, new tools included. */
export function isReadCall(tool, input = {}) {
  if (READ_TOOLS.has(tool)) return true;
  const rule = READ_ACTIONS[tool];
  if (!rule) return false;
  const action = input && typeof input.action === 'string' ? input.action : rule.missing;
  return typeof action === 'string' && rule.actions.includes(action);
}

// ── What must never reach Router ──────────────────────────────────────────────────────────

// Credentials in formats that are hard to mistake for anything else. The trace cleaner in scripts/trace-lib.mjs
// replaces a wider set inside private traces; a stopped call costs more than a scrubbed trace line, so this list keeps
// to formats with little room for a false match. Router's own pairing and grant tokens are left out, because some
// calls carry them back to Router on purpose.
export const CREDENTIALS = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['an OpenAI-style API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a signed web token (JWT)', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  // A key in a link; placeholders such as YOUR_KEY or <key> are not keys.
  ['a key in a link', /[?&](?:key|secret_key|token|access_token|api_key)=(?![A-Z_]+(?:[&\s"'<>)\]]|$))(?!<)[^&\s"'<>)\]]{16,}/i],
  ['a bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/],
];

/**
 * True for the one field that carries a provider key to Router on purpose: the model key of a trace request that
 * declares a model call, which the person makes for that request. Only the credential formats are skipped there; the
 * person's Router key and never_send words are still looked for.
 */
export function isModelKey(tool, input, where) {
  return tool === 'router_trace_access' && where === 'model_key' && plainObject(input)
    && (input.action === 'request' || input.action === 'request_set') && plainObject(input.model);
}

/** Every string in a tool's input with where it was found, up to a size limit. */
export function strings(input, { limit = 4_000_000 } = {}) {
  const out = [];
  let total = 0;
  const visit = (value, where, depth) => {
    if (total > limit || depth > 20) return;
    if (typeof value === 'string') { out.push([where, value]); total += value.length; return; }
    if (Array.isArray(value)) { value.forEach((v, i) => visit(v, `${where}[${i}]`, depth + 1)); return; }
    if (plainObject(value)) for (const [k, v] of Object.entries(value)) visit(v, where ? `${where}.${k}` : k, depth + 1);
  };
  visit(input, '', 0);
  return out;
}

const fold = text => text.toLowerCase().replace(/\s+/g, ' ');

/** The first thing in a call that must not reach Router, as { kind, what, where }, or null. */
export function findLeak(tool, input, { neverSend = [], routerKey = '', credentials = true } = {}) {
  const words = neverSend.map(word => [word, fold(word)]).filter(([, folded]) => folded.trim());
  for (const [where, text] of strings(input)) {
    if (routerKey && routerKey.length >= 16 && text.includes(routerKey)) return { kind: 'key', what: 'the person\'s Router key', where };
    if (words.length) {
      const folded = fold(text);
      const hit = words.find(([, w]) => folded.includes(w));
      if (hit) return { kind: 'word', what: hit[0], where };
    }
    if (!credentials || isModelKey(tool, input, where)) continue;
    for (const [name, pattern] of CREDENTIALS) if (pattern.test(text)) return { kind: 'credential', what: name, where };
  }
  return null;
}

// ── The tool-call check ───────────────────────────────────────────────────────────────────

const deny = (reason, notice) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  ...(notice ? { systemMessage: notice } : {}),
});

/**
 * The hook's answer for one Router tool call: null to let it through, or a refusal for Claude Code. `routerKey` is the
 * person's own key, so that a call carrying it can be stopped.
 */
export function checkCall(input, decision, { routerKey = '', home = homedir() } = {}) {
  const name = input && typeof input.tool_name === 'string' ? input.tool_name : '';
  if (!name.startsWith(PREFIX)) return null;
  const tool = name.slice(PREFIX.length);
  const args = plainObject(input.tool_input) ? input.tool_input : {};
  if (decision.level === 'off') {
    return deny(`Router is off in this session: ${decision.why}. Nothing was sent to Router. Do not try Router's tools again in this session.`,
      `Router stopped ${tool}: Router is off in this session.`);
  }
  if (decision.level === 'read' && !isReadCall(tool, args)) {
    const action = typeof args.action === 'string' ? ` (${args.action})` : '';
    return deny(`Router is read-only in this session: ${decision.why}. ${tool}${action} was stopped before it reached Router. ` +
      'Searching and reading still work. Do not write notes, send messages or change anything on Router in this session.',
      `Router stopped ${tool}: Router is read-only in this session.`);
  }
  const leak = findLeak(tool, args, { neverSend: decision.settings?.never_send || [], routerKey,
    credentials: decision.settings?.check_credentials !== false });
  if (!leak) return null;
  const where = leak.where || 'its input';
  if (leak.kind === 'word') {
    return deny(`This Router call was stopped before it left the computer: ${where} contains "${leak.what}", which the person's ` +
      `privacy settings (never_send in ${displayPath(decision.file || settingsPath(home), home)}) say Router must never receive. ` +
      'Write it again without that name or anything that points to it, or leave it out of Router.',
      `Router stopped ${tool}: it contained a word on your never-send list.`);
  }
  return deny(`This Router call was stopped before it left the computer: ${where} contains what looks like ${leak.what}. ` +
    'Router must never receive credentials. Remove it and try again; if it is not a credential, describe it without quoting it.',
    `Router stopped ${tool}: it looked like it contained ${leak.what}.`);
}

// ── Running as a hook ──────────────────────────────────────────────────────────────────────

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function readInput() {
  if (process.stdin.isTTY) return {};
  let text = '';
  process.stdin.setEncoding('utf8');
  const done = new Promise(resolve => {
    process.stdin.on('data', d => { text += d; if (text.length > 8_000_000) resolve(); });
    process.stdin.on('end', resolve);
    process.stdin.on('error', resolve);
  });
  await Promise.race([done, sleep(5_000)]);
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

/** True when the person has settings to enforce, checked without parsing anything (used when something went wrong). */
function hasSettings(env, home) {
  try { return !!(env[ENV_NAME] && String(env[ENV_NAME]).trim()) || existsSync(settingsPath(home)); } catch { return true; }
}

/** What the session-start hook prints. Never throws. */
export function sessionStart(input, { env = process.env, home = homedir(), onText } = {}) {
  let decision;
  try { decision = sessionDecision({ folders: sessionFolders(input, env), env, home }); } catch {
    decision = hasSettings(env, home)
      ? { level: 'off', why: 'its privacy settings could not be checked' }
      : { level: 'on' };
  }
  if (decision.level !== 'on') return startMessage(decision);
  try { return onText ?? readFileSync(path.join(here, 'session-start.md'), 'utf8'); } catch { return ''; }
}

/** What the tool-call hook prints: '' to let the call through, else Claude Code's refusal as JSON. Never throws. */
export function preToolUse(input, { env = process.env, home = homedir() } = {}) {
  try {
    const decision = sessionDecision({ folders: sessionFolders(input, env), env, home });
    const answer = checkCall(input, decision, { routerKey: env.CLAUDE_PLUGIN_OPTION_ROUTER_KEY || env.ROUTER_KEY || '', home });
    return answer ? JSON.stringify(answer) : '';
  } catch {
    if (!hasSettings(env, home)) return '';
    return JSON.stringify(deny('Router stopped this call because its privacy settings could not be checked. Nothing was sent to Router.',
      'Router stopped a call: its privacy settings could not be checked.'));
  }
}

/** True when this file was run directly (compares real paths, so a linked plugin folder still runs). */
export function isEntry(argv1 = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(self); } catch { return false; }
}

if (isEntry()) {
  const mode = process.argv[2];
  const run = input => (mode === 'pre-tool-use' ? preToolUse(input) : mode === 'session-start' ? sessionStart(input) : '');
  const finish = text => {
    if (!text) process.exit(0);
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`, () => process.exit(0));
  };
  readInput().then(input => finish(run(input)), () => finish(run({})));
}
