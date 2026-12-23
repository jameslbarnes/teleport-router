import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  Alert, Conversation, ConversationKey, Home, Live, Message, MessageState, OpenConversation, QuestsPayload, QuestGroup, QuestShareInvite, QuestShareSummary, QuestView, Thread,
  deleteMessage, findPeople, listQuestShares, markBadgesSeen, markConversationRead, messageShown, publishMessage, revokeQuestShare, sendMessage, sendQuestNote, shareQuest, syncMessages, undoMessage,
} from "../shared/contracts.js";
import { computeActivity } from "./activity.js";
import { ActivityState } from "./activity-state.js";
import { KEY_PATTERN, KeyProblem, defaultKeyLoader, savedBaseUrl, type KeyLoader } from "./key.js";
import {
  HANDLE, after, audienceOf, chronological, conversationKeys, destinations, isForMe, isMine, kindOf, peopleOf, replyTarget, snippet, targetOf, toEntries, toEntry,
  type Entry, type Group, type Me, type Target,
} from "./model.js";
import { ReadState } from "./read-state.js";
import type { ChatSource } from "./chats.js";

/**
 * The messaging view of one person's Router, kept on the host that runs this plugin.
 *
 * Reading: one feed request returns every note the person can see (public notes, their groups, notes
 * addressed to them and their own, waiting ones included), so a live view costs one request every few
 * seconds while someone is looking. The inbox is read less often for the authoritative list of waiting
 * notes; groups, the person's own notes and older history fill in once, then every few minutes. Nothing
 * is read while no client is asking.
 *
 * Writing: a sent message is a Router note made with the person's key (`posting_intent: user-requested`).
 * Its sharing notice is the message itself, shown in its conversation with its audience; the client
 * reports that display (`client_reported`), and then, if the person keeps "send right away" on, the note
 * publishes after a few seconds in which it can be undone. Otherwise it waits the Router's usual time.
 *
 * Only messages written in this file reach a client. Anything else (a fetch error can carry the URL)
 * becomes a generic message. The key is never returned, logged or put in an error.
 */

type Raw = Record<string, unknown>;
type Code = "unavailable" | "unreachable" | "refused" | "not_found" | "already_sent" | "not_yours" | "invalid";
class Problem extends Error { constructor(readonly code: Code, message: string) { super(message); } }
class HttpStatus extends Error { constructor(readonly status: number, readonly detail?: string) { super(`HTTP ${status}`); } }
const problem = (code: Code, message: string) => new Problem(code, message);
function asProblem(error: unknown): Problem {
  if (error instanceof Problem) return error;
  if (error instanceof KeyProblem) return problem("unavailable", error.message);
  if (error instanceof HttpStatus) return problem("unreachable", `The Router answered HTTP ${error.status}.`);
  return problem("unreachable", "Couldn't reach the Router.");
}
const failed = (error: unknown) => { const p = asProblem(error); return { ok: false as const, code: p.code, message: p.message }; };

const SECOND = 1000, MINUTE = 60 * SECOND;
const REQUEST_MS = 30 * SECOND, KEY_RETRY_MS = 5 * MINUTE;
/** Only messages from the last two hours pop up: a note an older read fills in later is counted, not announced. */
const ALERT_WINDOW_MS = 120 * MINUTE;
/** The home screen shows at most this many items per part, people's messages per group, and lines per agent author. */
const HOME_LIMIT = 20, HOME_PEOPLE = 12, HOME_AGENT_LINES = 3;
/** A person typed it: no agent named its model, and it isn't written for AI readers only. */
const byPerson = (entry: Entry) => !entry.model && !entry.aiOnly;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** True if `promise` settles within `ms`. */
const within = (promise: Promise<unknown>, ms: number) => new Promise<boolean>(resolve => {
  const timer = setTimeout(() => resolve(false), Math.max(0, ms));
  const done = () => { clearTimeout(timer); resolve(true); };
  promise.then(done, done);
});
async function eachLimited<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await run(items[next++]!); }));
}
/** The feed's cursor: base64url JSON of the timestamp and id to start after. */
const feedCursor = (entry: { ts: number; id: string }) => Buffer.from(JSON.stringify({ t: entry.ts, id: entry.id }), "utf8").toString("base64url");
/** The Router's own error text for a refused write, which it writes for people. Bounded; never ours to trust further. */
const detailOf = (body: unknown) => {
  const error = body && typeof body === "object" ? (body as Raw).error : undefined;
  return typeof error === "string" && error.trim() ? error.trim().replace(/\s+/g, " ").slice(0, 300) : undefined;
};

export type Settings = { sendNow: boolean; undoSeconds: number; publicInBadge?: boolean };
export interface ServiceOptions {
  fetch?: typeof fetch;
  loadKey?: KeyLoader;
  baseUrl?: string;
  readState?: ReadState;
  activityState?: ActivityState;
  settings?: () => Promise<Settings>;
  now?: () => number;
  /** How often the feed's newest notes are read while someone is looking. */
  hotMs?: number;
  /** How often the inbox (waiting notes, notes addressed to the person) is read. */
  warmMs?: number;
  /** How often groups and the person's own notes are read again. */
  coolMs?: number;
  /** How often quests are read while the column is open. */
  questsMs?: number;
  /** How long after a client's last call reading continues. */
  activeMs?: number;
  /** How far back the feed is read when the plugin starts. */
  historyDays?: number;
  pauseMs?: number;
  /** Which Paseo chat on this host wrote each of the person's own notes, when known. */
  chats?: ChatSource;
  /** Optional desktop notification sink for newly arrived "Needs you" items. */
  notify?: (input: { title: string; body: string; key: string; data?: Record<string, string> }) => Promise<unknown>;
}

export class RouterMessages {
  private readonly fetcher: typeof fetch;
  private readonly loadKey: KeyLoader;
  private readonly reads: ReadState;
  private readonly activityState: ActivityState;
  private readonly settings: () => Promise<Settings>;
  private readonly now: () => number;
  private readonly hotMs: number;
  private readonly warmMs: number;
  private readonly coolMs: number;
  private readonly questsMs: number;
  private readonly activeMs: number;
  private readonly historyDays: number;
  private readonly pauseMs: number;
  private readonly chats: ChatSource | undefined;
  private readonly notifyFn: ServiceOptions["notify"];
  private readonly notifiedIds = new Set<string>();
  /** The chat source's revision when last seen: a newer one changes what messages say, so the version moves. */
  private chatRevision = 0;
  private base: string | undefined;
  private readonly stop = new AbortController();

  private key: Promise<string> | null = null;
  private keyProblem: { at: number; problem: Problem } | null = null;
  private me: Me | null = null;

  private entries = new Map<string, Entry>();
  private groups = new Map<string, Group>();
  /** Open groups anyone can read, joined or not. A note to a group not known to be open is never shown as public. */
  private openGroupIds = new Set<string>();
  /** Sends in flight by client id, so a double press or a retry waits for the first instead of posting again. */
  private inflight = new Map<string, Promise<RpcOutput<typeof sendMessage>>>();
  /** Sends whose answer was lost: the note may exist. A retry looks for it before posting again. */
  private ambiguous = new Map<string, { text: string; to: string[]; at: number }>();
  /** Threads whose replies are being read now. */
  private threadsLoading = new Set<string>();
  private names = new Map<string, string | null>();
  private nameQueue: string[] = [];
  private naming = false;
  private pendingIds = new Set<string>();
  /** The person's sends in their undo window: published when the timer fires unless undone. */
  private sending = new Map<string, { undoUntil: number; timer: ReturnType<typeof setTimeout>; publishing: boolean }>();
  /** Sends by client id, so a retried send doesn't post twice. */
  private sends = new Map<string, { entryId: string; at: number }>();
  /** When each open thread's replies were last read from the Router; 0 while the first read runs. */
  private threads = new Map<string, number>();
  /** Replies per note, worked out once per version. */
  private replyCounts: { version: number; counts: Map<string, number> } | null = null;

  private version = 1;
  private updatedAt: number | null = null;
  private lastProblem: Problem | null = null;
  private lastAsked = 0;
  /** When a client with the column open last asked. Without one, only the badge asks and reading slows down. */
  private lastOpen = 0;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private deep: Promise<void> | null = null;
  /**
   * The full read (every group's newest 200, the person's own notes, a month of the feed) runs after the
   * first read, again 2 minutes after the Router comes back from an outage (a Router that has just
   * restarted can answer before all its storage is back, and a read then comes back short), and every
   * 30 minutes. Notes are only ever added or updated by it, so a short read is filled in by the next.
   */
  private deepAt = 0;
  private deepDue = 0;
  private hot: { at: number; running: Promise<void> | null } = { at: 0, running: null };
  private warm: { at: number; running: Promise<void> | null } = { at: 0, running: null };
  private cool: { at: number; running: Promise<void> | null } = { at: 0, running: null };
  private questsSlot: { at: number; running: Promise<void> | null } = { at: 0, running: null };
  private questsState: QuestsPayload | null = null;
  private questsOff = false;
  private questOpened = new Map<string, number>();
  private questNoteIds = new Set<string>();
  private notices: string[] = [];
  private answer: { version: number; signature: string; value: RpcOutput<typeof syncMessages> } | null = null;

