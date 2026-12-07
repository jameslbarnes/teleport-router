import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateSecretKey } from './identity.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const port = 29000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const alice = { key: generateSecretKey(), handle: `arta${tag}` };
const bob = { key: generateSecretKey(), handle: `artb${tag}` };
const carol = { key: generateSecretKey(), handle: `artc${tag}` };
const groupA = `art-lab-${tag}`;
const openGroup = `art-open-${tag}`;

let child: ChildProcess;
const clients: Client[] = [];

async function api(path: string, opts: { method?: string; body?: unknown; key?: string } = {}) {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  return fetch(base + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.key ? { Authorization: `Bearer ${opts.key}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'note-artifacts-test', version: '1' });
  await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse?key=${key}`)));
  clients.push(client);
  return client;
}

const textOf = (result: any): string => (result.content as any[] || []).filter(b => b.type === 'text').map(b => b.text).join('\n');

/** Bytes that start like a PDF and, as in real PDFs, include bytes that are not UTF-8 text. */
function fakePdf(size: number, seed = 1): Buffer {
  const file = Buffer.alloc(size);
  for (let i = 0; i < size; i++) file[i] = (i * 31 + seed * 7) & 0xff;
  file.write('%PDF-1.7\n%âãÏÓ\n', 0, 'latin1');
  return file;
}
const sha256Of = (file: Buffer) => createHash('sha256').update(file).digest('hex');

