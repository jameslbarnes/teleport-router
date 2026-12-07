import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage, StagedStorage, type JournalEntry } from './storage.js';
import { citedIds, createRoomAgent, parseRooms, scriptedModel, type CreateMessage, type RoomAgentOptions } from './room-agent.js';
import { roomCanRead, type Room } from './room.js';

const stores: StagedStorage[] = [];
afterEach(() => { while (stores.length) stores.pop()!.stop(); });

const reply = (content: unknown[], stop: string): Anthropic.Message => ({
  id: 'msg', type: 'message', role: 'assistant', model: 'test', content: content as Anthropic.ContentBlock[],
  stop_reason: stop as Anthropic.Message['stop_reason'], stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } as Anthropic.Usage,
});
const text = (t: string) => reply([{ type: 'text', text: t }], 'end_turn');
const toolUse = (name: string, input: unknown, id = 't1') => reply([{ type: 'tool_use', id, name, input }], 'tool_use');

async function setup(options: Partial<Omit<RoomAgentOptions, 'model'>> & { respond?: CreateMessage } = {}) {
  const published = new MemoryStorage();
  const storage = new StagedStorage(3600000, published, 'https://router.test');
  stores.push(storage);
  await storage.createUser({ handle: 'router', secretKeyHash: 'hash-router' });
  await storage.createChannel({ id: 'lab', name: 'Private lab', visibility: 'private', joinRule: 'invite', createdBy: 'bob', createdAt: 1, skills: [],
    subscribers: [{ handle: 'bob', role: 'admin', joinedAt: 1 }, { handle: 'alice', role: 'member', joinedAt: 1 }] });
  await storage.createChannel({ id: 'other', name: 'Other group', visibility: 'private', joinRule: 'invite', createdBy: 'carol', createdAt: 1, skills: [],
    subscribers: [{ handle: 'carol', role: 'admin', joinedAt: 1 }, { handle: 'alice', role: 'member', joinedAt: 1 }] });
  const note = (handle: string, content: string, extra: Partial<JournalEntry> = {}) =>
    published.addEntry({ pseudonym: handle, handle, client: 'code', content, timestamp: Date.now(), ...extra });

  // A stand-in room session: its search returns what the room can read, as the real one does.
  const rooms: Room[] = [];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const openRoom = vi.fn(async (room: Room) => {
    rooms.push(room);
    return {
      listTools: async () => [
        { name: 'router_search', description: 'Search', inputSchema: { type: 'object' } },
        { name: 'router_get_entry', description: 'Read', inputSchema: { type: 'object' } },
      ],
      callTool: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        const visible = (await published.getEntries(100)).filter(e => roomCanRead(e, room, id => storage.isPending(id)));
        return { text: visible.map(e => `[note:${e.id}] @${e.handle}: ${e.content}`).join('\n'), isError: false };
      },
      close: async () => {},
    };
  });
  const { respond, ...rest } = options;
  const createMessage = vi.fn(respond || (async () => text('We chose TinyCloud.')));
  const agent = createRoomAgent({
    storage, openRoom, createMessage, baseUrl: 'https://router.test', agentHandle: 'router',
    groups: new Set(['lab']), publicOn: false, model: 'test-model', log: () => {}, ...rest,
  });
  return { storage, published, note, agent, createMessage, openRoom, rooms, calls };
}

describe('settings', () => {
  it('reads rooms and citations', () => {
    expect(parseRooms(' #Lab, public ,,other')).toEqual({ groups: new Set(['lab', 'other']), allGroups: false, publicOn: true });
    expect(parseRooms('*')).toEqual({ groups: new Set(), allGroups: true, publicOn: false });
    expect(parseRooms(undefined)).toEqual({ groups: new Set(), allGroups: false, publicOn: false });
    expect(citedIds('Yes [note:a1], see [note:b2] and [note:a1]')).toEqual(['a1', 'b2']);
  });
});

