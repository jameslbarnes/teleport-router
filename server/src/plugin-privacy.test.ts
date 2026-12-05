import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_EFFECTS } from './http.js';
// @ts-ignore: the plugin's hook has no type declarations
import * as privacy from '../../plugins/teleport-router/hooks/privacy.mjs';
// @ts-ignore: the plugin's hook has no type declarations
import { writesAllowed } from '../../plugins/teleport-router/hooks/register-pointers.mjs';
// @ts-ignore: the plugin's script has no type declarations
import { run, folderKey, pluginId, DEFAULT_PLUGIN } from '../../plugins/teleport-router/scripts/router-privacy.mjs';

// The plugin's privacy settings on the person's own computer (~/.router/privacy.json): where Router works, by the
// folder a session started in, and what Router must never receive. Everything here runs in temporary folders.
const {
  checkSettings, loadSettings, absoluteFolder, comparable, folderContains, folderLevel, sessionDecision, sessionFolders,
  isReadCall, READ_TOOLS, READ_ACTIONS, findLeak, checkCall, sessionStart, preToolUse, startMessage, PREFIX, displayPath,
  attendedBy,
} = privacy as any;

const W = (tool: string) => `${PREFIX}${tool}`;
// Fake credentials, built from pieces so that nothing in the repository is shaped like a real token.
const FAKE_GITHUB = 'ghp_' + 'c'.repeat(36);
const FAKE_OPENAI = 'sk-proj-' + 'b'.repeat(40);
const plugin = (path: string) => fileURLToPath(new URL(`../../plugins/teleport-router/${path}`, import.meta.url));
const posix = { home: '/home/pat', platform: 'linux', realpath: null };
const win = { home: 'C:\\Users\\Pat', platform: 'win32', realpath: null };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'router-privacy-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A new home folder with these settings, if any. */
function setup(settings?: unknown) {
  const home = mkdtempSync(join(dir, 'home-'));
  mkdirSync(join(home, '.router'), { recursive: true });
  if (settings !== undefined) writeFileSync(join(home, '.router', 'privacy.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  return home;
}

describe('the settings file', () => {
  it('accepts the documented shape and ignores keys it does not know', () => {
    const { settings } = checkSettings({ default: 'read', folders: { '~/a': 'off', '/b': 'on' }, never_send: [' Falcon ', ''], check_credentials: false, later: 1 });
    expect(settings).toEqual({ default: 'read', folders: { '~/a': 'off', '/b': 'on' }, never_send: ['Falcon'], check_credentials: false });
    expect(checkSettings({}).settings).toEqual({ default: 'on', folders: {}, never_send: [], check_credentials: true });
  });

  it('refuses a file it cannot follow, with a reason', () => {
    for (const bad of [[], 'on', null, { default: 'sometimes' }, { folders: ['~/a'] }, { folders: { '~/a': 'no' } },
      { never_send: 'Falcon' }, { never_send: [1] }, { check_credentials: 'no' }]) {
      expect(checkSettings(bad).error, JSON.stringify(bad)).toBeTruthy();
    }
  });

  it('reads a missing file as no settings, and a broken or unreadable one as an error', () => {
    expect(loadSettings({ file: join(dir, 'none.json') })).toMatchObject({ exists: false, settings: { default: 'on' } });
    writeFileSync(join(dir, 'bom.json'), '\uFEFF{"default":"off"}');
    expect(loadSettings({ file: join(dir, 'bom.json') })).toMatchObject({ exists: true, settings: { default: 'off' } });
    writeFileSync(join(dir, 'bad.json'), '{ "default": "off", }');
    expect(loadSettings({ file: join(dir, 'bad.json') })).toEqual({ error: 'it is not valid JSON', exists: true });
    const denied = () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); };
    expect(loadSettings({ file: 'x', read: denied })).toMatchObject({ exists: true, error: expect.stringContaining('EACCES') });
  });
});

