import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  ActivityScope, ActivityWindow, Alert, ConversationKey, Live, Message,
  deleteMessage, findPeople, listQuestShares, markBadgesSeen, markConversationRead, messageShown, publishMessage, revokeQuestShare, sendMessage, sendQuestNote, shareQuest, syncMessages, undoMessage,
} from "../shared/contracts.js";
import type { QuestHandoff } from "./quest-handoff.js";

/** The plugin's RPCs, through the host the panel belongs to. Tests pass a fake. */
export interface Source {
  sync(input: RpcInput<typeof syncMessages>): Promise<RpcOutput<typeof syncMessages>>;
  send(input: RpcInput<typeof sendMessage>): Promise<RpcOutput<typeof sendMessage>>;
  shown(input: RpcInput<typeof messageShown>): Promise<RpcOutput<typeof messageShown>>;
  undo(input: RpcInput<typeof undoMessage>): Promise<RpcOutput<typeof undoMessage>>;
  publish(input: RpcInput<typeof publishMessage>): Promise<RpcOutput<typeof publishMessage>>;
  remove(input: RpcInput<typeof deleteMessage>): Promise<RpcOutput<typeof deleteMessage>>;
  read(input: RpcInput<typeof markConversationRead>): Promise<RpcOutput<typeof markConversationRead>>;
  people(input: RpcInput<typeof findPeople>): Promise<RpcOutput<typeof findPeople>>;
  questNote?(input: RpcInput<typeof sendQuestNote>): Promise<RpcOutput<typeof sendQuestNote>>;
  listQuestShares?(input: RpcInput<typeof listQuestShares>): Promise<RpcOutput<typeof listQuestShares>>;
  shareQuest?(input: RpcInput<typeof shareQuest>): Promise<RpcOutput<typeof shareQuest>>;
  revokeQuestShare?(input: RpcInput<typeof revokeQuestShare>): Promise<RpcOutput<typeof revokeQuestShare>>;
  badgesSeen?(input: RpcInput<typeof markBadgesSeen>): Promise<RpcOutput<typeof markBadgesSeen>>;
}

export type Full = Extract<RpcOutput<typeof syncMessages>, { conversations: unknown }>;
export type Route =
  | { view: "list" }
  | { view: "conversation"; key: ConversationKey }
  | { view: "thread"; id: string; back: Route }
  | { view: "quest"; groupId: string; name: string; back?: Route }
  | { view: "new-quest"; groupId?: string }
  | { view: "activity"; scope: ActivityScope; groupId?: string; window: ActivityWindow; back: Route }
  | { view: "new" };
/** The note being answered, and who the answer reaches: the same audience as that note. */
export type ReplyRef = { id: string; author: string; snippet: string; audience?: string };
/** A message being sent from here, until the Router's copy shows in its conversation. */
export interface Outgoing {
  clientId: string; conversation: ConversationKey; text: string; replyTo?: ReplyRef; createdAt: number;
  status: "saving" | "saved" | "failed"; error?: string; message?: Message;
  notice?: { noticeId: string; noticeSha256: string } | null; reported?: boolean;
}
/** Honest inline sharing notice for a quest note posted directly from the quest UI. */
export interface QuestNotice {
  entryId: string;
  groupId: string;
  text: string;
  audience: string;
  preview?: string;
  notice: { noticeId: string; noticeSha256: string } | null;
  state: "sending" | "waiting" | "sent" | "unseen" | "held";
  undoUntil?: number;
  publishAt?: number;
  reported: boolean;
  error?: string;
}
export interface State {
  route: Route;
  data: Full | null;
  /** The route the data was answered for. */
  dataRoute: string;
  live: Live;
  error: string | null;
  /** Why the last read failed: "unreachable" (the Router didn't answer) or "unavailable" (no usable key). */
  errorCode: string | null;
  outgoing: Outgoing[];
  drafts: Record<string, string>;
  replyTo: Record<string, ReplyRef | undefined>;
  /** How many of the open conversation's newest messages to show. */
  limit: number;
  /** Where the "New" divider sits in the open conversation: after this read point. */
  divider: { key: string; cursor: { ts: number; id: string } | null } | null;
  /** A short message about the last action, such as a failed delete. */
  flash: { text: string; tone: "info" | "error"; at: number } | null;
  /** A message a person just typed in one of your groups, popped up at the bottom of the column. */
  alert: Alert | null;
  /** The note being given to one of the person's agents: the sheet for it is open. */
  handoff: Message | null;
  /** A quest action being handed to one of the person's agents. */
  questHandoff: QuestHandoff | null;
  /** Latest quest note's inline sharing notice, rendered before `shown` is recorded. */
  questNotice: QuestNotice | null;
}

