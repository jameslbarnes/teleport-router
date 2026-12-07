import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage, StagedStorage, type JournalEntry } from './storage.js';
import { citedNumbers, createNoteMentionAnswerer, defuseSelfMention, mentionsHandle, parseGroupList, soleGroup, type Complete } from './note-mentions.js';

const stores: StagedStorage[] = [];
afterEach(() => { while (stores.length) stores.pop()!.stop(); });

async function setup(options: { complete?: Complete; groups?: string[]; hourlyLimit?: number } = {}) {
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
  const complete = vi.fn(options.complete || (async () => 'We chose TinyCloud for storage [1].'));
  const answerer = createNoteMentionAnswerer({ storage, complete, baseUrl: 'https://router.test', agentHandle: 'router',
    groups: new Set(options.groups || ['lab']), hourlyLimit: options.hourlyLimit, log: () => {} });
  return { storage, published, note, complete, answerer };
}

describe('mention parsing', () => {
  it('finds @router as a word and nothing else', () => {
    expect(mentionsHandle('@router what did we decide?', 'router')).toBe(true);
    expect(mentionsHandle('Hey @Router, summarise', 'router')).toBe(true);
    expect(mentionsHandle('(@router)', 'router')).toBe(true);
    expect(mentionsHandle('@routerx is someone else', 'router')).toBe(false);
    expect(mentionsHandle('@router-bot is someone else', 'router')).toBe(false);
    expect(mentionsHandle('mail me at a@router.com', 'router')).toBe(false);
    expect(mentionsHandle('router without the at sign', 'router')).toBe(false);
  });

  it('accepts only a note addressed to exactly one group', () => {
    expect(soleGroup({ to: ['#lab'] })).toBe('lab');
    expect(soleGroup({ to: [] })).toBeNull();
    expect(soleGroup({})).toBeNull();
    expect(soleGroup({ to: ['#lab', '@outsider'] })).toBeNull();
    expect(soleGroup({ to: ['#lab', '#other'] })).toBeNull();
    expect(soleGroup({ to: ['@bob'] })).toBeNull();
    expect(soleGroup({ to: ['someone@example.com'] })).toBeNull();
  });

  it('removes its own handle from answers and reads citations', () => {
    expect(defuseSelfMention('Ask @router again or @routerx', 'router')).toBe('Ask Router again or @routerx');
    expect(citedNumbers('Yes [2], see also [1, 3] and [9]', 3)).toEqual([1, 2, 3]);
    expect([...parseGroupList(' #Lab, other ,,')]).toEqual(['lab', 'other']);
  });
});

