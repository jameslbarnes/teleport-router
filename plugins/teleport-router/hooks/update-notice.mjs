// Claude Code hook, at session start: when Router is on a newer plugin version than the one installed here, print one
// short paragraph saying so, which Claude Code adds to the session's context for the agent to pass on.
//
// It asks Router's public /api/plugin-version for the current version. The request carries no Router key, no cookie
// and nothing about you or this machine, and it never follows a redirect. Only an answer of the form 1.2.3 is used;
// nothing else from the answer reaches the agent. When the versions match, Router is older, the request fails or takes
// longer than two seconds, or the answer is anything else, it prints nothing. It never fails the session.
//
// In a session the person's privacy settings switch Router off (hooks/privacy.mjs), it asks nothing and prints nothing.
//
// Codex does not run plugin hooks, so Codex sessions get no notice; Codex refreshes its marketplaces itself.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionDecision, sessionFolders } from './privacy.mjs';

export const ROUTER = 'https://router.teleport.computer';
export const TIMEOUT_MS = 2_000;
const VERSION = /^\d+\.\d+\.\d+$/;
const MAX_ANSWER = 1_024;

/** The version if it is exactly three dotted numbers, else null. */
export function cleanVersion(value) {
  return typeof value === 'string' && VERSION.test(value) ? value : null;
}

/** Compare two clean versions by their numbers, part by part: -1, 0 or 1. Exact for numbers of any length. */
export function compareVersions(a, b) {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < 3; i++) {
    const x = pa[i].replace(/^0+(?=\d)/, ''), y = pb[i].replace(/^0+(?=\d)/, '');
    if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The paragraph for the agent, or '' when there is nothing to say. Both values are checked again here. */
export function noticeText(installed, current) {
  const have = cleanVersion(installed), now = cleanVersion(current);
  if (!have || !now || compareVersions(now, have) <= 0) return '';
  return `Router plugin update: version ${have} of the Router plugin is installed and Router is on ${now}. ` +
    'Tell the person, and update only if they say so. To update in Claude Code, run `claude plugin marketplace update teleport-router`, ' +
    'then `claude plugin update teleport-router@teleport-router` (add `--scope project` if it was installed for a project), ' +
    'then restart Claude Code. In Codex, run `codex plugin marketplace upgrade teleport-router` and start a new session. To have Claude Code update it from now on, turn on auto-update for the teleport-router ' +
    'marketplace in /plugin > Marketplaces. Approving trace-app runs can require the current version.';
}

/** The version this plugin's own manifest declares, or null. */
export async function installedVersion(root = dirname(dirname(fileURLToPath(import.meta.url)))) {
  try {
    return cleanVersion(JSON.parse(await readFile(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version);
  } catch { return null; }
}

/** The version Router reports, or null on any failure. Sends no key and no identifying header. */
export async function currentVersion({ base = ROUTER, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await fetchImpl(`${base.replace(/\/+$/, '')}/api/plugin-version`, {
      method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: controller.signal,
    });
    if (!answer.ok) return null;
    const text = await answer.text();
    if (text.length > MAX_ANSWER) return null;
    const body = JSON.parse(text);
    return body && typeof body === 'object' ? cleanVersion(body.version) : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

/** What the hook prints: the notice, or ''. Never throws. */
export async function updateNotice({ root, base, fetchImpl, timeoutMs } = {}) {
  try {
    const have = await installedVersion(root);
    if (!have) return '';
    return noticeText(have, await currentVersion({ base, fetchImpl, timeoutMs }));
  } catch { return ''; }
}

/** True when this file was run directly (compares real paths, so a linked plugin folder still runs). */
export function isEntry(argv1 = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(self); } catch { return false; }
}

if (isEntry()) {
  const quit = () => process.exit(0);
  setTimeout(quit, TIMEOUT_MS + 1_000).unref();
  process.on('uncaughtException', quit);
  process.on('unhandledRejection', quit);
  let off = true;
  try { off = sessionDecision({ folders: sessionFolders({ cwd: process.cwd() }) }).level === 'off'; } catch { /* stays off */ }
  if (off) quit();
  else updateNotice().then(text => { if (text) process.stdout.write(text + '\n', quit); else quit(); }, quit);
}
