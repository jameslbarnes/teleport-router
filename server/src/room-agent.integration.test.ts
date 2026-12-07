import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateSecretKey } from './identity.js';

// Router's agent answers @mentions with the ordinary reading tools, in a room session. This runs the
// real server with the scripted stand-in model, whose answer repeats everything its tools returned,
// so the answer shows exactly what the room session let it read. The agent's own account belongs to
// another group and has a direct note addressed to it: neither may reach an answer in the asker's group.
const port = 15000 + Math.floor(Math.random() * 5000);
const base = `http://127.0.0.1:${port}`;
const tag = Date.now().toString(36).slice(-6);
const word = `zr${tag}marker`;
const asker = { key: generateSecretKey(), handle: `ask${tag}` };
const bot = { key: generateSecretKey(), handle: `bot${tag}` };
const group = `lab-${tag}`;
const botGroup = `botg-${tag}`;
const texts = {
  group: `Group note ${word}`,
  public: `Public note ${word}`,
  direct: `Direct note to the agent ${word}`,
  botGroup: `Note in the agent's own group ${word}`,
  waiting: `Waiting group note ${word}`,
};
const ids: Record<string, string> = {};
let child: ChildProcess;

async function api(path: string, body?: unknown, key?: string) {
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function write(user: { key: string }, content: string, to: string[], publish = true): Promise<string> {
  const res = await api('/api/entries', { secret_key: user.key, content, to, posting_intent: 'user-requested' });
  expect(res.ok).toBe(true);
  const notice = (await res.json()).receipt;
  if (!publish) return notice.entry_id;
  if (notice.notification_required) {
    expect((await api(`/api/entries/${notice.entry_id}/notice`, {
      notice_id: notice.notice_id, notice_sha256: notice.notice_sha256,
      evidence_kind: 'agent_reported', conversation_ref: 'room-agent-test:notice',
    }, user.key)).ok).toBe(true);
  }
  expect((await api(`/api/entries/${notice.entry_id}/publish`, {}, user.key)).ok).toBe(true);
  return notice.entry_id;
}

/** Router's answer to a question, as the asker sees it. */
async function answerTo(questionId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const res = await api(`/api/entries/${bot.handle}?key=${encodeURIComponent(asker.key)}`);
    const found = ((await res.json()).entries || []).find((e: { inReplyTo?: string }) => e.inReplyTo === questionId);
    if (found) return found.content as string;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`No answer to ${questionId}`);
}

describe('Router answers in a room with room-limited tools', () => {
  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env, PORT: String(port), BASE_URL: base, NODE_ENV: 'test', STAGED_STORAGE: '', TINYCLOUD_GROUPS: 'memory', TINYCLOUD_AUTHORS: '',
        MODERATOR_URL: '', TELEGRAM_BOT_TOKEN: '', MATRIX_HOMESERVER_URL: '', MATRIX_SERVER_URL: '', ANTHROPIC_API_KEY: '',
        ROUTER_AGENT_ROOMS: group, ROUTER_AGENT_HANDLE: bot.handle, ROUTER_AGENT_SCRIPTED: '1',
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
    if (!ready) throw new Error(`Room agent test server did not start (exit ${child.exitCode}): ${startupOutput}`);

    for (const user of [asker, bot]) expect((await api('/api/identity/register', { secret_key: user.key, handle: user.handle })).ok).toBe(true);
    for (const [owner, id] of [[asker, group], [bot, botGroup]] as const) {
      expect((await api('/api/channels', { secret_key: owner.key, id, name: 'Test group', visibility: 'private', join_rule: 'invite', storage: 'router' })).ok).toBe(true);
    }
    ids.group = await write(asker, texts.group, [`#${group}`]);
    ids.public = await write(asker, texts.public, []);
    ids.direct = await write(asker, texts.direct, [`@${bot.handle}`]);
    ids.botGroup = await write(bot, texts.botGroup, [`#${botGroup}`]);
    ids.waiting = await write(asker, texts.waiting, [`#${group}`], false);
  }, 35000);

  afterAll(() => { child?.kill(); });

  it('searches and reads only what everyone in the group can read', async () => {
    const question = await write(asker, `@${bot.handle} what is new? read ${ids.direct}`, [`#${group}`]);
    const answer = await answerTo(question);
    expect(answer).toContain(texts.group);
    expect(answer).toContain(texts.public);
    expect(answer).not.toContain(texts.direct);
    expect(answer).not.toContain(texts.botGroup);
    expect(answer).not.toContain(texts.waiting);
    expect(answer).not.toContain(`@${bot.handle}`);
  }, 30000);

  it('cannot read a note in a group the agent belongs to, even by its ID', async () => {
    const question = await write(asker, `@${bot.handle} read ${ids.botGroup}`, [`#${group}`]);
    const answer = await answerTo(question);
    expect(answer).toContain(`Entry not found: ${ids.botGroup}`);
    expect(answer).not.toContain(texts.botGroup);
  }, 30000);

  it('refuses to search another group, even one the agent belongs to', async () => {
    const question = await write(asker, `@${bot.handle} search #${botGroup}`, [`#${group}`]);
    const answer = await answerTo(question);
    expect(answer).toContain(`Only #${group} can be read while answering there`);
    expect(answer).not.toContain(texts.botGroup);
  }, 30000);

  it('searches its own group by name', async () => {
    const question = await write(asker, `@${bot.handle} search #${group}`, [`#${group}`]);
    const answer = await answerTo(question);
    expect(answer).toContain(texts.group);
    expect(answer).not.toContain(texts.waiting);
  }, 30000);

  it('does not answer where it is not switched on', async () => {
    const question = await write(asker, `@${bot.handle} anyone?`, []);
    await new Promise(r => setTimeout(r, 1500));
    const res = await api(`/api/entries/${bot.handle}?key=${encodeURIComponent(asker.key)}`);
    expect(((await res.json()).entries || []).some((e: { inReplyTo?: string }) => e.inReplyTo === question)).toBe(false);
  }, 30000);
});