  constructor(options: ServiceOptions = {}) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.loadKey = options.loadKey ?? defaultKeyLoader();
    this.now = options.now ?? Date.now;
    this.reads = options.readState ?? new ReadState(undefined, this.now);
    this.activityState = options.activityState ?? new ActivityState(undefined, this.now);
    this.settings = options.settings ?? (async () => ({ sendNow: true, undoSeconds: 5 }));
    this.hotMs = options.hotMs ?? 8 * SECOND;
    this.warmMs = options.warmMs ?? 20 * SECOND;
    this.coolMs = options.coolMs ?? 5 * MINUTE;
    this.questsMs = options.questsMs ?? 30 * SECOND;
    this.activeMs = options.activeMs ?? 45 * SECOND;
    this.historyDays = options.historyDays ?? 30;
    this.pauseMs = options.pauseMs ?? 200;
    this.base = options.baseUrl;
    this.chats = options.chats;
    this.notifyFn = options.notify;
  }

  /** Clears cached key/identity state so a newly created or signed-in account starts syncing immediately. */
  resetKeyCache() {
    this.key = null;
    this.keyProblem = null;
    this.base = undefined;
    this.me = null;
    this.loaded = false;
    this.lastProblem = null;
    this.answer = null;
    this.entries.clear();
    this.groups.clear();
    this.notifiedIds.clear();
    this.questsState = null;
    this.questsOff = false;
    this.questOpened.clear();
    this.questNoteIds.clear();
    this.bump();
  }

  /** Stops requests and timers when the plugin unloads. Sends in their undo window stay waiting on the Router. */
  close() {
    this.stop.abort();
    for (const send of this.sending.values()) clearTimeout(send.timer);
    this.sending.clear();
  }

  // ── RPC: reading ───────────────────────────────────────────────────────────

  async sync(input: RpcInput<typeof syncMessages>): Promise<RpcOutput<typeof syncMessages>> {
    try {
      this.lastAsked = this.now();
      if (input.pace !== "background") this.lastOpen = this.now();
      const first = this.tick(input.thread, input.quest);
      // The very first answer waits briefly for the Router; after that answers come from what is held.
      if (!this.loaded && first) await within(first, 4 * SECOND);
      const live = this.live();
      if (!this.me) {
        if (this.lastProblem && !this.loading) throw this.lastProblem;
        return { ok: true, version: 0, live, me: { handle: "" }, conversations: [], settings: await this.settings(), badge: 0 };
      }
      // A chat found for a note since the last answer (the local index lags a few minutes) is a change too.
      const chats = this.chatRevisionNow();
      if (chats !== this.chatRevision) { this.chatRevision = chats; this.bump(); }
      // A changed setting (such as counting public notes) changes the answer without a new note.
      const signature = JSON.stringify([input.open ?? null, input.thread ?? null, input.limit, !!input.home, input.quest ?? null, input.activity ?? null, await this.settings()]);
      if (this.answer && this.answer.version === this.version && this.answer.signature === signature && "conversations" in this.answer.value) {
        return input.known === this.version ? { ok: true, unchanged: true, version: this.version, live } : { ...this.answer.value, live };
      }
      const value = await this.build(input);
      this.answer = { version: this.version, signature, value };
      return value;
    } catch (error) { return failed(error); }
  }

  async markBadgesSeen(input: RpcInput<typeof markBadgesSeen>): Promise<RpcOutput<typeof markBadgesSeen>> {
    try {
      const changed = await this.activityState.markSeen(input.badgeIds);
      if (changed) this.bump();
      return { ok: true };
    } catch (error) { return failed(error); }
  }

  private async build(input: RpcInput<typeof syncMessages>): Promise<RpcOutput<typeof syncMessages>> {
    const me = this.me!;
    const buckets = this.buckets();
    const conversations = this.summaries(buckets);
    const settings = await this.settings();
    const base = { ok: true as const, version: this.version, live: this.live(), me: { handle: me.handle, ...(me.name ? { name: me.name } : {}) }, conversations, settings, notices: this.notices, badge: this.badge(), ...this.fresh(conversations) };
    const open = input.open ? this.openConversation(input.open, buckets, conversations, input.limit) : undefined;
    const thread = input.thread ? this.thread(input.thread) : undefined;
    const home = input.home ? this.home(buckets, conversations, !!settings.publicInBadge) : undefined;
    const quests = this.questsForClient();
    const activityBundle = this.computeActivityBundle(input.activity);
    return {
      ...base,
      ...(open ? { open } : {}),
      ...(thread ? { thread } : {}),
      ...(home ? { home } : {}),
      ...(quests ? { quests } : {}),
      activitySummary: activityBundle.summary,
      ...(activityBundle.view ? { activity: activityBundle.view } : {}),
    };
  }

  private computeActivityBundle(request?: RpcInput<typeof syncMessages>["activity"]) {
    const me = this.me!;
    const buildWithState = () => computeActivity({
      me,
      entries: this.entries.values(),
      groups: this.groups,
      openGroupIds: this.openGroupIds,
      quests: this.questsState,
      names: this.names,
      isPublished: entry => this.stateOf(entry) === "sent",
      now: this.now(),
      historyDays: this.historyDays,
      seenBadges: this.activityState.seenBadges(),
      earnedAt: this.activityState.earnedAtMap(),
    }, request);

    let bundle = buildWithState();
    // Seed initial earned badges once data is loaded so existing users aren't spammed with "new" dots.
    const recorded = this.activityState.recordEarned(bundle.earnedIds, this.loaded);
    if (recorded) bundle = buildWithState();
    return bundle;
  }

  /** Quests with local running and recent Paseo agents matched onto each quest. */
  private questsForClient(): QuestsPayload | undefined {
    if (!this.questsState) return undefined;
    const running = this.chats?.runningAgents?.() ?? [];
    const recent = this.chats?.recentAgents?.() ?? [];
    const groups: QuestGroup[] = this.questsState.groups.map(group => {
      const localGroup = this.groups.get(group.groupId);
      return {
        ...group,
        ...(group.memberCount === undefined && localGroup?.members ? { memberCount: localGroup.members } : {}),
        quests: group.quests.map(quest => {
          const matchedRunning = matchQuestAgents(quest.name, running, group.groupId)
            .map(({ agentId, title, running: isRunning, updatedAt }) => ({ agentId, title, running: isRunning, ...(updatedAt !== undefined ? { updatedAt } : {}) }));
          const runningIds = new Set(matchedRunning.map(a => a.agentId));
          const matchedRecent = matchQuestAgents(quest.name, recent, group.groupId)
            .filter(a => !runningIds.has(a.agentId))
            .slice(0, 5)
            .map(({ agentId, title, running: isRunning, updatedAt }) => ({ agentId, title, running: isRunning, ...(updatedAt !== undefined ? { updatedAt } : {}) }));
          return {
            ...quest,
            ...(matchedRunning.length ? { workingNow: matchedRunning } : {}),
            ...(matchedRecent.length ? { recentAgents: matchedRecent } : {}),
          };
        }),
      };
    });
    return { groups, capabilities: this.questsState.capabilities };
  }

  /** The home screen's three parts; see `homeSchema`. */
  private home(buckets: Map<ConversationKey, Entry[]>, conversations: Conversation[], publicToo: boolean): Home {
    const me = this.me!, since = this.reads.since(), mine = (id: string) => { const entry = this.entries.get(id); return !!entry && isMine(entry, me); };
    const unreadIn = (entry: Entry, key: ConversationKey) => { const cursor = this.reads.get(key); return !cursor || after(entry, cursor); };
    const needs: Entry[] = [], waiting: Entry[] = [];
    for (const entry of this.entries.values()) {
      if (isMine(entry, me)) { if (this.stateOf(entry) !== "sent") waiting.push(entry); continue; }
      if (entry.ts <= since || !isForMe(entry, me, mine)) continue;
      if (this.keysOf(entry).some(key => unreadIn(entry, key))) needs.push(entry);
    }
    needs.sort((a, b) => b.ts - a.ts);
    waiting.sort((a, b) => (a.publishAt ?? Infinity) - (b.publishAt ?? Infinity) || a.ts - b.ts);
    const keyOf = (entry: Entry) => this.keysOf(entry)[0];
    const catchUp: Home["catchUp"] = [];
    for (const conversation of conversations) {
      if (conversation.kind !== "group" && !(conversation.kind === "public" && publicToo)) continue;
      const entries = buckets.get(conversation.key) ?? [];
      const fresh = entries.filter(entry => !isMine(entry, me) && entry.ts > since && unreadIn(entry, conversation.key) && !isForMe(entry, me, mine));
      const newest = entries.at(-1);
      if (!fresh.length || !newest) continue;
      const people = fresh.filter(byPerson).slice(-HOME_PEOPLE);
      const byAuthor = new Map<string, Entry[]>();
      for (const entry of fresh) if (!byPerson(entry)) {
        const author = this.label(entry), list = byAuthor.get(author);
        if (list) list.push(entry); else byAuthor.set(author, [entry]);
      }
      const agents = [...byAuthor.entries()]
        .sort((a, b) => b[1].at(-1)!.ts - a[1].at(-1)!.ts)
        .map(([author, list]) => ({ author, count: list.length, notes: list.slice(-HOME_AGENT_LINES).reverse().map(entry => this.message(entry, conversation.key)) }));
      catchUp.push({
        key: conversation.key, kind: conversation.kind, title: conversation.title, unread: fresh.length, newest: { ts: newest.ts, id: newest.id },
        people: people.map(entry => this.message(entry, conversation.key)), agents,
      });
    }
    // The group with the latest new post first.
    const latest = (item: Home["catchUp"][number]) => Math.max(0, ...item.people.map(m => m.ts), ...item.agents.flatMap(x => x.notes.map(m => m.ts)));
    catchUp.sort((a, b) => latest(b) - latest(a));
    return {
      needs: needs.slice(0, HOME_LIMIT).map(entry => this.message(entry, keyOf(entry))),
      waiting: waiting.slice(0, HOME_LIMIT).map(entry => this.message(entry, keyOf(entry))),
      catchUp: catchUp.slice(0, HOME_LIMIT),
    };
  }

  /** Unread notes for the person (to them, replying to them, mentioning them), each counted once. */
  private badge() {
    const me = this.me!, since = this.reads.since(), mine = (id: string) => { const entry = this.entries.get(id); return !!entry && isMine(entry, me); };
    let count = 0;
    for (const entry of this.entries.values()) {
      if (isMine(entry, me) || entry.ts <= since || !isForMe(entry, me, mine)) continue;
      const keys = this.keysOf(entry);
      if (keys.some(key => { const cursor = this.reads.get(key); return !cursor || after(entry, cursor); })) count++;
    }
    return count;
  }

  /**
   * New posts outside notes to the person: unread notes in their groups and in Everyone, each note counted
   * once per side, and the newest messages people typed in their groups, for the column to pop up.
   */
  private fresh(conversations: Conversation[]) {
    const me = this.me!, since = this.reads.since(), recent = this.now() - ALERT_WINDOW_MS;
    const titles = new Map(conversations.map(c => [c.key, c.title]));
    const unread = (entry: Entry, key: ConversationKey) => { const cursor = this.reads.get(key); return !cursor || after(entry, cursor); };
    let groups = 0, everyone = 0;
    const alerts: Alert[] = [];
    for (const entry of this.entries.values()) {
      if (isMine(entry, me) || entry.ts <= since) continue;
      const keys = this.keysOf(entry);
      const groupKeys = keys.filter(key => key.startsWith("group:") && unread(entry, key));
      if (groupKeys.length) groups++;
      if (keys.includes("public") && unread(entry, "public")) everyone++;
      // Only published notes pop up; a held one never does.
      if (groupKeys.length && byPerson(entry) && entry.ts >= recent && !entry.held && this.stateOf(entry) === "sent") {
        const key = groupKeys[0]!;
        alerts.push({ id: entry.id, conversation: key, title: titles.get(key) ?? key.slice(6), author: this.label(entry), snippet: snippet(entry.text, 140), ts: entry.ts });
      }
    }
    alerts.sort((a, b) => b.ts - a.ts);
    return { fresh: { groups, everyone }, alerts: alerts.slice(0, 5) };
  }

  private live(): Live {
    if (!this.loaded) return { state: "connecting", updatedAt: this.updatedAt, ...(this.lastProblem ? { message: this.lastProblem.message } : { message: "Connecting to the Router…" }) };
    const stale = !!this.lastProblem || (this.updatedAt !== null && this.now() - this.updatedAt > Math.max(60 * SECOND, this.hotMs * 6));
    return stale ? { state: "stale", updatedAt: this.updatedAt, message: this.lastProblem?.message ?? "Not updated for a while." } : { state: "live", updatedAt: this.updatedAt };
  }

  /** The conversations a note shows in, for this person. */
  private keysOf(entry: Entry) { return conversationKeys(entry, this.me!, new Set(this.groups.keys()), this.openGroupIds); }
  /** Who a reply to this note reaches. */
  private replyTargetOf(entry: Entry) { return replyTarget(entry, this.me!, this.groups, this.openGroupIds); }

  /** Each conversation's entries, oldest first. */
  private buckets() {
    const buckets = new Map<ConversationKey, Entry[]>();
    for (const entry of this.entries.values()) for (const key of this.keysOf(entry)) {
      const list = buckets.get(key);
      if (list) list.push(entry); else buckets.set(key, [entry]);
    }
    for (const list of buckets.values()) list.sort(chronological);
    return buckets;
  }

  private summaries(buckets: Map<ConversationKey, Entry[]>): Conversation[] {
    const me = this.me!, since = this.reads.since(), mine = (id: string) => { const entry = this.entries.get(id); return !!entry && isMine(entry, me); };
    const keys = new Set<ConversationKey>([...buckets.keys(), ...[...this.groups.keys()].map(id => `group:${id}` as ConversationKey), "public"]);
    const list: Conversation[] = [];
    for (const key of keys) {
      const entries = buckets.get(key) ?? [];
      const cursor = this.reads.get(key);
      let unread = 0, unreadForMe = 0, unreadPeople = 0, waiting = 0;
      let lastNew: Entry | undefined;
      for (const entry of entries) {
        if (isMine(entry, me)) { if (this.stateOf(entry) !== "sent") waiting++; continue; }
        if (entry.ts <= since || (cursor && !after(entry, cursor))) continue;
        unread++;
        if (isForMe(entry, me, mine)) unreadForMe++;
        if (byPerson(entry)) { unreadPeople++; lastNew = entry; }
      }
      const last = entries.at(-1);
      list.push({
        ...this.describe(key), unread, unreadForMe, unreadPeople, waiting, lastTs: last?.ts ?? 0,
        ...(last ? { last: { author: this.label(last), snippet: last.aiOnly && !isMine(last, me) ? this.aiOnlyLine(last) : snippet(last.text, 120), ts: last.ts, me: isMine(last, me) } } : {}),
        ...(lastNew ? { lastNew: { author: this.label(lastNew), snippet: snippet(lastNew.text, 120), ts: lastNew.ts } } : {}),
      });
    }
    return list.sort((a, b) => b.lastTs - a.lastTs || a.key.localeCompare(b.key));
  }

  private describe(key: ConversationKey): Pick<Conversation, "key" | "kind" | "title" | "subtitle" | "handles" | "members" | "private"> {
    const kind = kindOf(key);
    if (kind === "group") {
      const id = key.slice(6), group = this.groups.get(id);
      const members = group ? `${group.members} member${group.members === 1 ? "" : "s"}` : "Not a member";
      return { key, kind, title: `#${id}`, subtitle: group && group.name && group.name.toLowerCase() !== id ? `${group.name} · ${members}` : members, ...(group ? { members: group.members, private: group.private } : {}) };
    }
    if (kind === "self") return { key, kind, title: "Notes to yourself", subtitle: "Only you" };
    if (kind === "public") return { key, kind, title: "Everyone", subtitle: "The public notebook" };
    const people = peopleOf(key);
    const label = (person: string) => person.startsWith("~") ? person.slice(1) : person.includes("@") ? person : this.names.get(person) || `@${person}`;
    const handles = people.filter(person => HANDLE.test(person));
    return { key, kind, title: people.map(label).join(", "), subtitle: people.length === 1 ? (HANDLE.test(people[0]!) && this.names.get(people[0]!) ? `@${people[0]}` : "Direct") : `${people.length} people`, handles };
  }

  private openConversation(key: ConversationKey, buckets: Map<ConversationKey, Entry[]>, conversations: Conversation[], limit: number): OpenConversation {
    const entries = buckets.get(key) ?? [];
    const target = targetOf(key, this.me!, this.groups);
    const conversation = conversations.find(item => item.key === key) ?? (key.startsWith("dm:") || key === "self" ? { ...this.describe(key), unread: 0, unreadForMe: 0, waiting: 0, lastTs: 0 } : null);
    // What counts as read: the conversation's cursor, or everything from before the first run.
    const first = { ts: this.reads.since(), id: "" }, cursor = this.reads.get(key);
    const readUpTo = cursor && after(cursor, first) ? cursor : first;
    return {
      key, conversation, messages: entries.slice(-limit).map(entry => this.message(entry, key)), hasMore: entries.length > limit,
      readUpTo, audience: target.audience, canPost: target.canPost, ...(target.note ? { postNote: target.note } : {}),
    };
  }

  private thread(rootId: string): Thread {
    const root = this.entries.get(rootId) ?? null;
    const replies = [...this.entries.values()].filter(entry => entry.inReplyTo === rootId).sort(chronological);
    // The thread's message box answers the root, to the root's own audience.
    const target: Pick<Target, "audience" | "canPost" | "note"> = root ? this.replyTargetOf(root) : { audience: "", canPost: false, note: "This note isn't available." };
    return {
      rootId, root: root ? this.message(root) : null, replies: replies.map(entry => this.message(entry)),
      loading: !this.threads.get(rootId), audience: target.audience, canPost: target.canPost, ...(target.note ? { postNote: target.note } : {}),
    };
  }

  private stateOf(entry: Entry): MessageState {
    const pending = this.pendingIds.has(entry.id) || (entry.publishAt !== undefined && entry.publishAt > this.now());
    if (!pending && !this.sending.has(entry.id)) return "sent";
    // A moderator's hold wins over everything, including a send in its undo window.
    if (entry.held) return "held";
    if (this.sending.has(entry.id)) return "sending";
    if (entry.notice && !entry.notice.recorded) return "unseen";
    return "waiting";
  }

  private label(entry: Entry) {
    if (entry.handle) return this.names.get(entry.handle) || `@${entry.handle}`;
    return entry.pseudonym || "Someone";
  }
  /** The chat source answers from memory; if it ever fails, messages go without a chat rather than not at all. */
  private chatOf(id: string) { try { return this.chats?.chatOf(id); } catch { return undefined; } }
  private chatRevisionNow() { try { return this.chats?.revision() ?? 0; } catch { return this.chatRevision; } }
  private aiOnlyLine(entry: Entry) { return `A note for AI readers${entry.topics.length ? ` about ${entry.topics.join(", ")}` : ""}`; }

  private message(entry: Entry, key?: ConversationKey): Message {
    const me = this.me!, mine = isMine(entry, me), hidden = entry.aiOnly && !mine, state = this.stateOf(entry);
    const conversation = key ?? this.keysOf(entry)[0] ?? "public";
    const reply = this.replyTargetOf(entry);
    const parent = entry.inReplyTo ? this.entries.get(entry.inReplyTo) : undefined;
    if (this.replyCounts?.version !== this.version) {
      const counts = new Map<string, number>();
      for (const other of this.entries.values()) if (other.inReplyTo) counts.set(other.inReplyTo, (counts.get(other.inReplyTo) ?? 0) + 1);
      this.replyCounts = { version: this.version, counts };
    }
    const replies = this.replyCounts.counts.get(entry.id) ?? 0;
    const send = this.sending.get(entry.id);
    // Only the person's own notes: a mapping for someone else's note would name a chat that isn't theirs to open.
    const chat = mine ? this.chatOf(entry.id) : undefined;
    return {
      id: entry.id, conversation, ts: entry.ts,
      author: { ...(entry.handle ? { handle: entry.handle } : {}), label: this.label(entry), me: mine },
      text: hidden ? "" : entry.text,
      ...(entry.aiOnly ? { aiOnly: { topics: entry.topics } } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(chat ? { chat: { agentId: chat.agentId, archived: chat.archived } } : {}),
      ...(entry.readLikes ? { readLikes: entry.readLikes } : {}),
      ...(entry.inReplyTo ? { replyTo: { id: entry.inReplyTo, ...(parent ? { author: this.label(parent), snippet: parent.aiOnly && !isMine(parent, me) ? this.aiOnlyLine(parent) : snippet(parent.text, 100) } : {}) } } : {}),
      replies, state,
      ...(state === "waiting" && entry.publishAt ? { publishAt: entry.publishAt } : {}),
      ...(send ? { undoUntil: send.undoUntil } : {}),
      audience: audienceOf(entry),
      forMe: isForMe(entry, me, id => { const e = this.entries.get(id); return !!e && isMine(e, me); }),
      canReply: reply.canPost, ...(reply.canPost ? { replyAudience: reply.audience } : reply.note ? { replyNote: reply.note } : {}),
      ...(mine && state === "unseen" && entry.notice ? { notice: { id: entry.notice.id, sha256: entry.notice.sha256 } } : {}),
      ...(entry.tags.length ? { tags: entry.tags } : {}),
      url: `${this.baseUrl()}/e/${encodeURIComponent(entry.id)}`,
    };
  }

  // ── RPC: writing ───────────────────────────────────────────────────────────

  async send(input: RpcInput<typeof sendMessage>): Promise<RpcOutput<typeof sendMessage>> {
    // A double press or a retry of the same send waits for the first one instead of posting again.
    const running = this.inflight.get(input.clientId);
    if (running) return running;
    const task = this.sendOnce(input).finally(() => this.inflight.delete(input.clientId));
    this.inflight.set(input.clientId, task);
    return task;
  }

  private sent(entry: Entry, conversation?: ConversationKey): RpcOutput<typeof sendMessage> {
    return { ok: true, message: this.message(entry, conversation), notice: entry.notice && !entry.notice.recorded ? { noticeId: entry.notice.id, noticeSha256: entry.notice.sha256 } : null };
  }

  private async sendOnce(input: RpcInput<typeof sendMessage>): Promise<RpcOutput<typeof sendMessage>> {
    try {
      const earlier = this.sends.get(input.clientId);
      if (earlier) {
        const entry = this.entries.get(earlier.entryId);
        if (entry) return this.sent(entry);
      }
      const me = await this.ready();
      const text = input.text.trim();
      if (!text) throw problem("invalid", "Write something first.");
      // A reply goes to the same audience as the note it answers, whatever conversation it was written in.
      let target: Target & { conversation?: ConversationKey };
      if (input.replyTo) {
        const parent = this.entries.get(input.replyTo);
        if (!parent) throw problem("not_found", "The message you're replying to isn't available any more.");
        target = this.replyTargetOf(parent);
      } else target = { ...targetOf(input.conversation, me, this.groups), conversation: input.conversation };
      if (!target.canPost) throw problem("refused", target.note ?? "You can't post here.");

      // An earlier attempt whose answer was lost may have saved the note: find it before posting again.
      const lost = this.ambiguous.get(input.clientId);
      if (lost) {
        await this.loadInbox().catch(() => {});
        const found = [...this.entries.values()].find(entry => isMine(entry, me) && entry.text === lost.text && entry.ts >= lost.at - 60 * SECOND
          && JSON.stringify(destinations(entry)) === JSON.stringify(destinations({ to: lost.to })));
        if (found) { this.ambiguous.delete(input.clientId); this.sends.set(input.clientId, { entryId: found.id, at: this.now() }); return this.sent(found); }
      }
      const key = await this.getKey();
      let body: Raw;
      try {
        body = await this.call("POST", "/api/entries", { auth: false, body: { content: text, secret_key: key, to: target.to, posting_intent: "user-requested", ...(input.replyTo ? { inReplyTo: input.replyTo } : {}) } });
      } catch (error) {
        if (error instanceof HttpStatus && error.status < 500) throw problem("refused", error.detail ?? `The Router refused the message (HTTP ${error.status}). Nothing was sent.`);
        // No answer: the note may have been saved. Remember it, so a retry looks before posting again.
        this.ambiguous.set(input.clientId, { text, to: target.to, at: this.now() });
        throw problem("unreachable", "No answer from the Router, so the message may or may not have been saved. Try again: it checks first and won't post twice.");
      }
      this.ambiguous.delete(input.clientId);
      const entry = toEntry(body.entry);
      if (!entry || !isMine(entry, me)) throw problem("unreachable", "The Router's answer didn't include the message. Check the conversation before sending again.");
      const receipt = body.receipt && typeof body.receipt === "object" ? body.receipt as Raw : {};
      if (!entry.notice && typeof receipt.notice_id === "string" && typeof receipt.notice_sha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.notice_sha256)) {
        entry.notice = { id: receipt.notice_id, sha256: receipt.notice_sha256, recorded: !!receipt.notification_evidence };
      }
      if (receipt.state === "held") entry.held = true;
      if (receipt.state === "awaiting_notice" || receipt.state === "pending" || receipt.state === "held") this.pendingIds.add(entry.id);
      this.entries.set(entry.id, entry);
      this.sends.set(input.clientId, { entryId: entry.id, at: this.now() });
      for (const [id, send] of this.sends) if (this.now() - send.at > 30 * MINUTE) this.sends.delete(id);
      this.bump();
      return this.sent(entry, target.conversation);
    } catch (error) { return failed(error); }
  }

  /**
   * The client has the sent message on screen with its text and audience: record that as its sharing
   * notice. Then a note to people or a private group publishes after the undo window (if the person keeps
   * "send right away" on); a public note, or one to an open group, waits the Router's usual time. Calling
   * this again for the same note changes nothing.
   */
  async shown(input: RpcInput<typeof messageShown>): Promise<RpcOutput<typeof messageShown>> {
    try {
      const me = await this.ready();
      const entry = this.entries.get(input.entryId);
      if (!entry || !isMine(entry, me)) throw problem("not_found", "That message isn't one of yours here.");
      if (!entry.notice || entry.notice.id !== input.noticeId || entry.notice.sha256 !== input.noticeSha256) throw problem("invalid", "That notice doesn't match the message.");
      const running = this.sending.get(entry.id);
      if (running) return { ok: true, state: this.stateOf(entry), undoUntil: running.undoUntil };
      const key = this.keysOf(entry)[0] ?? "self";
      if (!entry.notice.recorded) await this.recordNotice(entry, `paseo-router-messages:${key}:${entry.id}:${entry.notice.id}`);
      const settings = await this.settings();
      const publicNote = targetOf(key, me, this.groups).public || (destinations(entry).some(dest => dest.startsWith("#")) && destinations(entry).some(dest => dest.startsWith("#") && !this.groups.get(dest.slice(1))?.private));
      if (!settings.sendNow || publicNote || entry.held || this.sending.has(entry.id)) return { ok: true, state: this.stateOf(entry), ...(entry.publishAt ? { publishAt: entry.publishAt } : {}) };
      if (settings.undoSeconds <= 0) { await this.publishNow(entry); return { ok: true, state: this.stateOf(entry) }; }
      const undoUntil = this.now() + settings.undoSeconds * SECOND;
      const timer = setTimeout(() => {
        const send = this.sending.get(entry.id);
        if (!send || send.timer !== timer) return;
        send.publishing = true;
        void this.publishNow(entry).catch(() => { /* stays waiting; it publishes at its normal time */ })
          .finally(() => { if (this.sending.get(entry.id)?.timer === timer) this.sending.delete(entry.id); this.bump(); });
      }, settings.undoSeconds * SECOND);
      this.sending.set(entry.id, { undoUntil, timer, publishing: false });
      this.bump();
      return { ok: true, state: "sending", undoUntil };
    } catch (error) { return failed(error); }
  }

  async undo(input: RpcInput<typeof undoMessage>): Promise<RpcOutput<typeof undoMessage>> {
    try {
      const me = await this.ready();
      const entry = this.entries.get(input.entryId);
      if (!entry || !isMine(entry, me)) throw problem("not_found", "That message isn't one of yours here.");
      const send = this.sending.get(entry.id);
      if (send?.publishing || this.stateOf(entry) === "sent") throw problem("already_sent", "It has already been sent. You can still delete it.");
      if (send) { clearTimeout(send.timer); this.sending.delete(entry.id); }
      await this.deleteEntry(entry);
      return { ok: true };
    } catch (error) { return failed(error); }
  }

  /** Publish now: the person pressed Publish on a waiting message shown in full, with its audience. */
  async publish(input: RpcInput<typeof publishMessage>): Promise<RpcOutput<typeof publishMessage>> {
    try {
      const me = await this.ready();
      await this.loadInbox();
      const entry = this.entries.get(input.entryId);
      if (!entry || !isMine(entry, me)) throw problem("not_found", "That message isn't one of yours here.");
      const state = this.stateOf(entry);
      if (state === "sent") return { ok: true };
      if (state === "held") throw problem("refused", "A moderator is holding this note for review. It publishes only if they release it.");
      if (state === "unseen" && entry.notice) {
        // Only the notice that was on screen counts as shown.
        if (input.noticeId !== entry.notice.id || input.noticeSha256 !== entry.notice.sha256) throw problem("invalid", "This note changed since it was shown. Look at it again before publishing.");
        await this.recordNotice(entry, `paseo-router-messages:publish-pressed:${entry.id}:${entry.notice.id}`);
      }
      const send = this.sending.get(entry.id);
      if (send) { clearTimeout(send.timer); this.sending.delete(entry.id); }
      await this.publishNow(entry);
      return { ok: true };
    } catch (error) { return failed(error); }
  }

  async remove(input: RpcInput<typeof deleteMessage>): Promise<RpcOutput<typeof deleteMessage>> {
    try {
      const me = await this.ready();
      const entry = this.entries.get(input.entryId);
      if (!entry || !isMine(entry, me)) throw problem("not_yours", "You can only delete your own notes.");
      const send = this.sending.get(entry.id);
      if (send) { clearTimeout(send.timer); this.sending.delete(entry.id); }
      await this.deleteEntry(entry);
      return { ok: true };
    } catch (error) { return failed(error); }
  }

  async markRead(input: RpcInput<typeof markConversationRead>): Promise<RpcOutput<typeof markConversationRead>> {
    try {
      let moved: boolean;
      try { moved = await this.reads.mark(input.conversation, input.upTo); }
      catch { throw problem("unavailable", "Couldn't save what you've read on this machine."); }
      if (moved) this.bump();
      return { ok: true };
    } catch (error) { return failed(error); }
  }

  async people(input: RpcInput<typeof findPeople>): Promise<RpcOutput<typeof findPeople>> {
    try {
      const query = input.query.trim().replace(/^@/, "");
      if (!query) return { ok: true, people: [] };
      const body = await this.call("GET", "/api/users/search", { query: { q: query, limit: "8" }, auth: false });
      const people = (Array.isArray(body.users) ? body.users as Raw[] : [])
        .map(user => ({ handle: typeof user?.handle === "string" ? user.handle.toLowerCase() : "", name: typeof user?.displayName === "string" && user.displayName.trim() ? user.displayName.trim().slice(0, 80) : undefined }))
        .filter(person => HANDLE.test(person.handle) && person.handle !== this.me?.handle)
        .map(person => ({ handle: person.handle, ...(person.name ? { name: person.name } : {}) }));
      for (const person of people) if (person.name) this.names.set(person.handle, person.name);
      return { ok: true, people };
    } catch (error) { return failed(error); }
  }

  /** Posts a validated quest/benchmark note to a group and triggers a quest refresh once published. */
  async questNote(input: RpcInput<typeof sendQuestNote>): Promise<RpcOutput<typeof sendQuestNote>> {
    try {
      const me = await this.ready();
      const text = input.text.trim();
      if (!text) throw problem("invalid", "Write something before posting.");
      const groupId = input.groupId.trim().toLowerCase().replace(/^#/, "");
      const conversation = `group:${groupId}` as ConversationKey;
      const target = targetOf(conversation, me, this.groups);
      if (!target.canPost) throw problem("refused", target.note ?? "You can't post in this group.");
      const previous = this.sends.get(input.clientId);
      if (previous) {
        const entry = this.entries.get(previous.entryId);
        if (entry) return this.sent(entry, conversation);
      }
      const key = await this.getKey();
      let body: Raw;
      try {
        body = await this.call("POST", "/api/entries", {
          auth: false,
          body: { content: text, secret_key: key, to: [`#${groupId}`], posting_intent: "user-requested", benchmark: input.benchmark },
        });
      } catch (error) {
        if (error instanceof HttpStatus && error.status < 500) throw problem("refused", error.detail ?? `The Router refused the quest note (HTTP ${error.status}). Nothing was posted.`);
        throw problem("unreachable", "No answer from the Router. Check the group before posting again.");
      }
      const entry = toEntry(body.entry);
      if (!entry || !isMine(entry, me)) throw problem("unreachable", "The Router's answer didn't include the note.");
      const receipt = body.receipt && typeof body.receipt === "object" ? body.receipt as Raw : {};
      if (!entry.notice && typeof receipt.notice_id === "string" && typeof receipt.notice_sha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.notice_sha256)) {
        entry.notice = { id: receipt.notice_id, sha256: receipt.notice_sha256, recorded: !!receipt.notification_evidence };
      }
      if (receipt.state === "held") entry.held = true;
      if (receipt.state === "awaiting_notice" || receipt.state === "pending" || receipt.state === "held") this.pendingIds.add(entry.id);
      this.entries.set(entry.id, entry);
      this.questNoteIds.add(entry.id);
      this.sends.set(input.clientId, { entryId: entry.id, at: this.now() });
      this.bump();
      const sent = this.sent(entry, conversation);
      const preview = typeof body.benchmarkPreview === "string" && body.benchmarkPreview.trim() ? body.benchmarkPreview.trim().slice(0, 300) : undefined;
      return { ...sent, ...(preview ? { preview } : {}) };
    } catch (error) { return failed(error); }
  }

  /** Lists active revocable external Quest Brief shares for one quest (group admin only). */
  async listQuestShares(input: RpcInput<typeof listQuestShares>): Promise<RpcOutput<typeof listQuestShares>> {
    try {
      await this.ready();
      const groupId = input.groupId.trim().toLowerCase().replace(/^#/, "");
      const questName = input.questName.trim().toLowerCase();
      let body: Raw;
      try {
        body = await this.call("GET", `/api/channels/${encodeURIComponent(groupId)}/quests/${encodeURIComponent(questName)}/shares`);
      } catch (error) {
        if (error instanceof HttpStatus && error.status === 404) throw problem("not_found", error.detail ?? "Quest shares are not available on this server.");
        if (error instanceof HttpStatus && error.status < 500) throw problem("refused", error.detail ?? `Couldn't list quest shares (HTTP ${error.status}).`);
        throw error;
      }
      const shares = (Array.isArray(body.shares) ? body.shares : [])
        .map(normalizeQuestShareSummary)
        .filter((s): s is QuestShareSummary => s !== null);
      return { ok: true, shares };
    } catch (error) { return failed(error); }
  }

  /** Creates or refreshes a revocable external Quest Brief snapshot, optionally paired with a bounded group invite. */
  async shareQuest(input: RpcInput<typeof shareQuest>): Promise<RpcOutput<typeof shareQuest>> {
    try {
      await this.ready();
      const groupId = input.groupId.trim().toLowerCase().replace(/^#/, "");
      const questName = input.questName.trim().toLowerCase();
      let body: Raw;
      try {
        body = await this.call("POST", `/api/channels/${encodeURIComponent(groupId)}/quests/${encodeURIComponent(questName)}/share`, {
          body: {
            ...(input.shareId ? { share_id: input.shareId } : {}),
            ...(input.intro !== undefined ? { intro: input.intro } : {}),
            ...(input.includeOtherMembers !== undefined ? { include_other_members: input.includeOtherMembers } : {}),
            ...(input.includeInvite !== undefined ? { include_invite: input.includeInvite } : {}),
            ...(input.inviteMaxUses !== undefined ? { invite_max_uses: input.inviteMaxUses } : {}),
            ...(input.inviteExpiresInHours !== undefined ? { invite_expires_in_hours: input.inviteExpiresInHours } : {}),
          },
        });
      } catch (error) {
        if (error instanceof HttpStatus && error.status === 404) throw problem("not_found", error.detail ?? "Quest sharing is not available for this quest.");
        if (error instanceof HttpStatus && error.status < 500) throw problem("refused", error.detail ?? `Couldn't share the quest (HTTP ${error.status}).`);
        throw error;
      }
      const share = normalizeQuestShareSummary(body.share);
      if (!share) throw problem("unreachable", "The Router's answer didn't include the shared quest details.");
      const invite = normalizeQuestShareInvite(body.invite);
      return { ok: true, share, ...(invite ? { invite } : {}) };
    } catch (error) { return failed(error); }
  }

  /** Revokes an external Quest Brief share so its link stops working immediately. */
  async revokeQuestShare(input: RpcInput<typeof revokeQuestShare>): Promise<RpcOutput<typeof revokeQuestShare>> {
    try {
      await this.ready();
      const groupId = input.groupId.trim().toLowerCase().replace(/^#/, "");
      const questName = input.questName.trim().toLowerCase();
      const shareId = input.shareId.trim();
      try {
        await this.call("DELETE", `/api/channels/${encodeURIComponent(groupId)}/quests/${encodeURIComponent(questName)}/shares/${encodeURIComponent(shareId)}`);
      } catch (error) {
        if (error instanceof HttpStatus && error.status === 404) throw problem("not_found", error.detail ?? "That shared quest link was already revoked or not found.");
        if (error instanceof HttpStatus && error.status < 500) throw problem("refused", error.detail ?? `Couldn't revoke the shared quest (HTTP ${error.status}).`);
        throw error;
      }
      return { ok: true, id: shareId };
    } catch (error) { return failed(error); }
  }

  // ── Writes to the Router ───────────────────────────────────────────────────

  private async recordNotice(entry: Entry, conversationRef: string) {
    if (!entry.notice) return;
    let body: Raw;
    try {
      body = await this.call("POST", `/api/entries/${encodeURIComponent(entry.id)}/notice`, { body: { notice_id: entry.notice.id, notice_sha256: entry.notice.sha256, evidence_kind: "client_reported", conversation_ref: conversationRef } });
    } catch (error) {
      if (error instanceof HttpStatus && error.status === 409) throw problem("refused", error.detail ?? "The Router no longer accepts a notice for this note.");
      if (error instanceof HttpStatus && error.status === 404) { this.forget(entry.id); throw problem("not_found", "That note is gone from the Router."); }
      throw error;
    }
    entry.notice.recorded = true;
    const receipt = body.receipt && typeof body.receipt === "object" ? body.receipt as Raw : {};
    if (typeof receipt.publish_at === "number") entry.publishAt = receipt.publish_at;
    this.bump();
  }

  private async publishNow(entry: Entry) {
    // The Router's publish route doesn't check a moderator's hold, so check it here, right before.
    let current: Raw;
    try { current = await this.call("GET", `/api/entry/${encodeURIComponent(entry.id)}`); }
    catch (error) {
      if (error instanceof HttpStatus && error.status === 404) { this.forget(entry.id); throw problem("not_found", "That note is gone from the Router."); }
      throw error;
    }
    const receipt = current.sharingReceipt && typeof current.sharingReceipt === "object" ? current.sharingReceipt as Raw : {};
    if (current.moderationHeld === true || receipt.state === "held") {
      entry.held = true; this.bump();
      throw problem("refused", "A moderator is holding this note for review. It publishes only if they release it.");
    }
    if (receipt.state === "published") {
      this.pendingIds.delete(entry.id); delete entry.publishAt;
      await this.refreshIfQuest(entry.id);
      this.bump();
      return;
    }
    try { await this.call("POST", `/api/entries/${encodeURIComponent(entry.id)}/publish`); }
    catch (error) {
      if (error instanceof HttpStatus && error.status === 400) {
        // "Entry is not pending": it published already.
        this.pendingIds.delete(entry.id); delete entry.publishAt;
        await this.refreshIfQuest(entry.id);
        this.bump();
        return;
      }
      if (error instanceof HttpStatus && error.status === 404) { this.forget(entry.id); throw problem("not_found", "That note is gone from the Router."); }
      if (error instanceof HttpStatus && error.status === 409) throw problem("refused", error.detail ?? "The Router wants the sharing notice recorded first.");
      throw error;
    }
    this.pendingIds.delete(entry.id);
    delete entry.publishAt;
    await this.refreshIfQuest(entry.id);
    this.bump();
  }

  private async refreshIfQuest(entryId: string) {
    if (this.questNoteIds.delete(entryId) && !this.questsOff) {
      this.questsSlot.at = 0;
      await this.loadQuests().catch(() => {});
    }
  }

  private async deleteEntry(entry: Entry) {
    try { await this.call("DELETE", `/api/entries/${encodeURIComponent(entry.id)}`); }
    catch (error) {
      if (!(error instanceof HttpStatus)) throw error;
      // 404: it's already gone, which is what was asked.
      if (error.status === 403) throw problem("not_yours", "The Router says this note isn't yours.");
      if (error.status !== 404) throw problem("refused", `The Router refused the delete (HTTP ${error.status}).`);
    }
    this.forget(entry.id);
  }

  private forget(id: string) {
    this.entries.delete(id); this.pendingIds.delete(id);
    const send = this.sending.get(id);
    if (send) { clearTimeout(send.timer); this.sending.delete(id); }
    this.bump();
  }

  // ── Reading the Router ─────────────────────────────────────────────────────

  /** Starts whatever reading is due. Returns the first load while it runs. */
  private tick(thread?: string, quest?: { groupId: string; name: string }): Promise<void> | null {
    if (this.stop.signal.aborted) return null;
    if (!this.loaded) {
      if (!this.loading && (!this.keyProblem || this.now() - this.keyProblem.at >= KEY_RETRY_MS) && (!this.lastProblem || this.now() - (this.hot.at || 0) >= 15 * SECOND)) {
        this.hot.at = this.now();
        const afterOutage = !!this.lastProblem;
        this.loading = this.loadFirst().then(() => {
          this.loaded = true; this.lastProblem = null; this.bump(); this.startDeep();
          // Loaded just as the Router came back: read everything again once it has settled.
          if (afterOutage) this.deepDue = this.now() + 2 * MINUTE;
        }, error => { this.lastProblem = asProblem(error); this.bump(); }).finally(() => { this.loading = null; });
      }
      return this.loading;
    }
    const now = this.now();
    if (!this.deep && ((this.deepDue && now >= this.deepDue) || now - this.deepAt >= 30 * MINUTE)) { this.deepDue = 0; this.startDeep(); }
    // With the column open somewhere: every few seconds. With only the header badge asking: about twice a minute.
    const open = now - this.lastOpen < this.activeMs;
    const hotMs = open ? this.hotMs : Math.max(this.hotMs, 30 * SECOND), warmMs = open ? this.warmMs : Math.max(this.warmMs, 60 * SECOND);
    if (!this.hot.running && now - this.hot.at >= hotMs) this.hot.running = this.run(this.hot, () => this.loadFeedHead());
    if (!this.warm.running && now - this.warm.at >= warmMs) this.warm.running = this.run(this.warm, () => this.loadInbox());
    if (!this.cool.running && now - this.cool.at >= this.coolMs) this.cool.running = this.run(this.cool, () => this.loadCool());
    // Quests poll gently (~30s while open) and once when a quest is opened.
    const questKey = quest ? `${quest.groupId}:${quest.name}` : undefined;
    const openedDue = !!questKey && now - (this.questOpened.get(questKey) ?? 0) >= 5 * SECOND && now - this.questsSlot.at >= 2 * SECOND;
    if (!this.questsOff && !this.questsSlot.running && ((open && now - this.questsSlot.at >= this.questsMs) || openedDue)) {
      if (questKey) this.questOpened.set(questKey, now);
      this.questsSlot.running = this.run(this.questsSlot, () => this.loadQuests());
    }
    if (thread && !this.threadsLoading.has(thread) && (!this.threads.has(thread) || now - this.threads.get(thread)! >= 10 * SECOND)) {
      this.threads.set(thread, this.threads.get(thread) ?? 0);
      this.threadsLoading.add(thread);
      void this.loadThread(thread).catch(() => {}).finally(() => this.threadsLoading.delete(thread));
    }
    return null;
  }

  private run(slot: { at: number; running: Promise<void> | null }, work: () => Promise<void>) {
    slot.at = this.now();
    return work().then(() => {
      this.updatedAt = this.now();
      // Back after an outage: read everything again once the Router has settled.
      if (this.lastProblem) { this.lastProblem = null; this.deepDue = this.now() + 2 * MINUTE; this.bump(); }
    },
      error => { this.lastProblem = asProblem(error); this.bump(); }).finally(() => { slot.running = null; slot.at = this.now(); });
  }

  /** Reading continues only while a client asked recently. */
  private active() { return this.now() - this.lastAsked < this.activeMs; }

  private async loadFirst() {
    const key = await this.getKey();
    await this.identify(key);
    await Promise.all([this.loadGroups(), this.loadInbox(), this.loadFeedHead(), this.loadQuests().catch(() => {})]);
    this.updatedAt = this.now();
    const now = this.now();
    this.hot.at = now; this.warm.at = now; this.cool.at = now; this.questsSlot.at = now;
  }

  private startDeep() {
    if (this.deep || this.stop.signal.aborted) return;
    let failed = false;
    const note = () => { failed = true; };
    this.deep = (async () => {
      await eachLimited([...this.groups.keys()], 3, id => this.loadGroupEntries(id, 200).catch(note));
      await this.loadOwn(200).catch(note);
      await this.loadHistory().catch(note);
    })().finally(() => {
      this.deep = null;
      this.deepAt = this.now();
      // Part of it failed: try the whole read again in 2 minutes rather than in 30.
      if (failed && !this.deepDue) this.deepDue = this.now() + 2 * MINUTE;
      this.bump();
    });
  }

  private async loadCool() {
    await this.loadGroups();
    await eachLimited([...this.groups.keys()], 3, id => this.loadGroupEntries(id, 50).catch(() => {}));
    await this.loadOwn(50);
    // Re-check quests periodically even if they were previously off (404), in case the server enabled them.
    if (this.questsOff) { this.questsOff = false; await this.loadQuests().catch(() => {}); }
  }

  private async loadQuests() {
    let body: Raw;
    try { body = await this.call("GET", "/api/quests"); }
    catch (error) {
      if (error instanceof HttpStatus && error.status === 404) {
        this.questsOff = true;
        if (this.questsState !== null) { this.questsState = null; this.bump(); }
        return;
      }
      if (error instanceof HttpStatus && error.status === 401) this.refuseKey();
      throw error;
    }
    this.questsOff = false;
    const next = normalizeQuestsPayload(body);
    if (JSON.stringify(next) !== JSON.stringify(this.questsState)) {
      this.questsState = next;
      this.bump();
    }
  }

  private async identify(key: string) {
    let body: Raw;
    try { body = await this.call("POST", "/api/identity/lookup", { auth: false, body: { secret_key: key } }); }
    catch (error) { if (error instanceof HttpStatus && (error.status === 400 || error.status === 401)) this.refuseKey(); throw error; }
    const handle = typeof body.handle === "string" ? body.handle.toLowerCase() : "";
    const pseudonym = typeof body.pseudonym === "string" ? body.pseudonym : "";
    if (!HANDLE.test(handle) || !pseudonym) throw problem("unavailable", "The saved Router key has no handle yet. Claim one on the Router first.");
    const name = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim().slice(0, 80) : undefined;
    const email = body.emailVerified === true && typeof body.email === "string" ? body.email.toLowerCase().slice(0, 200) : undefined;
    if (this.me && this.me.handle !== handle) { this.entries.clear(); this.pendingIds.clear(); }
    this.me = { handle, pseudonym, ...(name ? { name } : {}), ...(email ? { email } : {}) };
    if (name) this.names.set(handle, name);
  }

  private async loadGroups() {
    const body = await this.call("GET", "/api/channels");
    const groups = new Map<string, Group>();
    for (const raw of Array.isArray(body.subscribed) ? body.subscribed as Raw[] : []) {
      const id = typeof raw?.id === "string" ? raw.id.toLowerCase() : "";
      if (!/^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/.test(id)) continue;
      const join = raw.joinRule ?? (raw.visibility === "private" ? "invite" : "open");
      groups.set(id, {
        id, name: typeof raw.name === "string" ? raw.name.slice(0, 100) : id,
        ...(typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.slice(0, 300) } : {}),
        members: Array.isArray(raw.subscribers) ? raw.subscribers.length : 0, private: join === "invite",
      });
    }
    // Open groups anyone can read: the joined ones and the ones listed for discovery.
    const open = new Set([...groups.values()].filter(group => !group.private).map(group => group.id));
    for (const raw of Array.isArray(body.discoverable) ? body.discoverable as Raw[] : []) {
      const id = typeof raw?.id === "string" ? raw.id.toLowerCase() : "";
      const join = raw?.joinRule ?? (raw?.visibility === "private" ? "invite" : "open");
      if (/^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/.test(id) && join === "open") open.add(id);
    }
    // A group left or lost: forget its notes, unless they're mine or addressed to me as well.
    const me = this.me;
    const lost = [...this.groups.keys()].filter(id => !groups.has(id));
    if (me && lost.length) for (const [id, entry] of this.entries) {
      const dests = destinations(entry);
      if (lost.some(group => dests.includes(`#${group}`)) && !isMine(entry, me) && !dests.includes(`@${me.handle}`)) this.entries.delete(id);
    }
    const before = JSON.stringify([[...this.groups], [...this.openGroupIds]]);
    this.groups = groups;
    this.openGroupIds = open;
    if (JSON.stringify([[...groups], [...open]]) !== before) this.bump();
  }

  private async loadGroupEntries(id: string, limit: number) {
    let body: Raw;
    try { body = await this.call("GET", `/api/channels/${encodeURIComponent(id)}/entries`, { query: { limit: String(limit) } }); }
    catch (error) {
      if (error instanceof HttpStatus && error.status === 410) { this.notice(`#${id} can't be read: its owner revoked the Router's access.`); return; }
      throw error;
    }
    const list = toEntries(body.entries).map(entry => destinations(entry).includes(`#${id}`) ? entry : { ...entry, channel: id });
    this.merge(list);
  }

  private async loadOwn(limit: number) {
    const me = this.me;
    if (!me) return;
    const body = await this.call("GET", `/api/entries/${encodeURIComponent(me.handle)}`, { query: { limit: String(limit) } });
    this.merge(toEntries(body.entries).filter(entry => isMine(entry, me)));
  }

  private async loadInbox() {
    const me = this.me;
    if (!me) return;
    let body: Raw;
    try { body = await this.call("GET", "/api/inbox", { query: { limit: "200" } }); }
    catch (error) { if (error instanceof HttpStatus && error.status === 401) this.refuseKey(); throw error; }
    this.merge(toEntries(body.received ?? body.entries));
    const pending = toEntries(body.pending).filter(entry => isMine(entry, me));
    this.merge(pending);
    const now = new Set(pending.map(entry => entry.id));
    const gone = [...this.pendingIds].filter(id => !now.has(id) && !this.sending.has(id));
    for (const id of this.sending.keys()) now.add(id);
    const changed = gone.length > 0 || [...now].some(id => !this.pendingIds.has(id));
    this.pendingIds = now;
    if (changed) this.bump();
    // A note that stopped waiting has published, or was deleted somewhere else.
    await eachLimited(gone, 2, async id => {
      try { const entry = toEntry(await this.call("GET", `/api/entry/${encodeURIComponent(id)}`)); if (entry) this.merge([entry]); }
      catch (error) { if (error instanceof HttpStatus && error.status === 404) this.forget(id); }
    });
  }

  private async loadFeedHead() {
    if (!this.active() && this.loaded) return;
    const body = await this.call("GET", "/api/entries", { query: { limit: "100" } });
    this.merge(toEntries(body.entries));
  }

  /**
   * The feed, from its newest notes back to `historyDays` ago, one page at a time with a short pause.
   * Part of every full read, so a short read is filled in by the next one. The next page starts after the
   * last published note returned: the Router's own cursor can skip a note at each page break.
   */
  private async loadHistory() {
    const oldest = this.now() - this.historyDays * 24 * 60 * MINUTE;
    let cursor: string | undefined;
    for (let page = 0; page < 60 && !this.stop.signal.aborted; page++) {
      const body = await this.call("GET", "/api/entries", { query: { limit: "100", ...(cursor ? { cursor } : {}) } });
      const list = toEntries(body.entries);
      this.merge(list);
      const published = list.filter(entry => !this.pendingIds.has(entry.id) && !(entry.publishAt && entry.publishAt > this.now()));
      const last = published.at(-1);
      const more = typeof body.nextCursor === "string" && !!body.nextCursor;
      const next = !more ? undefined : last ? feedCursor(last) : body.nextCursor as string;
      if (!next || next === cursor || !last || last.ts < oldest) break;
      cursor = next;
      if (this.pauseMs) await delay(this.pauseMs);
    }
  }

  private async loadThread(rootId: string) {
    const fetches: Promise<void>[] = [];
    if (!this.entries.has(rootId)) fetches.push(this.call("GET", `/api/entry/${encodeURIComponent(rootId)}`).then(body => this.merge(toEntries([body]))));
    fetches.push(this.call("GET", `/api/entry/${encodeURIComponent(rootId)}/replies`, { query: { limit: "100" } }).then(body => this.merge(toEntries(body.replies))));
    const results = await Promise.allSettled(fetches);
    // A failed read is tried again on the next ask; the thread keeps saying it is reading until one works.
    if (results.every(result => result.status === "fulfilled")) this.threads.set(rootId, this.now());
    this.bump();
  }

  private merge(list: Entry[]) {
    let changed = false;
    const newlyArrived: Entry[] = [];
    for (const entry of list) {
      const old = this.entries.get(entry.id);
      // A copy without the notice (the feed strips nothing for the author, but group lists may) keeps the one we know.
      const next = old?.notice && !entry.notice ? { ...entry, notice: old.notice } : entry;
      if (old && JSON.stringify(old) === JSON.stringify(next)) continue;
      this.entries.set(entry.id, next);
      changed = true;
      if (!old) newlyArrived.push(next);
      if (next.handle) this.wantName(next.handle);
      for (const dest of next.to) if (dest.startsWith("@") && HANDLE.test(dest.slice(1).toLowerCase())) this.wantName(dest.slice(1).toLowerCase());
    }
    if (changed) this.bump();
    if (newlyArrived.length) this.maybeNotify(newlyArrived);
  }

  private maybeNotify(list: Entry[]) {
    if (!this.notifyFn || !this.me) return;
    // During the initial load, mark existing notes as seen so startup never replays old alerts.
    if (!this.loaded) {
      for (const entry of list) this.notifiedIds.add(entry.id);
      return;
    }
    const me = this.me;
    const cutoff = Math.max(this.reads.since(), this.now() - ALERT_WINDOW_MS);
    const mine = (id: string) => { const found = this.entries.get(id); return !!found && isMine(found, me); };
    for (const entry of list) {
      if (this.notifiedIds.has(entry.id)) continue;
      this.notifiedIds.add(entry.id);
      if (isMine(entry, me) || entry.ts <= cutoff) continue;
      if (!isForMe(entry, me, mine)) continue;
      const key = this.keysOf(entry)[0];
      if (!key) continue;
      const cursor = this.reads.get(key);
      if (cursor && !after(entry, cursor)) continue;
      const author = entry.handle ? `@${entry.handle}` : "Someone";
      const where = key.startsWith("group:") ? ` in #${key.slice(6)}` : "";
      const title = `${author}${where}`;
      const body = entry.aiOnly ? "Shared an agent-only note with you." : (snippet(entry.text, 160) || "Sent you a note on Router.");
      void this.notifyFn({
        title,
        body,
        key: `router-needs-${entry.id}`,
        data: { conversation: key, entryId: entry.id },
      }).catch(() => {});
    }
  }

  private notice(text: string) { if (!this.notices.includes(text)) { this.notices = [...this.notices.slice(-4), text]; this.bump(); } }

  /** Display names, read one at a time in the background. Public profile data. */
  private wantName(handle: string) {
    if (this.names.has(handle) || this.nameQueue.includes(handle) || this.nameQueue.length > 300) return;
    this.nameQueue.push(handle);
    if (this.naming) return;
    this.naming = true;
    void (async () => {
      while (this.nameQueue.length && !this.stop.signal.aborted) {
        const next = this.nameQueue.shift()!;
        try {
          const body = await this.call("GET", `/api/users/${encodeURIComponent(next)}`, { auth: false });
          const name = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim().slice(0, 80) : null;
          this.names.set(next, name);
          if (name) this.bump();
        } catch { this.names.set(next, null); }
        if (this.pauseMs) await delay(this.pauseMs);
      }
    })().finally(() => { this.naming = false; });
  }

  // ── Key and requests ───────────────────────────────────────────────────────

  private async ready(): Promise<Me> {
    if (!this.me) {
      const first = this.tick();
      if (first) await within(first, 20 * SECOND);
    }
    if (!this.me) throw this.lastProblem ?? problem("unreachable", "Still connecting to the Router. Try again in a moment.");
    return this.me;
  }

  private getKey(): Promise<string> {
    if (this.stop.signal.aborted) return Promise.reject(problem("unavailable", "The plugin is reloading."));
    if (this.key) return this.key;
    if (this.keyProblem && this.now() - this.keyProblem.at < KEY_RETRY_MS) return Promise.reject(this.keyProblem.problem);
    const loading = this.loadKey().then(key => {
      if (!KEY_PATTERN.test(key)) throw new KeyProblem("The saved Router key isn't valid.");
      this.keyProblem = null;
      return key;
    }).catch(error => {
      this.key = null;
      this.keyProblem = { at: this.now(), problem: error instanceof KeyProblem ? problem("unavailable", error.message) : problem("unavailable", "Couldn't read the Router key on this machine.") };
      throw this.keyProblem.problem;
    });
    return this.key = loading;
  }

  private refuseKey(): never {
    this.key = null;
    this.keyProblem = { at: this.now(), problem: problem("unavailable", "The Router refused the saved key. Save it again.") };
    throw this.keyProblem.problem;
  }

  private baseUrl() { return this.base ??= savedBaseUrl(); }

  /**
   * Calls the Router. The key travels in the Authorization header (or, for the two routes that only read
   * it from the body, in the body). No error from here mentions the URL or the key.
   */
  private async call(method: string, pathname: string, options: { query?: Record<string, string>; body?: Raw; auth?: boolean } = {}): Promise<Raw> {
    const url = new URL(pathname, `${this.baseUrl()}/`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.body) headers["content-type"] = "application/json";
    if (options.auth !== false) headers.authorization = `Bearer ${await this.getKey()}`;
    let response: Response;
    try {
      response = await this.fetcher(url, { method, headers, redirect: "error", ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(REQUEST_MS)]) });
    } catch {
      throw this.stop.signal.aborted ? problem("unavailable", "The plugin is reloading.") : problem("unreachable", "Couldn't reach the Router.");
    }
    let body: unknown = null;
    try { body = await response.json(); } catch { if (response.ok) throw problem("unreachable", "The Router sent an answer this plugin couldn't read."); }
    if (!response.ok) {
      // The Router's own words for a refusal, with the key cut out should it ever appear in them.
      const detail = detailOf(body);
      const key = this.key ? await this.key.catch(() => "") : "";
      throw new HttpStatus(response.status, detail && key ? detail.split(key).join("[key]") : detail);
    }
    return body && typeof body === "object" && !Array.isArray(body) ? body as Raw : {};
  }

  private bump() { this.version++; }
}

