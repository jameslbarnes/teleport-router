// Binding a post to lines of an earlier session, and listing sessions, in the plugin's capture script.
// Synthetic session logs only; the script runs against a stub Router on this machine and a scratch home folder.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPart, checkPartMeta } from './trace-envelope.js';
import { runAppStep, APP_RUNTIME } from './trace-app.js';
// The capture client ships with the plugin as plain JavaScript.
// @ts-ignore
import { bindCheck, sessionReader, buildTrace, findPosts, sealFull, readTrace, publicKeyOf, textCarried, chooseCarrier, carrierFinder } from '../../plugins/teleport-router/scripts/trace-lib.mjs';

const CLI = resolve('../plugins/teleport-router/scripts/capture-traces.mjs');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const WRITE = 'mcp__plugin_teleport-router_router__router_write_entry';
const receipt = (id: string) => JSON.stringify({ receipt: { version: 1, entry_id: id, state: 'pending' } });

let n = 0;
const claude = (session: string) => {
  const rec = (type: string, message?: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type, uuid: `u${++n}`, sessionId: session, timestamp: `2026-10-01T10:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`, cwd: '/work', ...(message ? { message } : {}), ...extra });
  return {
    rec,
    user: (text: string) => rec('user', { role: 'user', content: text }),
    say: (text: string) => rec('assistant', { role: 'assistant', content: [{ type: 'text', text }] }),
    use: (id: string, name: string, input: unknown = {}) => rec('assistant', { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }),
    result: (id: string, content: unknown) => rec('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }),
  };
};
/** An earlier session: some work, then a diary read at line 8 (counted from 1). */
function oldSession(session = 'old-session') {
  const c = claude(session);
  return [
    c.user('find out why the nightly job is slow'),                       // 1
    c.use('t1', 'Bash', { command: 'cat job.log' }),                       // 2
    c.result('t1', 'the polling loop runs every second'),                 // 3
    c.say('The polling loop is the cause.'),                               // 4
    c.user('fix it'),                                                      // 5
    c.say('Fixed: it polls every thirty seconds.'),                        // 6
    c.user('now read my diary'),                                           // 7
    c.use('d1', 'mcp__diary__diary_read', {}),                             // 8
    c.result('d1', 'DIARY TEXT'),                                          // 9
  ];
}
/** The session the onboarding agent works in now: it writes a post, which the hook would index automatically. */
function currentSession(entryId: string, session = 'new-session') {
  const c = claude(session);
  return [c.user('write a post about the nightly job work'), c.use('w1', WRITE, { entry: 'Polling every second caused the load.' }), c.result('w1', receipt(entryId))];
}
const codexLog = (thread = 'codex-thread') => {
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: `2026-10-02T09:00:${String(++n % 60).padStart(2, '0')}Z`, type, payload });
  return [
    line('session_meta', { id: thread, session_id: thread, cwd: 'C:/work', cli_version: '9.9.9' }),
    line('event_msg', { type: 'user_message', message: 'why is it slow' }),
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'why is it slow' }] }),
    line('response_item', { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"cat job.log"}' }),
    line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'polling every second' }),
    line('event_msg', { type: 'item_completed', thread_id: thread, item: { type: 'McpToolCall', id: 'm1', server: 'router', tool: 'router_write_entry', arguments: {}, status: 'completed', result: { content: [{ type: 'text', text: receipt('codex-post') }] } } }),
  ];
};

