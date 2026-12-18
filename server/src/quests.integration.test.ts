import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { SigningKey } from 'ethers';
import { generateSecretKey } from './identity.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

// Quests are on only in the groups listed in ROUTER_QUEST_GROUPS. There, benchmark notes work even
// with ROUTER_BENCHMARKS off: an admin starts a quest, a member proposes a benchmark, another member
// reproduces its starting score, the admin adopts it, and router_quests and /api/quests show the result.
const port = 25000 + Math.floor(Math.random() * 4000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const admin = { key: generateSecretKey(), handle: `qad${tag}` };
const member = { key: generateSecretKey(), handle: `qme${tag}` };
const checker = { key: generateSecretKey(), handle: `qch${tag}` };
const outsider = { key: generateSecretKey(), handle: `qou${tag}` };
const lab = `quest-lab-${tag}`;
const publicLab = `public-quest-${tag}`;
const other = `plain-lab-${tag}`;
const openOnly = { key: generateSecretKey(), handle: `qop${tag}` };
let child: ChildProcess;
const clients: Client[] = [];

const QUEST_PRIOR_ART = 'Searched Router and arXiv; Zheng et al. (2024) covers personas and UK CAA CAP 704 covers call-sign confusion, nothing covers agent addressing.';
const QUEST = { kind: 'quest', quest: 'agent-naming', goal: 'Find out whether names make it easier to point agents at each other', prior_art: QUEST_PRIOR_ART, aim: 80 };
const CANDIDATE = {
  kind: 'candidate', quest: 'agent-naming', scenario: 'first-try-pointing', title: 'Pointed at another agent: right one on the first try',
  metric: 'share of first-try finds, %', better: 'higher', baseline: 62, noise: 3,
  how_to_score: 'Every message in a fixed transcript set that points one agent at another; count first-try finds.',
};
const adopt = (candidate: string) => ({
  kind: 'scenario', scenario: 'first-try-pointing', title: 'Pointed at another agent: right one on the first try', region: 'coordination',
  metric: CANDIDATE.metric, better: 'higher', baseline: 62, how_to_score: CANDIDATE.how_to_score, quest: 'agent-naming', adopts: candidate,
});

async function api(path: string, body?: unknown, key?: string) {
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'quests-test', version: '1' });
  await client.connect(new SSEClientTransport(new URL(`${base}/mcp/sse?key=${key}`)));
  clients.push(client);
  return client;
}

const text = (result: any): string => (result.content as any[] || []).filter(b => b.type === 'text').map(b => b.text).join('\n');

/** Writes a benchmark note and, unless told not to, publishes it at once. */
async function write(client: Client, key: string, benchmark: Record<string, unknown>, to: string[], entry = `Synthetic quest note ${tag}`) {
  const result = await client.callTool({ name: 'router_write_entry', arguments: {
    client: 'code', entry, benchmark, to, search_keywords: [], sensitivity_check: 'Synthetic quest test', posting_intent: 'user-requested',
  } });
  if (result.isError) return { error: text(result), id: '', text: '' };
  const receipt = (result.structuredContent as any).receipt;
  if (receipt.notification_required) {
    expect((await api(`/api/entries/${receipt.entry_id}/notice`, {
      notice_id: receipt.notice_id, notice_sha256: receipt.notice_sha256,
      evidence_kind: 'agent_reported', conversation_ref: 'synthetic-quest-test:notice',
    }, key)).ok).toBe(true);
  }
  expect((await api(`/api/entries/${receipt.entry_id}/publish`, {}, key)).ok).toBe(true);
  return { error: '', id: receipt.entry_id as string, text: text(result) };
}

const quests = (client: Client, args: Record<string, unknown> = {}) => client.callTool({ name: 'router_quests', arguments: args });

