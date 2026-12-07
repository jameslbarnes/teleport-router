import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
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
});
