import type { ConversationKey, ConversationKind } from "../shared/contracts.js";

/**
 * Pure pieces of the messaging view: Router notes in, conversations out. No I/O here.
 *
 * Router entries are untrusted data. `toEntry` keeps only known fields of the right type, with bounded
 * sizes, before anything else looks at them.
 */
export interface Entry {
  id: string;
  ts: number;
  handle?: string;
  pseudonym: string;
  text: string;
  /** Destinations as written: @handles, #groups, emails. Empty means public. */
  to: string[];
  channel?: string;
  inReplyTo?: string;
  aiOnly: boolean;
  topics: string[];
  model?: string;
  tags: string[];
  publishAt?: number;
  /** Held for moderator review. */
  held: boolean;
  /** Legacy `visibility: private` with no destinations: only its author can read it. */
  private: boolean;
  /** The sharing notice of the author's own waiting note. */
  notice?: { id: string; sha256: string; recorded: boolean };
  /** Other people's agents that read this note via search or get. */
  readLikes?: { count: number; readers: string[]; totalReads: number };
}

export interface Me { handle: string; pseudonym: string; name?: string; email?: string }
export interface Group { id: string; name: string; description?: string; members: number; private: boolean }

type Raw = Record<string, unknown>;
const str = (value: unknown, max: number) => typeof value === "string" && value ? value.slice(0, max) : undefined;
const strs = (value: unknown, max: number, each = 320) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, max).map(item => item.trim().slice(0, each)) : [];
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const HANDLE = /^[a-z][a-z0-9_]{2,14}$/;
export const GROUP_ID = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

export function toEntry(raw: unknown): Entry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Raw, id = str(entry.id, 200), ts = finite(entry.timestamp);
  if (!id || ts === undefined) return null;
  const notice = entry.sharingNotice && typeof entry.sharingNotice === "object" ? entry.sharingNotice as Raw : null;
  const noticeId = notice ? str(notice.id, 100) : undefined, sha = notice ? str(notice.sha256, 64) : undefined;
  const rawLikes = entry.readLikes && typeof entry.readLikes === "object" && !Array.isArray(entry.readLikes) ? entry.readLikes as Raw : null;
  const likeCount = rawLikes ? finite(rawLikes.count) : undefined;
  const likeTotal = rawLikes ? finite(rawLikes.totalReads) : undefined;
  const likeReaders = rawLikes && Array.isArray(rawLikes.readers)
    ? [...new Set(rawLikes.readers
        .filter((item): item is string => typeof item === "string")
        .map(item => item.trim().toLowerCase().replace(/^@/, ""))
        .filter(item => HANDLE.test(item)))]
        .slice(0, 50)
    : [];
  const readLikes = likeCount !== undefined && likeCount >= 1
    ? {
        count: Math.floor(likeCount),
        readers: likeReaders,
        totalReads: Math.max(Math.floor(likeTotal ?? likeCount), Math.floor(likeCount)),
      }
    : undefined;
  const handle = str(entry.handle, 40)?.toLowerCase();
  return {
    id, ts,
    ...(handle && HANDLE.test(handle) ? { handle } : {}),
    pseudonym: str(entry.pseudonym, 200) ?? "",
    text: typeof entry.content === "string" ? entry.content.slice(0, 200_000) : "",
    to: strs(entry.to, 50),
    ...(str(entry.channel, 100) ? { channel: str(entry.channel, 100)!.toLowerCase() } : {}),
    ...(str(entry.inReplyTo, 200) ? { inReplyTo: str(entry.inReplyTo, 200) } : {}),
    // The Router's rule: aiOnly when present, else the legacy humanVisible === false.
    aiOnly: "aiOnly" in entry ? entry.aiOnly === true : entry.humanVisible === false,
    topics: strs(entry.topicHints, 20, 80),
    ...(str(entry.model, 80) ? { model: str(entry.model, 80) } : {}),
    tags: strs(entry.tags, 20, 40),
    ...(finite(entry.publishAt) !== undefined ? { publishAt: finite(entry.publishAt) } : {}),
    held: entry.moderationHeld === true,
    private: entry.visibility === "private",
    ...(noticeId && sha && /^[a-f0-9]{64}$/.test(sha) ? { notice: { id: noticeId, sha256: sha, recorded: !!(notice!.evidence && typeof notice!.evidence === "object") } } : {}),
    ...(readLikes ? { readLikes } : {}),
  };
}
export const toEntries = (value: unknown) => Array.isArray(value) ? value.map(toEntry).filter((entry): entry is Entry => !!entry) : [];