describe('folders', () => {
  it('expands ~, reads Git Bash paths on Windows, and refuses relative folders', () => {
    expect(absoluteFolder('~/agents/', posix)).toBe('/home/pat/agents');
    expect(absoluteFolder('~', posix)).toBe('/home/pat');
    expect(absoluteFolder('/srv/x/../y', posix)).toBe('/srv/y');
    expect(absoluteFolder('agents', posix)).toBeNull();
    expect(absoluteFolder('', posix)).toBeNull();
    expect(absoluteFolder('~/agents', win)).toBe('C:\\Users\\Pat\\agents');
    expect(absoluteFolder('/c/Users/Pat/agents', win)).toBe('C:\\Users\\Pat\\agents');
    expect(absoluteFolder('C:/Users/Pat/agents/', win)).toBe('C:\\Users\\Pat\\agents');
    expect(absoluteFolder('\\Users\\Pat', win)).toBeNull();
  });

  it('compares whole path parts, ignoring case where the system does', () => {
    expect(comparable('C:\\Users\\Pat\\Clients\\', 'win32')).toBe('c:/users/pat/clients');
    expect(comparable('/Users/Pat/Clients', 'darwin')).toBe('/users/pat/clients');
    expect(comparable('/home/Pat/Clients', 'linux')).toBe('/home/Pat/Clients');
    expect(folderContains('/a/clients', '/a/clients')).toBe(true);
    expect(folderContains('/a/clients', '/a/clients/acme')).toBe(true);
    expect(folderContains('/a/clients', '/a/clients-old')).toBe(false);
    expect(folderContains('/', '/anything')).toBe(true);
    expect(folderContains('c:', 'c:/users')).toBe(true);
  });

  it('lets the most specific rule decide, and the default where none applies', () => {
    const settings = { default: 'on', folders: { '~/clients': 'off', '~/clients/site': 'on', '~/src/acme': 'read' } };
    expect(folderLevel('/home/pat/clients/acme/app', settings, posix)).toEqual({ level: 'off', rule: '~/clients' });
    expect(folderLevel('/home/pat/clients/site/blog', settings, posix)).toEqual({ level: 'on', rule: '~/clients/site' });
    expect(folderLevel('/home/pat/src/acme', settings, posix)).toEqual({ level: 'read', rule: '~/src/acme' });
    expect(folderLevel('/home/pat/clients-old', settings, posix)).toEqual({ level: 'on', rule: null });
    expect(folderLevel('C:\\USERS\\PAT\\Clients\\Acme', { folders: { '~/clients': 'off' } }, win)).toEqual({ level: 'off', rule: '~/clients' });
    expect(folderLevel('/elsewhere', { default: 'off', folders: {} }, posix)).toEqual({ level: 'off', rule: null });
  });

  it('checks the real folder behind a link as well as the path written', () => {
    const real = (p: string) => (p.startsWith('/home/pat/link') ? p.replace('/home/pat/link', '/home/pat/clients/acme') : p);
    const opts = { ...posix, platform: process.platform, realpath: real };
    if (process.platform === 'win32' || process.platform === 'darwin') return; // case folding changes the forms
    expect(folderLevel('/home/pat/link/app', { folders: { '/home/pat/clients': 'off' } }, opts)).toEqual({ level: 'off', rule: '/home/pat/clients' });
  });
});

describe('a session', () => {
  it('is on with no settings, and says nothing is configured', () => {
    const home = setup();
    expect(sessionDecision({ folders: ['/x'], env: {}, home })).toMatchObject({ level: 'on', configured: false });
  });

  it('takes its level from the folder it started in', () => {
    const home = setup({ folders: { [join(dir, 'agents')]: 'off' } });
    const d = sessionDecision({ folders: [join(dir, 'agents', 'daily')], env: {}, home });
    expect(d).toMatchObject({ level: 'off', configured: true });
    expect(d.why).toContain('the rule for');
    expect(sessionDecision({ folders: [join(dir, 'other')], env: {}, home }).level).toBe('on');
  });

  it('lets ROUTER_SESSION make a session stricter but never looser, and treats an unknown value as off', () => {
    const home = setup({ default: 'read' });
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'on' }, home }).level).toBe('read');
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'off' }, home })).toMatchObject({ level: 'off', why: 'ROUTER_SESSION=off is set for this session' });
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: ' READ ' }, home: setup() }).level).toBe('read');
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'false' }, home: setup() }).level).toBe('off');
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: '' }, home: setup() }).level).toBe('on');
  });

  it('turns Router off when the settings cannot be read, and says how to fix it', () => {
    const home = setup('{ broken');
    const d = sessionDecision({ folders: ['/x'], env: {}, home });
    expect(d.level).toBe('off');
    expect(d.why).toContain('could not be read (it is not valid JSON). Fix or remove that file');
    expect(d.why).toContain('~/.router/privacy.json');
  });

  it('uses the project folder Claude Code names, else the folder in the hook input', () => {
    expect(sessionFolders({ cwd: '/now' }, { CLAUDE_PROJECT_DIR: '/started' })).toEqual(['/started']);
    expect(sessionFolders({ cwd: '/now' }, {})).toEqual(['/now']);
    expect(sessionFolders({}, {})).toEqual([]);
  });

  it('writes paths in messages without the home folder', () => {
    expect(displayPath('/home/pat/.router/privacy.json', '/home/pat')).toBe('~/.router/privacy.json');
    expect(displayPath('C:\\Users\\Pat\\.router\\privacy.json', 'C:\\Users\\Pat')).toBe('~/.router/privacy.json');
    expect(displayPath('/etc/x.json', '/home/pat')).toBe('/etc/x.json');
  });
});