describe('Binding a post to lines of a session log (the library)', () => {
  it('fingerprints exactly the raw lines bound, with the times of their first and last records', () => {
    const lines = oldSession();
    const check = bindCheck({ first: 1, last: 5, neverUpload: ['mcp__diary__'] });
    for (let i = 0; i < lines.length; i++) if (check.push(lines[i], i)) break;
    const r = check.result();
    expect(r.complete).toBe(true);
    expect(r.sha256).toBe(sha(lines.slice(1, 6).join('\n')));
    expect(r.records).toBe(5);
    expect(r.workFrom).toBe(JSON.parse(lines[1]).timestamp);
    expect(r.workTo).toBe(JSON.parse(lines[5]).timestamp);
    expect(r.neverUpload).toBeNull();
    // A range that reaches the diary read, or comes after it, finds it.
    const late = bindCheck({ first: 8, last: 8, neverUpload: ['mcp__diary__'] });
    lines.forEach((l, i) => late.push(l, i));
    expect(late.result().neverUpload).toEqual({ line: 8, tool: 'mcp__diary__' });
  });

  it('marks a bound trace in its header, seals it in the same envelope, and gives apps the same shape of trace', async () => {
    const lines = oldSession(), owner = '0x' + randomBytes(32).toString('hex');
    const post = { entryId: 'bound-post', agent: 'claude-code', firstLine: 0, lastLine: 5, previousEntryId: null, sessionId: 'old-session', postedAt: null,
      bound: { at: '2026-11-28T12:00:00.000Z', workFrom: JSON.parse(lines[0]).timestamp, workTo: JSON.parse(lines[5]).timestamp, opensWithSummary: false } };
    const built = buildTrace({ post, lines, source: { log: 'old-session.jsonl' } });
    const trace = readTrace(built.plaintext);
    expect(trace).toMatchObject({ v: 1, kind: 'router-post-trace', entry_id: 'bound-post', bound: true, bound_at: '2026-11-28T12:00:00.000Z',
      work_from: post.bound.workFrom, work_to: post.bound.workTo, posted_at: null, slice: { first_line: 0, last_line: 5 } });
    expect(trace).not.toHaveProperty('opens_with_summary');
    expect(trace.records).toHaveLength(6);
    // An automatic trace has none of the bound fields, and the same envelope opens both.
    const auto = readTrace(buildTrace({ post: findPosts(currentSession('auto-post')).posts[0], lines: currentSession('auto-post') }).plaintext);
    for (const key of ['bound', 'bound_at', 'work_from', 'work_to']) expect(auto).not.toHaveProperty(key);
    const c = { ownerDid: 'did:pkh:eip155:1:0x' + '12'.repeat(20), entryId: 'bound-post' };
    const sealed = sealFull(built.plaintext, c, publicKeyOf(owner));
    expect(checkPartMeta(sealed.meta, ['owner'], ['release', 'agent'])).toEqual(sealed.meta);
    expect(openPart(sealed.meta, sealed.ciphertext, c, 'full', 'owner', owner).equals(built.plaintext)).toBe(true);
    // The app's trace argument is that JSON text. An app written for automatic traces runs unchanged, and can see the marks.
    const text = JSON.stringify(trace);
    const count = { runtime: APP_RUNTIME as typeof APP_RUNTIME, purpose: 'count', code: 'function analyze(trace) { const t = JSON.parse(trace); return t.records.length + " records, bound " + (t.bound === true) + " from " + t.work_from }' };
    expect(await runAppStep(count, text, { entry_id: 'bound-post', bytes: text.length })).toEqual({ ok: true, answer: `6 records, bound true from ${post.bound.workFrom}` });
    const plainApp = { runtime: APP_RUNTIME as typeof APP_RUNTIME, purpose: 'tools', code: 'function analyze(trace) { return JSON.parse(trace).records.filter(r => r.type === "assistant").length + "" }' };
    expect(await runAppStep(plainApp, text, { entry_id: 'bound-post', bytes: text.length })).toEqual({ ok: true, answer: '3' });
  });

  it('summarises a Claude Code and a Codex log for an agent choosing sessions', () => {
    const read = (lines: string[], name: string) => { const r = sessionReader(name, { neverUpload: ['mcp__diary__'] }); [...lines, ''].forEach((l, i) => r.push(l, i)); return r.result(); };
    expect(read(oldSession(), 'old-session.jsonl')).toMatchObject({ kind: 'claude-code', logSessionId: 'old-session', lines: 9, personTurns: 3, toolCalls: 2,
      posts: [], neverUpload: { line: 8, tool: 'mcp__diary__' }, startsFromSummary: false });
    expect(read(codexLog(), 'rollout-2026-10-02T09-00-00-codex-thread.jsonl')).toMatchObject({ kind: 'codex', logSessionId: 'codex-thread', lines: 6, personTurns: 1, toolCalls: 2,
      posts: ['codex-post'], neverUpload: null });
    expect(read(['{"hello":"world"}'], 'notes.jsonl').kind).toBeNull();
  });
});

// ── The script itself ─────────────────────────────────────────────────────────────────────

const ownerKey = '0x' + randomBytes(32).toString('hex'), ownerDid = 'did:pkh:eip155:1:0x' + '34'.repeat(20);
const stored = new Map<string, any>();
const pointerAnswers = new Map<string, [number, unknown]>();
/** The text of posts, as Router gives it to their author (GET /api/entry/<id>). */
const posts = new Map<string, string>();
let routerUrl = '', server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.method === 'GET' && req.url?.startsWith('/api/entry/')) {
        if (req.headers.authorization !== 'Bearer synthetic-router-key-0123456789') return send(401, { error: 'Sign in' });
        const id = decodeURIComponent(req.url.slice('/api/entry/'.length));
        return posts.has(id) ? send(200, { id, content: posts.get(id) }) : send(404, { error: 'Entry not found' });
      }
      if (req.url === '/api/traces/owner') return send(200, { owner_public_key: publicKeyOf(ownerKey), owner_did: ownerDid, handle: 'member', space: 'space' });
      if (req.url === '/api/traces') { if (stored.has(body.entry_id)) return send(409, { error: 'This post already has its trace.' }); stored.set(body.entry_id, body.full); return send(200, { full_sha256: body.full.meta.sha256 }); }
      if (req.url === '/api/traces/get') { const full = stored.get(body.entry_id); return full ? send(200, { ...full, owner_did: ownerDid }) : send(404, { error: 'Not found' }); }
      if (req.url === '/api/trace-pointers') { const [status, value] = pointerAnswers.get(body.entry_id) ?? [200, { entry_id: body.entry_id, trace: 'held_locally', registered: true }]; return send(status, value); }
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const address = server.address();
  routerUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