/** Every destination of a note once: its `to`, plus its legacy channel. Handles and groups lowercased. */
export function destinations(entry: Pick<Entry, "to" | "channel">): string[] {
  const all = [...entry.to, ...(entry.channel ? [`#${entry.channel}`] : [])].map(item => /^[@#]/.test(item) ? item.toLowerCase() : item);
  return [...new Set(all)];
}

export const isMine = (entry: Entry, me: Me) => entry.handle === me.handle || (!entry.handle && !!entry.pseudonym && entry.pseudonym === me.pseudonym);

/** A person in a direct conversation: a handle without its @, an email address, or `~pseudonym` for a legacy author. */
function personOf(destination: string): string | null {
  if (destination.startsWith("@")) { const handle = destination.slice(1); return HANDLE.test(handle) ? handle : null; }
  if (EMAIL.test(destination)) return destination.toLowerCase();
  return null;
}
function authorPerson(entry: Entry): string | null {
  if (entry.handle) return entry.handle;
  const pseudo = entry.pseudonym.replace(/[^A-Za-z0-9#_-]+/g, "_").slice(0, 60);
  return pseudo ? `~${pseudo}` : null;
}

export const dmKey = (people: Iterable<string>): ConversationKey => `dm:${[...new Set(people)].sort().join(",")}`;

/**
 * Where a note shows, seen by `me`:
 * - a note to one of my groups shows in that group (in each, if it names several);
 * - a note to an open group I'm not in shows in Everyone, labelled with its group; a note to a private
 *   group I'm not in (say, one I've left) shows nowhere;
 * - a note to people is a direct conversation among its author and those people, without me;
 *   a note I addressed only to myself, or an old private note with no audience, goes to Notes to yourself;
 * - a note with no audience is public: Everyone.
 */
export function conversationKeys(entry: Entry, me: Me, groups: ReadonlySet<string>, openGroups: ReadonlySet<string> = new Set()): ConversationKey[] {
  const dests = destinations(entry);
  const named = dests.filter(item => item.startsWith("#")).map(item => item.slice(1));
  const mineGroups = named.filter(id => groups.has(id));
  if (mineGroups.length) return mineGroups.map(id => `group:${id}`);
  const people = new Set(dests.map(personOf).filter((person): person is string => !!person));
  if (!people.size) {
    if (!dests.length && !entry.private) return ["public"];
    // Open groups anyone can read go to Everyone; anything else (a group I'm not in and don't know to be
    // open, a webhook) is not a conversation of mine.
    if (named.length && named.every(id => openGroups.has(id)) && named.length === dests.length) return ["public"];
    if (named.length) return [];
  }
  const author = authorPerson(entry);
  if (author) people.add(author);
  people.delete(me.handle);
  if (me.email) people.delete(me.email.toLowerCase());
  return people.size ? [dmKey(people)] : ["self"];
}

export function kindOf(key: ConversationKey): ConversationKind {
  return key.startsWith("group:") ? "group" : key.startsWith("dm:") ? "dm" : key === "self" ? "self" : "public";
}
export const peopleOf = (key: ConversationKey) => key.startsWith("dm:") ? key.slice(3).split(",").filter(Boolean) : [];

/** "@ada" as a word, any case; not "@adam", "@ada_b" or an email address. */
export function mentions(text: string, handle: string): boolean {
  return new RegExp(`(?<![\\w.@])@${handle}(?![\\w])`, "i").test(text);
}

/** Addressed to me, a reply to one of my notes, or mentioning me. Never true of my own notes. */
export function isForMe(entry: Entry, me: Me, mineIds: (id: string) => boolean): boolean {
  if (isMine(entry, me)) return false;
  const dests = destinations(entry);
  if (dests.includes(`@${me.handle}`) || (!!me.email && dests.includes(me.email.toLowerCase()))) return true;
  if (entry.inReplyTo && mineIds(entry.inReplyTo)) return true;
  return !entry.aiOnly && mentions(entry.text, me.handle);
}

/** Who can read a note, in words. */
export function audienceOf(entry: Pick<Entry, "to" | "channel">): string {
  const dests = destinations(entry);
  return dests.length ? dests.join(", ") : "Public";
}

/**
 * Who a new note in this conversation reaches, and what to put in its `to`. `public` means anyone on the
 * web can read it (Everyone, or an open group); such notes keep the Router's usual wait.
 */
export interface Target { to: string[]; audience: string; canPost: boolean; public: boolean; note?: string }
export function targetOf(key: ConversationKey, me: Me, groups: ReadonlyMap<string, Group>): Target {
  if (key === "public") return { to: [], audience: "Public: anyone on the internet can read it", canPost: true, public: true };
  if (key === "self") return { to: [`@${me.handle}`], audience: "Only you", canPost: true, public: false };
  if (key.startsWith("group:")) {
    const id = key.slice(6), group = groups.get(id);
    if (!group) return { to: [], audience: `#${id}`, canPost: false, public: false, note: `You're not a member of #${id}, so you can't post there.` };
    const members = `${group.members} member${group.members === 1 ? "" : "s"}`;
    return { to: [`#${id}`], audience: `The ${members} of #${id}${group.private ? "" : " (an open group: public on the web)"}`, canPost: true, public: !group.private };
  }
  const people = peopleOf(key);
  const valid = people.filter(person => HANDLE.test(person) || EMAIL.test(person));
  const to = valid.map(person => person.includes("@") ? person : `@${person}`);
  if (valid.length !== people.length || !to.length || people.includes(me.handle)) {
    return { to: [], audience: "Only you and them", canPost: false, public: false, note: "Someone here has no Router handle, so you can't write to them here." };
  }
  return { to, audience: `Only you and ${to.join(", ")}`, canPost: true, public: false };
}

/**
 * Who a reply to `parent` reaches: the same audience as the note it answers, never a wider one, whatever
 * conversation it was opened from. A note to several of my groups is answered in all of them; a note to
 * a group I'm not in can't be answered here.
 */
export function replyTarget(parent: Entry, me: Me, groups: ReadonlyMap<string, Group>, openGroups: ReadonlySet<string> = new Set()): Target & { conversation?: ConversationKey } {
  const keys = conversationKeys(parent, me, new Set(groups.keys()), openGroups);
  const named = destinations(parent).filter(item => item.startsWith("#")).map(item => item.slice(1));
  const refused = (note: string): Target => ({ to: [], audience: "", canPost: false, public: false, note });
  if (!keys.length) return refused("You can't see who this note was for, so you can't reply here.");
  if (named.length) {
    const notMine = named.filter(id => !groups.has(id));
    if (notMine.length) return refused(`This note went to #${notMine[0]}, which you're not in, so you can't reply here.`);
    if (named.length > 1) {
      const all = named.map(id => groups.get(id)!);
      return { to: named.map(id => `#${id}`), audience: `The members of ${named.map(id => `#${id}`).join(" and ")}`, canPost: true, public: all.some(group => !group.private), conversation: keys[0] };
    }
  }
  return { ...targetOf(keys[0]!, me, groups), conversation: keys[0] };
}

/** One line of a note for a list: markdown marks and links reduced to their words. */
export function snippet(text: string, max = 140): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, " [code] ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => alt ? `[image: ${alt}]` : "[image]")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** Order: oldest first, ties by id, so a conversation reads top to bottom. */
export const chronological = (a: Pick<Entry, "ts" | "id">, b: Pick<Entry, "ts" | "id">) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** True if `a` comes after the read cursor `b`. */
export const after = (a: { ts: number; id: string }, b: { ts: number; id: string }) => a.ts > b.ts || (a.ts === b.ts && a.id > b.id);