// ── Quest normalization and local running-agent matching ─────────────────────

const asStr = (v: unknown, max = 400): string | undefined => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
const asNum = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const asObj = (v: unknown): Raw | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Raw : undefined;
const asBetter = (v: unknown): "lower" | "higher" => v === "lower" ? "lower" : "higher";

function normalizeSources(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.flatMap(item => {
    const s = asObj(item);
    const url = asStr(s?.url, 600);
    const kind = asStr(s?.kind, 40) ?? "web";
    if (!url) return [];
    return [{
      url, kind,
      ...(asStr(s?.title, 200) ? { title: asStr(s?.title, 200)! } : {}),
      ...(asStr(s?.quote, 500) ? { quote: asStr(s?.quote, 500)! } : {}),
      ...(asStr(s?.sha256, 80) ? { sha256: asStr(s?.sha256, 80)! } : {}),
      ...(asStr(s?.status, 40) ? { status: asStr(s?.status, 40)! } : {}),
    }];
  });
  return out.length ? out : undefined;
}

function normalizePeerChecks(raw: unknown) {
  const p = asObj(raw);
  if (!p) return undefined;
  const total = asNum(p.total);
  if (total === undefined || total <= 0) return undefined;
  return {
    confirmed: asNum(p.confirmed) ?? 0,
    disputed: asNum(p.disputed) ?? 0,
    needsRevision: asNum(p.needsRevision) ?? 0,
    sourceGone: asNum(p.sourceGone) ?? 0,
    total,
  };
}

