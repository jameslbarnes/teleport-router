import { describe, expect, it } from 'vitest';
import type { JournalEntry } from './storage.js';
import { defuseSelfMention, mentionsHandle, roomCanRead, roomOf, type Room } from './room.js';

const note = (extra: Partial<JournalEntry> = {}): JournalEntry =>
  ({ id: 'n1', pseudonym: 'bob', handle: 'bob', client: 'code', content: 'text', timestamp: 1, ...extra });
const lab: Room = { kind: 'group', groupId: 'lab' };
const pub: Room = { kind: 'public' };
const none = () => false;

describe('roomCanRead', () => {
  it('lets a group room read its own notes and public notes', () => {
    expect(roomCanRead(note({ to: ['#lab'] }), lab, none)).toBe(true);
    expect(roomCanRead(note({ to: ['#LAB'] }), lab, none)).toBe(true);
    expect(roomCanRead(note({ channel: 'lab' }), lab, none)).toBe(true);
    expect(roomCanRead(note(), lab, none)).toBe(true);
  });

  it('keeps out other groups, direct notes, addresses and older private notes', () => {
    expect(roomCanRead(note({ to: ['#other'] }), lab, none)).toBe(false);
    expect(roomCanRead(note({ channel: 'other' }), lab, none)).toBe(false);
    expect(roomCanRead(note({ to: ['@carol'] }), lab, none)).toBe(false);
    expect(roomCanRead(note({ to: ['a@example.com'] }), lab, none)).toBe(false);
    expect(roomCanRead(note({ visibility: 'private' }), lab, none)).toBe(false);
  });

  it('lets the public room read public notes only', () => {
    expect(roomCanRead(note(), pub, none)).toBe(true);
    expect(roomCanRead(note({ to: ['#lab'] }), pub, none)).toBe(false);
    expect(roomCanRead(note({ to: ['@carol'] }), pub, none)).toBe(false);
  });

  it('never reads waiting or AI-only notes', () => {
    expect(roomCanRead(note({ to: ['#lab'] }), lab, () => true)).toBe(false);
    expect(roomCanRead(note({ to: ['#lab'], aiOnly: true }), lab, none)).toBe(false);
    expect(roomCanRead(note({ aiOnly: true }), pub, none)).toBe(false);
  });
});

describe('roomOf', () => {
  it('finds a single group or the public notebook', () => {
    expect(roomOf({ to: ['#Lab'] })).toEqual(lab);
    expect(roomOf({ to: [] })).toEqual(pub);
    expect(roomOf({})).toEqual(pub);
  });

  it('has no room for notes with more than one audience', () => {
    expect(roomOf({ to: ['#lab', '@outsider'] })).toBeNull();
    expect(roomOf({ to: ['#lab', '#other'] })).toBeNull();
    expect(roomOf({ to: ['@bob'] })).toBeNull();
    expect(roomOf({ to: ['someone@example.com'] })).toBeNull();
    expect(roomOf({ channel: 'lab' })).toBeNull();
    expect(roomOf({ visibility: 'private' })).toBeNull();
  });
});

describe('mentions', () => {
  it('finds @router as a word and nothing else', () => {
    expect(mentionsHandle('@router what did we decide?', 'router')).toBe(true);
    expect(mentionsHandle('Hey @Router, summarise', 'router')).toBe(true);
    expect(mentionsHandle('(@router)', 'router')).toBe(true);
    expect(mentionsHandle('@routerx is someone else', 'router')).toBe(false);
    expect(mentionsHandle('@router-bot is someone else', 'router')).toBe(false);
    expect(mentionsHandle('mail me at a@router.com', 'router')).toBe(false);
    expect(mentionsHandle('router without the at sign', 'router')).toBe(false);
  });

  it('removes its own handle from answers', () => {
    expect(defuseSelfMention('Ask @router again or @routerx', 'router')).toBe('Ask Router again or @routerx');
  });
});