const POLL_MS = 2500;
/** How long a pop-up stays before it goes by itself. */
const ALERT_MS = 8000;
/** With no Router tab open, only the header badge asks, this often. */
const BADGE_MS = 30_000;
const routeKey = (route: Route) => JSON.stringify(
  route.view === "thread"
    ? { view: "thread", id: route.id }
    : route.view === "quest"
      ? { view: "quest", groupId: route.groupId, name: route.name }
      : route.view === "activity"
        ? { view: "activity", scope: route.scope, groupId: route.groupId ?? null, window: route.window }
        : route,
);
/** The conversation on screen: the open one, or the one a note or thread was opened from. */
export const conversationUnder = (route: Route): ConversationKey | undefined =>
  route.view === "conversation" ? route.key : route.view === "thread" && route.back.view === "conversation" ? route.back.key : undefined;
/**
 * New posts in the other conversations, for the back arrow: groups, direct notes and notes to yourself,
 * and Everyone only when the person asked for public notes to count. `forMe`: some are addressed to them.
 */
export function newElsewhere(data: Full | null, here: ConversationKey | undefined) {
  let count = 0, forMe = false;
  for (const c of data?.conversations ?? []) {
    if (c.key === here || (c.kind === "public" && !data?.settings.publicInBadge)) continue;
    count += c.unread;
    if (c.unreadForMe) forMe = true;
  }
  return { count, forMe };
}