describe('a read-only session', () => {
  it('may search and read, and nothing else', () => {
    for (const tool of ['router_search', 'router_get_entry', 'router_review_staged']) expect(isReadCall(tool, {}), tool).toBe(true);
    expect(isReadCall('router_posting_rules', {})).toBe(true);
    expect(isReadCall('router_posting_rules', { action: 'save' })).toBe(false);
    expect(isReadCall('router_use_skill', {})).toBe(true);
    expect(isReadCall('router_use_skill', { action: 'report' })).toBe(false);
    expect(isReadCall('router_channels', { action: 'info' })).toBe(true);
    expect(isReadCall('router_channels', {})).toBe(false);
    expect(isReadCall('router_channels', { action: 'join' })).toBe(false);
    expect(isReadCall('router_trace_access', { action: 'status' })).toBe(true);
    expect(isReadCall('router_trace_access', { action: 'request' })).toBe(false);
    for (const tool of ['router_write_entry', 'router_send_dm', 'router_release_entry', 'router_daily_question', 'channel_lab_post', 'skill_digest', 'router_something_new']) {
      expect(isReadCall(tool, {}), tool).toBe(false);
    }
  });

  it('agrees with what Router itself says each tool does', () => {
    const readOnly = Object.entries(TOOL_EFFECTS).filter(([, [, effect]]) => effect === 'read').map(([name]) => name).sort();
    expect([...READ_TOOLS].sort()).toEqual(readOnly);
    for (const tool of Object.keys(READ_ACTIONS)) {
      expect(TOOL_EFFECTS[tool], tool).toBeDefined();
      expect(TOOL_EFFECTS[tool][1], tool).not.toBe('read');
    }
  });
});