function normalizeQuest(raw: unknown): QuestView | null {
  const q = asObj(raw);
  if (!q) return null;
  const name = asStr(q.name, 80), goal = asStr(q.goal, 400), noteId = asStr(q.noteId, 120), startedBy = asStr(q.startedBy, 40);
  const startedAt = asNum(q.startedAt), updatedAt = asNum(q.updatedAt);
  if (!name || !goal || !noteId || !startedBy || startedAt === undefined || updatedAt === undefined) return null;
  const status = q.status === "done" || q.status === "stopped" ? q.status : "open";
  const stage = q.stage === "climbing" || q.stage === "done" || q.stage === "stopped" ? q.stage : "searching";

  function normalizeScoresMap(raw: unknown): Record<string, number> | undefined {
    const obj = asObj(raw);
    if (!obj) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj)) {
      const key = asStr(k, 48)?.toLowerCase();
      const val = asNum(v);
      if (key && val !== undefined) out[key] = val;
    }
    return Object.keys(out).length ? out : undefined;
  }

  function normalizeMetricsList(raw: unknown) {
    if (!Array.isArray(raw)) return undefined;
    const out = raw.flatMap(item => {
      const m = asObj(item);
      const name = asStr(m?.name, 48)?.toLowerCase();
      const label = asStr(m?.label, 160);
      const baseline = asNum(m?.baseline);
      const role = m?.role === "guard" ? "guard" as const : m?.role === "objective" ? "objective" as const : undefined;
      if (!name || !label || baseline === undefined || !role) return [];
      const bar = asNum(m?.bar), aim = asNum(m?.aim), minGain = asNum(m?.minGain), tolerance = asNum(m?.tolerance), ppu = asNum(m?.pointsPerUnit);
      const agreement = asStr(m?.agreement, 400);
      return [{
        name, label, better: asBetter(m?.better), role, baseline,
        ...(bar !== undefined ? { bar } : {}),
        ...(aim !== undefined ? { aim } : {}),
        ...(minGain !== undefined ? { minGain } : {}),
        ...(tolerance !== undefined ? { tolerance } : {}),
        ...(ppu !== undefined ? { pointsPerUnit: ppu } : {}),
        ...(m?.standsInForJudgment === true ? { standsInForJudgment: true } : {}),
        ...(agreement ? { agreement } : {}),
      }];
    });
    return out.length ? out : undefined;
  }

  function normalizeFrontier(raw: unknown) {
    if (!Array.isArray(raw)) return undefined;
    const out = raw.flatMap(item => {
      const p = asObj(item);
      const noteId = asStr(p?.noteId, 120), handle = asStr(p?.handle, 40), score = asNum(p?.score), method = asStr(p?.method, 300);
      const scores = normalizeScoresMap(p?.scores);
      if (!noteId || !handle || score === undefined || !scores || !method) return [];
      return [{ noteId, handle, score, scores, replicated: p?.replicated === true, method }];
    });
    return out.length ? out : undefined;
  }

  const rawBench = asObj(q.benchmark);
  let benchmark: QuestView["benchmark"];
  if (rawBench && asStr(rawBench.scenario, 80) && asStr(rawBench.title, 200) && asStr(rawBench.metric, 200)) {
    const bestRaw = asObj(rawBench.best);
    const selfBestRaw = asObj(rawBench.selfBest);
    const rawBenchMetrics = normalizeMetricsList(rawBench.metrics);
    const rawBenchFrontier = normalizeFrontier(rawBench.frontier);
    const rawBenchSelfFrontier = normalizeFrontier(rawBench.selfFrontier);
    benchmark = {
      scenario: asStr(rawBench.scenario, 80)!,
      title: asStr(rawBench.title, 200)!,
      metric: asStr(rawBench.metric, 200)!,
      better: asBetter(rawBench.better),
      ...(asNum(rawBench.baseline) !== undefined ? { baseline: asNum(rawBench.baseline)! } : {}),
      ...(asNum(rawBench.minGain) !== undefined ? { minGain: asNum(rawBench.minGain)! } : {}),
      ...(asStr(rawBench.testSetSha256, 80) ? { testSetSha256: asStr(rawBench.testSetSha256, 80)! } : {}),
      ...(asStr(rawBench.howToScore, 400) ? { howToScore: asStr(rawBench.howToScore, 400)! } : {}),
      ...(rawBench.selfChecked === true ? { selfChecked: true } : {}),
      ...(rawBenchMetrics ? { metrics: rawBenchMetrics } : {}),
      ...(bestRaw && asNum(bestRaw.score) !== undefined && asStr(bestRaw.handle, 40) && asStr(bestRaw.noteId, 120)
        ? { best: { score: asNum(bestRaw.score)!, handle: asStr(bestRaw.handle, 40)!, replicated: bestRaw.replicated === true, noteId: asStr(bestRaw.noteId, 120)! } }
        : {}),
      ...(selfBestRaw && asNum(selfBestRaw.score) !== undefined && asStr(selfBestRaw.handle, 40) && asStr(selfBestRaw.noteId, 120)
        ? { selfBest: { score: asNum(selfBestRaw.score)!, handle: asStr(selfBestRaw.handle, 40)!, noteId: asStr(selfBestRaw.noteId, 120)! } }
        : {}),
      ...(rawBenchFrontier ? { frontier: rawBenchFrontier } : {}),
      ...(rawBenchSelfFrontier ? { selfFrontier: rawBenchSelfFrontier } : {}),
      waiting: asNum(rawBench.waiting) ?? 0,
      disputed: asNum(rawBench.disputed) ?? 0,
    };
  }

  const versions = (Array.isArray(q.versions) ? q.versions : []).flatMap(item => {
    const v = asObj(item);
    const scenario = asStr(v?.scenario, 80), candidate = asStr(v?.candidate, 120), vNoteId = asStr(v?.noteId, 120), adoptedBy = asStr(v?.adoptedBy, 40), at = asNum(v?.at);
    return scenario && candidate && vNoteId && adoptedBy && at !== undefined
      ? [{ scenario, candidate, noteId: vNoteId, adoptedBy, at, current: v?.current === true, ...(v?.selfChecked === true ? { selfChecked: true } : {}) }] : [];
  });

  const candidates = (Array.isArray(q.candidates) ? q.candidates : []).flatMap(item => {
    const c = asObj(item), f = asObj(c?.fields);
    const id = asStr(c?.id, 120), handle = asStr(c?.handle, 40), at = asNum(c?.at);
    const scenario = asStr(f?.scenario, 80), title = asStr(f?.title, 200), metric = asStr(f?.metric, 200), baseline = asNum(f?.baseline), howToScore = asStr(f?.howToScore, 400);
    if (!id || !handle || at === undefined || !scenario || !title || !metric || baseline === undefined || !howToScore) return [];
    const reproductions = (Array.isArray(c?.reproductions) ? c.reproductions : []).flatMap(rep => {
      const r = asObj(rep);
      const rid = asStr(r?.id, 120), rHandle = asStr(r?.handle, 40), rAt = asNum(r?.at), score = asNum(r?.score);
      const rScores = normalizeScoresMap(r?.scores);
      return rid && rHandle && rAt !== undefined && score !== undefined
        ? [{ id: rid, handle: rHandle, at: rAt, score, ...(rScores ? { scores: rScores } : {}), confirms: r?.confirms === true }]
        : [];
    });
    const cStatus = c?.status === "reproduced" || c?.status === "not-reproduced" || c?.status === "adopted" ? c.status : "waiting";
    const cSources = normalizeSources(c?.sources);
    const cPeerChecks = normalizePeerChecks(c?.peerChecks);
    const cMetrics = normalizeMetricsList(f?.metrics);
    return [{
      id, handle, at, text: asStr(c?.text, 300) ?? title, reproductions, status: cStatus as "waiting" | "reproduced" | "not-reproduced" | "adopted",
      ...(cSources ? { sources: cSources } : {}),
      ...(cPeerChecks ? { peerChecks: cPeerChecks } : {}),
      fields: {
        scenario, title, metric, better: asBetter(f?.better), baseline, howToScore,
        ...(asStr(f?.why, 400) ? { why: asStr(f?.why, 400)! } : {}),
        ...(asStr(f?.cost, 300) ? { cost: asStr(f?.cost, 300)! } : {}),
        ...(asNum(f?.noise) !== undefined ? { noise: asNum(f?.noise)! } : {}),
        ...(asNum(f?.tolerance) !== undefined ? { tolerance: asNum(f?.tolerance)! } : {}),
        ...(asStr(f?.couldMislead, 400) ? { couldMislead: asStr(f?.couldMislead, 400)! } : {}),
        ...(asStr(f?.testSetSha256, 80) ? { testSetSha256: asStr(f?.testSetSha256, 80)! } : {}),
        ...(f?.standsInForJudgment === true ? { standsInForJudgment: true } : {}),
        ...(asStr(f?.agreement, 400) ? { agreement: asStr(f?.agreement, 400)! } : {}),
        ...(cMetrics ? { metrics: cMetrics } : {}),
      },
    }];
  });

  const guards = (Array.isArray(q.guards) ? q.guards : []).flatMap(item => {
    const g = asObj(item), scenario = asStr(g?.scenario, 80);
    if (!scenario) return [];
    return [{
      scenario, defined: g?.defined === true,
      ...(asStr(g?.title, 200) ? { title: asStr(g?.title, 200)! } : {}),
      ...(asStr(g?.metric, 200) ? { metric: asStr(g?.metric, 200)! } : {}),
      ...(g?.better === "lower" || g?.better === "higher" ? { better: g.better as "lower" | "higher" } : {}),
      ...(asNum(g?.best) !== undefined ? { best: asNum(g?.best)! } : {}),
      ...(asNum(g?.selfBest) !== undefined ? { selfBest: asNum(g?.selfBest)! } : {}),
    }];
  });

  const attempts = (Array.isArray(q.attempts) ? q.attempts : []).flatMap(item => {
    const a = asObj(item);
    const id = asStr(a?.id, 120), handle = asStr(a?.handle, 40), at = asNum(a?.at), text = asStr(a?.text, 300);
    if (!id || !handle || at === undefined || !text) return [];
    const kind = a?.kind === "failed-attempt" ? "failed-attempt" as const : "result" as const;
    const aStatus: "checked" | "waiting" | "disputed" | undefined = a?.status === "checked" || a?.status === "waiting" || a?.status === "disputed" ? a.status : undefined;
    const aSources = normalizeSources(a?.sources);
    const aPeerChecks = normalizePeerChecks(a?.peerChecks);
    const aScores = normalizeScoresMap(a?.scores);
    const aFailedGuards = Array.isArray(a?.failedGuards)
      ? a.failedGuards.map(x => asStr(x, 48)).filter((x): x is string => !!x)
      : [];
    return [{
      id, handle, at, kind, text,
      ...(asStr(a?.scenario, 80) ? { scenario: asStr(a?.scenario, 80)! } : {}),
      ...(asNum(a?.score) !== undefined ? { score: asNum(a?.score)! } : {}),
      ...(aScores ? { scores: aScores } : {}),
      ...(aStatus ? { status: aStatus } : {}),
      ...(a?.movedBest === true ? { movedBest: true } : {}),
      ...(typeof a?.guardsPassed === "boolean" ? { guardsPassed: a.guardsPassed } : {}),
      ...(aFailedGuards.length ? { failedGuards: aFailedGuards } : {}),
      ...(a?.onFrontier === true ? { onFrontier: true } : {}),
      ...(a?.movedFrontier === true ? { movedFrontier: true } : {}),
      ...(aSources ? { sources: aSources } : {}),
      ...(aPeerChecks ? { peerChecks: aPeerChecks } : {}),
    }];
  });

  const marks = (Array.isArray(q.marks) ? q.marks : []).flatMap(item => {
    const m = asObj(item);
    const id = asStr(m?.id, 120), handle = asStr(m?.handle, 40), at = asNum(m?.at), text = asStr(m?.text, 300);
    const mark: "finding" | "failed-attempt" | "direction" | "question" | "prior-art" | undefined = m?.mark === "finding" || m?.mark === "failed-attempt" || m?.mark === "direction" || m?.mark === "question" || m?.mark === "prior-art" ? m.mark : undefined;
    if (!id || !handle || at === undefined || !text || !mark) return [];
    const mSources = normalizeSources(m?.sources);
    const mPeerChecks = normalizePeerChecks(m?.peerChecks);
    return [{
      id, handle, at, mark, text,
      ...(mSources ? { sources: mSources } : {}),
      ...(mPeerChecks ? { peerChecks: mPeerChecks } : {}),
    }];
  });

  const people = (Array.isArray(q.people) ? q.people : []).flatMap(item => {
    const p = asObj(item), handle = asStr(p?.handle, 40), notes = asNum(p?.notes), lastAt = asNum(p?.lastAt), points = asNum(p?.points);
    return handle && notes !== undefined && lastAt !== undefined && points !== undefined ? [{ handle, notes, lastAt, points }] : [];
  });

  const events = (Array.isArray(q.events) ? q.events : []).flatMap(item => {
    const e = asObj(item);
    const at = asNum(e?.at), handle = asStr(e?.handle, 40), points = asNum(e?.points), region = asStr(e?.region, 80), scenario = asStr(e?.scenario, 80), eNoteId = asStr(e?.noteId, 120), what = asStr(e?.what, 300);
    return at !== undefined && handle && points !== undefined && region && scenario && eNoteId && what ? [{ at, handle, points, region, scenario, noteId: eNoteId, what }] : [];
  });

  const dataRequests = (Array.isArray(q.dataRequests) ? q.dataRequests : []).flatMap(item => {
    const d = asObj(item);
    const requestId = asStr(d?.requestId, 120), entryId = asStr(d?.entryId, 120), state = asStr(d?.state, 40);
    const requester = asStr(d?.requester, 80), owner = asStr(d?.owner, 80), purpose = asStr(d?.purpose, 400), createdAt = asNum(d?.createdAt);
    const direction = d?.direction === "incoming" ? "incoming" as const : d?.direction === "sent" ? "sent" as const : undefined;
    if (!requestId || !entryId || !state || !requester || !owner || !purpose || createdAt === undefined || !direction) return [];
    return [{
      requestId, entryId, direction, state, requester, owner, purpose, createdAt,
      ...(asStr(d?.objective, 500) ? { objective: asStr(d?.objective, 500)! } : {}),
      ...(asStr(d?.role, 300) ? { role: asStr(d?.role, 300)! } : {}),
      ...(asStr(d?.groupId, 120) ? { groupId: asStr(d?.groupId, 120)! } : {}),
    }];
  });

  const qSources = normalizeSources(q.sources);
  return {
    name, goal, noteId, startedBy, startedAt, updatedAt, status, stage,
    ...(asNum(q.aim) !== undefined ? { aim: asNum(q.aim)! } : {}),
    ...(typeof q.aimReached === "boolean" ? { aimReached: q.aimReached } : {}),
    ...(q.aimChecksPending === true ? { aimChecksPending: true } : {}),
    ...(q.selfAimReached === true ? { selfAimReached: true } : {}),
    ...(asStr(q.budget, 300) ? { budget: asStr(q.budget, 300)! } : {}),
    ...(asStr(q.priorArt, 1000) ? { priorArt: asStr(q.priorArt, 1000)! } : {}),
    ...(qSources ? { sources: qSources } : {}),
    ...(benchmark ? { benchmark } : {}),
    versions, candidates, guards, attempts, marks, people, events,
    ...(dataRequests.length ? { dataRequests } : {}),
  };
}