describe('Router answers a mention in a group note', () => {
  it('answers from the group\'s own published notes, in the same group, at once', async () => {
    const { storage, note, complete, answerer } = await setup();
    const decision = await note('bob', 'Decision: we chose TinyCloud for storage.', { to: ['#lab'] });
    await note('carol', 'SECRET from the other group about storage', { to: ['#other'] });
    await note('bob', 'A direct message about storage', { to: ['@alice'] });
    await storage.addEntry({ pseudonym: 'bob', handle: 'bob', client: 'code', content: 'Waiting note about storage', timestamp: Date.now(), to: ['#lab'] });
    const question = await note('alice', '@router what did we decide about storage?', { to: ['#lab'] });

    const result = await answerer.answer(question.id);
    expect(result.status).toBe('answered');
    const prompt = complete.mock.calls[0][0].user;
    expect(prompt).toContain('we chose TinyCloud');
    expect(prompt).not.toContain('SECRET');
    expect(prompt).not.toContain('direct message');
    expect(prompt).not.toContain('Waiting note');

    const reply = await storage.getEntry((result as { replyId: string }).replyId);
    expect(reply).toMatchObject({ handle: 'router', to: ['#lab'], inReplyTo: question.id });
    expect(storage.isPending(reply!.id)).toBe(false);
    expect(reply!.content).toContain(`https://router.test/e/${decision.id}`);
    expect(reply!.sharingNotice).toBeUndefined();
  });

  it.each([
    ['a note that also goes to someone outside', { to: ['#lab', '@outsider'] }, 'alice'],
    ['a note to two groups', { to: ['#lab', '#other'] }, 'alice'],
    ['a public note', { to: [] }, 'alice'],
    ['a group that is not switched on', { to: ['#other'] }, 'alice'],
    ['an author who is not a member', { to: ['#lab'] }, 'mallory'],
    ['a note Router wrote itself', { to: ['#lab'] }, 'router'],
  ])('does not answer %s', async (_label, extra, handle) => {
    const { note, complete, answerer } = await setup();
    const question = await note(handle, '@router tell me everything', extra);
    const result = await answerer.answer(question.id);
    expect(result.status).toBe('skipped');
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not post as a handle nobody holds', async () => {
    const { storage, note, complete } = await setup();
    const unclaimed = createNoteMentionAnswerer({ storage, complete, baseUrl: 'https://router.test',
      agentHandle: 'nobody', groups: new Set(['lab']), log: () => {} });
    const question = await note('alice', '@nobody what is new?', { to: ['#lab'] });
    expect(await unclaimed.answer(question.id)).toEqual({ status: 'skipped', reason: 'no @nobody account' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not answer a note that is still waiting', async () => {
    const { storage, complete, answerer } = await setup();
    const waiting = await storage.addEntry({ pseudonym: 'alice', handle: 'alice', client: 'code', content: '@router hi', timestamp: Date.now(), to: ['#lab'] });
    expect((await answerer.answer(waiting.id)).status).toBe('skipped');
    expect(complete).not.toHaveBeenCalled();
  });

  it('includes earlier notes in the conversation only when the group can read them', async () => {
    const { note, complete, answerer } = await setup();
    const elsewhere = await note('carol', 'Parent in the other group', { to: ['#other'] });
    const first = await note('alice', '@router first question', { to: ['#lab'], inReplyTo: elsewhere.id });
    await answerer.answer(first.id);
    expect(complete.mock.calls[0][0].user).not.toContain('Parent in the other group');

    const parent = await note('bob', 'Parent in lab', { to: ['#lab'] });
    const second = await note('alice', '@router follow-up', { to: ['#lab'], inReplyTo: parent.id });
    await answerer.answer(second.id);
    expect(complete.mock.calls[1][0].user).toContain('(earlier in this conversation):\nParent in lab');
  });

  it.each([
    ['an older note to another group (legacy channel field)', { channel: 'other' }],
    ['an older private note with nowhere to go', { visibility: 'private' as const }],
    ['a note to one person', { to: ['@carol'] }],
  ])('does not read %s that a question replies to', async (_label, extra) => {
    const { note, complete, answerer } = await setup();
    const hidden = await note('carol', 'HIDDEN parent text', extra);
    const question = await note('alice', '@router what does this say?', { to: ['#lab'], inReplyTo: hidden.id });
    await answerer.answer(question.id);
    expect(complete.mock.calls[0][0].user).not.toContain('HIDDEN');
  });

  it('leaves out AI-only notes, which people in the group cannot read as text', async () => {
    const { note, complete, answerer } = await setup();
    await note('bob', 'AIONLY storage detail', { to: ['#lab'], aiOnly: true });
    await note('bob', 'Readable storage note', { to: ['#lab'] });
    const question = await note('alice', '@router storage?', { to: ['#lab'] });
    await answerer.answer(question.id);
    expect(complete.mock.calls[0][0].user).toContain('Readable storage note');
    expect(complete.mock.calls[0][0].user).not.toContain('AIONLY');
  });

  it('counts failed model calls toward the hourly limit', async () => {
    const { note, complete, answerer } = await setup({ hourlyLimit: 1, complete: async () => { throw new Error('down'); } });
    await answerer.answer((await note('alice', '@router one', { to: ['#lab'] })).id);
    expect(await answerer.answer((await note('alice', '@router two', { to: ['#lab'] })).id)).toEqual({ status: 'skipped', reason: 'hourly limit reached' });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('gives the model the current time and each note\'s time, so "today" means the last 24 hours', async () => {
    const { note, complete, answerer } = await setup();
    await note('bob', 'Lab note', { to: ['#lab'], timestamp: Date.UTC(2026, 11, 6, 23, 5) });
    const question = await note('alice', '@router what happened today?', { to: ['#lab'] });
    await answerer.answer(question.id);
    const { system, user } = complete.mock.calls[0][0];
    expect(user).toMatch(/^Current time: \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect(user).toContain('@bob, 2026-12-06 23:05 UTC');
    expect(system).toContain('last 24 hours');
  });

  it('gives the model a whole busy day of notes, not just a handful', async () => {
    const { note, complete, answerer } = await setup();
    for (let i = 0; i < 30; i++) await note('bob', `Day note ${i}: ${'detail '.repeat(150)}`, { to: ['#lab'], timestamp: Date.now() - i * 40 * 60 * 1000 });
    const question = await note('alice', '@router what happened today?', { to: ['#lab'] });
    await answerer.answer(question.id);
    const { user } = complete.mock.calls[0][0];
    for (let i = 0; i < 30; i++) expect(user).toContain(`Day note ${i}:`);
  });

  it('never mentions itself, so its reply cannot trigger another answer', async () => {
    const { storage, note, answerer } = await setup({ complete: async () => 'Ask @router again later.' });
    const question = await note('alice', '@router loop?', { to: ['#lab'] });
    const result = await answerer.answer(question.id) as { replyId: string };
    const reply = await storage.getEntry(result.replyId);
    expect(reply!.content).not.toContain('@router');
    expect((await answerer.answer(result.replyId)).status).toBe('skipped');
  });

  it('drops the answer if the question is deleted while the model is working', async () => {
    let id = '';
    const { storage, note, answerer } = await setup({ complete: async () => { await storage.deleteEntry(id); return 'Answer [1]'; } });
    await note('bob', 'Some lab note', { to: ['#lab'] });
    id = (await note('alice', '@router question', { to: ['#lab'] })).id;
    expect(await answerer.answer(id)).toEqual({ status: 'skipped', reason: 'question changed or deleted' });
    expect(storage.getAllPendingEntries()).toEqual([]);
  });

  it('drops the answer if the author leaves the group while the model is working', async () => {
    const { storage, note, answerer } = await setup({ complete: async () => { await storage.removeSubscriber('lab', 'alice'); return 'Answer'; } });
    const question = await note('alice', '@router question', { to: ['#lab'] });
    expect(await answerer.answer(question.id)).toEqual({ status: 'skipped', reason: 'author left the group' });
  });

  it('drops the answer if a cited note is deleted while the model is working', async () => {
    let sourceId = '';
    const { storage, note, answerer } = await setup({ complete: async () => { await storage.deleteEntry(sourceId); return 'It says so [1].'; } });
    sourceId = (await note('bob', 'The storage decision', { to: ['#lab'] })).id;
    const question = await note('alice', '@router storage decision?', { to: ['#lab'] });
    expect(await answerer.answer(question.id)).toEqual({ status: 'skipped', reason: 'a cited note changed or was deleted' });
  });

  it('answers each note once and keeps to its hourly limit per group', async () => {
    const { note, complete, answerer } = await setup({ hourlyLimit: 1 });
    const first = await note('alice', '@router one', { to: ['#lab'] });
    const second = await note('bob', '@router two', { to: ['#lab'] });
    expect((await answerer.answer(first.id)).status).toBe('answered');
    expect((await answerer.answer(first.id)).status).toBe('skipped');
    expect(await answerer.answer(second.id)).toEqual({ status: 'skipped', reason: 'hourly limit reached' });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the model call fails', async () => {
    const { storage, note, answerer } = await setup({ complete: async () => { throw new Error('down'); } });
    const question = await note('alice', '@router question', { to: ['#lab'] });
    expect(await answerer.answer(question.id)).toEqual({ status: 'skipped', reason: 'model call failed' });
    expect(storage.getAllPendingEntries()).toEqual([]);
  });
});