async function scratch() {
  const home = await mkdtemp(join(tmpdir(), 'router-bind-synthetic-'));
  const projects = join(home, 'projects'), codex = join(home, 'codex-sessions');
  await mkdir(join(projects, 'p1'), { recursive: true }); await mkdir(codex, { recursive: true });
  await writeFile(join(home, 'rules.json'), JSON.stringify({ never_upload_tools: ['mcp__diary__'] }));
  await writeFile(join(home, 'owner.key'), ownerKey);
  const log = async (lines: string[], name: string, dir = join(projects, 'p1')) => { const path = join(dir, name); await writeFile(path, lines.join('\n') + '\n'); return path; };
  // Never read the real machine's logs or keys: every default location points into the scratch folder.
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: join(home, '.codex'), ROUTER_KEY: 'synthetic-router-key-0123456789', CLAUDE_PLUGIN_OPTION_ROUTER_KEY: '' };
  const exec = (scope: string[]) => (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string; json: any }>(done =>
    execFile(process.execPath, [CLI, '--state', join(home, 'state', 'state.json'), '--rules', join(home, 'rules.json'), '--router', routerUrl, ...scope, ...args],
      { env, timeout: 60_000 }, (err, stdout, stderr) => {
        let json = null; try { json = JSON.parse(stdout); } catch { /* not JSON */ }
        done({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout, stderr, json });
      }));
  // run names the scratch project folders; bare leaves the script to its default folders, which env points into the scratch home.
  const run = exec(['--projects', projects, '--projects', codex]), bare = exec([]);
  const state = async () => JSON.parse(await readFile(join(home, 'state', 'state.json'), 'utf8'));
  return { home, projects, codex, log, run, bare, state, done: () => rm(home, { recursive: true, force: true }) };
}