describe('what Router must never receive', () => {
  it('finds a never-send word anywhere in the input, in any case or spacing', () => {
    expect(findLeak('router_write_entry', { content: 'Notes on PROJECT   falcon.' }, { neverSend: ['Project Falcon'] }))
      .toEqual({ kind: 'word', what: 'Project Falcon', where: 'content' });
    expect(findLeak('router_search', { query: 'falcon' }, { neverSend: ['Falcon'] })).toMatchObject({ kind: 'word', where: 'query' });
    expect(findLeak('router_write_entry', { meta: { tags: ['ok', 'acme-merger'] } }, { neverSend: ['ACME-merger'] })).toMatchObject({ where: 'meta.tags[1]' });
    expect(findLeak('router_write_entry', { content: 'nothing here' }, { neverSend: ['Falcon', '  '] })).toBeNull();
  });

  it('finds the person\'s own Router key', () => {
    const key = 'Zx81_abcdefghijklmnopqrstuvwxyz0123';
    expect(findLeak('router_write_entry', { content: `connect with ${key}` }, { routerKey: key })).toMatchObject({ kind: 'key' });
  });

  it('knows common credential formats', () => {
    const samples: Record<string, string> = {
      'a private key': '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nabc',
      'an Anthropic API key': 'sk-ant-api03-' + 'a'.repeat(30),
      'an OpenAI-style API key': FAKE_OPENAI,
      'a GitHub token': FAKE_GITHUB,
      'an AWS access key': 'AKIA' + 'D'.repeat(16),
      'a Google API key': 'AIza' + 'e'.repeat(35),
      'a Slack token': 'xoxb-' + '1'.repeat(12) + '-' + 'f'.repeat(12),
      'a signed web token (JWT)': ['eyJ' + 'g'.repeat(20), 'h'.repeat(20), 'i'.repeat(20)].join('.'),
      'a key in a link': 'https://router.teleport.computer/mcp/http?key=Zx81' + 'j'.repeat(24),
      'a bearer token': 'Authorization: Bearer ' + 'k'.repeat(32),
    };
    for (const [what, text] of Object.entries(samples)) {
      expect(findLeak('router_write_entry', { content: `see ${text} there` }), what).toMatchObject({ kind: 'credential', what });
    }
  });

  it('lets ordinary text through, including placeholders and hashes', () => {
    for (const text of [
      'Connect with https://router.teleport.computer/mcp/http?key=YOUR_KEY or ?key=<your key>.',
      'Commit 5a2280b3c0ffee and tx 0x8ac011f7c0ffee8ac011f7c0ffee8ac011f7c0ffee8ac011f7c0ffee8ac011f7c0',
      'A UUID 2e3b290e-c36c-57e8-8352-229483d41742 and a skeptical sk- prefix note.',
      'We set a bearer token in the header; the token field is set by the client.',
      'The password policy changed: passwords must be 12 characters.',
    ]) expect(findLeak('router_write_entry', { content: text }), text).toBeNull();
  });

  it('lets a trace request carry its own model key, and nothing else of the kind', () => {
    const request = { action: 'request', entry_id: 'e1', model: { provider: 'p', model: 'm', calls: 1, prompt_bytes: 10, reply_tokens: 10 },
      model_key: FAKE_OPENAI };
    expect(findLeak('router_trace_access', request)).toBeNull();
    expect(findLeak('router_trace_access', { ...request, model: undefined })).toMatchObject({ kind: 'credential', where: 'model_key' });
    expect(findLeak('router_write_entry', { model_key: request.model_key })).toMatchObject({ kind: 'credential' });
    const key = 'Zx81_abcdefghijklmnopqrstuvwxyz0123';
    expect(findLeak('router_trace_access', { ...request, model_key: key }, { routerKey: key })).toMatchObject({ kind: 'key' });
    expect(findLeak('router_trace_access', { ...request, model_key: 'falcon-key' }, { neverSend: ['falcon'] })).toMatchObject({ kind: 'word' });
  });

  it('leaves the credential check out when the person turns it off', () => {
    expect(findLeak('router_write_entry', { content: FAKE_GITHUB }, { credentials: false })).toBeNull();
  });
});

