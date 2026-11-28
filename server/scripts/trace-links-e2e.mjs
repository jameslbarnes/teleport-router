// Links on trace pointers, end to end, with a synthetic person and synthetic session logs only, against a local
// Router in memory that asks GitHub nothing (TRACE_LINKS_REPO_CHECK=off). The logs name no GitHub repository and
// their folder does not exist, so the capture script asks GitHub nothing either; repository checks are covered by
// src/trace-links-capture.test.ts and src/trace-links.test.ts.
//
// Checked: --no-links registers pointers without links; the next run adds links to those existing pointers (the
// backfill), counting only papers the session opened or the post names; a third run sends nothing; a post withheld
// by the rules gets neither pointer nor links; "links": false in the rules sends no links for a new post.
//
// Run from server/: npm run build && node scripts/trace-links-e2e.mjs
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = resolve('../plugins/teleport-router/scripts/capture-traces.mjs');
const work = await mkdtemp(join(tmpdir(), 'router-trace-links-synthetic-'));
const cleanEnv = home => ({ ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: join(home, '.codex'), ROUTER_KEY: '',
  CLAUDE_PLUGIN_OPTION_ROUTER_KEY: '', TELEPORT_ROUTER_URL: '' });

const port = 23000 + Math.floor(Math.random() * 2000), base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['dist/http.js'], { cwd: process.cwd(), shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
  PORT: String(port), LISTEN_HOST: '127.0.0.1', BASE_URL: base, NODE_ENV: 'test', INSIGHTS_RELEASE: '', ANTHROPIC_API_KEY: '', TRACE_LINKS_REPO_CHECK: 'off',
  FIREBASE_SERVICE_ACCOUNT: '', FIREBASE_SERVICE_ACCOUNT_BASE64: '', GOOGLE_APPLICATION_CREDENTIALS: '', MODERATOR_URL: '', MODERATOR_API_KEY: '', TINYCLOUD_AUTHORS: '',
  TRACE_STORAGE: 'off', TINYCLOUD_GROUPS: '', STAGED_STORAGE: 'memory', STAGING_DELAY_MS: '3600000', SENDGRID_API_KEY: '', TELEGRAM_BOT_TOKEN: '', MATRIX_HOMESERVER_URL: '' } });
let logs = ''; for (const s of [server.stdout, server.stderr]) s.on('data', d => { logs = (logs + String(d)).slice(-6000); });
const send = (path, body, key, method = 'POST') => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
const pointer = async (id, key) => (await send(`/api/trace-pointers?entry=${encodeURIComponent(id)}`, null, key, 'GET')).json();

const WRITE = 'mcp__plugin_teleport-router_router__router_write_entry';
let n = 0;
let session = '5c5c5c5c-synthetic';
const rec = (type, content) => JSON.stringify({ type, uuid: `u${++n}`, sessionId: session, timestamp: new Date(Date.now() + n * 1000).toISOString(),
  cwd: '/work/links-synthetic-folder-that-does-not-exist', version: '0.0.0-synthetic', message: { role: type, content } });
const use = (id, name, input) => rec('assistant', [{ type: 'tool_use', id, name, input }]);
const result = (id, content) => rec('user', [{ type: 'tool_result', tool_use_id: id, content }]);
const post = (i, id, content) => [use(`w${i}`, WRITE, { content }), result(`w${i}`, JSON.stringify({ receipt: { version: 1, entry_id: id, state: 'pending' } }))];