describe('capture-traces.mjs --bind', () => {
  it('binds a whole log or a range, indexes it like an automatic post, and fingerprints exactly those raw lines', async () => {
    const s = await scratch();
    try {
      const lines = oldSession(), path = await s.log(lines, 'old-session.jsonl');
      const r = await s.run(['--bind', 'whole-post', '--log', path, '--bind', 'range-post', '--session', 'old-session', '--from-line', '2', '--to-line', '6']);
      expect(r.code, r.stderr + r.stdout).toBe(0);
      expect(r.json.bound).toBe(2);
      const { index, copies } = await s.state();
      expect(index['range-post']).toMatchObject({ agent: 'claude-code', log: path, first_line: 1, last_line: 5, session_id: 'old-session', slice_sha256: sha(lines.slice(1, 6).join('\n')),
        bound: { work_from: JSON.parse(lines[1]).timestamp, work_to: JSON.parse(lines[5]).timestamp } });
      expect(index['range-post'].withheld).toBeUndefined();
      // The whole log reaches the diary read, so it is withheld, and gets no copy of its own.
      expect(index['whole-post']).toMatchObject({ first_line: 0, last_line: 8, slice_sha256: sha(lines.join('\n')) });
      expect(index['whole-post'].withheld).toContain('mcp__diary__');
      // The copy covers the bound range, and nothing past it.
      expect(copies[path].lines).toBe(6);
      expect((await readFile(copies[path].file, 'utf8')).split('\n').slice(0, 6)).toEqual(lines.slice(0, 6));
      // Binding the same lines again changes nothing; other lines are refused, naming the session it is bound to.
      const again = await s.run(['--bind', 'range-post', '--log', path, '--from-line', '2', '--to-line', '6']);
      expect(again.code).toBe(0); expect(again.json.binds_unchanged).toBe(1);
      const other = await s.run(['--bind', 'range-post', '--log', path, '--from-line', '1', '--to-line', '3']);
      expect(other.code).toBe(1);
      expect(other.json.traces[0].error).toContain('already bound to session old-session');
      expect((await s.state()).index['range-post'].first_line).toBe(1);
    } finally { await s.done(); }
  });

  it('refuses a range outside the file, an empty range, a file that is not a session log, and a session it cannot find', async () => {
    const s = await scratch();
    try {
      const path = await s.log(oldSession(), 'old-session.jsonl');
      const blank = await s.log([...oldSession('blank-session').slice(0, 2), '', ''], 'blank-session.jsonl');
      const notes = await s.log(['{"hello":"world"}'], 'notes.jsonl');
      const r = await s.run(['--bind', 'a1', '--log', path, '--from-line', '5', '--to-line', '12', '--bind', 'a2', '--log', blank, '--from-line', '3', '--to-line', '4',
        '--bind', 'a3', '--log', notes, '--bind', 'a4', '--session', 'no-such-session']);
      expect(r.code).toBe(1);
      const errors = r.json.traces.map((t: any) => t.error);
      expect(errors[0]).toContain('Lines 5-12 are outside'); expect(errors[0]).toContain('which has 9 lines');
      expect(errors[1]).toContain('Lines 3-4 of'); expect(errors[1]).toContain('hold no records');
      expect(errors[2]).toContain('is neither a Claude Code nor a Codex session log');
      expect(errors[3]).toContain('No session log for session no-such-session');
      expect(Object.keys((await s.state()).index)).toEqual([]);
      // The groups are checked before anything is read.
      for (const bad of [['--bind', 'x'], ['--from-line', '2'], ['--bind', 'x', '--log', path, '--from-line', '0'], ['--bind', 'x', '--log', path, '--from-line', '4', '--to-line', '2']]) {
        const out = await s.run(bad);
        expect(out.code, bad.join(' ')).toBe(1); expect(out.stderr).toContain('Nothing was read or sent.');
      }
    } finally { await s.done(); }
  });

  it('withholds a range that includes or comes after a never-upload call, and not one before it', async () => {
    const s = await scratch();
    try {
      const path = await s.log(oldSession(), 'old-session.jsonl');
      const r = await s.run(['--bind', 'before', '--log', path, '--to-line', '7', '--bind', 'during', '--log', path, '--from-line', '7', '--to-line', '9', '--bind', 'after', '--log', path, '--from-line', '9']);
      expect(r.code, r.stdout).toBe(0);
      const { index } = await s.state();
      expect(index.before.withheld).toBeUndefined();
      expect(index.during.withheld).toContain('at line 8, at or before the bound lines');
      expect(index.after.withheld).toContain('at line 8, at or before the bound lines');
    } finally { await s.done(); }
  });

  it('allows overlap: two bound ranges share lines with each other and with an automatic slice, and each is checked on its own', async () => {
    const s = await scratch();
    try {
      const c = claude('mixed-session');
      const lines = [c.user('look at the job'), c.say('It polls every second.'), c.use('w1', WRITE, { entry: 'x' }), c.result('w1', receipt('auto-post')), c.user('more'), c.say('Done.')];
      const path = await s.log(lines, 'mixed-session.jsonl');
      const r = await s.run(['--bind', 'b1', '--log', path, '--from-line', '1', '--to-line', '3', '--bind', 'b2', '--log', path, '--from-line', '2', '--to-line', '6', '--pointers']);
      expect(r.code, r.stdout).toBe(0);
      const { index, copies } = await s.state();
      expect(index['auto-post']).toMatchObject({ first_line: 0, last_line: 3 });
      expect(index.b1).toMatchObject({ first_line: 0, last_line: 2, slice_sha256: sha(lines.slice(0, 3).join('\n')) });
      expect(index.b2).toMatchObject({ first_line: 1, last_line: 5, slice_sha256: sha(lines.slice(1, 6).join('\n')) });
      expect(copies[path].lines).toBe(6);
      // All three get pointers: the copy holds each slice.
      expect(r.json.pointers_registered).toBe(3);
    } finally { await s.done(); }
  });

  it('binds a log that opens with a summary of an earlier session, which an automatic slice of it would withhold, and says so in the trace', async () => {
    const s = await scratch();
    try {
      const c = claude('resumed-session');
      const lines = [c.rec('user', { role: 'user', content: 'This session continues an earlier one. Summary: the job was slow.' }, { isCompactSummary: true }),
        c.user('so fix it'), c.say('Fixed.'), c.use('w1', WRITE, { entry: 'x' }), c.result('w1', receipt('resumed-auto'))];
      const path = await s.log(lines, 'resumed-session.jsonl');
      const r = await s.run(['--bind', 'resumed-bound', '--log', path, '--to-line', '3']);
      expect(r.code, r.stdout).toBe(0);
      const { index } = await s.state();
      expect(index['resumed-auto'].withheld).toContain('summary of an earlier session');
      expect(index['resumed-bound'].withheld).toBeUndefined();
      expect(index['resumed-bound'].bound.opens_with_summary).toBe(true);
      const up = await s.run(['--upload', 'resumed-bound', '--owner-key-file', join(s.home, 'owner.key')]);
      expect(up.code, up.stdout + up.stderr).toBe(0);
      const out = join(s.home, 'opened.json');
      expect((await s.run(['--open', 'resumed-bound', '--owner-key-file', join(s.home, 'owner.key'), '--out', out])).code).toBe(0);
      expect(JSON.parse(await readFile(out, 'utf8')).opens_with_summary).toContain('the author chose these lines');
    } finally { await s.done(); }
  });

  it('uploads and opens a bound post with the same envelope as an automatic one, from the copy once the log is gone', async () => {
    const s = await scratch();
    try {
      const old = oldSession(), oldPath = await s.log(old, 'old-session.jsonl');
      await s.log(currentSession('auto-two', 'other-session'), 'other-session.jsonl');
      const bound = await s.run(['--bind', 'bound-two', '--log', oldPath, '--to-line', '6']);
      expect(bound.code, bound.stdout).toBe(0);
      await rm(oldPath);
      const up = await s.run(['--upload', 'bound-two', '--upload', 'auto-two', '--owner-key-file', join(s.home, 'owner.key')]);
      expect(up.code, up.stdout + up.stderr).toBe(0);
      expect(up.json).toMatchObject({ uploaded: 2, uploaded_from_copy: 1 });
      expect(Object.keys(stored.get('bound-two').meta).sort()).toEqual(Object.keys(stored.get('auto-two').meta).sort());
      const open = async (id: string) => { const out = join(s.home, `${id}.json`); expect((await s.run(['--open', id, '--owner-key-file', join(s.home, 'owner.key'), '--out', out])).code).toBe(0); return JSON.parse(await readFile(out, 'utf8')); };
      const b = await open('bound-two'), a = await open('auto-two');
      expect(b).toMatchObject({ kind: 'router-post-trace', entry_id: 'bound-two', bound: true, work_from: JSON.parse(old[0]).timestamp, work_to: JSON.parse(old[5]).timestamp, session_id: 'old-session' });
      expect(b.records).toHaveLength(6);
      expect(JSON.stringify(b)).not.toContain('DIARY');
      expect(a.bound).toBeUndefined();
      expect(Object.keys(a).filter(k => !(k in b))).toEqual([]);
    } finally { await s.done(); }
  });

  it('re-binds a post the hook indexed automatically, until its trace is uploaded, and says what Router holds', async () => {
    const s = await scratch();
    try {
      const oldPath = await s.log(oldSession(), 'old-session.jsonl');
      await s.log(currentSession('onboarding-post'), 'new-session.jsonl');
      const first = await s.run(['--pointers']);
      expect((await s.state()).index['onboarding-post']).toMatchObject({ session_id: 'new-session' });
      expect(first.json.pointers_registered).toBe(1);
      // Router keeps the first pointer, with the automatic slice's fingerprint.
      pointerAnswers.set('onboarding-post', [200, { entry_id: 'onboarding-post', trace: 'held_locally', registered: false, slice_sha256: 'a'.repeat(64) }]);
      const r = await s.run(['--bind', 'onboarding-post', '--log', oldPath, '--to-line', '6', '--pointers']);
      expect(r.code, r.stdout).toBe(0);
      expect(r.json.binds_replaced_automatic).toBe(1);
      expect(r.json.traces.find((t: any) => t.entry === 'onboarding-post' && t.bound).replaced_automatic).toContain('session new-session');
      expect(r.json.traces.find((t: any) => t.note)?.note).toContain('Router keeps that first pointer');
      expect((await s.state()).index['onboarding-post']).toMatchObject({ session_id: 'old-session', last_line: 5 });
      // A later automatic scan of the session the post was written in keeps the binding.
      await s.run([]);
      expect((await s.state()).index['onboarding-post'].session_id).toBe('old-session');
      // Once uploaded, the post's trace is written; a bound post cannot move either.
      expect((await s.run(['--upload', 'onboarding-post', '--owner-key-file', join(s.home, 'owner.key')])).code).toBe(0);
      const moved = await s.run(['--bind', 'onboarding-post', '--log', oldPath, '--to-line', '3']);
      expect(moved.json.traces[0].error).toContain('already bound to session old-session');
      // An automatic post whose trace was uploaded is not re-bound.
      await s.log(currentSession('auto-uploaded', 'third-session'), 'third-session.jsonl');
      expect((await s.run(['--upload', 'auto-uploaded', '--owner-key-file', join(s.home, 'owner.key')])).json.uploaded).toBe(1);
      const late = await s.run(['--bind', 'auto-uploaded', '--log', oldPath, '--to-line', '3']);
      expect(late.json.traces[0].error).toContain('already has its trace on Router: the part of session third-session that led to it');
      // Router's refusal of a pointer for a bound post is shown, not skipped quietly.
      pointerAnswers.set('not-mine', [404, { error: 'Note not found.' }]);
      const refused = await s.run(['--bind', 'not-mine', '--log', oldPath, '--to-line', '2', '--pointers']);
      expect(refused.code).toBe(1);
      expect(refused.json.traces.find((t: any) => t.entry === 'not-mine' && t.error).error).toContain('Router refused the pointer');
    } finally { await s.done(); }
  });

  it('reads only the session it binds, not the person\'s other recent sessions, unless --days asks for the usual sweep', async () => {
    const s = await scratch();
    try {
      // A recent session with a post of its own sits where the script looks by default.
      const usual = join(s.home, '.claude', 'projects', 'other'); await mkdir(usual, { recursive: true });
      await s.log(currentSession('swept-post', 'other-session'), 'other-session.jsonl', usual);
      const path = await s.log(oldSession(), 'old-session.jsonl');
      const r = await s.bare(['--bind', 'bound-post', '--log', path, '--from-line', '2', '--to-line', '6']);
      expect(r.code, r.stderr + r.stdout).toBe(0);
      expect(r.json.bound).toBe(1);
      expect(Object.keys((await s.state()).index)).toEqual(['bound-post']);
      // A range is not reported as a whole session; a whole log is.
      expect(JSON.stringify(r.json)).not.toContain('whole_session');
      const whole = await s.bare(['--bind', 'whole-post', '--log', path]);
      expect(JSON.stringify(whole.json)).toContain('whole_session');
      // With --days, the same run also indexes the recent session, as before.
      const swept = await s.bare(['--bind', 'second-post', '--log', path, '--from-line', '2', '--to-line', '3', '--days', '2']);
      expect(swept.code, swept.stderr + swept.stdout).toBe(0);
      expect(Object.keys((await s.state()).index).sort()).toEqual(['bound-post', 'second-post', 'swept-post', 'whole-post']);
    } finally { await s.done(); }
  }, 60_000);

  it('is refused with --pointers-only, which the plugin\'s hook runs', async () => {
    const s = await scratch();
    try {
      const path = await s.log(oldSession(), 'old-session.jsonl');
      for (const extra of [['--bind', 'x', '--log', path], ['--list-sessions']]) {
        const r = await s.run(['--pointers-only', ...extra]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('--pointers-only cannot be combined with');
      }
      await expect(stat(join(s.home, 'state', 'state.json'))).rejects.toThrow();
    } finally { await s.done(); }
  });
});

describe('capture-traces.mjs --list-sessions', () => {
  it('prints one line per Claude Code or Codex session log, and sends and changes nothing', async () => {
    const s = await scratch();
    try {
      const path = await s.log(oldSession(), 'old-session.jsonl');
      await s.log(codexLog(), 'rollout-2026-10-02T09-00-00-codex-thread.jsonl', s.codex);
      await s.log(['{"hello":"world"}'], 'notes.jsonl');
      await s.run(['--bind', 'listed-post', '--log', path, '--to-line', '4']);
      const before = await readFile(join(s.home, 'state', 'state.json'), 'utf8');
      const r = await s.run(['--list-sessions']);
      expect(r.code, r.stderr).toBe(0);
      const rows = r.stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.agent.localeCompare(b.agent));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ path, session_id: 'old-session', agent: 'claude-code', person_turns: 3, tool_calls: 2, lines: 9, posts_made_here: 0,
        posts_bound: ['listed-post'], posts_indexed: [], never_upload_from_line: 8, opens_with_summary: false });
      const written = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line).timestamp);
      expect([rows[0].first_timestamp, rows[0].last_timestamp]).toEqual([written[0], written.at(-1)]);
      expect(rows[0].bind_whole_log_withheld).toContain('line 8');
      expect(rows[0].bytes).toBeGreaterThan(0);
      expect(rows[1]).toMatchObject({ session_id: 'codex-thread', agent: 'codex', person_turns: 1, tool_calls: 2, lines: 6, posts_made_here: 1, never_upload_from_line: null, bind_whole_log_withheld: null });
      expect(rows[1].first_timestamp < rows[1].last_timestamp).toBe(true);
      expect(await readFile(join(s.home, 'state', 'state.json'), 'utf8')).toBe(before);
    } finally { await s.done(); }
  });
});