describe('the tool-call check', () => {
  const on = { level: 'on', why: 'x', settings: { never_send: ['Falcon'], check_credentials: true }, file: '/home/pat/.router/privacy.json' };
  const refusal = (answer: any) => answer?.hookSpecificOutput;

  it('stops every Router call in a session that is off', () => {
    const a = checkCall({ tool_name: W('router_search'), tool_input: { query: 'x' } }, { ...on, level: 'off', why: 'ROUTER_SESSION=off is set for this session' });
    expect(refusal(a)).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(refusal(a).permissionDecisionReason).toContain('Router is off in this session: ROUTER_SESSION=off is set for this session.');
    expect(a.systemMessage).toBe('Router stopped router_search: Router is off in this session.');
  });

  it('stops writes and lets reads through in a read-only session', () => {
    const read = { ...on, level: 'read' };
    expect(refusal(checkCall({ tool_name: W('router_write_entry'), tool_input: { content: 'hi' } }, read)).permissionDecisionReason).toContain('router_write_entry was stopped');
    expect(refusal(checkCall({ tool_name: W('router_posting_rules'), tool_input: { action: 'save' } }, read)).permissionDecisionReason).toContain('router_posting_rules (save) was stopped');
    expect(checkCall({ tool_name: W('router_search'), tool_input: { query: 'hi' } }, read)).toBeNull();
    expect(refusal(checkCall({ tool_name: W('router_search'), tool_input: { query: 'falcon' } }, read)).permissionDecisionReason).toContain('"Falcon"');
  });

  it('names the never-send word for the agent, and only the kind of credential', () => {
    const word = checkCall({ tool_name: W('router_write_entry'), tool_input: { content: 'falcon news' } }, on, { home: '/home/pat' });
    expect(refusal(word).permissionDecisionReason).toContain('content contains "Falcon"');
    expect(refusal(word).permissionDecisionReason).toContain('never_send in ~/.router/privacy.json');
    expect(word.systemMessage).toBe('Router stopped router_write_entry: it contained a word on your never-send list.');
    const token = FAKE_GITHUB;
    const cred = checkCall({ tool_name: W('router_write_entry'), tool_input: { content: `token ${token}` } }, on);
    expect(refusal(cred).permissionDecisionReason).toContain('what looks like a GitHub token');
    expect(JSON.stringify(cred)).not.toContain(token);
  });

  it('lets other calls through, and ignores tools that are not Router\'s', () => {
    expect(checkCall({ tool_name: W('router_write_entry'), tool_input: { content: 'A useful finding.' } }, on)).toBeNull();
    expect(checkCall({ tool_name: 'mcp__other__router_write_entry', tool_input: { content: 'falcon' } }, { ...on, level: 'off' })).toBeNull();
    expect(checkCall({ tool_name: 'Bash', tool_input: { command: 'echo falcon' } }, { ...on, level: 'off' })).toBeNull();
  });
});

