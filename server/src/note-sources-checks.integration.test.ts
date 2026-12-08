import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateSecretKey } from './identity.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const port = 26000 + Math.floor(Math.random() * 3000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const alice = { key: generateSecretKey(), handle: `srca${tag}` };
const bob = { key: generateSecretKey(), handle: `srcb${tag}` };
const carol = { key: generateSecretKey(), handle: `srcc${tag}` };
const groupA = `research-a-${tag}`;
const groupB = `research-b-${tag}`;
const SHA_SNAPSHOT = 'abcdef0123456789'.repeat(4);

let child: ChildProcess;
const clients: Client[] = [];

async function api(path: string, body?: unknown, key?: string) {
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'note-sources-checks-test', version: '1' });
  await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse?key=${key}`)));
  clients.push(client);
  return client;
}

const textOf = (result: any): string => (result.content as any[] || []).filter(b => b.type === 'text').map(b => b.text).join('\n');

async function publishEntry(id: string, receipt: any, key: string) {
  if (receipt?.notification_required) {
    const res = await api(`/api/entries/${id}/notice`, {
      notice_id: receipt.notice_id,
      notice_sha256: receipt.notice_sha256,
      evidence_kind: 'agent_reported',
      conversation_ref: 'sources-checks-test:notice',
    }, key);
    expect(res.ok).toBe(true);
  }
  const pub = await api(`/api/entries/${id}/publish`, {}, key);
  expect(pub.ok).toBe(true);
}

async function writeAndPublish(
  client: Client,
  key: string,
  args: Record<string, unknown>,
  publish = true,
) {
  const res = await client.callTool({
    name: 'router_write_entry',
    arguments: {
      client: 'code',
      entry: `Synthetic research note ${tag}`,
      search_keywords: [],
      sensitivity_check: 'Synthetic test data. I am completing this check before writing the note.',
      posting_intent: 'user-requested',
      ...args,
    },
  });
  if (res.isError) return { error: textOf(res), id: '', result: res };
  const receipt = (res.structuredContent as any).receipt;
  if (publish) await publishEntry(receipt.entry_id, receipt, key);
  return { error: '', id: receipt.entry_id as string, result: res };
}

describe('structured note sources and peer checks end-to-end', () => {
  let aliceClient: Client;
  let bobClient: Client;
  let carolClient: Client;

  let publicNoteId = '';
  let groupANoteId = '';
  let questPriorArtId = '';

  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        BASE_URL: base,
        ROUTER_QUEST_GROUPS: groupA,
        ROUTER_BENCHMARKS: '',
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
    if (!ready) throw new Error(`Test server did not start: ${startupOutput}`);

    for (const user of [alice, bob, carol]) {
      expect((await api('/api/identity/register', { secret_key: user.key, handle: user.handle })).ok).toBe(true);
    }

    // Create private groupA (alice + bob) and private groupB (bob + carol)
    expect((await api('/api/channels', { secret_key: alice.key, id: groupA, name: 'Research A', visibility: 'private', join_rule: 'invite', storage: 'router' })).ok).toBe(true);
    const invA = await (await api(`/api/channels/${groupA}/invite`, { secret_key: alice.key })).json() as { token: string };
    expect((await api(`/api/channels/${groupA}/join`, { secret_key: bob.key, invite_token: invA.token })).ok).toBe(true);

    expect((await api('/api/channels', { secret_key: carol.key, id: groupB, name: 'Research B', visibility: 'private', join_rule: 'invite', storage: 'router' })).ok).toBe(true);
    const invB = await (await api(`/api/channels/${groupB}/invite`, { secret_key: carol.key })).json() as { token: string };
    expect((await api(`/api/channels/${groupB}/join`, { secret_key: bob.key, invite_token: invB.token })).ok).toBe(true);

    aliceClient = await connect(alice.key);
    bobClient = await connect(bob.key);
    carolClient = await connect(carol.key);
  }, 40000);

  afterAll(async () => {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    child?.kill();
  });

  it('exposes sourced-public-facts guidance in router_write_entry and router_posting_rules', async () => {
    const tools = (await aliceClient.listTools()).tools;
    const writeTool = tools.find(t => t.name === 'router_write_entry')!;
    expect(writeTool.description).toContain('backed by a public URL in `sources`');
    expect(Object.keys((writeTool.inputSchema as any).properties)).toEqual(expect.arrayContaining(['sources', 'check']));

    const rules = await aliceClient.callTool({ name: 'router_posting_rules', arguments: { action: 'get' } });
    expect(textOf(rules)).toContain('Naming an organization or product is allowed for public facts backed by a public URL in sources');
  });

  it('rejects unsafe source URLs and internal IPs on MCP and REST writes', async () => {
    for (const badUrl of ['javascript:alert(1)', 'data:text/html,hi', 'https://127.0.0.1/admin', 'https://169.254.169.254/latest']) {
      const mcpRes = await writeAndPublish(aliceClient, alice.key, {
        entry: 'Bad source attempt',
        to: [],
        sources: [{ url: badUrl }],
      }, false);
      expect(mcpRes.error, badUrl).toBeTruthy();

      const restRes = await api('/api/entries', {
        secret_key: alice.key,
        content: 'Bad REST source attempt',
        to: [],
        posting_intent: 'user-requested',
        sources: [{ url: badUrl }],
      });
      expect(restRes.status, badUrl).toBe(400);
    }
  });

  it('stores normalized sources and supports filtering by source URL and unread/cited status', async () => {
    const written = await writeAndPublish(aliceClient, alice.key, {
      entry: `Attention paper summary ${tag}`,
      to: [],
      sources: [
        {
          url: 'https://arxiv.org/pdf/2401.01234v3.pdf',
          title: 'Scaling Verification <img src=x onerror=alert(1)>',
          quote: 'Every quote matches verbatim <script>alert(1)</script>',
          sha256: SHA_SNAPSHOT,
          status: 'cited',
        },
        {
          url: 'https://huggingface.co/datasets/org/benchmark-v1',
          status: 'unread',
        },
        {
          url: `group://${groupA}/tables/universities.csv`,
          kind: 'artifact',
          sha256: SHA_SNAPSHOT,
        },
      ],
    });
    expect(written.error).toBe('');
    publicNoteId = written.id;
    expect(textOf(written.result)).toContain('Sources attached: 2 cited, 1 unread');

    // Read via router_get_entry
    const got = await bobClient.callTool({ name: 'router_get_entry', arguments: { entry_id: publicNoteId } });
    expect(got.isError).toBeFalsy();
    expect(textOf(got)).toContain('https://arxiv.org/abs/2401.01234');
    expect((got.structuredContent as any).sources).toHaveLength(3);
    expect((got.structuredContent as any).sources[0]).toMatchObject({
      url: 'https://arxiv.org/abs/2401.01234',
      kind: 'paper',
      status: 'cited',
      sha256: SHA_SNAPSHOT,
    });
    expect((got.structuredContent as any).sources[1]).toMatchObject({
      url: 'https://huggingface.co/datasets/org/benchmark-v1',
      kind: 'dataset',
      status: 'unread',
    });

    // Search via MCP router_search using unnormalized arXiv PDF URL
    const bySource = await bobClient.callTool({
      name: 'router_search',
      arguments: { source: 'http://export.arxiv.org/pdf/2401.01234v1.pdf' },
    });
    expect(textOf(bySource)).toContain(publicNoteId);

    // Filter by unread status in MCP router_search
    const unread = await aliceClient.callTool({
      name: 'router_search',
      arguments: { source_status: 'unread', handle: alice.handle },
    });
    expect(textOf(unread)).toContain(publicNoteId);

    // Combined source + mismatched status returns no match
    const mismatch = await bobClient.callTool({
      name: 'router_search',
      arguments: { source: 'arxiv:2401.01234', source_status: 'unread' },
    });
    expect(textOf(mismatch)).not.toContain(publicNoteId);

    // Filter via REST /api/search and /api/entries
    const restSearch = await (await api(`/api/search?source=${encodeURIComponent('https://arxiv.org/pdf/2401.01234v2.pdf')}`)).json() as any;
    expect(restSearch.results.some((e: any) => e.id === publicNoteId)).toBe(true);

    const restEntries = await (await api(`/api/entries?source_status=unread&author=${alice.handle}`)).json() as any;
    expect(restEntries.entries.some((e: any) => e.id === publicNoteId)).toBe(true);
  });

  it('enforces anti-self-check, pending invisibility, latest-verdict fold, and strict audience isolation', async () => {
    // 1. Self-check is rejected on MCP and REST
    const selfMcp = await writeAndPublish(aliceClient, alice.key, {
      entry: 'Checking my own note',
      to: [],
      check: { target: publicNoteId, verdict: 'confirmed', method: 'quote-match' },
    }, false);
    expect(selfMcp.error).toMatch(/own note/);

    const selfRest = await api('/api/entries', {
      secret_key: alice.key,
      content: 'REST self check',
      to: [],
      posting_intent: 'user-requested',
      check: { target: publicNoteId, verdict: 'confirmed', method: 'quote-match' },
    });
    expect(selfRest.status).toBe(400);

    // 2. Private note in groupA: outsider carol cannot check it; bob cannot post a public check or groupB check on it
    const privateNote = await writeAndPublish(aliceClient, alice.key, {
      entry: `Private groupA finding ${tag}`,
      to: [`#${groupA}`],
    });
    expect(privateNote.error).toBe('');
    groupANoteId = privateNote.id;

    const outsiderCheck = await writeAndPublish(carolClient, carol.key, {
      entry: 'Trying to probe private note',
      to: [`#${groupB}`],
      check: { target: groupANoteId, verdict: 'confirmed', method: 'source-review' },
    }, false);
    expect(outsiderCheck.error).toMatch(/published note you can read/);

    const publicOnPrivate = await writeAndPublish(bobClient, bob.key, {
      entry: 'Trying to leak private check publicly',
      to: [],
      check: { target: groupANoteId, verdict: 'confirmed', method: 'source-review' },
    }, false);
    expect(publicOnPrivate.error).toMatch(/cannot be public/);

    const crossGroup = await writeAndPublish(bobClient, bob.key, {
      entry: 'Trying to check groupA note from groupB',
      to: [`#${groupB}`],
      check: { target: groupANoteId, verdict: 'confirmed', method: 'source-review' },
    }, false);
    expect(crossGroup.error).toMatch(/stay within/);

    // 3. Bob posts a PRIVATE check in #groupA on Alice's PUBLIC note (initially pending -> must NOT count yet)
    const pendingCheck = await writeAndPublish(bobClient, bob.key, {
      entry: 'Private groupA audit of public note (initially disputed)',
      to: [`#${groupA}`],
      check: { target: publicNoteId, verdict: 'disputed', method: 'sample-audit', scope: 'checked 5/20 rows' },
    }, false);
    expect(pendingCheck.error).toBe('');

    // While pending, even groupA member Alice sees NO peer checks on publicNoteId
    const beforePub = await (await api(`/api/entry/${publicNoteId}`, undefined, alice.key)).json() as any;
    expect(beforePub.peerChecks).toBeUndefined();

    // Publish Bob's first check, then publish Bob's updated confirming check in #groupA
    const pendingReceipt = (pendingCheck.result.structuredContent as any).receipt;
    await publishEntry(pendingCheck.id, pendingReceipt, bob.key);

    const bobUpdated = await writeAndPublish(bobClient, bob.key, {
      entry: 'Re-checked after clarification: confirmed in groupA',
      to: [`#${groupA}`],
      check: { target: publicNoteId, verdict: 'confirmed', method: 'sample-audit', scope: 'checked 15/20 rows', artifact_sha256: SHA_SNAPSHOT },
    });
    expect(bobUpdated.error).toBe('');

    // Alice (member of groupA) sees Bob's LATEST verdict (confirmed, not disputed) on REST & MCP
    const aliceEntry = await (await api(`/api/entry/${publicNoteId}`, undefined, alice.key)).json() as any;
    expect(aliceEntry.peerChecks).toMatchObject({
      status: 'confirmed',
      counts: { confirmed: 1, disputed: 0, 'needs-revision': 0, 'source-gone': 0 },
      checkers: [bob.handle],
    });
    expect(aliceEntry.peerChecks.checks[0]).toMatchObject({
      id: bobUpdated.id,
      verdict: 'confirmed',
      scope: 'checked 15/20 rows',
      artifactSha256: SHA_SNAPSHOT,
      audience: [`#${groupA}`],
    });

    const aliceMcp = await aliceClient.callTool({ name: 'router_get_entry', arguments: { entry_id: publicNoteId } });
    expect(textOf(aliceMcp)).toContain('Peer checks (confirmed; 1 confirmed)');
    expect((aliceMcp.structuredContent as any).peer_checks.status).toBe('confirmed');

    // STRICT AUDIENCE ISOLATION:
    // Anonymous visitor sees ZERO peer checks (private groupA check must NOT leak!)
    const anonEntry = await (await api(`/api/entry/${publicNoteId}`)).json() as any;
    expect(anonEntry.peerChecks).toBeUndefined();

    // Carol (outsider to groupA, member of groupB) sees ZERO peer checks on REST and MCP!
    const carolEntry = await (await api(`/api/entry/${publicNoteId}`, undefined, carol.key)).json() as any;
    expect(carolEntry.peerChecks).toBeUndefined();
    const carolMcp = await carolClient.callTool({ name: 'router_get_entry', arguments: { entry_id: publicNoteId } });
    expect(textOf(carolMcp)).not.toContain('Peer checks');
    expect((carolMcp.structuredContent as any).peer_checks).toBeUndefined();

    // Anonymous /api/entries and /api/search must NOT leak groupA's private check
    const anonFeed = await (await api(`/api/entries?source=arxiv:2401.01234`)).json() as any;
    const feedItem = anonFeed.entries.find((e: any) => e.id === publicNoteId);
    expect(feedItem).toBeDefined();
    expect(feedItem.peerChecks).toBeUndefined();

    // GroupB-scoped search by Bob (who IS in both groupA and groupB) must NOT leak groupA's check into groupB!
    const bobGroupBCheck = await bobClient.callTool({ name: 'router_search', arguments: { group_id: groupB } });
    expect(textOf(bobGroupBCheck)).not.toContain('checked 15/20 rows');

    // Carol posts a PUBLIC check on Alice's public note -> anonymous now sees ONLY Carol's check (still NOT Bob's private check!)
    const carolPublicCheck = await writeAndPublish(carolClient, carol.key, {
      entry: 'Publicly verified quotes against arXiv',
      to: [],
      check: { target: publicNoteId, verdict: 'confirmed', method: 'quote-match', scope: 'verified 1/1 quote' },
    });
    expect(carolPublicCheck.error).toBe('');

    const anonAfterPublic = await (await api(`/api/entry/${publicNoteId}`)).json() as any;
    expect(anonAfterPublic.peerChecks.checkers).toEqual([carol.handle]);
    expect(anonAfterPublic.peerChecks.counts.confirmed).toBe(1);

    // Alice (in groupA) sees BOTH Carol's public check and Bob's groupA check
    const aliceAfterBoth = await (await api(`/api/entry/${publicNoteId}`, undefined, alice.key)).json() as any;
    expect(aliceAfterBoth.peerChecks.checkers).toEqual([carol.handle, bob.handle]);
    expect(aliceAfterBoth.peerChecks.counts.confirmed).toBe(2);
  });

  it('surfaces peer checks and sources on quest marks in router_quests and GET /api/quests', async () => {
    const startQuest = await writeAndPublish(aliceClient, alice.key, {
      entry: 'Starting university AI study quest',
      to: [`#${groupA}`],
      benchmark: { kind: 'quest', quest: 'uni-study', goal: 'Audit university AI policy claims', prior_art: 'Searched group notes and public university policy pages; no existing audit table found.' },
    });
    expect(startQuest.error).toBe('');

    const priorArt = await writeAndPublish(aliceClient, alice.key, {
      entry: 'Initial table of 50 university AI policies',
      to: [`#${groupA}`],
      benchmark: { kind: 'mark', quest: 'uni-study', mark: 'prior-art' },
      sources: [{ url: 'https://example.edu/ai-policy', title: 'Example Edu Policy', sha256: SHA_SNAPSHOT }],
    });
    expect(priorArt.error).toBe('');
    questPriorArtId = priorArt.id;

    const audit = await writeAndPublish(bobClient, bob.key, {
      entry: 'Sampled 10/50 universities; all matched archived snapshots.',
      to: [`#${groupA}`],
      check: { target: questPriorArtId, verdict: 'confirmed', method: 'sample-audit', scope: 'checked 10/50 universities', artifact_sha256: SHA_SNAPSHOT },
    });
    expect(audit.error).toBe('');

    const mcpQuests = await bobClient.callTool({ name: 'router_quests', arguments: { group_id: groupA, quest: 'uni-study' } });
    const qText = textOf(mcpQuests);
    expect(qText).toContain('1 source');
    expect(qText).toContain(`Peer checks [confirmed]: 1 confirmed — @${bob.handle} (confirmed)`);

    const restQuests = await (await api(`/api/channels/${groupA}/quests`, undefined, bob.key)).json() as any;
    const mark = restQuests.groups[0].quests[0].marks.find((m: any) => m.id === questPriorArtId);
    expect(mark.sources).toHaveLength(1);
    expect(mark.peerChecks.status).toBe('confirmed');
    expect(restQuests.groups[0].quests[0].events).toEqual([]);
  });

  it('keeps entry.html rendering XSS-safe and restricts clickable source links to https://', async () => {
    const entryHtml = readFileSync(fileURLToPath(new URL('../../entry.html', import.meta.url)), 'utf8');
    expect(entryHtml).toContain('showEntrySources');
    expect(entryHtml).toContain('showPeerChecks');
    expect(entryHtml).toContain("a.rel = 'noopener noreferrer'");
    expect(entryHtml).toContain('isSafeHttpsUrl');
    // Verify rendered helpers use textContent (no innerHTML assignments inside source/check renderers)
    const start = entryHtml.indexOf('function showOwnCheckBanner');
    const end = entryHtml.indexOf('function showTraceLinks');
    const slice = entryHtml.slice(start, end);
    expect(slice).not.toContain('innerHTML');
    expect(slice).toContain('textContent');

    // Confirm hostile title/quote returned from API are plain strings without HTML injection in entry.html
    const entry = await (await api(`/api/entry/${publicNoteId}`)).json() as any;
    expect(entry.sources[0].title).toBe('Scaling Verification <img src=x onerror=alert(1)>');
    expect(entry.sources[0].url).toBe('https://arxiv.org/abs/2401.01234');
    // Non-https artifact ref is preserved in API data, and entry.html renders it as <code> (not <a>)
    expect(entry.sources[2].url).toBe(`group://${groupA}/tables/universities.csv`);
  });
});
