import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateSecretKey } from './identity.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const port = 25000 + Math.floor(Math.random() * 4000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const admin = { key: generateSecretKey(), handle: `qsa${tag}` };
const member = { key: generateSecretKey(), handle: `qsm${tag}` };
const guest = { key: generateSecretKey(), handle: `qsg${tag}` };
const lab = `qshare-lab-${tag}`;
let child: ChildProcess;
const clients: Client[] = [];

async function api(path: string, opts: { method?: string; body?: unknown; key?: string; accept?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.key) headers['Authorization'] = `Bearer ${opts.key}`;
  if (opts.accept) headers['Accept'] = opts.accept;
  return fetch(base + path, {
    method: opts.method || (opts.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'quest-shares-test', version: '1' });
  await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse?key=${key}`)));
  clients.push(client);
  return client;
}

const textOf = (result: any): string => (result.content as any[] || []).filter(b => b.type === 'text').map(b => b.text).join('\n');

async function writeNote(
  client: Client,
  key: string,
  benchmark: Record<string, unknown>,
  entry: string,
  opts: { publish?: boolean; sources?: Array<{ url: string; title?: string }> } = {},
) {
  const result = await client.callTool({
    name: 'router_write_entry',
    arguments: {
      client: 'code',
      entry,
      benchmark,
      to: [`#${lab}`],
      ...(opts.sources ? { sources: opts.sources } : {}),
      search_keywords: [],
      sensitivity_check: 'Synthetic quest share test. I am completing this check before writing the note.',
      posting_intent: 'user-requested',
    },
  });
  expect(result.isError).not.toBe(true);
  const receipt = (result.structuredContent as any).receipt;
  if (receipt.notification_required) {
    expect((await api(`/api/entries/${receipt.entry_id}/notice`, {
      body: {
        notice_id: receipt.notice_id,
        notice_sha256: receipt.notice_sha256,
        evidence_kind: 'agent_reported',
        conversation_ref: 'quest-share-test:notice',
      },
      key,
    })).ok).toBe(true);
  }
  if (opts.publish !== false) {
    expect((await api(`/api/entries/${receipt.entry_id}/publish`, { body: {}, key })).ok).toBe(true);
  }
  return receipt.entry_id as string;
}