describe('the hooks, as Claude Code runs them', () => {
  const hook = plugin('hooks/privacy.mjs');
  const runHook = (mode: string, input: unknown, env: Record<string, string>) => spawnSync(process.execPath, [hook, mode], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '', HOME: env.HOME, USERPROFILE: env.HOME, ...env },
  });

  it('prints the usual start message when Router is on, and a short one when it is not', () => {
    const home = setup({ folders: { [join(dir, 'ro')]: 'read', [join(dir, 'off')]: 'off' } });
    const usual = readFileSync(plugin('hooks/session-start.md'), 'utf8');
    expect(sessionStart({ cwd: join(dir, 'work') }, { env: {}, home })).toBe(usual);
    expect(sessionStart({ cwd: join(dir, 'ro', 'x') }, { env: {}, home })).toMatch(/^Router is read-only in this session: the rule for .* says so\. You may search/);
    expect(sessionStart({ cwd: join(dir, 'off') }, { env: {}, home })).toMatch(/^Router is off in this session: the rule for .* says so\. Do not use Router's tools/);
    const r = runHook('session-start', { cwd: join(dir, 'off', 'deeper') }, { HOME: home });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Router is off in this session/);
    expect(runHook('session-start', { cwd: join(dir, 'work') }, { HOME: home }).stdout).toBe(usual);
  });

  it('answers a stopped call with Claude Code\'s refusal, and a permitted one with nothing', () => {
    const home = setup({ never_send: ['Falcon'] });
    const stopped = runHook('pre-tool-use', { tool_name: W('router_write_entry'), tool_input: { content: 'falcon' }, cwd: dir }, { HOME: home });
    expect(stopped.status).toBe(0);
    expect(JSON.parse(stopped.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    const fine = runHook('pre-tool-use', { tool_name: W('router_write_entry'), tool_input: { content: 'a finding' }, cwd: dir }, { HOME: home });
    expect(fine.status).toBe(0);
    expect(fine.stdout).toBe('');
    const off = runHook('pre-tool-use', { tool_name: W('router_search'), tool_input: { query: 'x' }, cwd: dir }, { HOME: home, ROUTER_SESSION: 'off' });
    expect(JSON.parse(off.stdout).hookSpecificOutput.permissionDecisionReason).toContain('ROUTER_SESSION=off');
    const key = 'Zx81_abcdefghijklmnopqrstuvwxyz0123';
    const leak = runHook('pre-tool-use', { tool_name: W('router_write_entry'), tool_input: { content: `my key ${key}` }, cwd: dir }, { HOME: home, CLAUDE_PLUGIN_OPTION_ROUTER_KEY: key });
    expect(JSON.parse(leak.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Router key');
    expect(leak.stdout).not.toContain(key);
  });

  it('keeps the background pointer job to sessions where Router is on', () => {
    const home = setup({ folders: { [join(dir, 'ro')]: 'read' } });
    const env = { HOME: home, USERPROFILE: home };
    const at = (cwd: string, extra = {}) => {
      const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      Object.assign(process.env, env);
      try { return writesAllowed({ cwd }, { ...env, ...extra }); } finally { Object.assign(process.env, saved); }
    };
    expect(at(join(dir, 'work'))).toBe(true);
    expect(at(join(dir, 'ro'))).toBe(false);
    expect(at(join(dir, 'work'), { ROUTER_SESSION: 'read' })).toBe(false);
  });

  it('has a start message for each level that names the reason', () => {
    expect(startMessage({ level: 'read', why: 'R' })).toContain('read-only in this session: R.');
    expect(startMessage({ level: 'off', why: 'O' })).toContain('off in this session: O.');
  });
});

describe('the settings command', () => {
  const cli = (args: string[], home: string, cwd = dir) => run(args, { home, cwd, env: {}, plugin: DEFAULT_PLUGIN });
  const settingsOf = (home: string) => JSON.parse(readFileSync(join(home, '.router', 'privacy.json'), 'utf8'));
  const claudeOf = (folder: string) => JSON.parse(readFileSync(join(folder, '.claude', 'settings.local.json'), 'utf8'));

  it('sets a folder off, and switches the plugin off in Claude Code for sessions started there', () => {
    const home = setup();
    const agents = join(home, 'agents', 'research');
    mkdirSync(agents, { recursive: true });
    const said = cli(['set', agents, 'off'], home);
    expect(said).toContain('Router is off for sessions started there');
    expect(said).toContain('Claude Code will not load Router in sessions started in that folder');
    expect(settingsOf(home)).toEqual({ folders: { '~/agents/research': 'off' }, claude_code_off: ['~/agents/research'] });
    expect(claudeOf(agents)).toEqual({ enabledPlugins: { [DEFAULT_PLUGIN]: false } });
    expect(sessionDecision({ folders: [join(agents, 'today')], env: {}, home }).level).toBe('off');
  });

  it('removes only a switch it wrote itself, and keeps the rest of Claude Code\'s file', () => {
    const home = setup();
    const mine = join(home, 'mine'), theirs = join(home, 'theirs');
    mkdirSync(join(theirs, '.claude'), { recursive: true });
    mkdirSync(join(mine, '.claude'), { recursive: true });
    writeFileSync(join(theirs, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { [DEFAULT_PLUGIN]: false }, model: 'x' }));
    writeFileSync(join(mine, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    expect(cli(['set', theirs, 'off'], home)).toContain('that setting is yours and stays as it is');
    cli(['set', mine, 'off'], home);
    expect(claudeOf(mine)).toEqual({ permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { [DEFAULT_PLUGIN]: false } });
    expect(settingsOf(home).claude_code_off).toEqual(['~/mine']);
    cli(['set', theirs, 'on'], home);
    expect(claudeOf(theirs)).toEqual({ enabledPlugins: { [DEFAULT_PLUGIN]: false }, model: 'x' });
    expect(cli(['forget', mine], home)).toContain('Removed the Claude Code setting this script had written');
    expect(claudeOf(mine)).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    expect(settingsOf(home).claude_code_off).toBeUndefined();
  });

  it('deletes Claude Code\'s file when the switch was all it held, and skips a folder that does not exist', () => {
    const home = setup();
    const a = join(home, 'a');
    mkdirSync(a);
    cli(['set', a, 'off'], home);
    cli(['set', a, 'read'], home);
    expect(existsSync(join(a, '.claude', 'settings.local.json'))).toBe(false);
    expect(settingsOf(home).folders['~/a']).toBe('read');
    expect(cli(['set', join(home, 'later'), 'off'], home)).toContain('does not exist yet');
    expect(cli(['set', join(home, 'x'), 'off', '--no-claude-code'], home)).not.toContain('Claude Code');
  });

  it('refuses to change files it cannot read, and changes nothing then', () => {
    const home = setup('{ broken');
    expect(() => cli(['set', join(home, 'a'), 'off'], home)).toThrow(/cannot be used|not valid JSON/);
    expect(readFileSync(join(home, '.router', 'privacy.json'), 'utf8')).toBe('{ broken');
    const home2 = setup({});
    const f = join(home2, 'f');
    mkdirSync(join(f, '.claude'), { recursive: true });
    writeFileSync(join(f, '.claude', 'settings.local.json'), '{ nope');
    expect(() => cli(['set', f, 'off'], home2)).toThrow(/not valid JSON/);
    expect(readFileSync(join(f, '.claude', 'settings.local.json'), 'utf8')).toBe('{ nope');
  });

  it('keeps the default, the never-send list and the credential check', () => {
    const home = setup({ other: 'kept' });
    expect(cli(['default', 'off'], home)).toContain('off wherever no folder rule turns it on');
    expect(cli(['never-send', 'add', 'Project Falcon', 'project  falcon', 'Acme'], home)).toContain('Added 2 entries');
    expect(cli(['never-send', 'remove', 'ACME'], home)).toContain('Removed 1 entry');
    expect(cli(['credentials', 'off'], home)).toContain('credential check is off');
    expect(settingsOf(home)).toEqual({ other: 'kept', default: 'off', never_send: ['Project Falcon'], check_credentials: false });
    cli(['credentials', 'on'], home);
    expect(settingsOf(home).check_credentials).toBeUndefined();
    const shown = cli(['show', join(home, 'x')], home);
    expect(shown).toContain('Never sent to Router: 1 word or name (add --words to list them)');
    expect(shown).not.toContain('Falcon');
    expect(cli(['show', '--words'], home)).toContain('"Project Falcon"');
    expect(shown).toMatch(/gets Router off: the default in .* says so/);
  });

  it('prints how to start one run without Router, with a settings file for Claude Code', () => {
    const home = setup();
    const said = cli(['launch'], home);
    const file = join(home, '.router', 'claude-without-router.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabledPlugins: { [DEFAULT_PLUGIN]: false } });
    expect(said).toContain(`claude -p --settings "${file}"`);
    expect(said).toContain('codex exec -c plugins.teleport-router@teleport-router.enabled=false -c mcp_servers.router.enabled=false');
  });

  it('writes folders as ~/… inside the home folder, and knows the plugin\'s name from where it is installed', () => {
    expect(folderKey('/home/pat/agents/', { home: '/home/pat', platform: 'linux' })).toBe('~/agents');
    expect(folderKey('/srv/agents', { home: '/home/pat', platform: 'linux' })).toBe('/srv/agents');
    expect(folderKey('C:\\Users\\Pat\\agents', { home: 'C:\\Users\\Pat', platform: 'win32' })).toBe('~/agents');
    expect(pluginId('/home/pat/.claude/plugins/cache/my-market/teleport-router/0.6.18/scripts/router-privacy.mjs')).toBe('teleport-router@my-market');
    expect(pluginId('C:\\Users\\Pat\\.claude\\plugins\\cache\\teleport-router\\teleport-router\\0.6.18\\scripts\\router-privacy.mjs')).toBe('teleport-router@teleport-router');
    expect(pluginId('/src/teleport-router/plugins/teleport-router/scripts/router-privacy.mjs')).toBe(DEFAULT_PLUGIN);
  });
});

describe('sessions a person is using', () => {
  it('knows one from Claude Code, or from a mark the app that started it sets', () => {
    expect(attendedBy({ CLAUDE_CODE_SESSION_ATTENDED: '1' })).toBe('claude');
    expect(attendedBy({ CLAUDE_CODE_SESSION_ATTENDED: '0' })).toBeNull();
    expect(attendedBy({ ROUTER_SESSION: ' Attended ' })).toBe('marker');
    expect(attendedBy({ ROUTER_SESSION: 'on' })).toBeNull();
    expect(attendedBy({})).toBeNull();
  });

  it('keeps Router to them where a rule says attended, and lets ROUTER_SESSION still make one stricter', () => {
    const home = setup({ folders: { [join(dir, 'thesis')]: 'attended' } });
    const at = (env: Record<string, string>) => sessionDecision({ folders: [join(dir, 'thesis', 'daily')], env, home });
    expect(at({}).level).toBe('off');
    expect(at({}).why).toMatch(/^the rule for .* keeps Router to sessions a person is using, and nothing marks this one as such$/);
    expect(at({ CLAUDE_CODE_SESSION_ATTENDED: '0' }).level).toBe('off');
    expect(at({ CLAUDE_CODE_SESSION_ATTENDED: '1' }).level).toBe('on');
    expect(at({ ROUTER_SESSION: 'attended' }).level).toBe('on');
    expect(at({ CLAUDE_CODE_SESSION_ATTENDED: '1', ROUTER_SESSION: 'read' }).level).toBe('read');
    expect(at({ CLAUDE_CODE_SESSION_ATTENDED: '1', ROUTER_SESSION: 'off' }).level).toBe('off');
    expect(sessionDecision({ folders: [join(dir, 'elsewhere')], env: {}, home }).level).toBe('on');
  });

  it('can be the default, and a folder rule still decides inside its folder', () => {
    const home = setup({ default: 'attended', folders: { [join(dir, 'open')]: 'on', [join(dir, 'closed')]: 'off' } });
    const at = (folder: string, env: Record<string, string>) => sessionDecision({ folders: [join(dir, folder)], env, home }).level;
    expect(at('anywhere', {})).toBe('off');
    expect(at('anywhere', { CLAUDE_CODE_SESSION_ATTENDED: '1' })).toBe('on');
    expect(at('open', {})).toBe('on');
    expect(at('closed', { CLAUDE_CODE_SESSION_ATTENDED: '1', ROUTER_SESSION: 'attended' })).toBe('off');
  });

  it('treats the mark as a value Router knows, which changes nothing where no rule says attended', () => {
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'attended' }, home: setup() }).level).toBe('on');
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'attended' }, home: setup({ default: 'read' }) }).level).toBe('read');
    expect(sessionDecision({ folders: ['/x'], env: { ROUTER_SESSION: 'attended' }, home: setup({ default: 'off' }) }).level).toBe('off');
    expect(checkSettings({ default: 'attended', folders: { '~/a': 'attended' } }).settings).toMatchObject({ default: 'attended', folders: { '~/a': 'attended' } });
  });

  it('tells a session nobody is using that Router is off, and stops its calls', () => {
    const home = setup({ default: 'attended' });
    const call = { tool_name: W('router_search'), tool_input: { query: 'x' }, cwd: dir };
    expect(sessionStart({ cwd: dir }, { env: {}, home })).toMatch(/^Router is off in this session: the default in .* keeps Router to sessions a person is using/);
    expect(sessionStart({ cwd: dir }, { env: { CLAUDE_CODE_SESSION_ATTENDED: '1' }, home })).toBe(readFileSync(plugin('hooks/session-start.md'), 'utf8'));
    expect(JSON.parse(preToolUse(call, { env: {}, home })).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(preToolUse(call, { env: { ROUTER_SESSION: 'attended' }, home })).toBe('');
    expect(preToolUse(call, { env: { CLAUDE_CODE_SESSION_ATTENDED: '1' }, home })).toBe('');
  });

  it('is offered by the settings command, which takes back a Claude Code switch it wrote for the folder', () => {
    const home = setup();
    const cli = (args: string[]) => run(args, { home, cwd: dir, env: {}, plugin: DEFAULT_PLUGIN });
    const thesis = join(home, 'thesis');
    mkdirSync(thesis);
    cli(['set', thesis, 'off']);
    expect(existsSync(join(thesis, '.claude', 'settings.local.json'))).toBe(true);
    expect(cli(['set', thesis, 'attended'])).toContain('Router now works only in sessions a person is using');
    expect(existsSync(join(thesis, '.claude', 'settings.local.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, '.router', 'privacy.json'), 'utf8')).folders).toEqual({ '~/thesis': 'attended' });
    expect(cli(['show', join(thesis, 'daily')])).toContain('Router works if a person is using it and is off otherwise, because of the rule for ~/thesis');
    expect(cli(['default', 'attended'])).toContain('Scheduled runs, `claude -p` and other sessions nobody marks get Router off');
    expect(() => cli(['set', thesis, 'sometimes'])).toThrow(/on, read, off or attended/);
  });
});