try {
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    if (server.exitCode !== null) throw new Error(`Local Router exited ${server.exitCode}: ${logs.slice(-1500)}`);
    await new Promise(r => setTimeout(r, 250));
  }
  const key = randomBytes(32).toString('base64url');
  assert((await send('/api/identity/register', { secret_key: key, handle: `lnk${Date.now().toString(36).slice(-6)}` })).ok);
  const write = async content => { const r = await (await send('/api/entries', { secret_key: key, content, posting_intent: 'user-requested' })).json(); return (r.receipt || r).entry_id; };
  const ids = [await write('First synthetic note.'), await write('Second synthetic note.'), await write('Third synthetic note.')];

  const home = join(work, 'home'), projects = join(home, '.claude', 'projects', '-work-links');
  await mkdir(projects, { recursive: true });
  const logPath = join(projects, '5c5c5c5c-synthetic.jsonl');
  const lines = [
    rec('user', 'MARKER-ONE read a paper'),
    use('f1', 'WebFetch', { url: 'https://arxiv.org/pdf/2401.00001v2.pdf', prompt: 'summarise' }), result('f1', 'It cites https://arxiv.org/abs/2401.00002'),
    use('s1', 'WebSearch', { query: 'papers' }), result('s1', 'https://arxiv.org/abs/2401.00003 https://doi.org/10.1000/seen123'),
    ...post(0, ids[0], 'A synthetic note.'),
    rec('user', 'MARKER-TWO write about a DOI'),
    ...post(1, ids[1], 'Builds on https://doi.org/10.1145/3292500.3330701.'),
    rec('user', 'MARKER-THREE call a never-upload tool'),
    use('d1', 'mcp__diary__read', {}), result('d1', 'private'),
    use('f2', 'WebFetch', { url: 'https://arxiv.org/abs/2401.00009' }), result('f2', 'x'),
    ...post(2, ids[2], 'Cites https://arxiv.org/abs/2401.00010'),
  ];
  await writeFile(logPath, lines.join('\n') + '\n');
  const keyFile = join(work, 'router.key'); await writeFile(keyFile, key);
  const stateFile = join(home, '.router', 'traces', 'state.json'), rulesFile = join(home, '.router', 'traces', 'rules.json');
  await mkdir(join(home, '.router', 'traces'), { recursive: true });
  await writeFile(rulesFile, JSON.stringify({ never_upload_tools: ['mcp__diary__'] }));
  const capture = async (...args) => JSON.parse((await run(process.execPath, [cli, '--router', base, '--key-file', keyFile, '--projects', join(home, '.claude', 'projects'),
    '--state', stateFile, ...args], { env: cleanEnv(home) })).stdout);

  const off = await capture('--pointers', '--no-links');
  assert.equal(off.pointers_registered, 2, JSON.stringify(off)); assert.equal(off.links_sent, 0); assert.equal(off.links_posts_checked, 0);
  assert.doesNotMatch(off.mode, /links/);
  for (const id of ids.slice(0, 2)) assert.equal((await pointer(id, key)).links, undefined);
  assert.equal((await pointer(ids[2], key)).trace, null, 'A withheld post gets no pointer');
  console.log('PASS --no-links registers pointers without links');

  const backfill = await capture('--pointers');
  assert.equal(backfill.pointers_registered, 0, JSON.stringify(backfill)); assert.equal(backfill.links_sent, 2); assert.equal(backfill.links_posts_with_repo, 0);
  assert.equal(backfill.links_github_asked, 0);
  assert.deepEqual((await pointer(ids[0], key)).links, [{ kind: 'paper', url: 'https://arxiv.org/abs/2401.00001' }], 'Only the paper the session opened');
  assert.deepEqual((await pointer(ids[1], key)).links, [{ kind: 'paper', url: 'https://doi.org/10.1145/3292500.3330701' }], 'The paper the post names');
  assert.equal((await pointer(ids[2], key)).trace, null, 'A withheld post still gets no pointer and no links');
  console.log('PASS the next run adds links to existing pointers, papers opened or named only; withheld posts get none');

  const again = await capture('--pointers');
  assert.equal(again.links_sent, 0, JSON.stringify(again)); assert.equal(again.pointers_registered, 0); assert.equal(again.links_posts_checked, 0);
  console.log('PASS a third run sends nothing');

  const fourth = await write('Fourth synthetic note.');
  session = '6d6d6d6d-synthetic';
  await writeFile(join(projects, '6d6d6d6d-synthetic.jsonl'), [rec('user', 'MARKER-FOUR'), use('f4', 'WebFetch', { url: 'https://arxiv.org/abs/2401.00044' }), result('f4', 'x'),
    ...post(4, fourth, 'Fourth.')].join('\n') + '\n');
  await writeFile(rulesFile, JSON.stringify({ never_upload_tools: ['mcp__diary__'], links: false }));
  const ruled = await capture('--pointers');
  assert.equal(ruled.pointers_registered, 1, JSON.stringify(ruled)); assert.equal(ruled.links_sent, 0);
  assert.equal((await pointer(fourth, key)).links, undefined);
  await writeFile(rulesFile, JSON.stringify({ never_upload_tools: ['mcp__diary__'], links: 'yes' }));
  await assert.rejects(capture('--pointers'), /"links" must be true or false/);
  console.log('PASS "links": false in the rules sends no links; a malformed setting stops the run');
  console.log('ALL PASSED (synthetic data; local Router in memory; GitHub not asked)');
} catch (err) {
  console.error('FAILED:', err?.stack || err);
  console.error(logs.slice(-1500));
  process.exitCode = 1;
} finally {
  server.kill();
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