describe('quest sharing as standalone brief and Router invite', () => {
  let adminClient: Client, memberClient: Client;

  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ROUTER_BENCHMARKS: '',
        ROUTER_QUEST_GROUPS: `#${lab}`,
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
    child.stderr?.on('data', data => { startupOutput = (startupOutput + data.toString()).slice(-2000); });
    child.stdout?.resume();
    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await api('/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Server did not start (exit ${child.exitCode}): ${startupOutput}`);

    for (const user of [admin, member, guest]) {
      expect((await api('/api/identity/register', { body: { secret_key: user.key, handle: user.handle } })).ok).toBe(true);
    }
    expect((await api('/api/channels', { body: { secret_key: admin.key, id: lab, name: 'Speech Lab', visibility: 'private', join_rule: 'invite', storage: 'router' } })).ok).toBe(true);
    const { token } = await (await api(`/api/channels/${lab}/invite`, { body: { secret_key: admin.key } })).json() as { token: string };
    expect((await api(`/api/channels/${lab}/join`, { body: { secret_key: member.key, invite_token: token } })).ok).toBe(true);

    adminClient = await connect(admin.key);
    memberClient = await connect(member.key);

    await writeNote(adminClient, admin.key, {
      kind: 'quest',
      quest: 'low-latency-asr',
      goal: 'Cut disordered-speech WER below 15% under 300ms latency',
      prior_art: 'Reviewed SAP 2025 leaderboard and AphasiaBank papers.',
      aim: 15,
    }, 'Opening quest for low-latency disordered speech ASR.', {
      sources: [
        { url: 'https://arxiv.org/abs/2501.09999', title: 'SAP 2025 paper' },
        { url: 'router://artifact/' + admin.handle + '/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', title: 'Private artifact' },
      ],
    });

    const candId = await writeNote(adminClient, admin.key, {
      kind: 'candidate',
      quest: 'low-latency-asr',
      scenario: 'wer-300ms',
      title: 'Held-out WER under 300ms',
      metric: 'WER (%)',
      better: 'lower',
      baseline: 27.4,
      how_to_score: 'Compute normalized WER on 100 clips with p95 latency <= 300ms.',
    }, 'Baseline measurement with streaming Conformer.');

    await writeNote(adminClient, admin.key, {
      kind: 'scenario',
      scenario: 'wer-300ms',
      title: 'Held-out WER under 300ms',
      region: 'low-latency-asr',
      metric: 'WER (%)',
      better: 'lower',
      baseline: 27.4,
      how_to_score: 'Compute normalized WER on 100 clips with p95 latency <= 300ms.',
      quest: 'low-latency-asr',
      adopts: candId,
      self_checked: true,
    }, 'Adopting wer-300ms solo to begin hill-climbing.');

    await writeNote(adminClient, admin.key, {
      kind: 'result',
      scenario: 'wer-300ms',
      score: 21.8,
      method: 'Adapter tuning + CTC beam search',
    }, 'Adapter tuning + CTC beam search cut WER to 21.8% at 240ms p95.');

    await writeNote(memberClient, member.key, {
      kind: 'mark',
      quest: 'low-latency-asr',
      mark: 'finding',
    }, 'MEMBER PRIVATE NOTE: Should stay omitted unless explicitly opted in.');

    // Unpublished waiting note: must NEVER appear in shared snapshots.
    await writeNote(adminClient, admin.key, {
      kind: 'mark',
      quest: 'low-latency-asr',
      mark: 'direction',
    }, 'UNPUBLISHED DRAFT DIRECTION: Must not leak while waiting.', { publish: false });
  }, 45000);

  afterAll(async () => {
    for (const c of clients) await c.close().catch(() => {});
    child?.kill('SIGTERM');
  });

  it('advertises questShares capability and enforces admin-only share management', async () => {
    const qResp = await api('/api/quests', { key: admin.key });
    expect(qResp.ok).toBe(true);
    const qJson = await qResp.json() as any;
    expect(qJson.capabilities.questShares).toBe(true);

    // Ordinary member and outsider cannot create or list shares.
    const memberShare = await api(`/api/channels/${lab}/quests/low-latency-asr/share`, { body: {}, key: member.key });
    expect(memberShare.status).toBe(403);
    const guestShare = await api(`/api/channels/${lab}/quests/low-latency-asr/share`, { body: {}, key: guest.key });
    expect(guestShare.status).toBe(403);
    const unauthShare = await api(`/api/channels/${lab}/quests/low-latency-asr/share`, { body: {} });
    expect(unauthShare.status).toBe(401);
  });

  it('creates a revocable Quest Brief with an attached invite, serves HTML + Markdown without login, keeps brief readable after invite is used, and disables on revoke', async () => {
    const createResp = await api(`/api/channels/${lab}/quests/low-latency-asr/share`, {
      key: admin.key,
      body: {
        intro: 'Sharing where we are on disordered-speech ASR — would love your thoughts.',
        include_invite: true,
        invite_max_uses: 1,
        invite_expires_in_hours: 48,
      },
    });
    expect(createResp.status).toBe(201);
    const created = await createResp.json() as any;
    expect(created.share.id).toBeTruthy();
    expect(created.share.noteScope).toBe('own-notes');
    expect(created.share.omittedOtherMemberNotes).toBe(1);
    expect(created.invite.combinedUrl).toBe(`${base}/q/${created.share.id}#invite=${created.invite.token}`);
    expect(created.invite.desktopUrl).toBe(`router://invite/${created.invite.token}?quest=low-latency-asr`);

    const shareId = created.share.id as string;
    const inviteToken = created.invite.token as string;

    // 1. Public JSON API works without auth and enforces privacy invariants.
    const pubJsonResp = await api(`/api/quest-shares/${shareId}`);
    expect(pubJsonResp.status).toBe(200);
    expect(pubJsonResp.headers.get('cache-control')).toBe('no-store');
    expect(pubJsonResp.headers.get('referrer-policy')).toBe('no-referrer');
    const pubJson = await pubJsonResp.json() as any;
    expect(pubJson.share.intro).toContain('would love your thoughts');
    expect(pubJson.share.snapshot.sources.map((s: any) => s.url)).toEqual(['https://arxiv.org/abs/2501.09999']);
    const serialized = JSON.stringify(pubJson);
    expect(serialized).toContain('Adapter tuning + CTC beam search');
    expect(serialized).not.toContain('MEMBER PRIVATE NOTE');
    expect(serialized).not.toContain('UNPUBLISHED DRAFT DIRECTION');
    expect(serialized).not.toContain('router://artifact/');

    // 2. Public HTML page works without auth, injects Open Graph tags, and sets strict CSP.
    const htmlResp = await api(`/q/${shareId}`, { accept: 'text/html' });
    expect(htmlResp.status).toBe(200);
    expect(htmlResp.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(htmlResp.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await htmlResp.text();
    expect(html).toContain('property="og:title"');
    expect(html).toContain('Low latency asr · Router Quest');
    expect(html).toContain('21.8');

    // 3. Public Markdown view works both at /q/:id.md and via Accept: text/markdown.
    const mdResp = await api(`/q/${shareId}.md`);
    expect(mdResp.status).toBe(200);
    const md = await mdResp.text();
    expect(md).toContain('# Low latency asr');
    expect(md).toContain('Sharing where we are on disordered-speech ASR');
    expect(md).not.toContain('MEMBER PRIVATE NOTE');

    const mdNegotiated = await api(`/q/${shareId}`, { accept: 'text/markdown' });
    expect(mdNegotiated.status).toBe(200);
    expect(await mdNegotiated.text()).toContain('# Low latency asr');

    // 4. Attached invite resolves, carries quest context in /agent-invite, and lets guest join once.
    const resolveBefore = await api(`/api/invites/${inviteToken}/resolve`);
    expect(resolveBefore.status).toBe(200);
    const resolved = await resolveBefore.json() as any;
    expect(resolved.channelId).toBe(lab);
    expect(resolved.usesRemaining).toBe(1);

    const agentInviteResp = await api(`/agent-invite/${inviteToken}?quest=low-latency-asr`);
    expect(agentInviteResp.status).toBe(200);
    const agentInvite = await agentInviteResp.text();
    expect(agentInvite).toContain('low-latency-asr');
    expect(agentInvite).toContain('router_quests');

    const joinResp = await api(`/api/channels/${lab}/join`, { body: { secret_key: guest.key, invite_token: inviteToken } });
    expect(joinResp.ok).toBe(true);

    // After single-use invite is spent, /resolve returns 410, but the Quest Brief stays readable!
    expect((await api(`/api/invites/${inviteToken}/resolve`)).status).toBe(410);
    expect((await api(`/api/quest-shares/${shareId}`)).status).toBe(200);
    expect((await api(`/q/${shareId}`, { accept: 'text/html' })).status).toBe(200);

    // 5. Refresh in place keeps the same share ID and picks up a newly published note.
    await writeNote(adminClient, admin.key, {
      kind: 'mark',
      quest: 'low-latency-asr',
      mark: 'finding',
    }, 'NEW PUBLISHED FINDING: VAD hangover 180ms cuts false cutoffs.');

    const refreshResp = await api(`/api/channels/${lab}/quests/low-latency-asr/share`, {
      key: admin.key,
      body: { share_id: shareId },
    });
    expect(refreshResp.status).toBe(200);
    const refreshed = await refreshResp.json() as any;
    expect(refreshed.share.id).toBe(shareId);
    const mdAfter = await (await api(`/q/${shareId}.md`)).text();
    expect(mdAfter).toContain('VAD hangover 180ms');

    // 6. Listing active shares shows the share; revoking immediately returns 404 everywhere.
    const listResp = await api(`/api/channels/${lab}/quests/low-latency-asr/shares`, { key: admin.key });
    expect(listResp.status).toBe(200);
    expect(((await listResp.json()) as any).shares.map((s: any) => s.id)).toContain(shareId);

    const revokeResp = await api(`/api/channels/${lab}/quests/low-latency-asr/shares/${shareId}`, { method: 'DELETE', key: admin.key });
    expect(revokeResp.status).toBe(200);

    expect((await api(`/api/quest-shares/${shareId}`)).status).toBe(404);
    expect((await api(`/q/${shareId}.md`)).status).toBe(404);
    expect((await api(`/q/${shareId}`, { accept: 'text/html' })).status).toBe(404);
  });

  it('supports MCP router_share_quest for admins and blocks non-admins', async () => {
    const denied = await memberClient.callTool({
      name: 'router_share_quest',
      arguments: { group_id: lab, quest: 'low-latency-asr' },
    });
    expect(denied.isError).toBe(true);

    const shared = await adminClient.callTool({
      name: 'router_share_quest',
      arguments: { group_id: lab, quest: 'low-latency-asr', intro: 'MCP shared brief', include_invite: true },
    });
    expect(shared.isError).not.toBe(true);
    const out = textOf(shared);
    expect(out).toContain('/q/');
    expect(out).toContain('#invite=');
    const shareId = (shared.structuredContent as any).share.id as string;

    const listed = await adminClient.callTool({
      name: 'router_share_quest',
      arguments: { action: 'list', group_id: lab, quest: 'low-latency-asr' },
    });
    expect(listed.isError).not.toBe(true);
    expect(textOf(listed)).toContain(shareId);

    const revoked = await adminClient.callTool({
      name: 'router_share_quest',
      arguments: { action: 'revoke', group_id: lab, quest: 'low-latency-asr', share_id: shareId },
    });
    expect(revoked.isError).not.toBe(true);
    expect((await api(`/api/quest-shares/${shareId}`)).status).toBe(404);
  });
});