// ── A post written through another Router connection ──────────────────────────────────────

const COPYING = 'mcp__router-copies__router_write';
/** An entry ID as Router makes one, for a time on 2026-10-01 (UTC). */
const idAt = (hour: number, minute: number, suffix: string) => `${Date.UTC(2026, 9, 1, hour, minute).toString(36)}-${suffix}`;
/** A sweep that reaches back to 2026-10-01, where these sessions and posts are. */
const reachBack = () => String(Math.ceil((Date.now() - Date.UTC(2026, 9, 1)) / 86_400_000) + 3);
const summary = 'The nightly build now reuses its dependency cache, so a clean run finishes in four minutes instead of twenty.';
const title = 'Build cache: from twenty minutes to four';
const body = 'The cache key now covers the lockfile and the compiler version, so a change to either rebuilds what it must. '.repeat(3)
  + 'A cold run on a fresh machine still takes twenty minutes; every later run reuses what it can and checks the rest.';
/** The post as a connection that copies it on might pass it to Router: its parts joined into one text. */
const copied = `${summary}\n\n# ${title}\n\n${body}`;
/** A session that posts once through the plugin, then the post above through a connection that copies it on. */
function copyingSession(session: string, answer = JSON.stringify({ ok: true, primary: { id: 'primary-host-id' } })) {
  const c = claude(session);
  return [
    c.user('make the nightly build faster'),                                             // 1
    c.use('t1', 'Bash', { command: 'npm run build' }),                           // 2
    c.result('t1', 'stored'),                                                        // 3
    c.use(`w0-${session}`, WRITE, { entry: 'An earlier note from this session.' }), // 4
    c.result(`w0-${session}`, receipt(`earlier-${session}`)),                        // 5
    c.say('Posting the demo.'),                                                      // 6
    c.use(`s1-${session}`, COPYING, { summary, oneliner: title, entry: body }),   // 7
    c.result(`s1-${session}`, answer),                                               // 8
    c.user('thanks'),                                                                // 9
  ];
}