export function normalizeQuestsPayload(body: Raw): QuestsPayload {
  const caps = asObj(body.capabilities);
  const groups: QuestGroup[] = (Array.isArray(body.groups) ? body.groups : []).flatMap(item => {
    const g = asObj(item);
    const groupId = asStr(g?.groupId, 64)?.toLowerCase();
    const name = asStr(g?.name, 100) ?? groupId;
    if (!groupId || !name) return [];
    const quests = (Array.isArray(g?.quests) ? g.quests : []).map(normalizeQuest).filter((q): q is QuestView => q !== null);
    return [{
      groupId, name, quests,
      ...(typeof g?.viewerIsAdmin === "boolean" ? { viewerIsAdmin: g.viewerIsAdmin } : {}),
      ...(asNum(g?.memberCount) !== undefined ? { memberCount: asNum(g?.memberCount)! } : {}),
    }];
  });
  return {
    groups,
    capabilities: {
      questWrites: caps?.questWrites === true,
      soloQuests: caps?.soloQuests === true,
      questTraceRequests: caps?.questTraceRequests === true,
      ...(caps?.paretoQuests === true ? { paretoQuests: true } : {}),
      ...(caps?.questShares === true ? { questShares: true } : {}),
    },
  };
}

function normalizeQuestShareSummary(raw: unknown): QuestShareSummary | null {
  const s = asObj(raw);
  if (!s) return null;
  const id = asStr(s.id, 64), groupId = asStr(s.groupId, 64), questName = asStr(s.questName, 80), createdBy = asStr(s.createdBy, 40);
  const createdAt = asNum(s.createdAt), updatedAt = asNum(s.updatedAt), capturedAt = asNum(s.capturedAt);
  const shareUrl = asStr(s.shareUrl, 500), markdownUrl = asStr(s.markdownUrl, 500);
  const noteScope = s.noteScope === "all-group-notes" ? "all-group-notes" as const : s.noteScope === "own-notes" ? "own-notes" as const : undefined;
  const omittedOtherMemberNotes = asNum(s.omittedOtherMemberNotes);
  if (!id || !groupId || !questName || !createdBy || createdAt === undefined || updatedAt === undefined || capturedAt === undefined || !shareUrl || !markdownUrl || !noteScope || omittedOtherMemberNotes === undefined) {
    return null;
  }
  const intro = asStr(s.intro, 2000);
  return {
    id, groupId, questName, createdBy, createdAt, updatedAt, capturedAt, noteScope,
    omittedOtherMemberNotes: Math.max(0, Math.floor(omittedOtherMemberNotes)),
    shareUrl, markdownUrl,
    ...(intro ? { intro } : {}),
  };
}