/** POST a file as the raw request body, as scripts/router-attach.mjs does. */
function uploadFile(body: Uint8Array | ReadableStream, query: string, key?: string, type = 'application/pdf') {
  return fetch(`${base}/api/artifacts${query}`, {
    method: 'POST',
    headers: { 'Content-Type': type, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

const attachScript = resolve(process.cwd(), '..', 'plugins', 'teleport-router', 'scripts', 'router-attach.mjs');

/** Runs the plugin's router-attach.mjs against the test server, in `cwd`, with `home` as the person's home folder. */
function runAttach(args: string[], { key, home, cwd }: { key: string; home: string; cwd: string }) {
  const env: NodeJS.ProcessEnv = { ...process.env, ROUTER_KEY: key, HOME: home, USERPROFILE: home };
  for (const name of ['CLAUDE_PROJECT_DIR', 'ROUTER_SESSION', 'CLAUDE_PLUGIN_OPTION_ROUTER_KEY']) delete env[name];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    const run = spawn(process.execPath, [attachScript, ...args, '--router', base], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    run.stdout.on('data', d => { stdout += d; });
    run.stderr.on('data', d => { stderr += d; });
    run.on('error', fail);
    run.on('close', code => done({ code, stdout, stderr }));
  });
}

async function publishEntry(id: string, receipt: any, key: string) {
  if (receipt?.notification_required) {
    const notice = await api(`/api/entries/${id}/notice`, {
      body: {
        notice_id: receipt.notice_id,
        notice_sha256: receipt.notice_sha256,
        evidence_kind: 'agent_reported',
        conversation_ref: 'artifacts-test:notice',
      },
      key,
    });
    expect(notice.ok).toBe(true);
  }
  expect((await api(`/api/entries/${id}/publish`, { body: {}, key })).ok).toBe(true);
}

describe('private text artifacts end-to-end (MCP + REST + sources/checks)', () => {
  let aliceClient: Client;
  let bobClient: Client;
  let carolClient: Client;

  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        BASE_URL: base,
        STAGED_STORAGE: 'memory',
        STAGING_DELAY_MS: '3600000',
        TINYCLOUD_GROUPS: 'memory',
        TINYCLOUD_AUTHORS: '',
        MODERATOR_URL: '',
        TELEGRAM_BOT_TOKEN: '',
        MATRIX_HOMESERVER_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', d => { startupOutput = (startupOutput + d.toString()).slice(-2000); });
    child.stdout?.resume();

    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await api('/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Artifacts test server did not start: ${startupOutput}`);

    for (const user of [alice, bob, carol]) {
      expect((await api('/api/identity/register', { body: { secret_key: user.key, handle: user.handle } })).ok).toBe(true);
    }

    expect((await api('/api/channels', { body: { secret_key: alice.key, id: groupA, name: 'Art Lab', visibility: 'private', join_rule: 'invite', storage: 'router' } })).ok).toBe(true);
    const inv = await (await api(`/api/channels/${groupA}/invite`, { body: { secret_key: alice.key } })).json() as { token: string };
    expect((await api(`/api/channels/${groupA}/join`, { body: { secret_key: bob.key, invite_token: inv.token } })).ok).toBe(true);

    expect((await api('/api/channels', { body: { secret_key: alice.key, id: openGroup, name: 'Open Group', visibility: 'public', join_rule: 'open', storage: 'router' } })).ok).toBe(true);

    aliceClient = await connect(alice.key);
    bobClient = await connect(bob.key);
    carolClient = await connect(carol.key);
  }, 40000);

  afterAll(async () => {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    child?.kill();
  });

  it('uploads a 20-page markdown report privately, grants group access, reads in chunks, pins via sources/checks, and revokes on member removal', async () => {
    // Rejects open/public group
    const openAttempt = await aliceClient.callTool({
      name: 'router_put_artifact',
      arguments: { title: 'Public attempt', content: '# No', to: [`#${openGroup}`] },
    });
    expect(openAttempt.isError).toBe(true);
    expect(textOf(openAttempt)).toMatch(/open group/);

    // 1. Alice saves a ~25,000 char report privately (default audience: only Alice)
    const reportBody = `# 20-Page Research Report\n\n<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>\n\n`
      + Array.from({ length: 250 }, (_, i) => `Section ${i + 1}: verified finding row ${i + 1} with citation details and notes.`).join('\n\n');
    const saved = await aliceClient.callTool({
      name: 'router_put_artifact',
      arguments: { title: '20-page university policy study', content: reportBody, content_type: 'text/markdown' },
    });
    expect(saved.isError).toBeFalsy();
    const meta = saved.structuredContent as { url: string; sha256: string; bytes: number; to: string[] };
    expect(meta.url).toBe(`router://artifact/${alice.handle}/${meta.sha256}`);
    expect(meta.to).toEqual([`@${alice.handle}`]);

    // 2. Before Alice grants #groupA access: Bob (member of #groupA) and anonymous cannot read
    const bobBlocked = await bobClient.callTool({ name: 'router_get_artifact', arguments: { url: meta.url } });
    expect(bobBlocked.isError).toBe(true);
    expect((await api(`/api/artifacts/${alice.handle}/${meta.sha256}`)).status).toBe(401);
    expect((await api(`/api/artifacts/${alice.handle}/${meta.sha256}`, { key: bob.key })).status).toBe(404);

    // 3. Alice grants #groupA access without re-uploading the 20-page body
    const shared = await aliceClient.callTool({
      name: 'router_put_artifact',
      arguments: { sha256: meta.sha256, to: [`#${groupA}`] },
    });
    expect(shared.isError).toBeFalsy();
    expect((shared.structuredContent as any).to).toEqual([`#${groupA}`]);

    // 4. Alice posts an anchor note citing the artifact + sha256
    const anchorRes = await aliceClient.callTool({
      name: 'router_write_entry',
      arguments: {
        client: 'code',
        entry: 'Executive summary of our 20-page university policy study.',
        to: [`#${groupA}`],
        search_keywords: [],
        sensitivity_check: 'Synthetic test. I am completing this check before writing the note.',
        posting_intent: 'user-requested',
        sources: [{ url: meta.url, kind: 'artifact', title: '20-page university policy study', sha256: meta.sha256 }],
      },
    });
    expect(anchorRes.isError).toBeFalsy();
    const anchorReceipt = (anchorRes.structuredContent as any).receipt;
    await publishEntry(anchorReceipt.entry_id, anchorReceipt, alice.key);

    // 5. Bob reads the report in chunks via router_get_artifact
    const chunk1 = await bobClient.callTool({
      name: 'router_get_artifact',
      arguments: { url: meta.url, offset: 0, limit: 10000 },
    });
    expect(chunk1.isError).toBeFalsy();
    const c1 = chunk1.structuredContent as any;
    expect(c1.truncated).toBe(true);
    expect(c1.offset).toBe(0);
    expect(c1.next_offset).toBe(10000);
    expect(c1.sha256).toBe(meta.sha256);

    const chunk2 = await bobClient.callTool({
      name: 'router_get_artifact',
      arguments: { url: meta.url, offset: c1.next_offset, limit: 50000 },
    });
    expect(chunk2.isError).toBeFalsy();
    const c2 = chunk2.structuredContent as any;
    expect(c2.truncated).toBe(false);
    expect(c1.content + c2.content).toBe(reportBody);

    // 6. Bob posts a peer check pinned to artifact_sha256
    const checkRes = await bobClient.callTool({
      name: 'router_write_entry',
      arguments: {
        client: 'code',
        entry: 'Audited sections 1-25 of the 20-page report.',
        to: [`#${groupA}`],
        search_keywords: [],
        sensitivity_check: 'Synthetic test. I am completing this check before writing the note.',
        posting_intent: 'user-requested',
        check: { target: anchorReceipt.entry_id, verdict: 'confirmed', method: 'sample-audit', scope: 'checked 25/250 sections', artifact_sha256: meta.sha256 },
      },
    });
    expect(checkRes.isError).toBeFalsy();
    await publishEntry((checkRes.structuredContent as any).receipt.entry_id, (checkRes.structuredContent as any).receipt, bob.key);

    // 7. REST reader returns XSS-sanitized contentHtml; download returns raw UTF-8 attachment
    const readerRes = await api(`/api/artifacts/${alice.handle}/${meta.sha256}`, { key: bob.key });
    expect(readerRes.status).toBe(200);
    const readerJson = await readerRes.json() as any;
    expect(readerJson.contentHtml).toContain('<h1>20-Page Research Report</h1>');
    expect(readerJson.contentHtml).not.toContain('<script');
    expect(readerJson.contentHtml).not.toContain('<img');
    expect(readerJson.contentHtml).toContain('&lt;img');

    const dlRes = await api(`/api/artifacts/${alice.handle}/${meta.sha256}?download=1`, { key: bob.key });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain('attachment; filename="20-page-university-policy-study.md"');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await dlRes.text()).toBe(reportBody);

    // 8. Outsider Carol cannot read via MCP or REST
    expect((await carolClient.callTool({ name: 'router_get_artifact', arguments: { url: meta.url } })).isError).toBe(true);
    expect((await api(`/api/artifacts/${alice.handle}/${meta.sha256}`, { key: carol.key })).status).toBe(404);

    // 9. Removing Bob from #groupA immediately revokes artifact access
    expect((await api(`/api/channels/${groupA}/remove-member`, { body: { handle: bob.handle }, key: alice.key })).ok).toBe(true);
    expect((await bobClient.callTool({ name: 'router_get_artifact', arguments: { url: meta.url } })).isError).toBe(true);
    expect((await api(`/api/artifacts/${alice.handle}/${meta.sha256}`, { key: bob.key })).status).toBe(404);
  });

  it('supports REST CSV upload, access update, download, and deletion', async () => {
    const csv = 'university,policy_url,status\nExample U,https://example.edu/ai,published\n';
    const created = await api('/api/artifacts', {
      body: { title: 'University Table', content: csv, content_type: 'text/csv', to: [`@${carol.handle}`] },
      key: alice.key,
    });
    expect(created.status).toBe(201);
    const body = await created.json() as any;
    const sha = body.artifact.sha256 as string;

    // Carol can read CSV via REST (no contentHtml for CSV)
    const getCsv = await api(`/api/artifacts/${alice.handle}/${sha}`, { key: carol.key });
    expect(getCsv.status).toBe(200);
    const csvJson = await getCsv.json() as any;
    expect(csvJson.content).toBe(csv);
    expect(csvJson.contentHtml).toBeUndefined();

    // Non-owner cannot change access or delete
    expect((await api(`/api/artifacts/${alice.handle}/${sha}/access`, { body: { to: [`@${bob.handle}`] }, key: carol.key })).status).toBe(403);
    expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { method: 'DELETE', key: carol.key })).status).toBe(403);

    // Owner updates access to revoke Carol and deletes artifact
    expect((await api(`/api/artifacts/${alice.handle}/${sha}/access`, { body: { to: [] }, key: alice.key })).status).toBe(200);
    expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { key: carol.key })).status).toBe(404);
    expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { method: 'DELETE', key: alice.key })).status).toBe(200);
    expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { key: alice.key })).status).toBe(404);
  });

  describe('PDFs', () => {
    // The first test removes Bob from groupA, so the PDFs go to a group of their own.
    const groupB = `art-pdf-${tag}`;
    beforeAll(async () => {
      expect((await api('/api/channels', { body: { secret_key: alice.key, id: groupB, name: 'Art PDFs', visibility: 'private', join_rule: 'invite', storage: 'router' } })).ok).toBe(true);
      const inv = await (await api(`/api/channels/${groupB}/invite`, { body: { secret_key: alice.key } })).json() as { token: string };
      expect((await api(`/api/channels/${groupB}/join`, { body: { secret_key: bob.key, invite_token: inv.token } })).ok).toBe(true);
    });

    it('refuses an upload without a key, a file that is not a PDF, and one over 10 MB, before storing anything', async () => {
      const file = fakePdf(50_000, 2);
      expect((await uploadFile(file, '?title=Report')).status).toBe(401);
      expect((await uploadFile(file, '?title=Report', 'not-a-router-key')).status).toBe(401);

      const html = await uploadFile(Buffer.from('<html><script>alert(1)</script></html>'), '?title=Fake', alice.key);
      expect(html.status).toBe(400);
      expect(((await html.json()) as any).error).toMatch(/not a PDF/);
      const empty = await uploadFile(new Uint8Array(0), '?title=Empty', alice.key);
      expect(empty.status).toBe(400);
      const untitled = await uploadFile(file, '', alice.key);
      expect(untitled.status).toBe(400);
      expect(((await untitled.json()) as any).error).toMatch(/title/);
      const open = await uploadFile(file, `?title=Report&to=%23${openGroup}`, alice.key);
      expect(open.status).toBe(400);
      expect(((await open.json()) as any).error).toMatch(/open group/);
      const elsewhere = await uploadFile(file, '?title=Report&to=someone%40example.com', alice.key);
      expect(elsewhere.status).toBe(400);

      // Over the limit, whether the size is declared up front or only found while reading.
      const big = fakePdf(10 * 1024 * 1024 + 1);
      const declared = await uploadFile(big, '?title=Big', alice.key);
      expect(declared.status).toBe(413);
      expect(((await declared.json()) as any).error).toMatch(/10 MB/);
      const streamed = await uploadFile(new ReadableStream({ start(c) { c.enqueue(big); c.close(); } }), '?title=Big', alice.key);
      expect(streamed.status).toBe(413);

      // None of them was stored.
      for (const bytes of [file, big]) {
        expect((await api(`/api/artifacts/${alice.handle}/${sha256Of(bytes)}`, { key: alice.key })).status).toBe(404);
      }
    }, 60000);

    it('stores a 4.6 MB PDF and gives it back byte for byte, only as a download, only to its readers', async () => {
      const pdf = fakePdf(4_600_000);
      const sha = sha256Of(pdf);
      const created = await uploadFile(pdf, `?title=${encodeURIComponent('Q3 board report (final)')}&to=%23${groupB}`, alice.key);
      expect(created.status).toBe(201);
      const body = await created.json() as any;
      expect(body.url).toBe(`router://artifact/${alice.handle}/${sha}`);
      expect(body.created).toBe(true);
      expect(body.artifact).toMatchObject({
        sha256: sha, handle: alice.handle, bytes: pdf.length, contentType: 'application/pdf', title: 'Q3 board report (final)', to: [`#${groupB}`],
      });
      expect(body.artifact.content).toBeUndefined();

      // Bob, a member of the group, gets the exact file as an attachment, with or without ?download=1.
      for (const query of ['', '?download=1']) {
        const res = await api(`/api/artifacts/${alice.handle}/${sha}${query}`, { key: bob.key });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('content-disposition')).toBe('attachment; filename="q3-board-report-final.pdf"');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('content-security-policy')).toMatch(/^sandbox(;|$)/);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const got = Buffer.from(await res.arrayBuffer());
        expect(got.length).toBe(pdf.length);
        expect(sha256Of(got)).toBe(sha);
        expect(got.equals(pdf)).toBe(true);
      }

      // Carol is not in the group, and nobody signed out gets it.
      expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { key: carol.key })).status).toBe(404);
      expect((await api(`/api/artifacts/${alice.handle}/${sha}?download=1`, { key: carol.key })).status).toBe(404);
      expect((await api(`/api/artifacts/${alice.handle}/${sha}`)).status).toBe(401);

      // Through MCP: what it is and how to download it, never the file or its base64.
      const viaMcp = await bobClient.callTool({ name: 'router_get_artifact', arguments: { url: body.url } });
      expect(viaMcp.isError).toBeFalsy();
      expect(viaMcp.structuredContent).toMatchObject({
        url: body.url, sha256: sha, bytes: pdf.length, content_type: 'application/pdf', title: 'Q3 board report (final)',
        download_url: `${base}/api/artifacts/${alice.handle}/${sha}?download=1`,
      });
      expect((viaMcp.structuredContent as any).content).toBeUndefined();
      const text = textOf(viaMcp);
      expect(text).toContain('4.4 MB');
      expect(text).toContain(`router-attach.mjs --download ${body.url}`);
      expect(text).not.toContain(pdf.subarray(0, 3000).toString('base64'));
      expect(JSON.stringify(viaMcp).length).toBeLessThan(4000);
      expect((await carolClient.callTool({ name: 'router_get_artifact', arguments: { url: body.url } })).isError).toBe(true);

      // router_put_artifact does not take a PDF and says how to attach one; it can still change who may read it.
      const viaPut = await aliceClient.callTool({
        name: 'router_put_artifact',
        arguments: { title: 'Q3', content: pdf.subarray(0, 300).toString('base64'), content_type: 'application/pdf' },
      });
      expect(viaPut.isError).toBe(true);
      expect(textOf(viaPut)).toContain('scripts/router-attach.mjs');
      const narrowed = await aliceClient.callTool({ name: 'router_put_artifact', arguments: { sha256: sha, to: [] } });
      expect(narrowed.isError).toBeFalsy();
      expect((narrowed.structuredContent as any).to).toEqual([`@${alice.handle}`]);
      expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { key: bob.key })).status).toBe(404);
      const own = await api(`/api/artifacts/${alice.handle}/${sha}?download=1`, { key: alice.key });
      expect(Buffer.from(await own.arrayBuffer()).equals(pdf)).toBe(true);

      // Sending the same file again updates its title and readers instead of making a second copy.
      const again = await uploadFile(pdf, `?title=Q3%20again&to=%23${groupB}`, alice.key);
      expect(again.status).toBe(200);
      expect(((await again.json()) as any).created).toBe(false);
      const forBob = await api(`/api/artifacts/${alice.handle}/${sha}`, { key: bob.key });
      expect(forBob.headers.get('content-disposition')).toBe('attachment; filename="q3-again.pdf"');
      expect(Buffer.from(await forBob.arrayBuffer()).equals(pdf)).toBe(true);

      // A text artifact still comes back as JSON with its text, as before.
      const note = await api('/api/artifacts', { body: { title: 'Plain', content: 'still text', content_type: 'text/plain' }, key: alice.key });
      const noteSha = ((await note.json()) as any).artifact.sha256 as string;
      const noteRead = await api(`/api/artifacts/${alice.handle}/${noteSha}`, { key: alice.key });
      expect(noteRead.headers.get('content-type')).toMatch(/^application\/json/);
      expect(((await noteRead.json()) as any).content).toBe('still text');

      expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { method: 'DELETE', key: alice.key })).status).toBe(200);
      expect((await api(`/api/artifacts/${alice.handle}/${sha}`, { key: alice.key })).status).toBe(404);
    }, 60000);

    it('router-attach.mjs uploads a PDF and downloads it for a reader, and keeps to the privacy settings', async () => {
      const home = await mkdtemp(join(tmpdir(), 'router-attach-'));
      const elsewhere = await mkdtemp(join(tmpdir(), 'router-attach-reader-'));
      try {
        const pdf = fakePdf(250_000, 5);
        const sha = sha256Of(pdf);
        await writeFile(join(home, 'report.pdf'), pdf);
        await writeFile(join(home, 'notes.txt'), 'not a pdf');

        const up = await runAttach(['report.pdf', '--title', 'Script report', '--to', `#${groupB}`], { key: alice.key, home, cwd: home });
        expect(up.code, up.stderr).toBe(0);
        expect(up.stdout).toContain(`Reference: router://artifact/${alice.handle}/${sha}`);
        expect(up.stdout).toContain(`SHA-256: ${sha}`);
        expect(up.stdout).toContain(`Readers: #${groupB}`);
        expect(up.stdout).toContain(JSON.stringify({ url: `router://artifact/${alice.handle}/${sha}`, kind: 'artifact', title: 'Script report (PDF, 244 KB)', sha256: sha }));

        // Bob downloads it into his own folder; the file is checked against its SHA-256 and never overwritten.
        const ref = `router://artifact/${alice.handle}/${sha}`;
        const down = await runAttach(['--download', ref], { key: bob.key, home, cwd: elsewhere });
        expect(down.code, down.stderr).toBe(0);
        expect(down.stdout).toContain('Saved script-report.pdf');
        expect((await readFile(join(elsewhere, 'script-report.pdf'))).equals(pdf)).toBe(true);
        const twice = await runAttach(['--download', ref], { key: bob.key, home, cwd: elsewhere });
        expect(twice.code).toBe(1);
        expect(twice.stderr).toContain('already exists');
        const carolTry = await runAttach(['--download', ref, '--out', 'carol.pdf'], { key: carol.key, home, cwd: elsewhere });
        expect(carolTry.code).toBe(1);
        expect(carolTry.stderr).toContain('(404)');

        // Refused before anything is sent: not a PDF, no title, a never-send word, a read-only or off folder.
        const notPdf = await runAttach(['notes.txt', '--title', 'Notes'], { key: alice.key, home, cwd: home });
        expect(notPdf.code).toBe(1);
        expect(notPdf.stderr).toContain('not a PDF');
        const untitled = await runAttach(['report.pdf'], { key: alice.key, home, cwd: home });
        expect(untitled.code).toBe(1);
        expect(untitled.stderr).toContain('--title');

        const other = fakePdf(1000, 9);
        await writeFile(join(home, 'other.pdf'), other);
        await mkdir(join(home, '.router'), { recursive: true });
        const settings = (value: unknown) => writeFile(join(home, '.router', 'privacy.json'), JSON.stringify(value));
        await settings({ never_send: ['Falcon'] });
        const word = await runAttach(['other.pdf', '--title', 'Project falcon numbers'], { key: alice.key, home, cwd: home });
        expect(word.code).toBe(1);
        expect(word.stderr).toContain('never_send');
        await settings({ default: 'read' });
        const readOnly = await runAttach(['other.pdf', '--title', 'Numbers'], { key: alice.key, home, cwd: home });
        expect(readOnly.code).toBe(1);
        expect(readOnly.stderr).toContain('read-only');
        await settings({ default: 'on', folders: { [elsewhere]: 'off' } });
        const off = await runAttach(['--download', ref, '--out', 'again.pdf'], { key: bob.key, home, cwd: elsewhere });
        expect(off.code).toBe(1);
        expect(off.stderr).toContain('Router is off here');
        expect((await api(`/api/artifacts/${alice.handle}/${sha256Of(other)}`, { key: alice.key })).status).toBe(404);
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(elsewhere, { recursive: true, force: true });
      }
    }, 60000);
  });
});