let ids = 0;
const clientId = () => `rm-${Date.now().toString(36)}-${(++ids).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export class Store {
  private state: State = {
    route: { view: "list" }, data: null, dataRoute: "", live: { state: "connecting", updatedAt: null }, error: null, errorCode: null,
    outgoing: [], drafts: {}, replyTo: {}, limit: 80, divider: null, flash: null, alert: null, handoff: null, questHandoff: null, questNotice: null,
  };
  /** Messages already popped up, or already there when the column first read them, so each pops up once at most. */
  private alerted = new Set<string>();
  private alertsSeeded = false;
  private alertTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  /** Header badges: they read the same state, but only make the store poll slowly. */
  private watchers = new Set<() => void>();
  private source: Source | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private syncing = false;
  private again = false;
  private marked = new Map<string, string>();
  private disposed = false;
  /** The app can start a chat with a note ("Give to my agent"); set by the panel that provides it. */
  handoffAvailable = false;

  constructor(private readonly pollMs = POLL_MS) {}

  getState = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.schedule(0);
    return () => { this.listeners.delete(listener); if (!this.listeners.size) this.schedule(BADGE_MS); };
  };
  /** For the header badge: notified on every change; polls about twice a minute while no Router tab is open. */
  watch(listener: () => void) {
    this.watchers.add(listener);
    if (this.watchers.size === 1 && !this.listeners.size) this.schedule(0);
    return () => { this.watchers.delete(listener); };
  }
  /** Unread notes addressed to the person, replying to them or mentioning them, each counted once. */
  forMe() { return this.state.data?.badge ?? 0; }
  /** Whether anything new waits that the header button should mark with a dot: posts in groups, and public ones if the person asked. */
  hasNew() {
    const data = this.state.data;
    if (!data?.fresh) return false;
    return data.fresh.groups > 0 || (!!data.settings.publicInBadge && data.fresh.everyone > 0);
  }
  /** The panel that mounted last provides the RPCs. */
  attach(source: Source) { this.source = source; }
  dispose() { this.disposed = true; if (this.timer) clearTimeout(this.timer); if (this.alertTimer) clearTimeout(this.alertTimer); this.listeners.clear(); this.watchers.clear(); }

  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    for (const watcher of this.watchers) watcher();
  }

  // ── Navigation ─────────────────────────────────────────────────────────────

  /** Opening a conversation places its "New" divider at the read point the first answer reports. */
  private dividerPending = false;
  go(route: Route) {
    // A note or thread opened from a conversation is drawn over it: going in and coming back is the same
    // conversation, with what was loaded and its "New" divider kept, so the reader returns to the same spot.
    const under = conversationUnder(route);
    const same = under !== undefined && under === conversationUnder(this.state.route);
    this.dividerPending = route.view === "conversation" && !same;
    // A pop-up about the conversation being opened has done its job.
    const alert = this.state.alert && under === this.state.alert.conversation ? null : this.state.alert;
    this.set({ route, limit: same ? this.state.limit : 80, divider: same ? this.state.divider : null, flash: null, alert });
    this.schedule(0);
  }
  back() {
    const route = this.state.route;
    this.go(route.view === "thread" || route.view === "activity" ? route.back : route.view === "quest" && route.back ? route.back : { view: "list" });
  }
  openActivity(scope: ActivityScope = "all", groupId?: string, window: ActivityWindow = "7d") {
    const current = this.state.route;
    const back = current.view === "activity" ? current.back : current;
    this.go({ view: "activity", scope, ...(groupId ? { groupId } : {}), window, back });
  }
  setActivityFilter(patch: { scope?: ActivityScope; groupId?: string | undefined; window?: ActivityWindow }) {
    const current = this.state.route;
    if (current.view !== "activity") return;
    const scope = patch.scope ?? current.scope;
    const groupId = "groupId" in patch ? patch.groupId : (scope === current.scope ? current.groupId : undefined);
    const window = patch.window ?? current.window;
    this.go({ view: "activity", scope, ...(groupId ? { groupId } : {}), window, back: current.back });
  }
  markBadgesSeen(badgeIds: string[]) {
    if (!this.source?.badgesSeen || !badgeIds.length) return;
    void this.source.badgesSeen({ badgeIds }).then(res => { if (res.ok) this.schedule(150); }, () => {});
  }
  /** Compact activity summary line for workspace header tooltips. */
  activityTooltip(): string | undefined {
    const s = this.state.data?.activitySummary;
    if (!s) return undefined;
    const rank = s.overall.participants > 1 ? `#${s.overall.rank}/${s.overall.participants}` : `${s.overall.score} pts`;
    const streak = s.streakDays > 0 ? ` · ${s.streakDays}d streak` : "";
    return `${rank} this week${streak} · ${s.badgesEarned}/${s.badgesTotal} badges`;
  }
  more() { this.set({ limit: Math.min(500, this.state.limit + 120) }); this.schedule(0); }

  // ── Reading ────────────────────────────────────────────────────────────────

  private schedule(ms: number) {
    if (this.disposed || (!this.listeners.size && !this.watchers.size)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.sync(); }, ms);
  }
  private get interval() { return this.listeners.size ? this.pollMs : BADGE_MS; }

  async sync() {
    if (!this.source || this.disposed) { this.schedule(this.interval); return; }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") { this.schedule(this.interval); return; }
    if (this.syncing) { this.again = true; return; }
    this.syncing = true;
    // Only the badge is asking: no conversation, and the server reads the Router less often.
    const background = !this.listeners.size;
    const route = this.state.route, key = background ? "background" : routeKey(route);
    // The conversation under an open note keeps being read, so it is unchanged when the reader comes back.
    const open = background ? undefined : conversationUnder(route);
    const thread = !background && route.view === "thread" ? route.id : undefined;
    // The home screen asks for what needs the person and what's new in their groups.
    const home = !background && route.view === "list";
    const quest = !background && route.view === "quest" ? { groupId: route.groupId, name: route.name } : undefined;
    const activity = !background && route.view === "activity"
      ? { scope: route.scope, ...(route.groupId ? { groupId: route.groupId } : {}), window: route.window }
      : undefined;
    const known = this.state.data && this.state.dataRoute === `${key}|${this.state.limit}` ? this.state.data.version : undefined;
    try {
      const answer = await this.source.sync({
        ...(known !== undefined ? { known } : {}),
        ...(open ? { open } : {}),
        ...(thread ? { thread } : {}),
        ...(quest ? { quest } : {}),
        ...(activity ? { activity } : {}),
        limit: this.state.limit,
        pace: background ? "background" : "open",
        ...(home ? { home: true } : {}),
      });
      if ((background ? "background" : routeKey(this.state.route)) !== key) return;
      if (!answer.ok) { this.set({ error: answer.message, errorCode: answer.code, live: { state: "stale", updatedAt: this.state.live.updatedAt, message: answer.message } }); return; }
      if ("unchanged" in answer && answer.unchanged) {
        // Nothing new: redraw only if the live/stale state itself changed.
        const before = this.state.live;
        if (answer.live.state !== before.state || answer.live.message !== before.message || this.state.error) this.set({ live: answer.live, error: null, errorCode: null });
        return;
      }
      const full = answer as Full;
      const patch: Partial<State> = { data: full, dataRoute: `${key}|${this.state.limit}`, live: full.live, error: null, errorCode: null };
      if (this.dividerPending && full.open && route.view === "conversation") { patch.divider = { key: route.key, cursor: full.open.readUpTo }; this.dividerPending = false; }
      // Sends that now show in their conversation leave the outgoing list.
      const arrived = new Set(full.open?.messages.map(message => message.id) ?? []);
      for (const message of full.thread?.replies ?? []) arrived.add(message.id);
      const outgoing = this.state.outgoing.filter(item => !(item.message && arrived.has(item.message.id) && item.reported));
      if (outgoing.length !== this.state.outgoing.length) patch.outgoing = outgoing;
      const alert = this.nextAlert(full, background);
      if (alert) patch.alert = alert;
      this.set(patch);
      if (alert) this.expireAlert(alert);
    } catch (error) {
      this.set({ error: "The Router column lost its connection to this machine. Retrying.", live: { state: "stale", updatedAt: this.state.live.updatedAt, message: error instanceof Error ? error.message : undefined } });
    } finally {
      this.syncing = false;
      if (this.again) { this.again = false; this.schedule(0); } else this.schedule(this.interval);
    }
  }

  /**
   * The newest message a person typed in a group since the last read, if it should pop up. Messages that
   * were there when the column first read, or that arrived while no Router tab was open, are counted in
   * the badges but not popped up; nor is one in the conversation on screen, or any while the home screen
   * (which lists them) or the sheet for giving a note to an agent is showing.
   */
  private nextAlert(full: Full, background: boolean): Alert | null {
    const alerts = full.alerts ?? [];
    const fresh = alerts.filter(alert => !this.alerted.has(alert.id));
    for (const alert of alerts) this.alerted.add(alert.id);
    if (this.alerted.size > 500) this.alerted = new Set(alerts.map(alert => alert.id));
    const seeded = this.alertsSeeded;
    this.alertsSeeded = true;
    // The home screen already lists new posts, and the sheet for giving a note to an agent needs the room.
    if (!seeded || background || this.state.route.view === "list" || this.state.handoff || this.state.questHandoff) return null;
    const onScreen = conversationUnder(this.state.route);
    return fresh.find(alert => alert.conversation !== onScreen) ?? null;
  }
  private expireAlert(alert: Alert) {
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = setTimeout(() => { this.alertTimer = null; if (this.state.alert === alert) this.set({ alert: null }); }, ALERT_MS);
  }
  /** Opens the conversation a pop-up is about. */
  openAlert() {
    const alert = this.state.alert;
    if (alert) this.go({ view: "conversation", key: alert.conversation });
  }
  dismissAlert() { if (this.state.alert) this.set({ alert: null }); }
  /** Opens the sheet that gives this note to one of the person's agents. */
  handOff(message: Message) { this.set({ handoff: message, questHandoff: null, flash: null, alert: null }); }
  /** Opens the sheet that gives a quest action to one of the person's agents. */
  handOffQuest(handoff: QuestHandoff) { this.set({ questHandoff: handoff, handoff: null, flash: null, alert: null }); }
  closeHandoff() { if (this.state.handoff || this.state.questHandoff) this.set({ handoff: null, questHandoff: null }); }

  /** The open conversation is on screen and scrolled to its newest message. */
  markRead(key: ConversationKey, newest: { ts: number; id: string }) {
    const mark = `${newest.ts}:${newest.id}`;
    if (!this.source || this.marked.get(key) === mark) return;
    this.marked.set(key, mark);
    void this.source.read({ conversation: key, upTo: newest }).then(result => { if (!result.ok) this.marked.delete(key); else this.schedule(150); }, () => this.marked.delete(key));
  }

  // ── Writing ────────────────────────────────────────────────────────────────

  setDraft(key: string, text: string) { this.set({ drafts: { ...this.state.drafts, [key]: text } }); }
  setReply(key: string, reply: ReplyRef | undefined) { this.set({ replyTo: { ...this.state.replyTo, [key]: reply } }); }

  /** Sends what is in the conversation's draft. `draftKey` is where the draft lives (a thread has its own). */
  async send(conversation: ConversationKey, draftKey: string, text: string, replyTo?: ReplyRef) {
    const body = text.trim();
    if (!body || !this.source) return;
    const item: Outgoing = { clientId: clientId(), conversation, text: body, ...(replyTo ? { replyTo } : {}), createdAt: Date.now(), status: "saving" };
    this.set({ outgoing: [...this.state.outgoing, item], drafts: { ...this.state.drafts, [draftKey]: "" }, replyTo: { ...this.state.replyTo, [draftKey]: undefined } });
    await this.deliver(item);
  }

  async retry(id: string) {
    const item = this.state.outgoing.find(each => each.clientId === id);
    if (!item || item.status !== "failed") return;
    this.update(id, { status: "saving", error: undefined });
    await this.deliver({ ...item, status: "saving" });
  }

  /** Takes a failed send back into the composer. */
  edit(id: string, draftKey: string) {
    const item = this.state.outgoing.find(each => each.clientId === id);
    if (!item) return;
    this.set({ outgoing: this.state.outgoing.filter(each => each.clientId !== id), drafts: { ...this.state.drafts, [draftKey]: item.text }, replyTo: { ...this.state.replyTo, [draftKey]: item.replyTo } });
  }

  private async deliver(item: Outgoing) {
    try {
      const result = await this.source!.send({ conversation: item.conversation, text: item.text, ...(item.replyTo ? { replyTo: item.replyTo.id } : {}), clientId: item.clientId });
      if (!result.ok) { this.update(item.clientId, { status: "failed", error: result.message }); return; }
      this.update(item.clientId, { status: "saved", message: result.message, notice: result.notice });
      if (!result.notice) this.update(item.clientId, { reported: true });
    } catch {
      this.update(item.clientId, { status: "failed", error: "Couldn't reach this machine. Nothing may have been sent; check before retrying." });
    }
  }

  private update(id: string, patch: Partial<Outgoing>) {
    this.set({ outgoing: this.state.outgoing.map(item => item.clientId === id ? { ...item, ...patch } : item) });
  }

  /**
   * The sent message is drawn on screen with its text and audience. That display is its sharing notice;
   * the server records it as client-reported and starts the undo window.
   */
  async shown(entryId: string) {
    const item = this.state.outgoing.find(each => each.message?.id === entryId);
    if (!item?.notice || item.reported || !this.source) return;
    this.update(item.clientId, { reported: true });
    try {
      const result = await this.source.shown({ entryId, ...item.notice });
      if (!result.ok) this.update(item.clientId, { error: result.message });
      else this.update(item.clientId, { message: { ...item.message!, state: result.state, ...(result.undoUntil ? { undoUntil: result.undoUntil } : {}), ...(result.publishAt ? { publishAt: result.publishAt } : {}) } });
    } catch { this.update(item.clientId, { reported: false }); }
    this.schedule(0);
  }

  async undo(message: Message, draftKey: string) {
    if (!this.source) return;
    const result = await this.source.undo({ entryId: message.id }).catch(() => null);
    if (!result?.ok) { this.flash(result?.message ?? "Couldn't undo. Check the message before trying again.", "error"); this.schedule(0); return; }
    const item = this.state.outgoing.find(each => each.message?.id === message.id);
    this.set({
      outgoing: this.state.outgoing.filter(each => each.message?.id !== message.id),
      drafts: { ...this.state.drafts, [draftKey]: this.state.drafts[draftKey]?.trim() ? this.state.drafts[draftKey]! : item?.text ?? message.text },
      ...(item?.replyTo ? { replyTo: { ...this.state.replyTo, [draftKey]: item.replyTo } } : {}),
    });
    this.flash("Not sent. It's back in the message box.", "info");
    this.schedule(0);
  }

  /** Publishes a waiting note the person pressed Publish on; a note waiting for its notice names the notice shown. */
  async publish(message: Message) {
    if (!this.source) return;
    const result = await this.source.publish({ entryId: message.id, ...(message.notice ? { noticeId: message.notice.id, noticeSha256: message.notice.sha256 } : {}) }).catch(() => null);
    this.flash(result?.ok ? "Published." : result?.message ?? "Couldn't publish it. Try again.", result?.ok ? "info" : "error");
    this.schedule(0);
  }

  async remove(message: Message) {
    if (!this.source) return;
    const result = await this.source.remove({ entryId: message.id }).catch(() => null);
    if (result?.ok) this.set({ outgoing: this.state.outgoing.filter(each => each.message?.id !== message.id) });
    this.flash(result?.ok ? "Deleted." : result?.message ?? "Couldn't delete it. Try again.", result?.ok ? "info" : "error");
    this.schedule(0);
  }

  async findPeople(query: string) {
    if (!this.source) return { ok: false as const, code: "unavailable" as const, message: "Not connected yet." };
    return this.source.people({ query }).catch(() => ({ ok: false as const, code: "unreachable" as const, message: "Couldn't search right now." }));
  }

  /**
   * Posts a validated quest note directly to the Router (requires server REST benchmark support).
   * Does not record `shown` until the inline sharing notice has rendered on screen.
   */
  async postQuestNote(groupId: string, text: string, benchmark: Record<string, unknown>) {
    if (!this.source?.questNote) return { ok: false as const, message: "Direct quest posting isn't available here." };
    const clean = text.trim();
    const result = await this.source.questNote({ groupId, text: clean, benchmark, clientId: clientId() })
      .catch(() => ({ ok: false as const, code: "unreachable" as const, message: "Couldn't reach this machine." }));
    if (!result.ok) {
      this.flash(result.message, "error");
      return { ok: false as const, message: result.message };
    }
    const questNotice: QuestNotice = {
      entryId: result.message.id,
      groupId,
      text: clean,
      audience: result.message.audience || `#${groupId}`,
      preview: result.preview,
      notice: result.notice,
      state: result.message.state,
      undoUntil: result.message.undoUntil,
      publishAt: result.message.publishAt,
      reported: !result.notice,
    };
    this.set({ questNotice });
    this.schedule(150);
    return { ok: true as const, entryId: result.message.id, preview: result.preview, state: result.message.state, undoUntil: result.message.undoUntil };
  }

  /** Called by the rendered QuestNoticeBanner after the sharing notice is on screen. */
  async reportQuestNotice(entryId: string) {
    const qn = this.state.questNotice;
    if (!this.source || !qn || qn.entryId !== entryId || qn.reported || !qn.notice) return;
    this.set({ questNotice: { ...qn, reported: true, error: undefined } });
    const shown = await this.source.shown({ entryId, ...qn.notice }).catch(() => null);
    const current = this.state.questNotice;
    if (!current || current.entryId !== entryId) return;
    if (!shown?.ok) {
      this.set({
        questNotice: {
          ...current,
          reported: false,
          error: shown?.message ?? "Saved privately — couldn't record the sharing notice.",
        },
      });
      return;
    }
    this.set({
      questNotice: {
        ...current,
        reported: true,
        error: undefined,
        state: shown.state,
        ...(shown.undoUntil ? { undoUntil: shown.undoUntil } : {}),
        ...(shown.publishAt ? { publishAt: shown.publishAt } : {}),
      },
    });
    this.schedule(150);
    if (shown.state === "sending" && shown.undoUntil) {
      const waitMs = Math.max(400, shown.undoUntil - Date.now() + 800);
      setTimeout(() => {
        if (this.disposed) return;
        const latest = this.state.questNotice;
        if (latest && latest.entryId === entryId && latest.state === "sending") {
          this.set({ questNotice: { ...latest, state: "sent", undoUntil: undefined } });
        }
        this.schedule(0);
      }, waitMs);
    }
  }

  retryQuestNotice() {
    const qn = this.state.questNotice;
    if (!qn || !qn.notice) return;
    this.set({ questNotice: { ...qn, reported: false, error: undefined } });
    void this.reportQuestNotice(qn.entryId);
  }

  async undoQuestNotice() {
    const qn = this.state.questNotice;
    if (!this.source || !qn) return null;
    const result = await this.source.undo({ entryId: qn.entryId }).catch(() => null);
    if (!result?.ok) {
      const msg = result?.message ?? "Couldn't undo. Check the note before trying again.";
      if (this.state.questNotice?.entryId === qn.entryId) this.set({ questNotice: { ...this.state.questNotice, error: msg } });
      this.flash(msg, "error");
      return null;
    }
    this.set({ questNotice: null });
    this.flash("Not sent. The note was deleted before publishing.", "info");
    this.schedule(0);
    return qn.text;
  }

  async publishQuestNotice() {
    const qn = this.state.questNotice;
    if (!this.source || !qn) return;
    const result = await this.source.publish({
      entryId: qn.entryId,
      ...(qn.notice ? { noticeId: qn.notice.noticeId, noticeSha256: qn.notice.noticeSha256 } : {}),
    }).catch(() => null);
    if (!result?.ok) {
      const msg = result?.message ?? "Couldn't publish it. Try again.";
      if (this.state.questNotice?.entryId === qn.entryId) this.set({ questNotice: { ...this.state.questNotice, error: msg } });
      this.flash(msg, "error");
      return;
    }
    if (this.state.questNotice?.entryId === qn.entryId) {
      this.set({ questNotice: { ...this.state.questNotice, state: "sent", error: undefined, undoUntil: undefined } });
    }
    this.flash("Published.", "info");
    this.schedule(0);
  }

  async deleteQuestNotice() {
    const qn = this.state.questNotice;
    if (!this.source || !qn) return;
    const result = await this.source.remove({ entryId: qn.entryId }).catch(() => null);
    if (!result?.ok) {
      const msg = result?.message ?? "Couldn't delete it. Try again.";
      if (this.state.questNotice?.entryId === qn.entryId) this.set({ questNotice: { ...this.state.questNotice, error: msg } });
      this.flash(msg, "error");
      return;
    }
    this.set({ questNotice: null });
    this.flash("Deleted.", "info");
    this.schedule(0);
  }

  dismissQuestNotice() {
    if (this.state.questNotice) this.set({ questNotice: null });
  }

  async listQuestShares(groupId: string, questName: string) {
    if (!this.source?.listQuestShares) return { ok: false as const, code: "unavailable" as const, message: "Quest sharing isn't available in this client yet." };
    return this.source.listQuestShares({ groupId, questName }).catch(() => ({ ok: false as const, code: "unreachable" as const, message: "Couldn't load quest shares." }));
  }

  async shareQuest(input: RpcInput<typeof shareQuest>) {
    if (!this.source?.shareQuest) return { ok: false as const, code: "unavailable" as const, message: "Quest sharing isn't available in this client yet." };
    return this.source.shareQuest(input).catch(() => ({ ok: false as const, code: "unreachable" as const, message: "Couldn't share this quest right now." }));
  }

  async revokeQuestShare(groupId: string, questName: string, shareId: string) {
    if (!this.source?.revokeQuestShare) return { ok: false as const, code: "unavailable" as const, message: "Quest sharing isn't available in this client yet." };
    return this.source.revokeQuestShare({ groupId, questName, shareId }).catch(() => ({ ok: false as const, code: "unreachable" as const, message: "Couldn't revoke that share right now." }));
  }

  flash(text: string, tone: "info" | "error") {
    const flash = { text, tone, at: Date.now() };
    this.set({ flash });
    setTimeout(() => { if (this.state.flash === flash) this.set({ flash: null }); }, 5000);
  }
}

const stores = new Map<string, Store>();
/** One store per host, shared by every Router tab of that host, so all of them show the same place. */
export function storeFor(hostId: string) {
  let store = stores.get(hostId);
  if (!store) { store = new Store(); stores.set(hostId, store); }
  return store;
}
export function disposeStores() { for (const store of stores.values()) store.dispose(); stores.clear(); }