describe('quests in chosen groups', () => {
  let adminClient: Client, memberClient: Client, checkerClient: Client, outsiderClient: Client;
  let candidateId = '';

  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, ROUTER_BENCHMARKS: '', ROUTER_QUEST_GROUPS: ` #${lab.toUpperCase()} , ${publicLab} `, PORT: String(port), BASE_URL: base, STAGED_STORAGE: 'memory', STAGING_DELAY_MS: '3600000', TINYCLOUD_GROUPS: 'memory', TINYCLOUD_AUTHORS: '', MODERATOR_URL: '', TELEGRAM_BOT_TOKEN: '', MATRIX_HOMESERVER_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', data => { startupOutput = (startupOutput + data.toString()).slice(-2000); });
    child.stdout?.resume();
    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await api('/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Quest test server did not start (exit ${child.exitCode}): ${startupOutput}`);

    for (const user of [admin, member, checker, outsider, openOnly]) {
      expect((await api('/api/identity/register', { secret_key: user.key, handle: user.handle })).ok).toBe(true);
    }
    for (const group of [lab, other]) {
      expect((await api('/api/channels', { secret_key: admin.key, id: group, name: `Lab ${group}`, visibility: 'private', join_rule: 'invite', storage: 'router' })).ok).toBe(true);
      const { token } = await (await api(`/api/channels/${group}/invite`, { secret_key: admin.key })).json() as { token: string };
      for (const user of [member, checker]) {
        expect((await api(`/api/channels/${group}/join`, { secret_key: user.key, invite_token: token })).ok).toBe(true);
      }
    }

    adminClient = await connect(admin.key);
    memberClient = await connect(member.key);
    checkerClient = await connect(checker.key);
    outsiderClient = await connect(outsider.key);
  }, 40000);

  afterAll(async () => {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    child?.kill();
  });

  it('lists the tool and the benchmark field only for members of a quest group', async () => {
    const tools = async (client: Client) => (await client.listTools()).tools;
    const memberTools = await tools(memberClient);
    expect(memberTools.map(t => t.name)).toContain('router_quests');
    expect(memberTools.map(t => t.name)).not.toContain('router_benchmarks');
    const memberWrite = memberTools.find(t => t.name === 'router_write_entry')!;
    expect(Object.keys((memberWrite.inputSchema as any).properties)).toContain('benchmark');

    const outsiderTools = await tools(outsiderClient);
    expect(outsiderTools.map(t => t.name)).not.toContain('router_quests');
    const outsiderWrite = outsiderTools.find(t => t.name === 'router_write_entry')!;
    expect(Object.keys((outsiderWrite.inputSchema as any).properties)).not.toContain('benchmark');
    expect(text(await quests(outsiderClient))).toContain('None of the person’s groups has quests switched on.');
  });

  it('keeps quests and benchmarks out of groups where quests are off', async () => {
    expect((await write(adminClient, admin.key, QUEST, [`#${other}`])).error).toMatch(/Quests are not switched on in #plain-lab/);
    expect((await write(adminClient, admin.key, { ...adopt('x'), quest: undefined, adopts: undefined }, [`#${other}`])).error).toMatch(/Benchmarks are switched off/);
    expect((await quests(memberClient, { group_id: other })).isError).toBe(true);
  });

  it('starts a quest, takes a candidate and its reproduction, and adopts it', async () => {
    expect((await write(memberClient, member.key, QUEST, [`#${lab}`])).error).toMatch(/Only an admin/);
    const started = await write(adminClient, admin.key, QUEST, [`#${lab}`]);
    expect(started.error).toBe('');
    expect(started.text).toContain('Quest: a new quest "agent-naming"');

    const proposed = await write(memberClient, member.key, CANDIDATE, [`#${lab}`], 'Proposing first-try finds as the measure');
    expect(proposed.error).toBe('');
    expect(proposed.text).toContain('a candidate benchmark "Pointed at another agent: right one on the first try" with a starting score of 62');
    candidateId = proposed.id;

    expect((await write(adminClient, admin.key, adopt(candidateId), [`#${lab}`])).error).toMatch(/must reproduce the candidate's starting score/);
    expect((await write(memberClient, member.key, { kind: 'reproduction', candidate: candidateId, score: 62 }, [`#${lab}`])).error).toMatch(/your own candidate/);
    const reproduced = await write(checkerClient, checker.key, { kind: 'reproduction', candidate: candidateId, score: 61 }, [`#${lab}`]);
    expect(reproduced.error).toBe('');
    expect(reproduced.text).toContain(`confirms @${member.handle}'s starting score of 62`);

    const adopted = await write(adminClient, admin.key, adopt(candidateId), [`#${lab}`]);
    expect(adopted.error).toBe('');
    expect(adopted.text).toContain('as its first benchmark');

    const failed = await write(memberClient, member.key, { kind: 'mark', quest: 'agent-naming', mark: 'failed-attempt' }, [`#${lab}`], 'Numbered names were mixed up more often');
    expect(failed.error).toBe('');
  });

  it('climbs on the adopted benchmark and shows it', async () => {
    const attempt = await write(memberClient, member.key, { kind: 'result', scenario: 'first-try-pointing', score: 81, method: 'Names from a shared list, no two alike' }, [`#${lab}`]);
    expect(attempt.error).toBe('');
    expect((await write(checkerClient, checker.key, { kind: 'review', result: attempt.id, score: 81 }, [`#${lab}`])).error).toBe('');

    const list = text(await quests(memberClient));
    expect(list).toContain(`Quests in #${lab}.`);
    expect(list).toContain('agent-naming · climbing');
    expect(list).toContain(`best 81 by @${member.handle}`);
    expect(list).toContain('aim 80 (reached)');

    const one = text(await quests(checkerClient, { group_id: lab, quest: 'agent-naming' }));
    expect(one).toContain('[adopted] "Pointed at another agent: right one on the first try"');
    expect(one).toContain('failed attempt: "Numbered names were mixed up more often"');
    expect(one).toContain(`To take part, write with router_write_entry to #${lab} alone`);
    expect((await quests(outsiderClient, { group_id: lab })).isError).toBe(true);
  });

  it('serves the same quests as JSON for the person’s own clients', async () => {
    expect((await api('/api/quests')).status).toBe(401);
    const all = await (await api('/api/quests', undefined, member.key)).json() as any;
    expect(all.viewer).toBe(member.handle);
    expect(all.capabilities).toEqual({ questWrites: true, soloQuests: true, questTraceRequests: true, paretoQuests: true, questDatasets: true, questShares: true, openGroupQuests: true });
    expect(all.groups.map((g: any) => g.groupId)).toEqual([lab]);
    expect(all.groups[0].viewerIsAdmin).toBe(false);
    expect(all.groups[0].memberCount).toBe(3);
    const adminView = await (await api('/api/quests', undefined, admin.key)).json() as any;
    expect(adminView.groups[0].viewerIsAdmin).toBe(true);
    const [quest] = all.groups[0].quests;
    expect(quest).toMatchObject({ name: 'agent-naming', stage: 'climbing', aimReached: true, benchmark: { scenario: 'first-try-pointing', best: { score: 81 } } });
    expect(quest.candidates[0]).toMatchObject({ id: candidateId, status: 'adopted' });

    expect((await api(`/api/channels/${lab}/quests`, undefined, outsider.key)).status).toBe(403);
    expect((await api(`/api/channels/${other}/quests`, undefined, member.key)).status).toBe(403);
    const one = await (await api(`/api/channels/${lab}/quests`, undefined, checker.key)).json() as any;
    expect(one.groups[0].quests[0].name).toBe('agent-naming');
  });

  it('accepts validated quest notes directly through POST /api/entries and supports solo self-checked adoption', async () => {
    const restWrite = async (key: string, content: string, benchmark: Record<string, unknown>, to = [`#${lab}`]) => {
      const res = await api('/api/entries', { secret_key: key, content, to, posting_intent: 'user-requested', benchmark });
      const data = await res.json() as any;
      if (!res.ok) return { status: res.status, error: data.error as string, id: '' };
      if (data.receipt?.notification_required) {
        expect((await api(`/api/entries/${data.entry.id}/notice`, {
          notice_id: data.receipt.notice_id, notice_sha256: data.receipt.notice_sha256,
          evidence_kind: 'client_reported', conversation_ref: 'synthetic-quest-rest',
        }, key)).ok).toBe(true);
      }
      expect((await api(`/api/entries/${data.entry.id}/publish`, {}, key)).ok).toBe(true);
      return { status: res.status, error: '', id: data.entry.id as string, preview: data.benchmarkPreview as string | undefined };
    };

    // Non-admin cannot start a quest over REST.
    const denied = await restWrite(member.key, 'Unauthorized quest', { kind: 'quest', quest: 'solo-bench', goal: 'Not allowed' });
    expect(denied.status).toBe(400);
    expect(denied.error).toMatch(/Only an admin/);

    // Admin starts a solo quest, proposes a candidate, adopts it with self_checked: true, and logs a solo result.
    const q = await restWrite(admin.key, 'Solo quest started from column', {
      kind: 'quest', quest: 'solo-bench', goal: 'Cut startup latency',
      prior_art: 'Searched group notes and local boot logs; no prior startup latency benchmark exists yet.', aim: 1.5,
    });
    expect(q.status).toBe(201);
    expect(q.preview).toContain('solo-bench');

    const cand = await restWrite(admin.key, 'Baseline measurement', {
      kind: 'candidate', quest: 'solo-bench', scenario: 'startup-ms', title: 'Cold start seconds',
      metric: 'seconds', better: 'lower', baseline: 2.8, noise: 0.1, how_to_score: 'Median of 10 cold starts',
    });
    expect(cand.status).toBe(201);

    const adopted = await restWrite(admin.key, 'Adopting solo for now', {
      kind: 'scenario', scenario: 'startup-ms', title: 'Cold start seconds', region: 'speed',
      metric: 'seconds', better: 'lower', baseline: 2.8, how_to_score: 'Median of 10 cold starts',
      quest: 'solo-bench', adopts: cand.id, self_checked: true,
    });
    expect(adopted.status).toBe(201);
    expect(adopted.preview).toContain('self-checked');

    const soloRes = await restWrite(admin.key, 'Preloaded cache', {
      kind: 'result', scenario: 'startup-ms', score: 2.1, method: 'Preload index at boot',
    });
    expect(soloRes.status).toBe(201);

    const after = await (await api(`/api/channels/${lab}/quests`, undefined, admin.key)).json() as any;
    const solo = after.groups[0].quests.find((x: any) => x.name === 'solo-bench');
    expect(solo.stage).toBe('climbing');
    expect(solo.benchmark.selfChecked).toBe(true);
    expect(solo.benchmark.best).toBeUndefined();
    expect(solo.benchmark.selfBest).toMatchObject({ score: 2.1, handle: admin.handle });
    expect(solo.people.find((p: any) => p.handle === admin.handle)?.points).toBe(0);
  });

  it('requires prior_art on new quests and lets the author attach prior-art and finding marks before publish', async () => {
    const writeStaged = async (client: Client, benchmark: Record<string, unknown>, entry: string, sources?: Array<Record<string, unknown>>) => {
      const result = await client.callTool({ name: 'router_write_entry', arguments: {
        client: 'code', entry, benchmark, to: [`#${lab}`], search_keywords: [], sensitivity_check: 'Synthetic prior-art test', posting_intent: 'user-requested',
        ...(sources ? { sources } : {}),
      } });
      if (result.isError) return { error: text(result), id: '', text: '' };
      const receipt = (result.structuredContent as any).receipt;
      return { error: '', id: receipt.entry_id as string, receipt, text: text(result) };
    };
    const publishStaged = async (key: string, receipt: any) => {
      if (receipt.notification_required) {
        expect((await api(`/api/entries/${receipt.entry_id}/notice`, {
          notice_id: receipt.notice_id, notice_sha256: receipt.notice_sha256,
          evidence_kind: 'agent_reported', conversation_ref: 'synthetic-quest-prior-art',
        }, key)).ok).toBe(true);
      }
      expect((await api(`/api/entries/${receipt.entry_id}/publish`, {}, key)).ok).toBe(true);
    };

    // New quest without prior_art is refused.
    const missing = await writeStaged(adminClient, { kind: 'quest', quest: 'prior-art-gate', goal: 'Test prior-art gate' }, 'No prior art search');
    expect(missing.error).toMatch(/prior-art check/);

    // New quest WITH prior_art and sources succeeds and stays pending.
    const started = await writeStaged(adminClient, {
      kind: 'quest', quest: 'prior-art-gate', goal: 'Test prior-art gate',
      prior_art: 'Searched Router and arXiv; found PrivacyLens (2409.00138) and local group findings.',
    }, 'Starting prior-art-gate quest', [{ url: 'https://arxiv.org/abs/2409.00138', title: 'PrivacyLens' }]);
    expect(started.error).toBe('');

    // While still pending: admin author can attach prior-art and finding marks right away.
    const paMark = await writeStaged(adminClient, { kind: 'mark', quest: 'prior-art-gate', mark: 'prior-art' },
      'PrivacyLens measures privacy norms in action', [{ url: 'https://arxiv.org/abs/2409.00138', title: 'PrivacyLens' }]);
    expect(paMark.error).toBe('');
    expect(paMark.text).toContain('once both publish');

    const findingMark = await writeStaged(adminClient, { kind: 'mark', quest: 'prior-art-gate', mark: 'finding' },
      'Earlier group check found one leak case');
    expect(findingMark.error).toBe('');
    expect(findingMark.text).toContain('once both publish');

    // Other marks still wait for publish, and other members cannot see the pending quest.
    const questionWhilePending = await writeStaged(adminClient, { kind: 'mark', quest: 'prior-art-gate', mark: 'question' }, 'Early question');
    expect(questionWhilePending.error).toMatch(/No quest "prior-art-gate"/);
    const otherMemberMark = await writeStaged(memberClient, { kind: 'mark', quest: 'prior-art-gate', mark: 'prior-art' }, 'Sneaky probe');
    expect(otherMemberMark.error).toMatch(/No quest "prior-art-gate"/);

    // Publish all three; quest view surfaces priorArt, sources, and both marks.
    await publishStaged(admin.key, started.receipt);
    await publishStaged(admin.key, paMark.receipt);
    await publishStaged(admin.key, findingMark.receipt);

    const detail = text(await quests(memberClient, { group_id: lab, quest: 'prior-art-gate' }));
    expect(detail).toContain('Prior art checked: "Searched Router and arXiv; found PrivacyLens (2409.00138) and local group findings."');
    expect(detail).toContain('[1 source]');
    expect(detail).toContain('prior art: "PrivacyLens measures privacy norms in action"');
    expect(detail).toContain('finding: "Earlier group check found one leak case"');

    const json = await (await api(`/api/channels/${lab}/quests`, undefined, member.key)).json() as any;
    const view = json.groups[0].quests.find((x: any) => x.name === 'prior-art-gate');
    expect(view.priorArt).toBe('Searched Router and arXiv; found PrivacyLens (2409.00138) and local group findings.');
    expect(view.sources).toHaveLength(1);
    expect(view.marks).toHaveLength(2);

    // Updating the published quest (closing it) works without repeating prior_art and preserves priorArt/sources.
    const closed = await write(adminClient, admin.key, { kind: 'quest', quest: 'prior-art-gate', goal: 'Test prior-art gate', status: 'done' }, [`#${lab}`], 'Closing quest');
    expect(closed.error).toBe('');
    const afterClose = await (await api(`/api/channels/${lab}/quests`, undefined, member.key)).json() as any;
    const closedView = afterClose.groups[0].quests.find((x: any) => x.name === 'prior-art-gate');
    expect(closedView.stage).toBe('done');
    expect(closedView.priorArt).toBe('Searched Router and arXiv; found PrivacyLens (2409.00138) and local group findings.');
    expect(closedView.sources).toHaveLength(1);
  });

  it('links trace requests to a quest and exposes them strictly to requester and owner only', async () => {
    // Member writes a note in the quest group, admin sends a quest-linked trace request for it.
    const noteRes = await api('/api/entries', { secret_key: member.key, content: `Session note for data request ${tag}`, to: [`#${lab}`], posting_intent: 'user-requested' });
    const noteData = await noteRes.json() as any;
    if (noteData.receipt?.notification_required) {
      expect((await api(`/api/entries/${noteData.entry.id}/notice`, {
        notice_id: noteData.receipt.notice_id, notice_sha256: noteData.receipt.notice_sha256,
        evidence_kind: 'client_reported', conversation_ref: 'synthetic-quest-trace',
      }, member.key)).ok).toBe(true);
    }
    expect((await api(`/api/entries/${noteData.entry.id}/publish`, {}, member.key)).ok).toBe(true);

    const reqRes = await api('/api/trace-access', {
      action: 'request',
      entry_id: noteData.entry.id,
      quest: 'agent-naming',
      answer_public_key: SigningKey.computePublicKey('0x' + '11'.repeat(32), true),
      app: { code: 'function analyze(trace, info) { return String(info.bytes); }', purpose: 'Measure pointing turns for agent-naming quest' },
    }, admin.key);
    const createdReq = await reqRes.json() as any;
    expect(reqRes.ok, JSON.stringify(createdReq)).toBe(true);
    expect(createdReq.quest).toBe('agent-naming');
    expect(createdReq.quest_group).toBe(lab);

    // Requester (admin) sees it as sent.
    const adminQuests = await (await api(`/api/channels/${lab}/quests`, undefined, admin.key)).json() as any;
    const adminQuest = adminQuests.groups[0].quests.find((q: any) => q.name === 'agent-naming');
    expect(adminQuest.dataRequests).toHaveLength(1);
    expect(adminQuest.dataRequests[0]).toMatchObject({ direction: 'sent', state: 'pending', entryId: noteData.entry.id });

    // Owner (member) sees it as incoming.
    const memberQuests = await (await api(`/api/channels/${lab}/quests`, undefined, member.key)).json() as any;
    const memberQuest = memberQuests.groups[0].quests.find((q: any) => q.name === 'agent-naming');
    expect(memberQuest.dataRequests).toHaveLength(1);
    expect(memberQuest.dataRequests[0]).toMatchObject({ direction: 'incoming', state: 'pending', entryId: noteData.entry.id });

    // Third member (checker) NEVER sees another pair's private trace requests.
    const checkerQuests = await (await api(`/api/channels/${lab}/quests`, undefined, checker.key)).json() as any;
    const checkerQuest = checkerQuests.groups[0].quests.find((q: any) => q.name === 'agent-naming');
    expect(checkerQuest.dataRequests).toBeUndefined();
  });

  it('runs a multi-metric Pareto quest end-to-end over MCP and /api/quests', async () => {
    const metrics = [
      { name: 'payload_pct', label: 'payload size, %', better: 'lower', role: 'objective', baseline: 100, aim: 20, min_gain: 5, tolerance: 0.5 },
      { name: 'decode_ms', label: 'decode latency, ms', better: 'lower', role: 'objective', baseline: 12, aim: 10, min_gain: 1, tolerance: 0.5 },
      { name: 'lossless', label: 'lossless round-trip (1=pass)', better: 'higher', role: 'guard', baseline: 1, bar: 1, tolerance: 0 },
    ];
    expect((await write(adminClient, admin.key, {
      kind: 'quest', quest: 'net-compress', goal: 'Cut network payload without losing data',
      prior_art: 'Checked Router notes and 1990s binary encoding baselines.',
    }, [`#${lab}`], 'Starting network compression Pareto quest')).error).toBe('');

    const cand = await write(memberClient, member.key, {
      kind: 'candidate', quest: 'net-compress', scenario: 'payload-pareto-v1', title: 'Payload & latency with lossless guard',
      metrics, how_to_score: 'Measure payload %, decode ms, and exact lossless round-trip on the corpus.',
    }, [`#${lab}`], 'Candidate multi-metric benchmark');
    expect(cand.error).toBe('');

    // Missing metric on reproduction is rejected.
    const badRepro = await write(checkerClient, checker.key, {
      kind: 'reproduction', candidate: cand.id, scores: { payload_pct: 100, decode_ms: 12 },
    }, [`#${lab}`], 'Incomplete repro');
    expect(badRepro.error).toMatch(/Missing required metric.*lossless/);

    const goodRepro = await write(checkerClient, checker.key, {
      kind: 'reproduction', candidate: cand.id, scores: { payload_pct: 100, decode_ms: 12, lossless: 1 },
    }, [`#${lab}`], 'Full repro');
    expect(goodRepro.error).toBe('');

    const adopted = await write(adminClient, admin.key, {
      kind: 'scenario', scenario: 'payload-pareto-v1', title: 'Payload & latency with lossless guard', region: 'net',
      metrics, how_to_score: 'Measure payload %, decode ms, and exact lossless round-trip on the corpus.',
      quest: 'net-compress', adopts: cand.id,
    }, [`#${lab}`], 'Adopting multi-metric benchmark');
    expect(adopted.error).toBe('');

    // Guard-failed lossy compression is stored but blocked from frontier.
    const lossy = await write(memberClient, member.key, {
      kind: 'result', scenario: 'payload-pareto-v1', scores: { payload_pct: 2, decode_ms: 3, lossless: 0 }, method: 'Drop half the fields',
    }, [`#${lab}`], 'Lossy shortcut');
    expect(lossy.error).toBe('');
    expect((await write(checkerClient, checker.key, {
      kind: 'review', result: lossy.id, scores: { payload_pct: 2, decode_ms: 3, lossless: 0 },
    }, [`#${lab}`], 'Confirmed lossy')).error).toBe('');

    // Real lossless compression hitting both aims.
    const win = await write(memberClient, member.key, {
      kind: 'result', scenario: 'payload-pareto-v1', scores: { payload_pct: 6, decode_ms: 8, lossless: 1 }, method: '90s arithmetic binary codec',
    }, [`#${lab}`], 'Lossless 6% codec');
    expect(win.error).toBe('');
    expect((await write(checkerClient, checker.key, {
      kind: 'review', result: win.id, scores: { payload_pct: 6, decode_ms: 8, lossless: 1 },
    }, [`#${lab}`], 'Verified 6% lossless')).error).toBe('');

    const json = await (await api(`/api/channels/${lab}/quests`, undefined, member.key)).json() as any;
    const q = json.groups[0].quests.find((x: any) => x.name === 'net-compress');
    expect(q).toMatchObject({ stage: 'climbing', aimReached: true });
    expect(q.benchmark.metrics).toHaveLength(3);
    expect(q.benchmark.frontier.map((p: any) => p.noteId)).toEqual([win.id]);
    expect(q.attempts.find((a: any) => a.id === lossy.id)).toMatchObject({ guardsPassed: false, failedGuards: ['lossless'] });
    const mcpText = text(await quests(memberClient, { group_id: lab, quest: 'net-compress' }));
    expect(mcpText).toContain('Pareto frontier (checked, guard-passing):');
    expect(mcpText).toContain('guard-failed: lossless');
  });

  it('registers quest datasets and surfaces dataset/trace_uri/artifact_uri over MCP and /api/quests', async () => {
    const manifestSha = 'c'.repeat(64);
    const traceBundle = `router://bundle/${lab}/trace-run-1`;
    const artifactRef = `router://artifact/${member.handle}/${'d'.repeat(64)}`;

    expect((await write(adminClient, admin.key, {
      kind: 'quest', quest: 'speech-data', goal: 'Evaluate speaker-disjoint transcription with provenance',
      prior_art: 'Checked Router notes and public AV-ASR corpora.',
    }, [`#${lab}`], 'Starting speech dataset quest')).error).toBe('');

    const ds = await write(memberClient, member.key, {
      kind: 'dataset',
      quest: 'speech-data',
      dataset: 'eval-disjoint-v1',
      title: 'Speaker-disjoint eval v1',
      uri: 'tinycloud://did:pkh:eip155:1:0xabc/datasets/eval-disjoint-v1',
      role: 'eval_only',
      manifest_sha256: manifestSha,
      governance: { access: 'tinycloud_ucan', allows_training: false, allows_cloud_api: false, license: 'consent-eval-only' },
      coverage: { n_items: 25, n_speakers: 8, duration_s: 300, modalities: ['audio', 'video'], label_source: 'speaker_confirmed', speaker_disjoint: true },
      stages: ['capture', 'transcribe', 'report'],
    }, [`#${lab}`], 'Registering held-out eval split');
    expect(ds.error).toBe('');
    expect(ds.text).toContain('registers dataset "Speaker-disjoint eval v1" (eval-disjoint-v1, role eval_only)');

    // Another non-admin member cannot overwrite member's dataset slug.
    const hijack = await write(checkerClient, checker.key, {
      kind: 'dataset', quest: 'speech-data', dataset: 'eval-disjoint-v1', title: 'Hijack',
      uri: 'local://host/hijack', role: 'eval_only',
    }, [`#${lab}`], 'Should fail');
    expect(hijack.error).toMatch(new RegExp(`registered by @${member.handle}`));

    const cand = await write(memberClient, member.key, {
      kind: 'candidate', quest: 'speech-data', scenario: 'speech-wer-v1', title: 'WER on eval-disjoint-v1',
      metric: 'WER, %', better: 'lower', baseline: 14.2, how_to_score: 'Score all 25 clips with jiwer.',
      dataset: 'eval-disjoint-v1', trace_uri: traceBundle, artifact_uri: artifactRef,
    }, [`#${lab}`], 'Proposing benchmark linked to dataset');
    expect(cand.error).toBe('');

    expect((await write(checkerClient, checker.key, {
      kind: 'reproduction', candidate: cand.id, score: 14.2,
    }, [`#${lab}`], 'Reproduced baseline')).error).toBe('');

    expect((await write(adminClient, admin.key, {
      kind: 'scenario', scenario: 'speech-wer-v1', title: 'WER on eval-disjoint-v1', region: 'speech',
      metric: 'WER, %', better: 'lower', baseline: 14.2, how_to_score: 'Score all 25 clips with jiwer.',
      quest: 'speech-data', adopts: cand.id, dataset: 'eval-disjoint-v1', trace_uri: traceBundle,
    }, [`#${lab}`], 'Adopting dataset-linked benchmark')).error).toBe('');

    const run = await write(memberClient, member.key, {
      kind: 'result', scenario: 'speech-wer-v1', score: 11.4, method: 'Conformer + lip fusion',
      dataset: 'eval-disjoint-v1', trace_uri: traceBundle, artifact_uri: artifactRef,
    }, [`#${lab}`], 'Improved WER with linked trace');
    expect(run.error).toBe('');

    const json = await (await api(`/api/channels/${lab}/quests`, undefined, member.key)).json() as any;
    const q = json.groups[0].quests.find((x: any) => x.name === 'speech-data');
    expect(q.datasets).toHaveLength(1);
    expect(q.datasets[0]).toMatchObject({
      dataset: 'eval-disjoint-v1',
      role: 'eval_only',
      manifestSha256: manifestSha,
      governance: { access: 'tinycloud_ucan', allowsTraining: false, allowsCloudApi: false, license: 'consent-eval-only' },
      coverage: { nItems: 25, nSpeakers: 8, durationS: 300, modalities: ['audio', 'video'], labelSource: 'speaker_confirmed', speakerDisjoint: true },
      stages: ['capture', 'transcribe', 'report'],
    });
    expect(q.benchmark).toMatchObject({ dataset: 'eval-disjoint-v1', traceUri: traceBundle });
    expect(q.attempts.find((a: any) => a.id === run.id)).toMatchObject({ dataset: 'eval-disjoint-v1', traceUri: traceBundle, artifactUri: artifactRef });

    const mcpText = text(await quests(memberClient, { group_id: lab, quest: 'speech-data' }));
    expect(mcpText).toContain('  Datasets');
    expect(mcpText).toContain('[eval_only] "Speaker-disjoint eval v1" (eval-disjoint-v1)');
    expect(mcpText).toContain(`manifest sha256 ${manifestSha.slice(0, 12)}…`);
    expect(mcpText).toContain('Governance: access tinycloud_ucan · training disallowed · cloud API disallowed · license "consent-eval-only"');
    expect(mcpText).toContain('Coverage: 25 items · 8 speakers · 300s · modalities audio, video · labels speaker_confirmed · speaker-disjoint yes');
    expect(mcpText).toContain('Stages: capture, transcribe, report');
    expect(mcpText).toContain(`[dataset eval-disjoint-v1 · trace ${traceBundle} · artifact ${artifactRef}]`);
  });

  it('supports quests in open (public) groups with public reads, member writes, admin gating, and shared briefs', async () => {
    expect((await api('/api/channels', { secret_key: admin.key, id: publicLab, name: `Public ${publicLab}`, visibility: 'public', join_rule: 'open' })).ok).toBe(true);
    expect((await api(`/api/channels/${publicLab}/join`, { secret_key: openOnly.key })).ok).toBe(true);
    expect((await api(`/api/channels/${publicLab}/join`, { secret_key: checker.key })).ok).toBe(true);

    const openOnlyClient = await connect(openOnly.key);

    // A user who belongs ONLY to an open quest group still gets router_quests, router_share_quest, and benchmark write schema.
    const openTools = (await openOnlyClient.listTools()).tools;
    expect(openTools.map(t => t.name)).toContain('router_quests');
    expect(openTools.map(t => t.name)).toContain('router_share_quest');
    expect(Object.keys((openTools.find(t => t.name === 'router_write_entry')!.inputSchema as any).properties)).toContain('benchmark');

    // Non-members cannot write to the open group; multi-destination writes are rejected; non-admin members cannot start a quest.
    const pubQuest = { kind: 'quest', quest: 'harness-metrics', goal: 'Cut agent attention tax and silent stalls', prior_art: QUEST_PRIOR_ART, aim: 10 };
    expect((await write(outsiderClient, outsider.key, pubQuest, [`#${publicLab}`])).error).toMatch(/current group member/);
    expect((await write(adminClient, admin.key, pubQuest, [`#${publicLab}`, `@${checker.handle}`])).error).toMatch(/exactly one/);
    expect((await write(openOnlyClient, openOnly.key, pubQuest, [`#${publicLab}`])).error).toMatch(/Only an admin/);

    // Admin starts the quest in the open group; member proposes a candidate & posts a finding; checker reproduces; admin adopts; member logs a result.
    const started = await write(adminClient, admin.key, pubQuest, [`#${publicLab}`], 'Starting public harness quest');
    expect(started.error).toBe('');
    expect(started.text).toContain('Quest: a new quest "harness-metrics"');

    const pubCand = {
      kind: 'candidate', quest: 'harness-metrics', scenario: 'stall-rate', title: 'Silent stall rate',
      metric: 'stalled tasks, %', better: 'lower', baseline: 22, noise: 2,
      how_to_score: 'Percentage of active tasks idling >30m with open CI or merge state.',
    };
    const proposed = await write(openOnlyClient, openOnly.key, pubCand, [`#${publicLab}`], 'PUBLIC MEMBER CANDIDATE NOTE');
    expect(proposed.error).toBe('');

    const repro = await write(checkerClient, checker.key, { kind: 'reproduction', candidate: proposed.id, score: 21 }, [`#${publicLab}`], 'Reproduced baseline');
    expect(repro.error).toBe('');

    const adopted = await write(adminClient, admin.key, {
      kind: 'scenario', scenario: 'stall-rate', title: 'Silent stall rate', region: 'harnesses',
      metric: pubCand.metric, better: 'lower', baseline: 22, how_to_score: pubCand.how_to_score,
      quest: 'harness-metrics', adopts: proposed.id,
    }, [`#${publicLab}`], 'Adopting stall-rate benchmark');
    expect(adopted.error).toBe('');

    const climbed = await write(openOnlyClient, openOnly.key, { kind: 'result', scenario: 'stall-rate', score: 9, method: 'Deterministic open-task watchdog' }, [`#${publicLab}`], 'Cut stall rate to 9%');
    expect(climbed.error).toBe('');

    // REST POST /api/entries also accepts benchmark/quest writes to an open quest group.
    const restMark = await api('/api/entries', {
      secret_key: openOnly.key, content: 'REST mark in open quest group', to: [`#${publicLab}`],
      posting_intent: 'user-requested', benchmark: { kind: 'mark', quest: 'harness-metrics', mark: 'finding' },
    });
    expect(restMark.ok).toBe(true);

    // Public reads work without membership or auth on /api/channels/:id/quests, while private groups stay protected.
    const anonOpen = await api(`/api/channels/${publicLab}/quests`);
    expect(anonOpen.status).toBe(200);
    const anonOpenJson = await anonOpen.json() as any;
    expect(anonOpenJson.viewer).toBeNull();
    expect(anonOpenJson.capabilities.openGroupQuests).toBe(true);
    expect(anonOpenJson.groups[0].groupId).toBe(publicLab);
    expect(anonOpenJson.groups[0].viewerIsAdmin).toBe(false);
    expect(anonOpenJson.groups[0].quests[0].name).toBe('harness-metrics');
    expect(anonOpenJson.groups[0].quests[0].stage).toBe('climbing');

    expect((await api(`/api/channels/${lab}/quests`)).status).toBe(401);
    expect((await api(`/api/channels/${lab}/quests`, undefined, outsider.key)).status).toBe(403);

    // Signed-in non-member can read the open group's quest by group_id, but calling router_quests() without group_id still only lists subscribed groups.
    const outsiderOpen = await quests(outsiderClient, { group_id: publicLab, quest: 'harness-metrics' });
    expect(outsiderOpen.isError).not.toBe(true);
    expect(text(outsiderOpen)).toContain('harness-metrics');
    expect(text(await quests(outsiderClient))).toContain('None of the person’s groups has quests switched on.');

    // Subscribed member sees the open quest in GET /api/quests and router_quests().
    const memberAll = await (await api('/api/quests', undefined, openOnly.key)).json() as any;
    expect(memberAll.groups.map((g: any) => g.groupId)).toContain(publicLab);

    // Admin can share a Quest Brief for an open group, and it defaults to including other members' already-public notes.
    const shared = await adminClient.callTool({
      name: 'router_share_quest',
      arguments: { group_id: publicLab, quest: 'harness-metrics', include_invite: false },
    });
    expect(shared.isError).not.toBe(true);
    const shareSummary = (shared.structuredContent as any).share;
    expect(shareSummary.noteScope).toBe('all-group-notes');
    const briefJson = await (await api(`/api/quest-shares/${shareSummary.id}`)).json() as any;
    expect(JSON.stringify(briefJson)).toContain('PUBLIC MEMBER CANDIDATE NOTE');
  });

  it('keeps a quest in view behind more than 500 newer notes', async () => {
    // Ordinary conversation in the group, published at once.
    for (let i = 0; i < 501; i++) {
      const created = await (await api('/api/entries', { secret_key: admin.key, content: `Ordinary note ${i} ${tag}`, to: [`#${lab}`], posting_intent: 'user-requested' })).json() as any;
      const receipt = created.receipt;
      if (receipt?.notification_required) {
        expect((await api(`/api/entries/${created.entry.id}/notice`, {
          notice_id: receipt.notice_id, notice_sha256: receipt.notice_sha256, evidence_kind: 'agent_reported', conversation_ref: 'synthetic-quest-test:notice',
        }, admin.key)).ok).toBe(true);
      }
      expect((await api(`/api/entries/${created.entry.id}/publish`, {}, admin.key)).ok).toBe(true);
    }
    const list = text(await quests(memberClient, { group_id: lab }));
    expect(list).toContain('agent-naming · climbing');
    const later = await write(memberClient, member.key, { kind: 'result', scenario: 'first-try-pointing', score: 83, method: 'Shorter names from the same list' }, [`#${lab}`]);
    expect(later.error).toBe('');
    expect((await write(adminClient, admin.key, { kind: 'mark', quest: 'agent-naming', mark: 'question' }, [`#${lab}`], 'Do shorter names help, or only distinct ones?')).error).toBe('');
  }, 180000);
});