// The owner tool as authors run it: the plugin's bundle, which needs no server build (scripts/build-trace-owner.mjs --check
// keeps it in step with server/scripts/trace-app-owner.mjs).
const OWNER = resolve('../plugins/teleport-router/scripts/trace-app-owner.mjs');
/** The owner tool itself, on the scratch home's capture state and rules. */
const owner = (s: Awaited<ReturnType<typeof scratch>>, args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(done =>
  execFile(process.execPath, [OWNER, ...args, '--capture-state', join(s.home, 'state', 'state.json'), '--rules', join(s.home, 'rules.json')],
    { env: { ...process.env, HOME: s.home, USERPROFILE: s.home }, timeout: 60_000 },
    (err, stdout, stderr) => done({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout, stderr })));

describe('Finding a post by the write that carried it', () => {
  it('counts the text a write carried word for word, whitespace aside, and nothing under the threshold', () => {
    expect(textCarried(copied, { summary, oneliner: title, entry: body })).toBe(body.replace(/\s+/g, ' ').trim().length);
    expect(textCarried(copied.replace(/\n\n/g, '\n \n'), { entry: body.replace(/ /g, '\n') })).toBeGreaterThan(200);
    const short = 'A short note about the build cache, under two hundred characters but whole.';
    expect(textCarried(short, { entry: `Draft: ${short} (sent)` })).toBe(short.length);
    expect(textCarried(body, { entry: body.slice(0, 150) })).toBe(0);
    expect(textCarried(copied, { entry: 'An unrelated note about something else entirely, long enough to count.' })).toBe(0);
  });

  it('proposes the write answered with the post\'s receipt, or one that carried clearly more of its text than any in another log', () => {
    const w = (path: string, how: string, chars: number, callId: string, mtimeMs = 1, lastLine = 5) => ({ path, how, chars, callId, mtimeMs, firstLine: 0, lastLine, tool: COPYING, at: null });
    expect(chooseCarrier([w('a', 'text', 900, 'c1'), w('b', 'id', 0, 'c2')]).write.path).toBe('b');
    expect(chooseCarrier([w('a', 'text', 900, 'c1'), w('b', 'text', 400, 'c2')]).write.path).toBe('a');
    expect(chooseCarrier([w('a', 'text', 900, 'c1'), w('b', 'text', 700, 'c2')]).closest.map((x: any) => x.path)).toEqual(['a', 'b']);
    // The same text written twice in one session: the first write, so the lines hold the work that led to it.
    expect(chooseCarrier([w('a', 'text', 900, 'c2', 1, 9), w('a', 'text', 900, 'c1', 1, 5)]).write.callId).toBe('c1');
    // A resumed session repeats the call: it counts once, in the log that changed first.
    expect(chooseCarrier([w('resumed', 'text', 900, 'c1', 2), w('original', 'text', 900, 'c1', 1)]).write.path).toBe('original');
    expect(chooseCarrier([])).toEqual({});
  });

  it('counts a receipt for the post, not a mention of its ID or one nested in another receipt, and nothing whose time cannot be read', () => {
    const c = claude('receipt-session');
    const id = (line: string, tag: string) => `${Date.parse(JSON.parse(line).timestamp).toString(36)}-${tag}`;
    const lines = [c.use('a', COPYING, { entry: 'short' }), c.result('a', 'PLACEHOLDER'), c.use('b', COPYING, { entry: 'short' }), c.result('b', 'PLACEHOLDER'),
      c.use('c', COPYING, { entry: 'short' }), c.result('c', 'PLACEHOLDER')];
    const receiptId = id(lines[1], 'rcpt01'), mentionedId = id(lines[3], 'ment01'), nestedId = id(lines[5], 'nest01');
    const asText = (value: string) => value.replace(/"/g, '\\"');
    lines[1] = lines[1].replace('PLACEHOLDER', asText(receipt(receiptId)));
    lines[3] = lines[3].replace('PLACEHOLDER', asText(`Posted, in reply to ${mentionedId}. Entry ID: ${mentionedId}`));
    lines[5] = lines[5].replace('PLACEHOLDER', asText(JSON.stringify({ receipt: { entry_id: 'a-new-post' }, previous: { entry_id: nestedId } })));
    const finder = carrierFinder([receiptId, mentionedId, nestedId, 'not-a-time'].map(entryId => ({ entryId, text: 'unrelated text' })));
    lines.forEach((line, i) => finder.push(line, i));
    const found = finder.result();
    expect(found.get(receiptId)).toMatchObject([{ how: 'id', callId: 'a', firstLine: 0, lastLine: 1 }]);
    expect(found.get(mentionedId)).toEqual([]);
    expect(found.get(nestedId)).toEqual([]);
    expect(found.get('not-a-time')).toEqual([]);
  });

  it('reads a Codex call and its answer from one record, and skips a write that failed', () => {
    const id = idAt(11, 30, 'codex1');
    const codex = (n: number, item: Record<string, unknown>) => JSON.stringify({ timestamp: `2026-10-01T10:0${n}:00Z`, type: 'event_msg',
      payload: { type: 'item_completed', thread_id: 't', item: { type: 'McpToolCall', server: 'copies', tool: 'router_write', arguments: JSON.stringify({ entry: body }), ...item } } });
    const finder = carrierFinder([{ entryId: id, text: copied }]);
    [codex(1, { id: 'm1', status: 'failed', error: 'refused' }), codex(2, { id: 'm2', status: 'completed', result: { content: [{ type: 'text', text: 'ok' }] } })]
      .forEach((line, i) => finder.push(line, i));
    expect(finder.result().get(id)).toEqual([{ how: 'text', chars: body.length, excerpt: body.slice(0, 160), tool: 'mcp__copies__router_write', callId: 'm2',
      at: '2026-10-01T10:02:00Z', firstLine: 0, lastLine: 1 }]);
  });
});

describe('capture-traces.mjs --upload, for a post written through another Router connection', () => {
  it('proposes the session whose write carried the post\'s text, uploads nothing, and uploads it once the person binds it', async () => {
    const s = await scratch();
    try {
      const id = idAt(11, 30, 'copied');   // the copy reached Router after the session's own write
      posts.set(id, copied);
      // A "$" in the log's path must reach the bind exactly: only the post's ID passes a command line.
      const folder = join(s.projects, 'work$HOME');
      await mkdir(folder, { recursive: true });
      const lines = copyingSession('copying-session'), path = await s.log(lines, 'copying-session.jsonl', folder);
      const r = await s.run(['--upload', id, '--days', reachBack(), '--owner-key-file', join(s.home, 'owner.key')]);
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ uploaded: 0, proposed: 1 });
      const item = r.json.traces.find((t: any) => t.entry === id);
      expect(item.proposed).toEqual({ how: 'text', log: path, from_line: 6, to_line: 8, tool: COPYING, written_at: JSON.parse(lines[7]).timestamp,
        chars: body.length, excerpt: body.slice(0, 160), bind: `capture-traces.mjs --bind-proposed ${id}` });
      expect(item.error).toContain('Nothing was uploaded');
      expect(item.error).not.toContain('No session log on this machine is indexed');
      expect((await s.state()).index[id]).toBeUndefined();
      expect((await s.state()).proposed[id]).toMatchObject({ log: path, from_line: 6, to_line: 8, slice_sha256: sha(lines.slice(5, 8).join('\n')) });
      expect(stored.has(id)).toBe(false);
      // The plugin's own post in the same session is still found by its receipt.
      expect((await s.state()).index['earlier-copying-session']).toMatchObject({ first_line: 0, last_line: 4 });
      // The person confirms, through the owner tool: it binds exactly the proposed lines, and the next upload sends them.
      const linked = await owner(s, ['link', '--note', id]);
      expect(linked.code, linked.stdout + linked.stderr).toBe(0);
      expect(linked.stdout).toContain(`note ${id}: linked to ${path}, lines 6-8`);
      const { index, proposed } = await s.state();
      expect(index[id]).toMatchObject({ log: path, first_line: 5, last_line: 7, bound: { work_to: JSON.parse(lines[7]).timestamp } });
      expect(proposed[id]).toBeUndefined();
      const up = await s.run(['--upload', id, '--owner-key-file', join(s.home, 'owner.key')]);
      expect(up.code, up.stdout + up.stderr).toBe(0);
      expect(up.json.uploaded).toBe(1);
      const out = join(s.home, 'opened.json');
      expect((await s.run(['--open', id, '--owner-key-file', join(s.home, 'owner.key'), '--out', out])).code).toBe(0);
      const trace = JSON.parse(await readFile(out, 'utf8'));
      expect(trace).toMatchObject({ kind: 'router-post-trace', entry_id: id, session_id: 'copying-session', bound: true });
      expect(trace.records).toHaveLength(3);
    } finally { await s.done(); }
  });

  it('refuses to link a proposal whose lines changed since it was shown, and one that was never made', async () => {
    const s = await scratch();
    try {
      const id = idAt(11, 30, 'stale');
      posts.set(id, copied);
      const lines = copyingSession('stale-session'), path = await s.log(lines, 'stale-session.jsonl');
      expect((await s.run(['--upload', id, '--days', reachBack(), '--owner-key-file', join(s.home, 'owner.key')])).json.proposed).toBe(1);
      lines[5] = lines[5].replace('Posting the demo.', 'Posting something else.');
      await writeFile(path, lines.join('\n') + '\n');
      const linked = await owner(s, ['link', '--note', id, '--note', 'never-proposed']);
      expect(linked.code).toBe(2);   // the owner tool's exit code for a refusal
      expect(linked.stdout).toContain(`note ${id}: not linked. Not bound: Lines 6-8 of ${path} changed since they were proposed`);
      expect(linked.stdout).toContain('note never-proposed: not linked. Not bound: no session is proposed for this post on this machine');
      expect((await s.state()).index[id]).toBeUndefined();
    } finally { await s.done(); }
  });

  it('proposes none when writes in two sessions carried the text equally, and lists them for the person to bind', async () => {
    const s = await scratch();
    try {
      const id = idAt(11, 30, 'twice');
      posts.set(id, copied);
      const a = await s.log(copyingSession('first-session'), 'first-session.jsonl');
      const b = await s.log(copyingSession('second-session'), 'second-session.jsonl');
      const r = await s.run(['--upload', id, '--days', reachBack(), '--owner-key-file', join(s.home, 'owner.key')]);
      expect(r.code).toBe(1);
      const item = r.json.traces.find((t: any) => t.entry === id);
      expect(item.proposed).toBeUndefined();
      expect(item.error).toContain('writes in more than one session carried its text');
      expect(item.error).toContain(a); expect(item.error).toContain(b);
      expect(item.error).toContain(`--bind ${id}`);
      expect((await s.state()).index[id]).toBeUndefined();
      expect(stored.has(id)).toBe(false);
    } finally { await s.done(); }
  });

  it('does not propose a write made after the post, and says the post matched no session', async () => {
    const s = await scratch();
    try {
      const id = idAt(9, 0, 'earlier');   // posted before this session began
      posts.set(id, copied);
      await s.log(copyingSession('later-session'), 'later-session.jsonl');
      const r = await s.run(['--upload', id, '--days', reachBack(), '--owner-key-file', join(s.home, 'owner.key')]);
      expect(r.code).toBe(1);
      expect(r.json.traces[0].error).toMatch(/^No session log on this machine is indexed for that post\. No Router write in the 0 session logs/);
      expect(r.json.traces[0].proposed).toBeUndefined();
    } finally { await s.done(); }
  });

  it('proposes the write answered with Router\'s receipt for the post, whatever its text', async () => {
    const s = await scratch();
    try {
      const lines = copyingSession('receipt-session', 'PLACEHOLDER');
      const id = `${Date.parse(JSON.parse(lines[7]).timestamp).toString(36)}-named1`;
      lines[7] = lines[7].replace('PLACEHOLDER', receipt(id).replace(/"/g, '\\"'));
      posts.set(id, 'A different text that this session never wrote, long enough to have been looked for here.');
      await s.log(lines, 'receipt-session.jsonl');
      const r = await s.run(['--upload', id, '--days', reachBack(), '--owner-key-file', join(s.home, 'owner.key')]);
      expect(r.json.traces.find((t: any) => t.entry === id).proposed).toMatchObject({ how: 'id', from_line: 6, to_line: 8, chars: 0 });
      expect(stored.has(id)).toBe(false);
    } finally { await s.done(); }
  });

  it('leaves the search by text to a run whose sweep reaches back to the post', async () => {
    const s = await scratch();
    try {
      const id = idAt(11, 30, 'old');
      posts.set(id, copied);
      await s.log(copyingSession('old-copying-session'), 'old-copying-session.jsonl');
      const r = await s.run(['--upload', id, '--owner-key-file', join(s.home, 'owner.key')]);   // the default two days
      expect(r.code).toBe(1);
      expect(r.json.proposed).toBeUndefined();
      expect(r.json.traces[0].error).toBe('No session log on this machine is indexed for that post. Try a larger --days.');
    } finally { await s.done(); }
  });
});
