/**
 * Rooms: where a note was written, and what everyone there can read.
 *
 * Router has one agent identity, @router. When someone asks it something, it answers inside
 * the room the question was asked in: one group, or the public notebook. For that answer its
 * tools run in a room session (createMCPServer with a room), and every note they return must
 * pass roomCanRead: readable by everyone in the room. @router's own wider access (its groups,
 * notes addressed to it, moderator tools) does not apply in a room session.
 *
 *  - Group room: the group's published notes (including older ones that use the `channel`
 *    field) and public notes.
 *  - Public room: public notes only.
 *  In both, waiting notes and AI-only notes are left out: the answer is written for people,
 *  and people in the room cannot read either.
 */

import type { JournalEntry } from './storage.js';
import { isEntryAiOnly, normalizeEntry } from './delivery.js';
import { hasPublicAudience } from './public-views.js';

export type Room = { kind: 'group'; groupId: string } | { kind: 'public' };

/** The tools a room session offers: reading only. Router posts the answer itself. */
export const ROOM_TOOLS = new Set(['router_search', 'router_get_entry', 'router_get_artifact']);

export function roomLabel(room: Room): string {
  return room.kind === 'group' ? `#${room.groupId}` : 'the public notebook';
}

/** Whether everyone in the room may read this note as text. */
export function roomCanRead(entry: JournalEntry, room: Room, isPending: (id: string) => boolean): boolean {
  if (isPending(entry.id)) return false;
  const normalized = normalizeEntry(entry);
  if (isEntryAiOnly(normalized)) return false;
  if (hasPublicAudience(entry)) return true;
  if (room.kind !== 'group') return false;
  return (normalized.to || []).some(d => d.trim().toLowerCase() === `#${room.groupId}`);
}

/**
 * The room a note was written in, if Router could answer there: a note to exactly one group and
 * nowhere else, or a public note. A note that also goes to a person, an address or a second group
 * has no single room, so an answer could not be kept to everyone who saw the question.
 */
export function roomOf(entry: Pick<JournalEntry, 'to' | 'channel' | 'visibility'>): Room | null {
  if (hasPublicAudience(entry as JournalEntry)) return { kind: 'public' };
  if (entry.channel) return null;
  const to = entry.to || [];
  if (to.length !== 1) return null;
  const match = /^#([a-z0-9][a-z0-9_-]*)$/i.exec(to[0].trim());
  return match ? { kind: 'group', groupId: match[1].toLowerCase() } : null;
}

/** Same shape as a Router handle: lowercase letters, digits, dashes and underscores. */
export function mentionsHandle(text: string, handle: string): boolean {
  const escaped = handle.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!escaped) return false;
  return new RegExp(`(^|[^a-z0-9_@-])@${escaped}(?![a-z0-9_-])`, 'i').test(text);
}

/** Replace Router's own @handle in its answer, so an answer can never ask Router again. */
export function defuseSelfMention(text: string, handle: string): string {
  const escaped = handle.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return text.replace(new RegExp(`@${escaped}(?![a-z0-9_-])`, 'gi'), 'Router');
}
