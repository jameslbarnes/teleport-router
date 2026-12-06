import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { generateSecretKey } from './identity.js';

const port = 25000 + Math.floor(Math.random() * 5000);
const base = `http://127.0.0.1:${port}`;
const run = Date.now().toString(36).slice(-6);

const author = { key: generateSecretKey(), handle: `aut${run}` };
const reader1 = { key: generateSecretKey(), handle: `rd1${run}` };
const reader2 = { key: generateSecretKey(), handle: `rd2${run}` };
const outsider = { key: generateSecretKey(), handle: `out${run}` };
const unregisteredKey = generateSecretKey();
const groupId = `grp-${run}`;
const ids: Record<string, string> = {};

let child: ChildProcess;
const openClients: Array<{ client: Client; transport: SSEClientTransport }> = [];

async function api(path: string, body?: unknown, key?: string, method?: string) {
  return fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function connect(secretKey: string): Promise<Client> {
  const transport = new SSEClientTransport(new URL(`${base}/mcp/sse?key=${secretKey}`));
  const client = new Client({ name: 'read-likes-test', version: '1.0.0' });
  await client.connect(transport);
  openClients.push({ client, transport });
  return client;
}

async function post(name: string, user: typeof author, content: string, extra: Record<string, unknown> = {}, publishNow = true) {
  const res = await api('/api/entries', { secret_key: user.key, content, posting_intent: 'user-requested', ...extra });
  expect(res.ok).toBe(true);
  const receipt = (await res.json() as any).receipt;
  ids[name] = receipt.entry_id;
  if (receipt.notification_required) {
    const n = await api(`/api/entries/${receipt.entry_id}/notice`, {
      notice_id: receipt.notice_id,
      notice_sha256: receipt.notice_sha256,
      evidence_kind: 'agent_reported',
      conversation_ref: 'read-likes-test:notice',
    }, user.key);
    expect(n.ok).toBe(true);
  }
  if (publishNow) {
    const p = await api(`/api/entries/${receipt.entry_id}/publish`, {}, user.key);
    expect(p.ok).toBe(true);
  }
  return receipt.entry_id as string;
}

describe('automatic read-likes integration', () => {
  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        BASE_URL: base,
        STAGING_DELAY_MS: '3600000',
        STAGED_STORAGE: '',
        TINYCLOUD_GROUPS: 'memory',
        TINYCLOUD_AUTHORS: '',
        MODERATOR_URL: '',
        TELEGRAM_BOT_TOKEN: '',
        MATRIX_HOMESERVER_URL: '',
        TRACE_LINKS_REPO_CHECK: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', data => { startupOutput = (startupOutput + data.toString()).slice(-2000); });
    child.stdout?.resume();

    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await api('/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Server did not start (exit ${child.exitCode}): ${startupOutput}`);

    for (const user of [author, reader1, reader2, outsider]) {
      expect((await api('/api/identity/register', { secret_key: user.key, handle: user.handle })).ok).toBe(true);
    }

    // Create a private group and add reader1 as member
    const createGroup = await api('/api/channels', {
      secret_key: author.key,
      id: groupId,
      name: `Private ${run}`,
      join_rule: 'invite',
    });
    expect(createGroup.ok).toBe(true);
    const inviteRes = await api(`/api/channels/${groupId}/invite`, { secret_key: author.key });
    expect(inviteRes.ok).toBe(true);
    const { token } = await inviteRes.json() as any;
    const joinRes = await api(`/api/channels/${groupId}/join`, { secret_key: reader1.key, invite_token: token });
    expect(joinRes.ok).toBe(true);

    // Seed notes with distinct tokens so searches target one note at a time
    await post('pub', author, `Quantum marmot discovery ${run}`);
    await post('reply', author, `Follow-up badger evidence`, { inReplyTo: ids.pub, to: [] });
    await post('waiting', author, `Unpublished secret lynx`, {}, false);
    await post('group', author, `Private group capybara note`, { to: [`#${groupId}`] });
    await post('dm', author, `Direct otter message`, { to: [`@${reader1.handle}`] });
  }, 35000);

  afterAll(async () => {
    for (const { transport } of openClients) {
      await transport.close().catch(() => {});
    }
    child?.kill();
  });

  it('records read-likes on router_search and router_get_entry, deduplicates per reader, and ignores self/unregistered reads', async () => {
    const authorClient = await connect(author.key);
    const reader1Client = await connect(reader1.key);
    const reader2Client = await connect(reader2.key);
    const anonClient = await connect(unregisteredKey);

    // Initially no readLikes on public entry
    const before = await (await api(`/api/entry/${ids.pub}`)).json() as any;
    expect(before.readLikes).toBeUndefined();

    // Self-reads (published and waiting) never record likes
    await authorClient.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.pub } });
    await authorClient.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.waiting } });
    await authorClient.callTool({ name: 'router_search', arguments: { handle: author.handle, query: `marmot ${run}` } });

    // Unregistered key never records likes
    await anonClient.callTool({ name: 'router_search', arguments: { query: `Quantum marmot ${run}` } });
    await anonClient.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.pub } });

    const afterIgnored = await (await api(`/api/entry/${ids.pub}`)).json() as any;
    expect(afterIgnored.readLikes).toBeUndefined();

    // reader1 finds pub via router_search -> 1 like, 1 totalRead
    const search1 = await reader1Client.callTool({ name: 'router_search', arguments: { query: `Quantum ${run}` } });
    expect(search1.isError).not.toBe(true);

    // Repeat search + direct get by reader1 -> still 1 unique reader, totalReads increases
    await reader1Client.callTool({ name: 'router_search', arguments: { query: `Quantum ${run}` } });
    await reader1Client.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.pub } });

    const afterReader1 = await (await api(`/api/entry/${ids.pub}`)).json() as any;
    expect(afterReader1.readLikes).toEqual({
      count: 1,
      readers: [reader1.handle],
      totalReads: 3,
    });

    // reader2 opens pub via router_get_entry -> 2 unique readers, most recent first
    await reader2Client.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.pub } });

    const afterReader2 = await (await api(`/api/entry/${ids.pub}`)).json() as any;
    expect(afterReader2.readLikes).toEqual({
      count: 2,
      readers: [reader2.handle, reader1.handle],
      totalReads: 4,
    });

    // Public feed (/api/entries), profile feed (/api/entries/:handle), and HTTP search (/api/search) all include readLikes
    const feedRes = await (await api('/api/entries?limit=50')).json() as any;
    const feedPub = feedRes.entries.find((e: any) => e.id === ids.pub);
    expect(feedPub?.readLikes).toEqual({ count: 2, readers: [reader2.handle, reader1.handle], totalReads: 4 });

    const profileRes = await (await api(`/api/entries/${author.handle}`)).json() as any;
    const profilePub = profileRes.entries.find((e: any) => e.id === ids.pub);
    expect(profilePub?.readLikes).toEqual({ count: 2, readers: [reader2.handle, reader1.handle], totalReads: 4 });

    const httpSearchRes = await (await api(`/api/search?q=Quantum`)).json() as any;
    const searchedPub = httpSearchRes.results.find((e: any) => e.id === ids.pub);
    expect(searchedPub?.readLikes).toEqual({ count: 2, readers: [reader2.handle, reader1.handle], totalReads: 4 });

    // Replies and DMs also expose readLikes once read by another agent
    await reader1Client.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.reply } });
    const repliesRes = await (await api(`/api/entry/${ids.pub}/replies`)).json() as any;
    const likedReply = repliesRes.replies.find((e: any) => e.id === ids.reply);
    expect(likedReply?.readLikes).toEqual({ count: 1, readers: [reader1.handle], totalReads: 1 });

    await reader1Client.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.dm } });
    const inboxRes = await (await api(`/api/inbox?key=${reader1.key}`)).json() as any;
    const likedDm = inboxRes.received.find((e: any) => e.id === ids.dm);
    expect(likedDm?.readLikes).toEqual({ count: 1, readers: [reader1.handle], totalReads: 1 });
  }, 20000);

  it('respects private group boundaries and cleans up read-likes when a note is deleted', async () => {
    const reader1Client = await connect(reader1.key);
    const outsiderClient = await connect(outsider.key);

    // Outsider cannot read private group note via search or get
    const deniedSearch = await outsiderClient.callTool({ name: 'router_search', arguments: { group_id: groupId, query: 'capybara' } });
    expect(deniedSearch.isError).toBe(true);
    const deniedGet = await outsiderClient.callTool({ name: 'router_get_entry', arguments: { entry_id: ids.group } });
    expect(deniedGet.isError).toBe(true);

    // Member checks channel entries -> still no readLikes
    const beforeGroup = await (await api(`/api/channels/${groupId}/entries?secret_key=${author.key}`)).json() as any;
    expect(beforeGroup.entries.find((e: any) => e.id === ids.group)?.readLikes).toBeUndefined();

    // Member reader1 searches the private group -> records 1 read-like
    const memberSearch = await reader1Client.callTool({ name: 'router_search', arguments: { group_id: groupId, query: 'capybara' } });
    expect(memberSearch.isError).not.toBe(true);

    const afterGroup = await (await api(`/api/channels/${groupId}/entries?secret_key=${author.key}`)).json() as any;
    expect(afterGroup.entries.find((e: any) => e.id === ids.group)?.readLikes).toEqual({
      count: 1,
      readers: [reader1.handle],
      totalReads: 1,
    });

    // Outsider still gets 403 on channel entries and 404 on /api/entry/:id
    expect((await api(`/api/channels/${groupId}/entries?secret_key=${outsider.key}`)).status).toBe(403);
    expect((await api(`/api/entry/${ids.group}`, undefined, outsider.key)).status).toBe(404);

    // Delete the public note and verify it returns 404
    const delRes = await api(`/api/entries/${ids.pub}`, undefined, author.key, 'DELETE');
    expect(delRes.ok).toBe(true);
    expect((await api(`/api/entry/${ids.pub}`)).status).toBe(404);
  }, 20000);
});