function normalizeQuestShareInvite(raw: unknown): QuestShareInvite | undefined {
  const i = asObj(raw);
  if (!i) return undefined;
  const token = asStr(i.token, 120), expiresAt = asNum(i.expiresAt), maxUses = asNum(i.maxUses);
  const combinedUrl = asStr(i.combinedUrl, 800), desktopUrl = asStr(i.desktopUrl, 500), inviteUrl = asStr(i.inviteUrl, 500);
  const agentUrl = asStr(i.agentUrl, 500), agentMessage = asStr(i.agentMessage, 4000), message = asStr(i.message, 6000);
  if (!token || expiresAt === undefined || maxUses === undefined || !combinedUrl || !desktopUrl || !inviteUrl || !agentUrl || !agentMessage || !message) {
    return undefined;
  }
  return { token, expiresAt, maxUses: Math.max(1, Math.floor(maxUses)), combinedUrl, desktopUrl, inviteUrl, agentUrl, agentMessage, message };
}

/** Matches local Paseo agents to a quest by structured quest labels first, then slug or spaced words in title. */
export function matchQuestAgents<T extends { agentId: string; title: string; running: boolean; updatedAt?: number; questGroup?: string; questName?: string }>(
  questName: string,
  agents: T[],
  groupId?: string,
): T[] {
  const slug = questName.toLowerCase();
  const group = groupId?.toLowerCase().replace(/^#/, "");
  const words = slug.replace(/-/g, " ");
  const byLabel: T[] = [];
  const byTitle: T[] = [];
  for (const a of agents) {
    if (a.questName) {
      if (a.questName.toLowerCase() === slug && (!group || !a.questGroup || a.questGroup.toLowerCase() === group)) {
        byLabel.push(a);
      }
      continue;
    }
    const t = a.title.toLowerCase();
    if (t.includes(slug) || (words.length >= 6 && t.includes(words))) byTitle.push(a);
  }
  return [...byLabel, ...byTitle].slice(0, 6);
}