describe('Router answers where it is asked', () => {
  it('searches with its tools in the group room and posts the answer there at once', async () => {
    let decisionId = '';
    const { storage, note, agent, rooms, calls, createMessage } = await setup({
      respond: async (params) => params.messages.length === 1
        ? toolUse('router_search', { query: 'storage' })
        : text(`We chose TinyCloud [note:${decisionId}].`),
    });
    decisionId = (await note('bob', 'Decision: we chose TinyCloud for storage.', { to: ['#lab'] })).id;
    await note('carol', 'SECRET from the other group', { to: ['#other'] });
    await note('bob', 'A direct note', { to: ['@alice'] });
    const question = await note('alice', '@router what did we decide about storage?', { to: ['#lab'] });

    const result = await agent.answer(question.id);
    expect(result).toMatchObject({ status: 'answered', room: { kind: 'group', groupId: 'lab' }, toolCalls: 1 });
    expect(rooms).toEqual([{ kind: 'group', groupId: 'lab' }]);
    expect(calls).toEqual([{ name: 'router_search', args: { query: 'storage' } }]);
    const toolResult = JSON.stringify(createMessage.mock.calls[1][0].messages[2]);
    expect(toolResult).toContain('we chose TinyCloud');
    expect(toolResult).not.toContain('SECRET');
    expect(toolResult).not.toContain('direct note');
    expect(createMessage.mock.calls[0][0].system).toContain('#lab');
    expect(createMessage.mock.calls[0][0].tools!.map(t => t.name)).toEqual(['router_search', 'router_get_entry']);

    const posted = await storage.getEntry((result as { replyId: string }).replyId);
    expect(posted).toMatchObject({ handle: 'router', to: ['#lab'], visibility: 'private', inReplyTo: question.id });
    expect(storage.isPending(posted!.id)).toBe(false);
    expect(posted!.sharingNotice).toBeUndefined();
    expect(posted!.content).toBe(`We chose TinyCloud [1].\n\nSources:\n[1] @bob: https://router.test/e/${decisionId}`);
  });

  it('links only cited notes the room can read, and drops other citations', async () => {
    const ids: string[] = [];
    const { storage, note, agent } = await setup({ respond: async () => text(`One [note:${ids[0]}], two [note:${ids[1]}], three [note:nosuch].`) });
    ids.push((await note('bob', 'Lab note', { to: ['#lab'] })).id);
    ids.push((await note('carol', 'Other group note', { to: ['#other'] })).id);
    const result = await agent.answer((await note('alice', '@router hi', { to: ['#lab'] })).id) as { replyId: string };
    const content = (await storage.getEntry(result.replyId))!.content;
    expect(content).toContain(`https://router.test/e/${ids[0]}`);
    expect(content).not.toContain(ids[1]);
    expect(content).toMatch(/^One \[1\], two, three\./);
  });

  it.each([
    ['a note that also goes to someone outside', { to: ['#lab', '@outsider'] }, 'alice'],
    ['a note to two groups', { to: ['#lab', '#other'] }, 'alice'],
    ['a public note while public answers are off', { to: [] }, 'alice'],
    ['a group that is not switched on', { to: ['#other'] }, 'alice'],
    ['an author who is not a member', { to: ['#lab'] }, 'mallory'],
    ['a note Router wrote itself', { to: ['#lab'] }, 'router'],
  ])('does not answer %s', async (_label, extra, handle) => {
    const { note, agent, createMessage, openRoom } = await setup();
    const result = await agent.answer((await note(handle, '@router tell me everything', extra)).id);
    expect(result.status).toBe('skipped');
    expect(createMessage).not.toHaveBeenCalled();
    expect(openRoom).not.toHaveBeenCalled();
  });

  it('answers in every group when switched on for all, still only for members', async () => {
    const { note, agent, rooms } = await setup({ groups: new Set(), allGroups: true });
    expect((await agent.answer((await note('alice', '@router hi', { to: ['#other'] })).id)).status).toBe('answered');
    expect(rooms).toEqual([{ kind: 'group', groupId: 'other' }]);
    expect(await agent.answer((await note('bob', '@router hi', { to: ['#other'] })).id)).toEqual({ status: 'skipped', reason: 'author is not a member' });
    expect((await agent.answer((await note('alice', '@router hi')).id)).status).toBe('skipped');
  });

  it('keeps to an overall hourly limit across groups', async () => {
    const { note, agent } = await setup({ groups: new Set(), allGroups: true, totalHourlyLimit: 1, roomHourlyLimit: 1 });
    expect((await agent.answer((await note('alice', '@router one', { to: ['#lab'] })).id)).status).toBe('answered');
    expect(await agent.answer((await note('alice', '@router two', { to: ['#other'] })).id)).toEqual({ status: 'skipped', reason: 'overall hourly limit reached' });
  });

  it('does not answer a note that is still waiting', async () => {
    const { storage, agent, createMessage } = await setup();
    const waiting = await storage.addEntry({ pseudonym: 'alice', handle: 'alice', client: 'code', content: '@router hi', timestamp: Date.now(), to: ['#lab'] });
    expect((await agent.answer(waiting.id)).status).toBe('skipped');
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('does not post as a handle nobody holds', async () => {
    const { storage, note, createMessage } = await setup();
    const unclaimed = createRoomAgent({ storage, openRoom: vi.fn(), createMessage, baseUrl: 'https://router.test', agentHandle: 'nobody',
      groups: new Set(['lab']), publicOn: false, model: 'm', log: () => {} });
    expect(await unclaimed.answer((await note('alice', '@nobody hi', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'no @nobody account' });
  });

  it('answers in public only after the public review says ok, in a public reply', async () => {
    for (const [verdict, expected] of [['ok', 'answered'], ['hold', 'skipped'], ['block', 'skipped'], ['unavailable', 'skipped']] as const) {
      const { storage, note, agent, rooms } = await setup({ publicOn: true, reviewPublic: async () => verdict });
      const result = await agent.answer((await note('alice', '@router what is new?')).id);
      expect(result.status).toBe(expected);
      expect(rooms).toEqual([{ kind: 'public' }]);
      if (result.status === 'answered') {
        expect(await storage.getEntry(result.replyId)).toMatchObject({ to: [], visibility: 'public', handle: 'router' });
      } else {
        expect(storage.getAllPendingEntries()).toEqual([]);
      }
    }
  });

  it('keeps public answers to a few per person per hour', async () => {
    const { note, agent } = await setup({ publicOn: true, reviewPublic: async () => 'ok', publicPersonHourlyLimit: 1 });
    expect((await agent.answer((await note('alice', '@router one')).id)).status).toBe('answered');
    expect(await agent.answer((await note('alice', '@router two')).id)).toEqual({ status: 'skipped', reason: 'hourly limit reached for this person' });
    expect((await agent.answer((await note('bob', '@router three')).id)).status).toBe('answered');
  });

  it('gives earlier notes in the conversation only when the room can read them', async () => {
    const { note, agent, createMessage } = await setup();
    const elsewhere = await note('carol', 'Parent in the other group', { to: ['#other'] });
    await agent.answer((await note('alice', '@router first', { to: ['#lab'], inReplyTo: elsewhere.id })).id);
    expect(createMessage.mock.calls[0][0].messages[0].content).not.toContain('Parent in the other group');

    const parent = await note('bob', 'Parent in lab', { to: ['#lab'] });
    await agent.answer((await note('alice', '@router follow-up', { to: ['#lab'], inReplyTo: parent.id })).id);
    expect(createMessage.mock.calls[1][0].messages[0].content).toContain('Parent in lab');
  });

  it('stops tools after the limit and asks for an answer without them', async () => {
    const { note, agent, createMessage, calls } = await setup({
      maxToolCalls: 2,
      respond: async (params) => params.tool_choice ? text('Done.') : toolUse('router_search', { query: 'x' }, `t${params.messages.length}`),
    });
    const result = await agent.answer((await note('alice', '@router dig deep', { to: ['#lab'] })).id);
    expect(result).toMatchObject({ status: 'answered', toolCalls: 2 });
    expect(calls).toHaveLength(2);
    expect(createMessage.mock.calls.at(-1)![0].tool_choice).toEqual({ type: 'none' });
  });

  it('passes the model its whole reply back, thinking included', async () => {
    const thinking = { type: 'thinking', thinking: 'hmm', signature: 'sig' };
    const { note, agent, createMessage } = await setup({
      respond: async (params) => params.messages.length === 1
        ? reply([thinking, { type: 'tool_use', id: 't1', name: 'router_search', input: {} }], 'tool_use')
        : text('Done.'),
    });
    await agent.answer((await note('alice', '@router q', { to: ['#lab'] })).id);
    expect(createMessage.mock.calls[1][0].messages[1].content).toEqual([thinking, { type: 'tool_use', id: 't1', name: 'router_search', input: {} }]);
  });

  it('stays quiet when the model declines or fails, and counts the attempt', async () => {
    const declined = await setup({ respond: async () => reply([], 'refusal') });
    expect(await declined.agent.answer((await declined.note('alice', '@router q', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'model declined' });

    const failing = await setup({ roomHourlyLimit: 1, respond: async () => { throw new Error('down'); } });
    expect(await failing.agent.answer((await failing.note('alice', '@router one', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'agent failed' });
    expect(await failing.agent.answer((await failing.note('alice', '@router two', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'hourly limit reached' });
    expect(failing.createMessage).toHaveBeenCalledTimes(1);
    expect(failing.storage.getAllPendingEntries()).toEqual([]);
  });

  it('drops the answer if the question is deleted while the agent works', async () => {
    let id = '';
    const { storage, note, agent } = await setup({ respond: async () => { await storage.deleteEntry(id); return text('Answer'); } });
    id = (await note('alice', '@router question', { to: ['#lab'] })).id;
    expect(await agent.answer(id)).toEqual({ status: 'skipped', reason: 'question changed or deleted' });
    expect(storage.getAllPendingEntries()).toEqual([]);
  });

  it('drops the answer if the author leaves the group while the agent works', async () => {
    const { storage, note, agent } = await setup({ respond: async () => { await storage.removeSubscriber('lab', 'alice'); return text('Answer'); } });
    expect(await agent.answer((await note('alice', '@router question', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'author left the group' });
  });

  it('leaves out a cited note deleted while the agent works', async () => {
    let sourceId = '';
    const { storage, note, agent } = await setup({ respond: async () => { await storage.deleteEntry(sourceId); return text(`It says so [note:${sourceId}].`); } });
    sourceId = (await note('bob', 'The storage decision', { to: ['#lab'] })).id;
    const result = await agent.answer((await note('alice', '@router storage?', { to: ['#lab'] })).id) as { replyId: string };
    const content = (await storage.getEntry(result.replyId))!.content;
    expect(content).toBe('It says so.');
  });

  it('drops the answer if a note it read is deleted while the agent works', async () => {
    let sourceId = '';
    const { storage, note, agent } = await setup({
      respond: async (params) => {
        if (params.messages.length === 1) return toolUse('router_search', {});
        await storage.deleteEntry(sourceId);
        return text(`It says so [note:${sourceId}].`);
      },
    });
    sourceId = (await note('bob', 'The storage decision', { to: ['#lab'] })).id;
    expect(await agent.answer((await note('alice', '@router storage?', { to: ['#lab'] })).id))
      .toEqual({ status: 'skipped', reason: 'a cited note was deleted or hidden' });
    expect(storage.getAllPendingEntries()).toEqual([]);
  });

  it('does not answer an AI-only question, which people in the room cannot read', async () => {
    const { note, agent, createMessage } = await setup({ publicOn: true, reviewPublic: async () => 'ok' });
    expect(await agent.answer((await note('alice', '@router q', { to: ['#lab'], aiOnly: true })).id)).toEqual({ status: 'skipped', reason: 'AI-only note' });
    expect(await agent.answer((await note('alice', '@router q', { aiOnly: true })).id)).toEqual({ status: 'skipped', reason: 'AI-only note' });
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('answers once when the same note arrives twice at the same time', async () => {
    const { note, agent, createMessage } = await setup();
    const question = await note('alice', '@router once', { to: ['#lab'] });
    const results = await Promise.all([agent.answer(question.id), agent.answer(question.id)]);
    expect(results.map(r => r.status).sort()).toEqual(['answered', 'skipped']);
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it('answers each note once, keeps to its hourly limit, and never mentions itself', async () => {
    const { storage, note, agent, createMessage } = await setup({ roomHourlyLimit: 1, respond: async () => text('Ask @router again later.') });
    const first = await note('alice', '@router one', { to: ['#lab'] });
    const result = await agent.answer(first.id) as { replyId: string };
    expect((await storage.getEntry(result.replyId))!.content).toBe('Ask Router again later.');
    expect((await agent.answer(first.id)).status).toBe('skipped');
    expect(await agent.answer((await note('bob', '@router two', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'hourly limit reached' });
    expect((await agent.answer(result.replyId)).status).toBe('skipped');
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it('runs end to end with the scripted stand-in model', async () => {
    const { storage, note, agent, calls } = await setup({ respond: scriptedModel() });
    const target = await note('bob', 'Readable lab note', { to: ['#lab'] });
    const result = await agent.answer((await note('alice', `@router read ${target.id}`, { to: ['#lab'] })).id) as { replyId: string };
    expect(calls.map(c => c.name)).toEqual(['router_search', 'router_get_entry']);
    expect((await storage.getEntry(result.replyId))!.content).toContain('Readable lab note');
  });
});
