import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateSecretKey } from './identity.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const port = 33000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const alice = { key: generateSecretKey(), handle: `bnda${tag}` };
const bob = { key: generateSecretKey(), handle: `bndb${tag}` };
const carol = { key: generateSecretKey(), handle: `bndc${tag}` };
const groupA = `bnd-lab-${tag}`;
const openGroup = `bnd-open-${tag}`;

let child: ChildProcess;
const clients: Client[] = [];

async function api(
  path: string,
  opts: { method?: string; body?: unknown; key?: string; headers?: Record<string, string>; redirect?: RequestRedirect } = {},
) {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  return fetch(base + path, {
    method,
    redirect: opts.redirect ?? 'manual',
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.key ? { Authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.headers || {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'bundle-artifacts-test', version: '1' });
  await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse?key=${key}`)));
  clients.push(client);
  return client;
}

/** Sends a raw HTTP GET preserving unnormalized `..` segments in the request target (unlike fetch/URL). */
function rawGet(rawPath: string, key?: string): Promise<{ status: number; body: string }> {
  return new Promise((done, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      },
      res => {
        let body = '';
        res.on('data', d => { body += d.toString(); });
        res.on('end', () => done({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Deterministic fake MP4 bytes with valid ftyp box header and distinct byte pattern for Range verification. */
function fakeMp4(size: number, seed = 1): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 37 + seed * 13) & 0xff;
  // ISO BMFF ftyp box header
  buf.writeUInt32BE(20, 0);
  buf.write('ftypisom', 4, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  buf.write('mp41', 16, 'latin1');
  return buf;
}

const sha256Of = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

const putBundleScript = resolve(process.cwd(), '..', 'scripts', 'router-put-bundle.mjs');

function runPutBundle(args: string[], { key, home, cwd }: { key: string; home: string; cwd: string }) {
  const env: NodeJS.ProcessEnv = { ...process.env, ROUTER_KEY: key, HOME: home, USERPROFILE: home };
  for (const name of ['CLAUDE_PROJECT_DIR', 'ROUTER_SESSION', 'CLAUDE_PLUGIN_OPTION_ROUTER_KEY']) delete env[name];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    const run = spawn(process.execPath, [putBundleScript, ...args, '--router', base], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    run.stdout.on('data', d => { stdout += d; });
    run.stderr.on('data', d => { stderr += d; });
    run.on('error', fail);
    run.on('close', code => done({ code, stdout, stderr }));
  });
}

describe('multi-file artifact bundles end-to-end (REST + Range + CSP + ACL + MCP + CLI)', () => {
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
    if (!ready) throw new Error(`Bundles test server did not start: ${startupOutput}`);

    for (const user of [alice, bob, carol]) {
      expect((await api('/api/identity/register', { body: { secret_key: user.key, handle: user.handle } })).ok).toBe(true);
    }

    expect((await api('/api/channels', {
      body: { secret_key: alice.key, id: groupA, name: 'Bundle Lab', visibility: 'private', join_rule: 'invite', storage: 'router' },
    })).ok).toBe(true);
    const inv = await (await api(`/api/channels/${groupA}/invite`, { body: { secret_key: alice.key } })).json() as { token: string };
    expect((await api(`/api/channels/${groupA}/join`, { body: { secret_key: bob.key, invite_token: inv.token } })).ok).toBe(true);

    expect((await api('/api/channels', {
      body: { secret_key: alice.key, id: openGroup, name: 'Open Bundle Group', visibility: 'public', join_rule: 'open', storage: 'router' },
    })).ok).toBe(true);

    aliceClient = await connect(alice.key);
    bobClient = await connect(bob.key);
    carolClient = await connect(carol.key);
  }, 40000);

  afterAll(async () => {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    child?.kill();
  });

  it('uploads an HTML + MP4 bundle, serves HTML with sandbox CSP, serves MP4 with 206 Range support, rejects traversal, and enforces ACL', async () => {
    const html = '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Speech Legibility</h1><video src="media/clip.mp4"></video><script src="app.js"></script></body></html>';
    const css = 'body { font-family: sans-serif; }';
    const js = 'console.log("dashboard loaded");';
    const mp4 = fakeMp4(8192, 3);
    const mp4Sha = sha256Of(mp4);

    // 1. Rejects open/public group and path traversal on upload
    const openTry = await api('/api/bundles', {
      body: {
        title: 'Open attempt',
        to: [`#${openGroup}`],
        files: [{ path: 'index.html', content_type: 'text/html', content: html }],
      },
      key: alice.key,
    });
    expect(openTry.status).toBe(400);

    const traversalUpload = await api('/api/bundles', {
      body: {
        title: 'Traversal attempt',
        files: [{ path: '../escape.html', content_type: 'text/html', content: html }],
      },
      key: alice.key,
    });
    expect(traversalUpload.status).toBe(400);

    // 2. Upload multi-file HTML + CSS + JS + MP4 bundle privately (default: only Alice)
    const created = await api('/api/bundles', {
      body: {
        title: 'Real-Time Speech Legibility Dashboard',
        entry: 'index.html',
        files: [
          { path: 'index.html', content_type: 'text/html', content: html },
          { path: 'style.css', content_type: 'text/css', content: css },
          { path: 'app.js', content_type: 'application/javascript', content: js },
          { path: 'media/clip.mp4', content_type: 'video/mp4', content_base64: mp4.toString('base64') },
        ],
      },
      key: alice.key,
    });
    expect(created.status).toBe(201);
    const payload = await created.json() as any;
    const rootSha = payload.bundle.root_sha256 as string;
    expect(rootSha).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.url).toBe(`router://bundle/${alice.handle}/${rootSha}/`);
    expect(payload.view_url).toBe(`${base}/api/bundles/${alice.handle}/${rootSha}/`);
    expect(payload.bundle.to).toEqual([`@${alice.handle}`]);
    expect(payload.bundle.files).toHaveLength(4);

    // 3. Before sharing: Alice gets 200, Bob & Carol get 404, anonymous gets 401, ?key= query auth rejected (401)
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`)).status).toBe(401);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/?key=${alice.key}`)).status).toBe(401);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: bob.key })).status).toBe(404);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key })).status).toBe(404);

    // 4. Serving index.html: 200 text/html + strict sandbox CSP (no allow-same-origin!) + nosniff
    const htmlRes = await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: alice.key });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = htmlRes.headers.get('content-security-policy') || '';
    expect(csp).toContain('sandbox');
    expect(csp).toContain('allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await htmlRes.text()).toBe(html);

    // Also works via /bundles/:handle/:sha256/ alias and redirects bare root without trailing slash
    const bareRes = await api(`/api/bundles/${alice.handle}/${rootSha}`, { key: alice.key });
    expect(bareRes.status).toBe(302);
    expect(bareRes.headers.get('location')).toBe(`/api/bundles/${alice.handle}/${rootSha}/`);
    const aliasRes = await api(`/bundles/${alice.handle}/${rootSha}/index.html`, { key: alice.key });
    expect(aliasRes.status).toBe(200);
    expect(await aliasRes.text()).toBe(html);

    // Manifest endpoint returns canonical manifest.json
    const manifestRes = await api(`/api/bundles/${alice.handle}/${rootSha}/manifest.json`, { key: alice.key });
    expect(manifestRes.status).toBe(200);
    const manifestJson = await manifestRes.json() as any;
    expect(manifestJson.root_sha256).toBe(rootSha);
    expect(manifestJson.entry).toBe('index.html');
    expect(manifestJson.files.find((f: any) => f.path === 'media/clip.mp4')).toMatchObject({
      path: 'media/clip.mp4',
      sha256: mp4Sha,
      size: mp4.length,
      content_type: 'video/mp4',
    });

    // 5. Serving media/clip.mp4 with full 200 + Accept-Ranges + 206 Partial Content + 416 + HEAD
    const fullMp4Res = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, { key: alice.key });
    expect(fullMp4Res.status).toBe(200);
    expect(fullMp4Res.headers.get('content-type')).toBe('video/mp4');
    expect(fullMp4Res.headers.get('accept-ranges')).toBe('bytes');
    expect(fullMp4Res.headers.get('content-length')).toBe(String(mp4.length));
    expect(Buffer.from(await fullMp4Res.arrayBuffer()).equals(mp4)).toBe(true);

    const rangeRes = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      key: alice.key,
      headers: { Range: 'bytes=0-1023' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-type')).toBe('video/mp4');
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-1023/${mp4.length}`);
    expect(rangeRes.headers.get('content-length')).toBe('1024');
    const slice1 = Buffer.from(await rangeRes.arrayBuffer());
    expect(slice1.equals(mp4.subarray(0, 1024))).toBe(true);

    const openRangeRes = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      key: alice.key,
      headers: { Range: 'bytes=7000-' },
    });
    expect(openRangeRes.status).toBe(206);
    expect(openRangeRes.headers.get('content-range')).toBe(`bytes 7000-${mp4.length - 1}/${mp4.length}`);
    expect(Buffer.from(await openRangeRes.arrayBuffer()).equals(mp4.subarray(7000))).toBe(true);

    const suffixRangeRes = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      key: alice.key,
      headers: { Range: 'bytes=-256' },
    });
    expect(suffixRangeRes.status).toBe(206);
    expect(suffixRangeRes.headers.get('content-range')).toBe(`bytes ${mp4.length - 256}-${mp4.length - 1}/${mp4.length}`);
    expect(Buffer.from(await suffixRangeRes.arrayBuffer()).equals(mp4.subarray(mp4.length - 256))).toBe(true);

    const badRangeRes = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      key: alice.key,
      headers: { Range: 'bytes=99999-100000' },
    });
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get('content-range')).toBe(`bytes */${mp4.length}`);

    const headRes = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      method: 'HEAD',
      key: alice.key,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-length')).toBe(String(mp4.length));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // 6. Rejecting path traversal (raw `..`, percent-encoded `%2e%2e`, backslash)
    expect((await rawGet(`/api/bundles/${alice.handle}/${rootSha}/../secret`, alice.key)).status).toBe(400);
    expect((await rawGet(`/api/bundles/${alice.handle}/${rootSha}/media/../../etc/passwd`, alice.key)).status).toBe(400);
    expect((await rawGet(`/api/bundles/${alice.handle}/${rootSha}/%2e%2e/secret`, alice.key)).status).toBe(400);
    expect((await rawGet(`/bundles/${alice.handle}/${rootSha}/media/..%2findex.html`, alice.key)).status).toBe(400);

    // 7. PATCH /api/bundles/:sha256 grants #groupA access: Bob gets 200, Carol still gets 404
    const patchRes = await api(`/api/bundles/${rootSha}`, {
      method: 'PATCH',
      body: { to: [`#${groupA}`] },
      key: alice.key,
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as any).to).toEqual([`#${groupA}`]);

    const bobHtml = await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: bob.key });
    expect(bobHtml.status).toBe(200);
    expect(await bobHtml.text()).toBe(html);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key })).status).toBe(404);

    // Non-owner cannot PATCH or DELETE Alice's bundle
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}`, { method: 'PATCH', body: { to: [`@${carol.handle}`] }, key: bob.key })).status).toBe(403);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}`, { method: 'DELETE', key: bob.key })).status).toBe(403);

    // 8. Browser view-token cookie works for Bob (including Range) and is revoked live when Bob leaves group
    const vtRes = await api(`/api/bundles/${alice.handle}/${rootSha}/view-token`, { method: 'POST', key: bob.key });
    expect(vtRes.status).toBe(200);
    const vtJson = await vtRes.json() as { token: string };
    const setCookie = vtRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain(`Path=/api/bundles/${alice.handle}/${rootSha}/`);

    // Under HTTPS reverse proxy (e.g. Phala), mint SameSite=None; Secure so sandboxed opaque-origin HTML can load <video> subresources
    const vtHttpsRes = await api(`/api/bundles/${alice.handle}/${rootSha}/view-token`, {
      method: 'POST',
      key: bob.key,
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    expect(vtHttpsRes.status).toBe(200);
    const setCookieHttps = vtHttpsRes.headers.get('set-cookie') || '';
    expect(setCookieHttps).toContain('HttpOnly');
    expect(setCookieHttps).toContain('SameSite=None; Secure');
    expect(setCookieHttps).toContain(`Path=/api/bundles/${alice.handle}/${rootSha}/`);

    const bobViaCookie = await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      headers: { Cookie: `router_bundle_view=${vtJson.token}`, Range: 'bytes=0-63' },
    });
    expect(bobViaCookie.status).toBe(206);
    expect(Buffer.from(await bobViaCookie.arrayBuffer()).equals(mp4.subarray(0, 64))).toBe(true);

    // Remove Bob from #groupA -> Bob immediately loses access (both Bearer and view-token!)
    expect((await api(`/api/channels/${groupA}/remove-member`, { body: { handle: bob.handle }, key: alice.key })).ok).toBe(true);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: bob.key })).status).toBe(404);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/media/clip.mp4`, {
      headers: { Cookie: `router_bundle_view=${vtJson.token}` },
    })).status).toBe(404);

    // 9. PATCH grants Carol directly, then revokes Carol, then DELETE removes bundle
    expect((await api(`/api/bundles/${rootSha}`, { method: 'PATCH', body: { to: [`@${carol.handle}`] }, key: alice.key })).status).toBe(200);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key })).status).toBe(200);

    expect((await api(`/api/bundles/${rootSha}`, { method: 'PATCH', body: { to: [] }, key: alice.key })).status).toBe(200);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key })).status).toBe(404);

    // Cite router://bundle/... in router_write_entry sources[] and inspect via MCP
    const noteRes = await aliceClient.callTool({
      name: 'router_write_entry',
      arguments: {
        client: 'code',
        entry: 'Attached the real-time speech legibility dashboard bundle.',
        to: [`#${groupA}`],
        search_keywords: [],
        sensitivity_check: 'Synthetic test. I am completing this check before writing the note.',
        posting_intent: 'user-requested',
        sources: [{ url: payload.url, kind: 'artifact', title: 'Speech Legibility Dashboard', sha256: rootSha }],
      },
    });
    expect(noteRes.isError).toBeFalsy();

    const mcpGet = await aliceClient.callTool({
      name: 'router_get_bundle',
      arguments: { url: payload.url },
    });
    expect(mcpGet.isError).toBeFalsy();
    expect((mcpGet.structuredContent as any).root_sha256).toBe(rootSha);

    const mcpReadJs = await aliceClient.callTool({
      name: 'router_get_bundle',
      arguments: { url: payload.url, path: 'app.js' },
    });
    expect(mcpReadJs.isError).toBeFalsy();
    expect((mcpReadJs.structuredContent as any).content).toBe(js);

    // Delete via DELETE /api/bundles/:sha256
    expect((await api(`/api/bundles/${rootSha}`, { method: 'DELETE', key: alice.key })).status).toBe(200);
    expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: alice.key })).status).toBe(404);
  }, 60000);

  it('scripts/router-put-bundle.mjs uploads a directory (HTML + MP4) via /api/bundles/blobs and serves it cleanly', async () => {
    const home = await mkdtemp(join(tmpdir(), 'router-put-bundle-home-'));
    const dir = await mkdtemp(join(tmpdir(), 'router-put-bundle-dir-'));
    try {
      const html = '<!doctype html><h1>CLI Uploaded Dashboard</h1><video src="media/demo.mp4"></video>';
      const mp4 = fakeMp4(4096, 9);
      await mkdir(join(dir, 'media'), { recursive: true });
      await writeFile(join(dir, 'index.html'), html, 'utf8');
      await writeFile(join(dir, 'media', 'demo.mp4'), mp4);
      await writeFile(join(dir, '.DS_Store'), 'ignored dotfile');

      const res = await runPutBundle(
        [dir, '--title', 'CLI Speech Dashboard', '--to', `@${carol.handle}`],
        { key: alice.key, home, cwd: home },
      );
      expect(res.code, res.stderr).toBe(0);
      const refMatch = /Reference:\s*(router:\/\/bundle\/[^\s]+)/.exec(res.stdout);
      const shaMatch = /Root SHA-256:\s*([a-f0-9]{64})/.exec(res.stdout);
      expect(refMatch).toBeTruthy();
      expect(shaMatch).toBeTruthy();
      const rootSha = shaMatch![1];
      expect(res.stdout).toContain(`View URL: ${base}/api/bundles/${alice.handle}/${rootSha}/`);

      // Carol can view HTML and Range-stream the MP4
      const carolHtml = await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key });
      expect(carolHtml.status).toBe(200);
      expect(await carolHtml.text()).toBe(html);

      const carolMp4 = await api(`/api/bundles/${alice.handle}/${rootSha}/media/demo.mp4`, {
        key: carol.key,
        headers: { Range: 'bytes=0-1023' },
      });
      expect(carolMp4.status).toBe(206);
      expect(carolMp4.headers.get('content-range')).toBe(`bytes 0-1023/${mp4.length}`);
      expect(Buffer.from(await carolMp4.arrayBuffer()).equals(mp4.subarray(0, 1024))).toBe(true);

      // Dotfile was skipped and is not present in bundle
      expect((await api(`/api/bundles/${alice.handle}/${rootSha}/.DS_Store`, { key: alice.key })).status).toBe(400);

      // Clean up via MCP router_put_bundle delete
      const mcpDel = await aliceClient.callTool({
        name: 'router_put_bundle',
        arguments: { sha256: rootSha, delete: true },
      });
      expect(mcpDel.isError).toBeFalsy();
      expect((await api(`/api/bundles/${alice.handle}/${rootSha}/`, { key: carol.key })).status).toBe(404);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});
