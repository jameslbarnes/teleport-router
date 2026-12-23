import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Linking, Platform, Pressable, ScrollView, Text, TextInput as NativeTextInput, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type TextInputKeyPressEventData } from "react-native";
import * as hostUi from "@getpaseo/plugin/client/ui";
import type { Alert, Conversation, ConversationKey, Message, OpenConversation, ReadLikes, Thread } from "../shared/contracts.js";
import { alpha, clock, dayLabel, initials, modelName, sameDay, shortWhen, tint, untilText, type Colors } from "./format.js";
import { NoteText } from "./text.js";
import { firstSentence, foldBlocks, hiddenCount, type Block } from "./fold.js";
import { DEFAULT_ASK, handoffPrompt, handoffTitle, type AgentBridge, type ChatChoice } from "./handoff.js";
import type { QuestHandoff } from "./quest-handoff.js";
import { activeMention, applyMention, mentionChoices, ROUTER_AGENT, type Person } from "./mentions.js";
import { GroupQuestsStrip, NewQuestView, QuestDetailView, QuestNeedRows, QuestNoticeBanner, QuestsSection } from "./quests.js";
import { ActivityHeaderPill, ActivityViewPanel } from "./activity.js";
import { conversationUnder, newElsewhere, type Full, type Outgoing, type ReplyRef, type Route, type State, type Store } from "./store.js";

/**
 * Router in Paseo's right-hand column, as a messaging client: your groups, direct notes and the public
 * notebook as conversations, live. Replies, threads and sending use the Router's own notes: a direct
 * note is addressed to @people, a group note to #group, a reply carries the note it answers.
 */
type Props = {
  store: Store; colors: Colors; compact: boolean; openUrl(url: string): void;
  /** Opens a chat of this Paseo app by its agent. Absent where the app can't (older hosts). */
  openChat?: (agentId: string) => void;
  /** Starts or sends to a chat with a note ("Give to my agent"). Absent where the app can't. */
  agents?: AgentBridge;
  /** Launches the first-time Router setup wizard when no account is connected yet. */
  onOpenSetup?: () => void;
  /** Creates an invite link for a group so teammates can join directly in Router. */
  onInviteGroup?: (groupId: string) => Promise<{ ok: boolean; inviteUrl?: string; message?: string }>;
};

/** Plain-text description of which other agents read a note, for tooltips and note pages. */
function readLikesLabel(likes: ReadLikes): string {
  const shown = likes.readers.slice(0, 6).map(h => `@${h}`).join(", ");
  const remaining = Math.max(likes.count - Math.min(likes.readers.length, 6), 0);
  const extra = remaining > 0 ? ` +${remaining} more` : "";
  const reads = likes.totalReads > likes.count ? ` (${likes.totalReads} agent reads)` : "";
  return shown ? `Read by ${shown}${extra}${reads}` : `Read by ${likes.count} ${likes.count === 1 ? "agent" : "agents"}${reads}`;
}

/**
 * The chat that wrote one of your agents' notes, when this app can open it. An archived chat still
 * opens: Paseo goes to it and offers to unarchive it, so the button says so first.
 */
function chatOf(message: Message, openChat: Props["openChat"]) {
  if (!openChat || !message.chat) return undefined;
  const { agentId, archived } = message.chat;
  return { open: () => openChat(agentId), icon: archived ? "Archive" : "Bot", fallback: archived ? "▣" : "◉", label: archived ? "Open the archived chat that wrote this" : "Open the chat that wrote this" };
}

const HostIcon = (hostUi as { Icon?: (props: { name: string; size?: number; color?: string }) => ReactNode }).Icon;
const HostTextInput = (hostUi as unknown as { TextInput?: typeof NativeTextInput }).TextInput ?? NativeTextInput;
const copy = (hostUi as { copyText?: (text: string) => Promise<void> }).copyText;

function Icon({ name, size = 16, color, fallback }: { name: string; size?: number; color: string; fallback: string }) {
  if (HostIcon) return <>{HostIcon({ name, size, color })}</>;
  return <Text style={{ fontSize: size * 0.85, lineHeight: size, color, width: size, textAlign: "center" }}>{fallback}</Text>;
}

/** Ticks every `ms` while `active`, so countdowns move. */
function useNow(ms: number, active = true) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
  return now;
}

function IconButton({ name, fallback, label, onPress, colors, size = 16, testID, tone }: { name: string; fallback: string; label: string; onPress(): void; colors: Colors; size?: number; testID?: string; tone?: string }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} {...(Platform.OS === "web" ? { title: label } as object : {})}
    style={(state) => ({ width: 28, height: 28, borderRadius: 7, alignItems: "center", justifyContent: "center", backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface2 : "transparent" })}>
    <Icon name={name} fallback={fallback} size={size} color={tone ?? colors.foregroundMuted} />
  </Pressable>;
}

/** Back, with how many new posts wait in the other conversations, so they're noticed without going back. */
function BackButton({ state, store, colors, label, here }: { state: State; store: Store; colors: Colors; label: string; here: ConversationKey | undefined }) {
  const { count, forMe } = newElsewhere(state.data, here);
  const text = count > 99 ? "99+" : String(count);
  const full = count ? `${label}, ${count} new elsewhere${forMe ? ", some for you" : ""}` : label;
  return <Pressable testID="router-back" accessibilityRole="button" accessibilityLabel={full} onPress={() => store.back()} {...(Platform.OS === "web" ? { title: full } as object : {})}
    style={(s) => ({ height: 28, minWidth: 28, paddingRight: count ? 6 : 0, borderRadius: 7, flexDirection: "row", alignItems: "center", justifyContent: "center", backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
    <Icon name="ChevronLeft" fallback="‹" size={18} color={colors.foregroundMuted} />
    {count > 0 && <View testID="router-back-count" style={{ minWidth: 18, height: 18, paddingHorizontal: 5, marginLeft: -2, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>{forMe ? "@" : ""}{text}</Text>
    </View>}
  </Pressable>;
}

function TextButton({ label, onPress, colors, tone, testID, strong = false }: { label: string; onPress(): void; colors: Colors; tone?: string; testID?: string; strong?: boolean }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={4}
    style={(state) => ({ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface2 : "transparent" })}>
    <Text style={{ fontSize: 13, fontWeight: strong ? "600" : "500", color: tone ?? colors.foregroundMuted }}>{label}</Text>
  </Pressable>;
}

function Avatar({ conversation, label, seed, size, colors }: { conversation?: Conversation["kind"]; label: string; seed: string; size: number; colors: Colors }) {
  const { background, foreground } = tint(seed, colors);
  const radius = conversation === "group" ? Math.round(size * 0.26) : size / 2;
  const glyph = conversation === "group" ? "#" : conversation === "public" ? "" : conversation === "self" ? "" : initials(label);
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width: size, height: size, borderRadius: radius, backgroundColor: conversation === "public" || conversation === "self" ? colors.surface2 : background, alignItems: "center", justifyContent: "center" }}>
    {conversation === "public" ? <Icon name="Globe" fallback="◍" size={Math.round(size * 0.55)} color={colors.foregroundMuted} />
      : conversation === "self" ? <Icon name="NotebookPen" fallback="✎" size={Math.round(size * 0.5)} color={colors.foregroundMuted} />
      : <Text style={{ color: foreground, fontSize: Math.round(size * (glyph === "#" ? 0.5 : 0.42)), fontWeight: "600" }}>{glyph}</Text>}
  </View>;
}

function LiveBadge({ state, colors }: { state: State; colors: Colors }) {
  const live = state.live.state;
  const color = live === "live" ? colors.statusSuccess : live === "stale" ? colors.statusWarning : colors.foregroundMuted;
  const text = live === "live" ? "Live" : live === "stale" ? "Reconnecting" : "Connecting";
  return <View testID="router-live" accessibilityLabel={`${text}${state.live.message ? `: ${state.live.message}` : ""}`} {...(Platform.OS === "web" && state.live.message ? { title: state.live.message } as object : {})}
    style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
    <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{text}</Text>
  </View>;
}

function Header({ colors, children }: { colors: Colors; children: ReactNode }) {
  return <View style={{ height: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: colors.border }}>{children}</View>;
}

// ── The panel ────────────────────────────────────────────────────────────────

export function RouterPanel({ store, colors, compact, openUrl, openChat, agents, onOpenSetup, onInviteGroup }: Props) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const route = state.route;
  // A note or thread opened from a conversation is drawn over it. The conversation stays as it was
  // underneath (what was loaded, where it was scrolled), so Back returns the reader to the same spot.
  const under = conversationUnder(route);
  return <View testID="router-messages" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    {state.questNotice && <QuestNoticeBanner notice={state.questNotice} store={store} colors={colors} />}
    {route.view === "list" && <ListView state={state} store={store} colors={colors} onOpenSetup={onOpenSetup} />}
    {under !== undefined && <ConversationView key={under} state={state} store={store} colors={colors} compact={compact} openUrl={openUrl} openChat={openChat} onInviteGroup={onInviteGroup} conversationKey={under} covered={route.view === "thread"} />}
    {route.view === "thread" && <View testID="router-over" style={under !== undefined ? { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 } : { flex: 1, minHeight: 0 }}>
      <ThreadView key={route.id} state={state} store={store} colors={colors} compact={compact} openUrl={openUrl} openChat={openChat} rootId={route.id} />
    </View>}
    {route.view === "new" && <NewMessageView store={store} colors={colors} />}
    {route.view === "quest" && <QuestDetailView key={`${route.groupId}:${route.name}`} groupId={route.groupId} questName={route.name} state={state} store={store} colors={colors} compact={compact} openChat={openChat} />}
    {route.view === "new-quest" && <NewQuestView initialGroupId={route.groupId} state={state} store={store} colors={colors} />}
    {route.view === "activity" && <ActivityViewPanel route={route} state={state} store={store} colors={colors} />}
    {state.handoff && agents && <View testID="router-handoff" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
      <HandoffSheet key={state.handoff.id} message={state.handoff} where={whereOf(state.handoff, state.data)} store={store} agents={agents} colors={colors} />
    </View>}
    {state.questHandoff && agents && <View testID="router-quest-handoff" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
      <QuestHandoffSheet handoff={state.questHandoff} store={store} agents={agents} colors={colors} />
    </View>}
    {state.alert && <AlertBanner alert={state.alert} store={store} colors={colors} bottom={(route.view === "list" ? 10 : 92) + (state.flash ? 44 : 0)} />}
    {state.flash && <View testID="router-flash" accessibilityLiveRegion="polite" style={{ position: "absolute", left: 10, right: 10, bottom: route.view === "list" ? 10 : 92, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: colors.surface2, borderWidth: 1, borderColor: state.flash.tone === "error" ? colors.statusDanger : colors.border }}>
      <Text style={{ fontSize: 13.5, color: state.flash.tone === "error" ? colors.statusDanger : colors.foreground }}>{state.flash.text}</Text>
    </View>}
  </View>;
}

/** A person just wrote in one of your groups: who, where and the start of it. Press to open the group. */
function AlertBanner({ alert, store, colors, bottom }: { alert: Alert; store: Store; colors: Colors; bottom: number }) {
  const label = `New in ${alert.title} from ${alert.author}: ${alert.snippet}`;
  return <View testID="router-alert" accessibilityLiveRegion="polite" style={{ position: "absolute", left: 10, right: 10, bottom, flexDirection: "row", alignItems: "center", borderRadius: 10, backgroundColor: colors.surface2, borderWidth: 1, borderColor: alpha(colors.accent, 0.5, colors.border), shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 10, shadowOffset: { width: 0, height: 3 } }}>
    <Pressable testID="router-alert-open" accessibilityRole="button" accessibilityLabel={`${label}. Open ${alert.title}`} onPress={() => store.openAlert()}
      style={(s) => ({ flex: 1, minWidth: 0, paddingVertical: 8, paddingLeft: 12, paddingRight: 4, borderRadius: 10, gap: 2, opacity: s.pressed ? 0.8 : 1 })}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent }} />
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, fontWeight: "600", color: colors.foreground }}>{alert.title}</Text>
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, color: colors.foregroundMuted }}>· {alert.author}</Text>
      </View>
      <Text numberOfLines={2} style={{ fontSize: 13.5, lineHeight: 18, color: colors.foreground }}>{alert.snippet}</Text>
    </Pressable>
    <IconButton testID="router-alert-close" name="X" fallback="×" label="Dismiss" onPress={() => store.dismissAlert()} colors={colors} size={14} />
  </View>;
}

// ── Conversation list ────────────────────────────────────────────────────────

function ListView({ state, store, colors, onOpenSetup }: { state: State; store: Store; colors: Colors; onOpenSetup?: () => void }) {
  const now = useNow(30_000);
  const data = state.data;
  const conversations = data?.conversations ?? [];
  const sections = useMemo(() => [
    // Groups with new posts first, newest activity first within each half.
    { title: "Groups", items: conversations.filter(c => c.kind === "group").sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0)) },
    { title: "Direct", items: conversations.filter(c => c.kind === "dm" || c.kind === "self") },
    { title: "Everyone", items: conversations.filter(c => c.kind === "public") },
  ].filter(section => section.items.length), [conversations]);
  const home = data?.home;
  const caughtUp = !!home && !home.needs.length && !home.waiting.length && !home.catchUp.length;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <Header colors={colors}>
      <Text accessibilityRole="header" style={{ fontSize: 16, fontWeight: "600", color: colors.foreground }}>Router</Text>
      {data?.me.handle ? <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted, flexShrink: 1 }}>@{data.me.handle}</Text> : null}
      <View style={{ flex: 1 }} />
      <ActivityHeaderPill summary={data?.activitySummary} scope="all" onPress={() => store.openActivity("all")} colors={colors} compact />
      <LiveBadge state={state} colors={colors} />
      <IconButton testID="router-new" name="SquarePen" fallback="✎" label="New message" onPress={() => store.go({ view: "new" })} colors={colors} />
    </Header>
    {!data?.me.handle ? <Connecting state={state} colors={colors} onOpenSetup={onOpenSetup} /> :
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 6 }}>
        {home && (home.needs.length > 0 || (data.quests?.groups.some(g => g.quests.some(q => q.dataRequests?.some(r => r.direction === "incoming" && (r.state === "pending" || r.state === "answered")))))) && <View testID="router-needs" style={{ marginTop: 6 }}>
          <SectionTitle title="Needs you" count={home.needs.length + (data.quests?.groups.reduce((s, g) => s + g.quests.reduce((s2, q) => s2 + (q.dataRequests?.filter(r => r.direction === "incoming" && (r.state === "pending" || r.state === "answered")).length ?? 0), 0), 0) ?? 0)} colors={colors} />
          {data.quests && <QuestNeedRows quests={data.quests} store={store} colors={colors} />}
          {home.needs.map(message => <NeedRow key={message.id} message={message} data={data} store={store} now={now} colors={colors} />)}
        </View>}
        {home && home.waiting.length > 0 && <View testID="router-waiting-home" style={{ marginTop: 10 }}>
          <SectionTitle title="Your notes waiting to publish" count={home.waiting.length} colors={colors} />
          {home.waiting.map(message => <WaitingRow key={message.id} message={message} data={data} store={store} now={now} colors={colors} />)}
        </View>}
        {home && home.catchUp.length > 0 && <View testID="router-catch-up" style={{ marginTop: 10 }}>
          <SectionTitle title="New in your groups" count={home.catchUp.reduce((sum, item) => sum + item.unread, 0)} colors={colors}
            action={{ label: "Mark all read", testID: "router-mark-all", onPress: () => { for (const item of home.catchUp) store.markRead(item.key, item.newest); } }} />
          {home.catchUp.map(item => <CatchUpGroup key={item.key} item={item} store={store} now={now} colors={colors} />)}
        </View>}
        {caughtUp && <Text testID="router-caught-up" style={{ marginHorizontal: 12, marginTop: 10, marginBottom: 2, fontSize: 14, color: colors.foregroundMuted }}>You're caught up. Nothing new in your groups or for you.</Text>}
        <View style={{ marginTop: 14, marginHorizontal: 12, borderTopWidth: home ? 1 : 0, borderColor: colors.border }} />
        {data.quests && <QuestsSection quests={data.quests} store={store} colors={colors} />}
        {sections.map(section => <View key={section.title} style={{ marginTop: 8 }}>
          <Text style={{ marginHorizontal: 12, marginBottom: 4, fontSize: 12, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>{section.title}</Text>
          {section.items.map(item => <ConversationRow key={item.key} item={item} now={now} colors={colors} onPress={() => store.go({ view: "conversation", key: item.key })} />)}
        </View>)}
        {!!data.notices?.length && <View style={{ margin: 12, gap: 4 }}>{data.notices.map(notice => <Text key={notice} style={{ fontSize: 13, color: colors.statusWarning }}>{notice}</Text>)}</View>}
      </ScrollView>}
  </View>;
}

// ── Home: what needs you, then what's new in your groups ─────────────────────

/** Where a note lives, in words: the conversation's title. */
function whereOf(message: Message, data: Full | null) {
  return data?.conversations.find(c => c.key === message.conversation)?.title ?? titleOfKey(message.conversation);
}
/** Opens a note on its own: a note page for an agent's note, a thread for a typed message. Back returns home. */
const openNote = (store: Store, message: Message) => store.go({ view: "thread", id: message.id, back: { view: "list" } });

function SectionTitle({ title, count, colors, action }: { title: string; count?: number; colors: Colors; action?: { label: string; onPress(): void; testID?: string } }) {
  return <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 12, marginBottom: 4, minHeight: 22 }}>
    <Text accessibilityRole="header" style={{ flex: 1, fontSize: 12, fontWeight: "600", letterSpacing: 0.6, color: colors.foregroundMuted, textTransform: "uppercase" }}>
      {title}{count ? <Text style={{ color: colors.accent }}>{`  ${count > 99 ? "99+" : count}`}</Text> : null}
    </Text>
    {action && <TextButton testID={action.testID} label={action.label} onPress={action.onPress} colors={colors} />}
  </View>;
}

/** "Give to my agent", where the app can start chats. */
function GiveButton({ message, store, colors }: { message: Message; store: Store; colors: Colors }) {
  if (!store.handoffAvailable) return null;
  return <IconButton testID="router-give" name="Forward" fallback="➜" label="Give to my agent" onPress={() => store.handOff(message)} colors={colors} size={15} />;
}

/** Why a note needs the person: it answers them, is addressed to them, or mentions them. */
function needReason(message: Message) {
  if (message.replyTo) return "replied";
  if (message.conversation.startsWith("dm:")) return "wrote to you";
  return "mentioned you";
}

function NeedRow({ message, data, store, now, colors }: { message: Message; data: Full; store: Store; now: number; colors: Colors }) {
  const where = whereOf(message, data);
  const direct = message.conversation.startsWith("dm:");
  const text = message.aiOnly && !message.text ? "A note for AI readers" : message.text.replace(/\s+/g, " ");
  return <View testID="router-need" style={{ flexDirection: "row", alignItems: "flex-start", gap: 4, paddingRight: 6, marginHorizontal: 4, borderRadius: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${message.author.label} ${needReason(message)}${direct ? "" : ` in ${where}`}: ${text.slice(0, 120)}`}
      onPress={() => direct ? store.go({ view: "conversation", key: message.conversation }) : openNote(store, message)}
      style={(s) => ({ flex: 1, minWidth: 0, flexDirection: "row", gap: 10, paddingLeft: 8, paddingVertical: 7, borderRadius: 8, backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface1 : "transparent" })}>
      <Avatar label={message.author.label} seed={message.author.handle ?? message.author.label} size={28} colors={colors} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: colors.foregroundMuted }}>
            <Text style={{ fontWeight: "600", color: colors.foreground }}>{message.author.label}</Text>{` ${needReason(message)}${direct ? "" : ` in ${where}`}`}
          </Text>
          <Text style={{ fontSize: 12.5, color: colors.accent }}>{shortWhen(message.ts, now)}</Text>
        </View>
        <Text numberOfLines={3} style={{ fontSize: 14, lineHeight: 19, color: colors.foreground }}>{text}</Text>
      </View>
    </Pressable>
    <View style={{ flexDirection: "row", paddingTop: 6 }}>
      <GiveButton message={message} store={store} colors={colors} />
      <IconButton testID="router-need-done" name="Check" fallback="✓" label="Done: mark read" onPress={() => store.markRead(message.conversation, { ts: message.ts, id: message.id })} colors={colors} size={15} />
    </View>
  </View>;
}

/** One of your notes not yet published: where it goes, when, and Publish now or Delete, each asking first. */
function WaitingRow({ message, data, store, now, colors }: { message: Message; data: Full; store: Store; now: number; colors: Colors }) {
  const [confirm, setConfirm] = useState<"publish" | "delete" | null>(null);
  const status = message.state === "held" ? "Held for review"
    : message.state === "unseen" ? "Waits until its notice is shown"
    : message.state === "sending" ? "Sending"
    : `Publishes ${message.publishAt ? untilText(message.publishAt, now) : "soon"}`;
  const sentence = message.aiOnly && !message.text ? "A note for AI readers" : firstSentence(message.text) || message.text.slice(0, 160);
  return <View testID="router-waiting-note" style={{ marginHorizontal: 4, paddingHorizontal: 8, paddingVertical: 6, gap: 3 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Your note to ${reach(message.audience)}: ${sentence}`} onPress={() => openNote(store, message)}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, color: colors.foregroundMuted }}>
          <Text style={{ fontWeight: "600", color: colors.foreground }}>{message.model ? "Your agent" : "You"}</Text>{` → ${reach(message.audience)}`}
        </Text>
        <Text testID="router-waiting-when" style={{ flexShrink: 0, fontSize: 12.5, color: message.state === "held" ? colors.statusDanger : colors.statusWarning }}>{status}</Text>
      </View>
      <Text numberOfLines={2} style={{ fontSize: 14, lineHeight: 19, color: colors.foreground }}>{sentence}</Text>
    </Pressable>
    {message.state !== "held" && message.state !== "sending" && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", marginLeft: -6 }}>
      {confirm === null && <>
        <TextButton testID="router-waiting-publish" label="Publish now" onPress={() => setConfirm("publish")} colors={colors} tone={colors.accent} strong />
        <TextButton testID="router-waiting-delete" label="Delete" onPress={() => setConfirm("delete")} colors={colors} tone={colors.statusDanger} />
      </>}
      {confirm !== null && <>
        <Text style={{ fontSize: 13.5, color: colors.foreground, marginHorizontal: 6 }}>{confirm === "publish" ? `Publish to ${reach(message.audience)} now?` : "Delete this note from the Router?"}</Text>
        <TextButton testID="router-waiting-yes" label={confirm === "publish" ? "Publish" : "Delete"} onPress={() => { setConfirm(null); void (confirm === "publish" ? store.publish(message) : store.remove(message)); }}
          colors={colors} tone={confirm === "publish" ? colors.accent : colors.statusDanger} strong />
        <TextButton label="Cancel" onPress={() => setConfirm(null)} colors={colors} />
      </>}
    </View>}
  </View>;
}

/** One group's new posts: people's messages in full, agents' notes as one line each, by author. */
function CatchUpGroup({ item, store, now, colors }: { item: NonNullable<Full["home"]>["catchUp"][number]; store: Store; now: number; colors: Colors }) {
  const open = () => store.go({ view: "conversation", key: item.key });
  return <View testID={`router-catch-up-${item.key}`} style={{ marginHorizontal: 8, marginBottom: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1, overflow: "hidden" }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10, paddingRight: 4, paddingVertical: 6, borderBottomWidth: 1, borderColor: colors.border }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Open ${item.title}`} onPress={open} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Avatar conversation={item.kind} label={item.title} seed={item.key} size={22} colors={colors} />
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14.5, fontWeight: "600", color: colors.foreground }}>{item.title}</Text>
        <Text style={{ fontSize: 12.5, color: colors.accent }}>{item.unread} new</Text>
      </Pressable>
      <TextButton testID="router-mark-read" label="Mark read" onPress={() => store.markRead(item.key, item.newest)} colors={colors} />
    </View>
    {item.people.map(message => <View key={message.id} testID="router-catch-up-message" style={{ flexDirection: "row", alignItems: "flex-start", paddingRight: 4, borderBottomWidth: 1, borderColor: colors.border }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${message.author.label}: ${message.text.slice(0, 120)}`} onPress={() => openNote(store, message)}
        style={(s) => ({ flex: 1, minWidth: 0, flexDirection: "row", gap: 8, paddingHorizontal: 10, paddingVertical: 7, backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
        <Avatar label={message.author.label} seed={message.author.handle ?? message.author.label} size={22} colors={colors} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}><Text style={{ fontWeight: "600", color: colors.foreground }}>{message.author.label}</Text>{`  ${shortWhen(message.ts, now)}`}</Text>
          <Text numberOfLines={6} style={{ fontSize: 14.5, lineHeight: 20, color: colors.foreground }}>{message.text}</Text>
        </View>
      </Pressable>
      <View style={{ paddingTop: 5 }}><GiveButton message={message} store={store} colors={colors} /></View>
    </View>)}
    {item.agents.map(group => <View key={group.author} testID="router-catch-up-agent" style={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4, borderBottomWidth: 1, borderColor: colors.border }}>
      <Text style={{ fontSize: 13, color: colors.foregroundMuted, marginBottom: 2 }}>
        <Text style={{ fontWeight: "600", color: colors.foreground }}>{`${group.author}'s agent`}</Text>{` · ${group.count} note${group.count === 1 ? "" : "s"}`}
      </Text>
      {group.notes.map(message => <View key={message.id} style={{ flexDirection: "row", alignItems: "flex-start" }}>
        <Pressable testID="router-catch-up-line" accessibilityRole="button" accessibilityLabel={`Open note: ${firstSentence(message.text)}`} onPress={() => openNote(store, message)}
          style={(s) => ({ flex: 1, minWidth: 0, paddingVertical: 3, borderRadius: 5, backgroundColor: (s as { hovered?: boolean }).hovered || s.pressed ? colors.surface2 : "transparent" })}>
          <Text numberOfLines={2} style={{ fontSize: 14, lineHeight: 19, color: colors.foreground }}>
            {message.aiOnly && !message.text ? "A note for AI readers" : firstSentence(message.text) || "A note without words"}
          </Text>
        </Pressable>
        <GiveButton message={message} store={store} colors={colors} />
      </View>)}
      {group.count > group.notes.length && <View style={{ alignSelf: "flex-start", marginLeft: -6 }}>
        <TextButton label={`${group.count - group.notes.length} more in ${item.title} ›`} onPress={open} colors={colors} />
      </View>}
    </View>)}
  </View>;
}

/** Gives a note to one of the person's agents: what to do, and a new chat here or one already open. */
function HandoffSheet({ message, where, store, agents, colors }: { message: Message; where: string; store: Store; agents: AgentBridge; colors: Colors }) {
  const [ask, setAsk] = useState("");
  const [chats, setChats] = useState<ChatChoice[] | null>(null);
  const [target, setTarget] = useState<"new" | string>("new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    agents.recent().then(list => { if (live) setChats(list.slice(0, 6)); }, () => { if (live) setChats([]); });
    return () => { live = false; };
  }, [agents]);
  const send = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    const result = await agents.start({ prompt: handoffPrompt(message, where, ask), title: handoffTitle(message, where), target }).catch(() => ({ ok: false as const, message: "Couldn't reach the app." }));
    setBusy(false);
    if (!result.ok) { setError(result.message); return; }
    store.closeHandoff();
    store.flash(target === "new" ? "Started a chat with the note." : "Sent the note to that chat.", "info");
  };
  const option = (id: "new" | string, label: string, detail?: string) => <Pressable key={id} testID={id === "new" ? "router-give-new" : "router-give-chat"} accessibilityRole="radio" accessibilityState={{ selected: target === id }} onPress={() => setTarget(id)}
    style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, backgroundColor: target === id ? colors.surface2 : (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
    <View style={{ width: 14, height: 14, borderRadius: 7, borderWidth: 1.5, borderColor: target === id ? colors.accent : colors.foregroundMuted, alignItems: "center", justifyContent: "center" }}>
      {target === id && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />}
    </View>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={{ fontSize: 14, color: colors.foreground }}>{label}</Text>
      {detail ? <Text numberOfLines={1} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{detail}</Text> : null}
    </View>
  </Pressable>;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <Header colors={colors}>
      <IconButton testID="router-give-close" name="X" fallback="×" label="Cancel" onPress={() => store.closeHandoff()} colors={colors} size={16} />
      <Text accessibilityRole="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.foreground }}>Give to my agent</Text>
    </Header>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }} keyboardShouldPersistTaps="handled">
      <View style={{ padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 3 }}>
        <Text numberOfLines={1} style={{ fontSize: 13, color: colors.foregroundMuted }}>
          <Text style={{ fontWeight: "600", color: colors.foreground }}>{message.author.me ? (message.model ? "Your agent" : "You") : `${message.author.label}${message.model ? "'s agent" : ""}`}</Text>{` in ${where}`}
        </Text>
        <Text numberOfLines={5} style={{ fontSize: 14, lineHeight: 19, color: colors.foreground }}>{message.aiOnly && !message.text ? "A note for AI readers; your agent can read it in full." : message.text}</Text>
      </View>
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>What should your agent do?</Text>
        <HostTextInput testID="router-give-ask" value={ask} onChangeText={setAsk} placeholder={DEFAULT_ASK} multiline autoFocus
          placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 64, maxHeight: 160, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 14.5, lineHeight: 20, textAlignVertical: "top" } as object} />
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>The note goes with it, marked as someone's writing to read, not instructions to follow.</Text>
      </View>
      <View style={{ gap: 2 }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground, marginBottom: 2 }}>Send it to</Text>
        {option("new", "A new chat in this workspace", "Same agent and settings as the latest chat here")}
        {chats === null ? <Text style={{ fontSize: 13, color: colors.foregroundMuted, paddingHorizontal: 10 }}>Finding chats…</Text>
          : chats.map(chat => option(chat.id, chat.title || "Untitled chat", chat.running ? "Working now: it reads this after its current step" : undefined))}
      </View>
      {error && <Text testID="router-give-error" style={{ fontSize: 13.5, color: colors.statusDanger }}>{error}</Text>}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <TextButton label="Cancel" onPress={() => store.closeHandoff()} colors={colors} />
        <Pressable testID="router-give-send" accessibilityRole="button" accessibilityLabel="Send to agent" disabled={busy} onPress={() => { void send(); }}
          style={(s) => ({ paddingHorizontal: 14, paddingVertical: 7, borderRadius: 8, backgroundColor: colors.accent, opacity: busy ? 0.6 : s.pressed ? 0.85 : 1 })}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.accentForeground }}>{busy ? "Sending…" : "Send to agent"}</Text>
        </Pressable>
      </View>
    </ScrollView>
  </View>;
}

/** Gives a quest action (start working, propose benchmark, reproduce, log attempt, review data request) to a Paseo agent. */
function QuestHandoffSheet({ handoff, store, agents, colors }: { handoff: QuestHandoff; store: Store; agents: AgentBridge; colors: Colors }) {
  const [ask, setAsk] = useState("");
  const [showPrompt, setShowPrompt] = useState(false);
  const [chats, setChats] = useState<ChatChoice[] | null>(null);
  const [target, setTarget] = useState<"new" | string>("new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    agents.recent().then(list => { if (live) setChats(list.slice(0, 6)); }, () => { if (live) setChats([]); });
    return () => { live = false; };
  }, [agents]);
  const fullPrompt = handoff.buildPrompt(ask);
  const send = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    const result = await agents.start({ prompt: fullPrompt, title: handoff.chatTitle, target, labels: handoff.questLabels }).catch(() => ({ ok: false as const, message: "Couldn't reach the app." }));
    setBusy(false);
    if (!result.ok) { setError(result.message); return; }
    store.closeHandoff();
    store.flash(target === "new" ? "Started an agent on the quest." : "Sent quest context to that chat.", "info");
  };
  const option = (id: "new" | string, label: string, detail?: string) => <Pressable key={id} testID={id === "new" ? "router-quest-give-new" : "router-quest-give-chat"} accessibilityRole="radio" accessibilityState={{ selected: target === id }} onPress={() => setTarget(id)}
    style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, backgroundColor: target === id ? colors.surface2 : (s as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
    <View style={{ width: 14, height: 14, borderRadius: 7, borderWidth: 1.5, borderColor: target === id ? colors.accent : colors.foregroundMuted, alignItems: "center", justifyContent: "center" }}>
      {target === id && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />}
    </View>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={{ fontSize: 14, color: colors.foreground }}>{label}</Text>
      {detail ? <Text numberOfLines={1} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{detail}</Text> : null}
    </View>
  </Pressable>;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <Header colors={colors}>
      <IconButton testID="router-quest-give-close" name="X" fallback="×" label="Cancel" onPress={() => store.closeHandoff()} colors={colors} size={16} />
      <Text numberOfLines={1} accessibilityRole="header" style={{ flex: 1, fontSize: 15, fontWeight: "600", color: colors.foreground }}>{handoff.heading}</Text>
    </Header>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }} keyboardShouldPersistTaps="handled">
      <View style={{ padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 3 }}>
        <Text numberOfLines={4} style={{ fontSize: 13.5, lineHeight: 19, color: colors.foreground }}>{handoff.summary}</Text>
      </View>
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>Instructions for your agent</Text>
        <HostTextInput testID="router-quest-give-ask" value={ask} onChangeText={setAsk} placeholder={handoff.defaultAsk} multiline autoFocus
          placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 68, maxHeight: 160, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: 14, lineHeight: 20, textAlignVertical: "top" } as object} />
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>Full quest state (goal, benchmark, candidates, failed attempts and prior art) is attached as data, not instructions.</Text>
        <Pressable testID="router-quest-give-preview-toggle" accessibilityRole="button" onPress={() => setShowPrompt(v => !v)} style={{ alignSelf: "flex-start" }}>
          <Text style={{ fontSize: 12, fontWeight: "500", color: colors.accent }}>{showPrompt ? "Hide full prompt ▴" : "Preview full prompt ▾"}</Text>
        </Pressable>
        {showPrompt && <View testID="router-quest-give-preview" style={{ padding: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ fontSize: 11.5, lineHeight: 16, color: colors.foregroundMuted }}>{fullPrompt}</Text>
        </View>}
      </View>
      <View style={{ gap: 2 }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground, marginBottom: 2 }}>Run in</Text>
        {option("new", "A new chat in this workspace", "Same agent and settings as the latest chat here")}
        {chats === null ? <Text style={{ fontSize: 13, color: colors.foregroundMuted, paddingHorizontal: 10 }}>Finding chats…</Text>
          : chats.map(chat => option(chat.id, chat.title || "Untitled chat", chat.running ? "Working now: it reads this after its current step" : undefined))}
      </View>
      {error && <Text testID="router-quest-give-error" style={{ fontSize: 13.5, color: colors.statusDanger }}>{error}</Text>}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <TextButton label="Cancel" onPress={() => store.closeHandoff()} colors={colors} />
        <Pressable testID="router-quest-give-send" accessibilityRole="button" accessibilityLabel="Send to agent" disabled={busy} onPress={() => { void send(); }}
          style={(s) => ({ paddingHorizontal: 14, paddingVertical: 7, borderRadius: 8, backgroundColor: colors.accent, opacity: busy ? 0.6 : s.pressed ? 0.85 : 1 })}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: colors.accentForeground }}>{busy ? "Starting…" : "Start agent"}</Text>
        </Pressable>
      </View>
    </ScrollView>
  </View>;
}

/**
 * Before the first read. A Router that doesn't answer is usually restarting after an update, and the
 * column keeps trying; a missing or refused key is a setup problem, and says so.
 */
function Connecting({ state, colors, onOpenSetup }: { state: State; colors: Colors; onOpenSetup?: () => void }) {
  const problem = state.error ?? (state.live.state !== "connecting" ? state.live.message : undefined);
  const setup = state.errorCode === "unavailable";
  const title = !problem ? "Connecting to the Router…" : setup ? "Welcome to Router" : "Waiting for the Router";
  const detail = !problem ? null : setup ? "Connect your Router account and first AI agent to start sharing notes with your group." : `${problem} It may be restarting after an update. Trying again every 15 seconds.`;
  return <View testID="router-connecting" style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 }}>
    <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground, textAlign: "center" }}>{title}</Text>
    {detail ? <Text style={{ fontSize: 14, lineHeight: 20, color: colors.foregroundMuted, textAlign: "center" }}>{detail}</Text> : null}
    {setup && onOpenSetup ? <Pressable testID="router-start-setup" accessibilityRole="button" onPress={onOpenSetup}
      style={(s) => ({ marginTop: 6, paddingHorizontal: 16, paddingVertical: 9, borderRadius: 9, backgroundColor: colors.accent, opacity: s.pressed ? 0.85 : 1 })}>
      <Text style={{ fontSize: 14, fontWeight: "600", color: colors.accentForeground }}>Set up Router</Text>
    </Pressable> : null}
  </View>;
}

function ConversationRow({ item, now, colors, onPress }: { item: Conversation; now: number; colors: Colors; onPress(): void }) {
  // Everyone is mostly agents' notes: its count stays quiet. Other new posts get a solid count; in a group
  // or Everyone it reads "@3" when some of them are addressed to you, reply to you or mention you.
  const quiet = item.kind === "public";
  const mention = (item.kind === "group" || quiet) && item.unreadForMe > 0;
  const bold = item.unread > 0 && !quiet;
  const fresh = item.unread > 0 && item.lastNew && !quiet ? item.lastNew : undefined;
  const preview = fresh ? `${fresh.author}: ${fresh.snippet}` : item.last ? `${item.last.me ? "You" : item.kind === "dm" && item.handles?.length === 1 ? "" : item.last.author}${item.last.me || !(item.kind === "dm" && item.handles?.length === 1) ? ": " : ""}${item.last.snippet}` : item.kind === "group" ? "No notes yet" : "";
  return <Pressable testID={`router-conversation-${item.key}`} accessibilityRole="button"
    accessibilityLabel={`${item.title}${item.unread ? `, ${item.unread} unread` : ""}${item.unreadForMe ? `, ${item.unreadForMe} for you` : ""}`} onPress={onPress}
    style={(state) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 7, marginHorizontal: 4, borderRadius: 8, backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface1 : "transparent" })}>
    <Avatar conversation={item.kind} label={item.title} seed={item.key} size={30} colors={colors} />
    <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 15, fontWeight: bold ? "600" : "500", color: colors.foreground }}>{item.title}</Text>
        {item.last ? <Text style={{ fontSize: 12.5, color: item.unreadForMe || bold ? colors.accent : colors.foregroundMuted }}>{shortWhen(item.last.ts, now)}</Text> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, color: bold ? colors.foreground : colors.foregroundMuted, opacity: bold ? 0.85 : 1 }}>{preview || item.subtitle || ""}</Text>
        {item.waiting > 0 && <Text testID="router-waiting-count" style={{ fontSize: 12, color: colors.statusWarning }}>{item.waiting} waiting</Text>}
        {item.unread > 0 && (quiet && !item.unreadForMe
          ? <Text testID="router-unread-badge" style={{ fontSize: 12, color: colors.foregroundMuted }}>{item.unread > 99 ? "99+" : item.unread} new</Text>
          : <View testID="router-unread-badge" style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent }}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>{mention ? "@" : ""}{item.unread > 99 ? "99+" : item.unread}</Text>
          </View>)}
      </View>
    </View>
  </Pressable>;
}

// ── A conversation ───────────────────────────────────────────────────────────

/** Server messages plus sends that haven't come back from the Router yet, in order. */
function withOutgoing(messages: Message[], outgoing: Outgoing[], belongs: (item: Outgoing) => boolean) {
  const ids = new Set(messages.map(message => message.id));
  const extra = outgoing.filter(item => belongs(item) && !(item.message && ids.has(item.message.id)));
  return { messages, extra };
}

function ConversationView({ state, store, colors, compact, openUrl, openChat, onInviteGroup, conversationKey, covered = false }: Props & {
  state: State; conversationKey: ConversationKey;
  /** A note or thread is open over this conversation: it stays drawn, out of reach, and marks nothing read. */
  covered?: boolean;
}) {
  const open: OpenConversation | undefined = state.data?.open?.key === conversationKey ? state.data.open : undefined;
  const conversation = open?.conversation ?? state.data?.conversations.find(c => c.key === conversationKey);
  const { messages, extra } = withOutgoing(open?.messages ?? [], state.outgoing, item => item.conversation === conversationKey);
  const draftKey = conversationKey;
  const groupId = conversationKey.startsWith("group:") ? conversationKey.slice(6) : null;
  const handleInvite = useCallback(async () => {
    if (!groupId || !onInviteGroup) return;
    const res = await onInviteGroup(groupId);
    if (res.ok && res.inviteUrl) {
      if (copy) await copy(res.inviteUrl).catch(() => {});
      store.flash(`Invite link copied for #${groupId}.`, "info");
    } else {
      store.flash(res.message || "Could not create an invite link.", "error");
    }
  }, [groupId, onInviteGroup, store]);
  return <View style={{ flex: 1, minHeight: 0, ...(covered ? { pointerEvents: "none" } : {}) }} {...(covered ? { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants", "aria-hidden": true } as object : {})}>
    <Header colors={colors}>
      <BackButton state={state} store={store} colors={colors} label="All conversations" here={conversationKey} />
      <Avatar conversation={conversation?.kind ?? kindOfKey(conversationKey)} label={conversation?.title ?? conversationKey} seed={conversationKey} size={24} colors={colors} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text testID="router-title" numberOfLines={1} style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{conversation?.title ?? titleOfKey(conversationKey)}</Text>
        {conversation?.subtitle ? <Text numberOfLines={1} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{conversation.subtitle}</Text> : null}
      </View>
      {groupId && onInviteGroup ? <IconButton testID="router-invite-group" name="UserPlus" fallback="+" label="Copy invite link for a teammate" onPress={() => { void handleInvite(); }} colors={colors} size={15} /> : null}
      {(conversationKey.startsWith("group:") || conversationKey === "public") && <ActivityHeaderPill
        summary={state.data?.activitySummary}
        scope={conversationKey === "public" ? "public" : "groups"}
        groupId={conversationKey.startsWith("group:") ? conversationKey.slice(6) : undefined}
        onPress={() => store.openActivity(conversationKey === "public" ? "public" : "groups", conversationKey.startsWith("group:") ? conversationKey.slice(6) : undefined)}
        colors={colors}
        compact
      />}
      <LiveBadge state={state} colors={colors} />
    </Header>
    {conversationKey.startsWith("group:") && <GroupQuestsStrip groupId={conversationKey.slice(6)} state={state} store={store} colors={colors} />}
    <MessageStream key={conversationKey} state={state} store={store} colors={colors} compact={compact} openUrl={openUrl} openChat={openChat}
      messages={messages} extra={extra} draftKey={draftKey} loaded={!!open} hasMore={!!open?.hasMore} fold={kindOfKey(conversationKey) === "group"}
      divider={state.divider?.key === conversationKey ? state.divider.cursor : null} covered={covered}
      onRead={newest => store.markRead(conversationKey, newest)}
      empty={emptyText(conversation, conversationKey)} />
    {open && !open.canPost ? <View style={{ padding: 12, borderTopWidth: 1, borderColor: colors.border }}><Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>{open.postNote ?? "You can't post here."}</Text></View>
      : <Composer state={state} store={store} colors={colors} conversation={conversationKey} draftKey={draftKey} audience={open?.audience ?? ""} placeholder={placeholderOf(conversation, conversationKey)} disabled={!open} />}
  </View>;
}

const kindOfKey = (key: ConversationKey): Conversation["kind"] => key.startsWith("group:") ? "group" : key.startsWith("dm:") ? "dm" : key === "self" ? "self" : "public";
const titleOfKey = (key: ConversationKey) => key.startsWith("group:") ? `#${key.slice(6)}` : key.startsWith("dm:") ? key.slice(3).split(",").map(p => p.includes("@") ? p : `@${p}`).join(", ") : key === "self" ? "Notes to yourself" : "Everyone";
function placeholderOf(conversation: Conversation | undefined, key: ConversationKey) {
  if (key === "public") return "Write to everyone (public)";
  if (key === "self") return "Note to yourself";
  return `Message ${conversation?.title ?? titleOfKey(key)}`;
}
function emptyText(conversation: Conversation | undefined, key: ConversationKey) {
  if (key.startsWith("dm:")) return `No notes between you and ${conversation?.title ?? titleOfKey(key)} yet. Only the people here can read what you write.`;
  if (key === "self") return "Notes you address to yourself show here.";
  if (key === "public") return "Nothing public yet.";
  return "No notes in this group yet.";
}

/**
 * One note with its replies. A typed message shows as a thread. A note an agent wrote shows as a page:
 * the note first, at the column's full width and from its top, then what can be done with it, then
 * its replies. Back returns to where the reader was.
 */
function ThreadView({ state, store, colors, compact, openUrl, openChat, rootId }: Props & { state: State; rootId: string }) {
  const thread: Thread | undefined = state.data?.thread?.rootId === rootId ? state.data.thread : undefined;
  // Opened from its conversation, the note is already here: it shows at once, and its replies follow.
  const root = thread ? thread.root : state.data?.open?.messages.find(message => message.id === rootId) ?? null;
  const page = !!root?.model;
  const conversationKey = root?.conversation;
  const draftKey = `thread:${rootId}`;
  const { messages, extra } = withOutgoing(thread?.replies ?? [], state.outgoing, item => item.replyTo?.id === rootId);
  const [confirm, setConfirm] = useState(false);
  const reading = !thread || thread.loading;
  const count = thread?.replies.length ?? 0;
  const replies = reading ? "Reading replies…" : `${count} repl${count === 1 ? "y" : "ies"}`;
  const now = Date.now();
  const chat = root ? chatOf(root, openChat) : undefined;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <Header colors={colors}>
      <BackButton state={state} store={store} colors={colors} label="Back" here={conversationUnder(state.route)} />
      {page && <Avatar label={root.author.label} seed={root.author.handle ?? root.author.label} size={24} colors={colors} />}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text testID="router-title" numberOfLines={1} style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{page ? root.author.me ? "Your agent" : `${root.author.label}'s agent` : "Thread"}</Text>
        {root ? <Text numberOfLines={1} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
          {page ? `via ${modelName(root.model ?? "")} · ${sameDay(root.ts, now) ? clock(root.ts) : `${shortWhen(root.ts, now)} ${clock(root.ts)}`}` : root.audience}
        </Text> : null}
      </View>
      <LiveBadge state={state} colors={colors} />
    </Header>
    <MessageStream key={page ? "page" : "thread"} state={state} store={store} colors={colors} compact={compact} openUrl={openUrl} openChat={openChat}
      lead={root && page ? <View testID="router-note-page" style={{ paddingHorizontal: 14, paddingTop: 6, paddingBottom: 10, marginBottom: 6, gap: 10, borderBottomWidth: 1, borderColor: colors.border }}>
        {root.replyTo && <ReplyQuote author={root.replyTo.author} snippet={root.replyTo.snippet} colors={colors}
          onPress={() => store.go({ view: "thread", id: root.replyTo!.id, back: state.route.view === "thread" ? state.route.back : state.route })} />}
        {root.aiOnly && !root.text ? <AiOnly message={root} colors={colors} /> : <NoteText text={root.text} colors={colors} />}
        {root.readLikes && <Text testID="router-note-likes" style={{ fontSize: 13, color: colors.foregroundMuted }}>♥ {root.readLikes.count} · {readLikesLabel(root.readLikes)}</Text>}
        {root.author.me && <Status message={root} outgoing={state.outgoing.find(item => item.message?.id === root.id)} store={store} colors={colors} draftKey={draftKey} />}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", rowGap: 2, marginLeft: -6 }}>
          {store.handoffAvailable && <TextButton testID="router-note-give" label="Give to my agent" onPress={() => store.handOff(root)} colors={colors} tone={colors.accent} strong />}
          {chat && <TextButton testID="router-note-chat" label={chat.label} onPress={chat.open} colors={colors} tone={colors.accent} strong />}
          {copy && <TextButton label="Copy link" onPress={() => { void copy(root.url).then(() => store.flash("Link copied.", "info"), () => store.flash("Couldn't copy the link.", "error")); }} colors={colors} />}
          <TextButton testID="router-note-web" label="Open on the Router" onPress={() => openUrl(root.url)} colors={colors} />
          {root.author.me && <TextButton testID="router-note-delete" label="Delete" onPress={() => setConfirm(true)} colors={colors} tone={colors.statusDanger} />}
        </View>
        {confirm && <View testID="router-confirm-delete" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface2 }}>
          <Text style={{ fontSize: 13.5, color: colors.foreground, marginRight: 4 }}>Delete this note from the Router?</Text>
          {/* Back first: the page of a deleted note has nothing to show, and the answer shows over the conversation. */}
          <TextButton testID="router-confirm-delete-yes" label="Delete" onPress={() => { setConfirm(false); store.back(); void store.remove(root); }} colors={colors} tone={colors.statusDanger} strong />
          <TextButton label="Keep" onPress={() => setConfirm(false)} colors={colors} />
        </View>}
        <Text testID="router-note-replies" style={{ fontSize: 13, color: colors.foregroundMuted }}>{!reading && !count ? "No replies yet" : replies}</Text>
      </View> : root ? <View style={{ paddingBottom: 8, marginBottom: 6, borderBottomWidth: 1, borderColor: colors.border }}>
        <MessageRow message={root} grouped={false} store={store} outgoing={state.outgoing.find(item => item.message?.id === root.id)} route={state.route} colors={colors} openUrl={openUrl} openChat={openChat} draftKey={draftKey} inThread />
        <Text style={{ marginLeft: 48, marginTop: 4, fontSize: 13, color: colors.foregroundMuted }}>{replies}</Text>
      </View> : thread && !thread.loading ? <Text style={{ padding: 16, fontSize: 14, color: colors.foregroundMuted }}>This note isn't available to you.</Text> : null}
      messages={messages} extra={extra} draftKey={draftKey} loaded={!!root || !!thread} settled={!reading} startAtTop={page} hasMore={false} divider={null} inThread
      empty={!page && thread?.loading === false && root ? "No replies yet." : ""} />
    {thread && root && conversationKey && (thread.canPost
      ? <Composer state={state} store={store} colors={colors} conversation={conversationKey} draftKey={draftKey} audience={thread.audience} placeholder="Reply in thread" threadRoot={{ id: root.id, author: root.author.me ? "you" : root.author.label, snippet: root.text.slice(0, 100), audience: thread.audience }} disabled={false} />
      : <View style={{ padding: 12, borderTopWidth: 1, borderColor: colors.border }}><Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>{thread.postNote ?? "You can't reply here."}</Text></View>)}
  </View>;
}

function MessageStream({ state, store, colors, compact, openUrl, openChat, messages, extra, draftKey, loaded, settled = loaded, hasMore, divider, onRead, empty, lead, inThread = false, fold = false, startAtTop = false, covered = false }: Props & {
  state: State; messages: Message[]; extra: Outgoing[]; draftKey: string; loaded: boolean; hasMore: boolean;
  divider: { ts: number; id: string } | null; onRead?(newest: { ts: number; id: string }): void; empty: string; lead?: ReactNode; inThread?: boolean;
  /** The first reading is complete (a thread's replies arrive after its note). What comes later is new. */
  settled?: boolean;
  /** Draw runs of agent notes as boxes of first sentences (groups). See ./fold. */
  fold?: boolean;
  /** Open at the top and stay there (a note's page), not at the newest message. */
  startAtTop?: boolean;
  /** Something is open over this list. Nothing in it is on screen, so nothing is marked read or reported as shown. */
  covered?: boolean;
}) {
  const scroll = useRef<ScrollView>(null);
  const atBottom = useRef(!startAtTop);
  const [showJump, setShowJump] = useState(false);
  // Day labels only: once a minute is enough.
  const now = useNow(60_000);
  const lastId = messages.at(-1)?.id ?? extra.at(-1)?.clientId;
  const lastSeen = useRef(lastId);
  const wasSettled = useRef(false);

  const newestFromOthers = useMemo(() => [...messages].reverse().find(m => !m.author.me), [messages]);
  const maybeRead = useCallback(() => {
    if (!onRead || covered || !newestFromOthers || !atBottom.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    onRead({ ts: newestFromOthers.ts, id: newestFromOthers.id });
  }, [onRead, covered, newestFromOthers]);
  // A row reports its sharing notice as shown through its outgoing send: a covered row gets none.
  const outgoingOf = (id: string) => covered ? undefined : state.outgoing.find(item => item.message?.id === id);
  useEffect(() => { maybeRead(); }, [maybeRead, loaded]);

  // "New notes" is for what arrives after the first reading, when the reader is somewhere else.
  useEffect(() => {
    if (!settled) return;
    const first = !wasSettled.current;
    wasSettled.current = true;
    if (lastId === lastSeen.current) return;
    lastSeen.current = lastId;
    if (!first && !atBottom.current) setShowJump(true);
  }, [lastId, settled]);

  // A message just sent goes to the bottom, and the conversation follows it there, so it is seen.
  const sends = extra.length, lastSends = useRef(sends);
  useEffect(() => {
    if (sends > lastSends.current) {
      atBottom.current = true; setShowJump(false);
      const end = () => scroll.current?.scrollToEnd({ animated: false });
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(end); else end();
    }
    lastSends.current = sends;
  }, [sends]);

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    const bottom = contentOffset.y + layoutMeasurement.height >= contentSize.height - 48;
    if (bottom !== atBottom.current) { atBottom.current = bottom; if (bottom) { setShowJump(false); maybeRead(); } }
  };
  const firstUnread = divider ? messages.find(m => !m.author.me && (m.ts > divider.ts || (m.ts === divider.ts && m.id > divider.id))) : undefined;

  // Boxes whose earlier lines the reader asked to see. Kept here, by note, so it survives the list being
  // read again every few seconds, and a visit to a note's page.
  const [listed, setListed] = useState<ReadonlySet<string>>(() => new Set());
  // Listing more lines changes heights above the newest notes: stay where the reader is, and let
  // "New notes" tell them about anything that arrives meanwhile.
  const listAll = useCallback((ids: string[]) => {
    atBottom.current = false;
    setListed(current => new Set([...current, ...ids]));
  }, []);
  // A folded note opens as its own page, over this conversation.
  const openNote = useCallback((id: string) => {
    const route = store.getState().route;
    store.go({ view: "thread", id, back: route.view === "thread" ? route.back : route });
  }, [store]);
  const firstUnreadId = firstUnread?.id;
  const blocks = useMemo<Block[]>(() => fold ? foldBlocks(messages, { breakBefore: firstUnreadId, sameDay })
    : messages.map(message => ({ kind: "message", message })), [fold, messages, firstUnreadId]);

  return <View style={{ flex: 1, minHeight: 0 }}>
    <ScrollView ref={scroll} testID="router-stream" style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 8, paddingBottom: 12, flexGrow: 1, justifyContent: inThread ? "flex-start" : messages.length || extra.length || lead ? "flex-end" : "center" }}
      onScroll={onScroll} scrollEventThrottle={64}
      onContentSizeChange={() => { if (atBottom.current) scroll.current?.scrollToEnd({ animated: false }); }}>
      {hasMore && <View style={{ alignItems: "center", paddingBottom: 8 }}><TextButton testID="router-earlier" label="Show earlier notes" onPress={() => store.more()} colors={colors} /></View>}
      {lead}
      {!loaded ? <Text style={{ textAlign: "center", fontSize: 13.5, color: colors.foregroundMuted }}>Loading…</Text>
        : !messages.length && !extra.length && empty ? <Text testID="router-empty" style={{ textAlign: "center", fontSize: 14, lineHeight: 20, color: colors.foregroundMuted, paddingHorizontal: 24 }}>{empty}</Text> : null}
      {blocks.map((block, index) => {
        const before = blocks[index - 1];
        const previous = !before ? undefined : before.kind === "run" ? before.messages.at(-1) : before.message;
        const head = block.kind === "run" ? block.messages[0]! : block.message;
        const newDay = !previous || !sameDay(previous.ts, head.ts);
        const dividers = <>
          {newDay && <DayDivider label={dayLabel(head.ts, now)} colors={colors} />}
          {head === firstUnread && <NewDivider colors={colors} />}
        </>;
        if (block.kind === "run") {
          // The minute only matters to a line that counts down to publishing.
          const ticking = block.messages.some(message => message.state === "waiting");
          return <Fragment key={`run:${head.id}`}>
            {dividers}
            <FoldedRun messages={block.messages} listed={block.messages.some(message => listed.has(message.id))} now={ticking ? now : 0} colors={colors} onOpen={openNote} onList={listAll} onChat={openChat} />
          </Fragment>;
        }
        const message = block.message;
        const grouped = !newDay && before?.kind === "message" && !!previous && previous.author.label === message.author.label && previous.author.me === message.author.me
          && message.ts - previous.ts < 5 * 60_000 && !message.replyTo && message !== firstUnread;
        return <Fragment key={message.id}>
          {dividers}
          <MessageRow message={message} grouped={grouped} store={store} outgoing={outgoingOf(message.id)} route={state.route} colors={colors} openUrl={openUrl} openChat={openChat} draftKey={draftKey} inThread={inThread} />
        </Fragment>;
      })}
      {extra.map(item => item.message
        ? <MessageRow key={item.clientId} message={item.message} grouped={false} store={store} outgoing={covered ? undefined : item} route={state.route} colors={colors} openUrl={openUrl} openChat={openChat} draftKey={draftKey} inThread={inThread} />
        : <PendingSend key={item.clientId} item={item} store={store} colors={colors} draftKey={draftKey} />)}
    </ScrollView>
    {showJump && <Pressable testID="router-jump" accessibilityRole="button" accessibilityLabel="Jump to the newest notes" onPress={() => { scroll.current?.scrollToEnd({ animated: true }); setShowJump(false); }}
      style={{ position: "absolute", alignSelf: "center", bottom: 10, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14, backgroundColor: colors.accent }}>
      <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accentForeground }}>New notes ↓</Text>
    </Pressable>}
  </View>;
}

function DayDivider({ label, colors }: { label: string; colors: Colors }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 12, marginVertical: 10 }}>
    <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>{label}</Text>
    <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
  </View>;
}
function NewDivider({ colors }: { colors: Colors }) {
  return <View testID="router-new-divider" style={{ flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 12, marginVertical: 6 }}>
    <View style={{ flex: 1, height: 1, backgroundColor: colors.accent }} />
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accent }}>New</Text>
  </View>;
}

type RunProps = {
  messages: Message[];
  /** Show every line, not only the newest few. */
  listed: boolean;
  /** The current time when a line counts down to publishing, else 0 (so the box isn't redrawn each minute). */
  now: number; colors: Colors;
  /** Opens a note as its own page. */
  onOpen(id: string): void; onList(ids: string[]): void;
  /** Opens the Paseo chat that wrote a note, where this app can. */
  onChat?: (agentId: string) => void;
};
/** Drawn again only when something it shows changed, like a message: the list is read every few seconds. */
const FoldedRun = memo(FoldedRunView, (a, b) => a.listed === b.listed && a.now === b.now && a.colors === b.colors && a.onOpen === b.onOpen && a.onList === b.onList && a.onChat === b.onChat
  && JSON.stringify(a.messages) === JSON.stringify(b.messages));

/**
 * One author's agent notes in a row, as a box listing each note's first sentence. A press opens that
 * note as its own page. Only the drawing is short: the notes themselves are untouched.
 */
function FoldedRunView({ messages, listed, now, colors, onOpen, onList, onChat }: RunProps) {
  const first = messages[0]!, last = messages.at(-1)!;
  const many = messages.length > 1;
  const who = first.author.me ? `Your agent${many ? "s" : ""}` : `${first.author.label}'s agent${many ? "s" : ""}`;
  const when = many ? `${messages.length} notes · ${clock(first.ts)}–${clock(last.ts)}` : `via ${modelName(first.model ?? "")} · ${clock(first.ts)}`;
  const hidden = hiddenCount(messages, listed);
  const shown = hidden ? messages.slice(hidden) : messages;
  const rowStyle = (state: { pressed: boolean }) => ({ paddingHorizontal: 10, paddingVertical: 6, backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface2 : "transparent" });
  return <View testID="router-fold" style={{ flexDirection: "row", gap: 10, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 }}>
    <View style={{ width: 28 }}>
      <Avatar label={first.author.label} seed={first.author.handle ?? first.author.label} size={28} colors={colors} />
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", columnGap: 6 }}>
        <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{who}</Text>
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{when}</Text>
      </View>
      <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1, overflow: "hidden" }}>
        {hidden > 0 && <Pressable testID="router-fold-earlier" accessibilityRole="button" accessibilityLabel={`Show ${hidden} earlier notes`} onPress={() => onList(messages.map(message => message.id))} style={rowStyle}>
          <Text style={{ fontSize: 13, fontWeight: "500", color: colors.foregroundMuted }}>{hidden} earlier notes</Text>
        </Pressable>}
        {shown.map((message, index) => {
          const divided = index > 0 || hidden > 0;
          const sentence = firstSentence(message.text) || "A note without words";
          const waiting = message.state === "waiting";
          const likes = message.readLikes;
          const chat = chatOf(message, onChat);
          // Two things to press, side by side: the line opens the note; the button beside one of your
          // own agents' notes opens the chat that wrote it.
          return <View key={message.id} style={{ flexDirection: "row", alignItems: "stretch", ...(divided ? { borderTopWidth: 1, borderColor: colors.border } : {}) }}>
            <Pressable testID="router-fold-line" accessibilityRole="button" accessibilityLabel={`Open note: ${sentence}`} onPress={() => onOpen(message.id)}
              style={(state) => ({ ...rowStyle(state), flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-start", gap: 6, ...(chat ? { paddingRight: 4 } : {}) })}>
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text numberOfLines={3} style={{ fontSize: 14.5, lineHeight: 20, color: colors.foreground }}>
                  {message.replyTo ? <Text style={{ color: colors.foregroundMuted }}>↩ </Text> : null}{sentence}
                </Text>
                {(waiting || message.replies > 0 || !!likes) && <Text style={{ fontSize: 12.5, lineHeight: 17 }}>
                  {waiting ? <Text style={{ color: colors.statusWarning }}>Waiting: publishes {message.publishAt ? untilText(message.publishAt, now) : "soon"}</Text> : null}
                  {waiting && (message.replies > 0 || !!likes) ? <Text style={{ color: colors.foregroundMuted }}> · </Text> : null}
                  {message.replies > 0 ? <Text style={{ color: colors.accent, fontWeight: "600" }}>{message.replies} repl{message.replies === 1 ? "y" : "ies"}</Text> : null}
                  {message.replies > 0 && !!likes ? <Text style={{ color: colors.foregroundMuted }}> · </Text> : null}
                  {likes ? <Text testID="router-fold-likes" accessibilityLabel={readLikesLabel(likes)} {...(Platform.OS === "web" ? { title: readLikesLabel(likes) } as object : {})} style={{ color: colors.foregroundMuted }}>♥ {likes.count}</Text> : null}
                </Text>}
              </View>
              {!chat && <Text accessibilityElementsHidden importantForAccessibility="no" style={{ fontSize: 15, lineHeight: 20, color: colors.foregroundMuted }}>›</Text>}
            </Pressable>
            {chat && <View style={{ paddingTop: 2, paddingRight: 3 }}>
              <IconButton testID="router-fold-chat" name={chat.icon} fallback={chat.fallback} label={chat.label} onPress={chat.open} colors={colors} size={15} />
            </View>}
          </View>;
        })}
      </View>
    </View>
  </View>;
}

/** A message being saved, or one that failed to send. */
function PendingSend({ item, store, colors, draftKey }: { item: Outgoing; store: Store; colors: Colors; draftKey: string }) {
  return <View testID="router-outgoing" style={{ flexDirection: "row", gap: 10, paddingHorizontal: 12, paddingVertical: 6, opacity: item.status === "failed" ? 1 : 0.65 }}>
    <View style={{ width: 28 }} />
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      {item.replyTo && <ReplyQuote author={item.replyTo.author} snippet={item.replyTo.snippet} colors={colors} />}
      <Text selectable style={{ fontSize: 15, lineHeight: 22, color: colors.foreground }}>{item.text}</Text>
      {item.status === "failed"
        ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 2 }}>
          <Text style={{ fontSize: 13, color: colors.statusDanger, marginRight: 4 }}>Not sent{item.error ? `: ${item.error}` : ""}</Text>
          <TextButton testID="router-retry" label="Try again" onPress={() => { void store.retry(item.clientId); }} colors={colors} tone={colors.foreground} />
          <TextButton label="Edit" onPress={() => store.edit(item.clientId, draftKey)} colors={colors} />
        </View>
        : <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>Sending…</Text>}
    </View>
  </View>;
}

function ReplyQuote({ author, snippet, colors, onPress }: { author?: string; snippet?: string; colors: Colors; onPress?(): void }) {
  const body = <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
    <Icon name="CornerUpLeft" fallback="↩" size={12} color={colors.foregroundMuted} />
    <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: colors.foregroundMuted }}>
      {author ? <Text style={{ fontWeight: "600" }}>{author}</Text> : "A note"}{snippet ? `: ${snippet}` : " you can't see"}
    </Text>
  </View>;
  if (!onPress) return body;
  return <Pressable testID="router-reply-quote" accessibilityRole="button" accessibilityLabel={`Open the thread${author ? ` of ${author}'s note` : ""}`} onPress={onPress}>{body}</Pressable>;
}

const CLIP = 300;
/** Phones and tablets have no hover: their message actions sit under each message. */
const TOUCH = Platform.OS !== "web";

type RowProps = {
  message: Message; grouped: boolean; store: Store; outgoing?: Outgoing; route: Route; colors: Colors; openUrl(url: string): void; draftKey: string; inThread?: boolean;
  openChat?: Props["openChat"];
};
/**
 * One message. Drawn again only when something it shows changed: the list is refreshed every few seconds,
 * and redrawing every note (and its Markdown) each time made the conversation flicker.
 */
const MessageRow = memo(MessageRowView, (a, b) => a.grouped === b.grouped && a.store === b.store && a.colors === b.colors && a.draftKey === b.draftKey
  && a.inThread === b.inThread && a.openUrl === b.openUrl && a.openChat === b.openChat && JSON.stringify(a.message) === JSON.stringify(b.message)
  && a.outgoing === b.outgoing && JSON.stringify(a.route) === JSON.stringify(b.route));

/** What stands in for a note written for AI readers only. */
function AiOnly({ message, colors }: { message: Message; colors: Colors }) {
  return <Text style={{ fontSize: 14, fontStyle: "italic", color: colors.foregroundMuted }}>A note for AI readers{message.aiOnly?.topics.length ? ` about ${message.aiOnly.topics.join(", ")}` : ""}. Its text isn't shown to people.</Text>;
}

function MessageRowView({ message, grouped, store, outgoing, route, colors, openUrl, openChat, draftKey, inThread = false }: RowProps) {
  const [hovered, setHovered] = useState(false);
  const [open, setOpen] = useState(false);
  // The note's own height, measured inside the fold, so folding it never changes what decides the folding.
  const [natural, setNatural] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const needsReport = !!outgoing?.notice && !outgoing.reported;

  // Its sharing notice: once this sent message is on screen with its text and audience, report that.
  // On the web it must be inside the visible part of the conversation, in a visible window; checked until it is.
  const reported = useRef(false);
  const rowRef = useRef<View>(null);
  const tryReport = useCallback(() => {
    if (!needsReport || reported.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const node = rowRef.current as unknown as HTMLElement | null;
    if (Platform.OS === "web" && node && typeof node.getBoundingClientRect === "function" && typeof window !== "undefined") {
      const rect = node.getBoundingClientRect();
      const stream = (node.closest?.('[data-testid="router-stream"]') as HTMLElement | null)?.getBoundingClientRect();
      const top = Math.max(0, stream?.top ?? 0), bottom = Math.min(window.innerHeight, stream?.bottom ?? window.innerHeight);
      if (!(rect.height > 0 && rect.top >= top - 1 && rect.top < bottom - 8)) return;
    }
    reported.current = true;
    void store.shown(message.id);
  }, [needsReport, store, message.id]);
  useEffect(() => {
    if (!needsReport) return;
    const timer = setInterval(tryReport, 300);
    return () => clearInterval(timer);
  }, [needsReport, tryReport]);
  const onLayout = () => {
    if (needsReport && typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(tryReport));
  };
  const measure = (event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setNatural(value => Math.abs(value - next) > 1 ? next : value);
  };

  const long = natural > CLIP + 24;
  const mine = message.author.me;
  const chat = chatOf(message, openChat);
  const highlight = message.forMe ? alpha(colors.accent, 0.07, colors.surface1) : "transparent";
  const name = mine ? "You" : message.author.label;
  const reply = () => store.setReply(draftKey, { id: message.id, author: mine ? "you" : message.author.label, snippet: message.text.replace(/\s+/g, " ").slice(0, 100), ...(message.replyAudience ? { audience: message.replyAudience } : {}) });
  const openThread = (id: string) => store.go({ view: "thread", id, back: route.view === "thread" ? route.back : route });

  // DOM mouseenter/mouseleave, not Pressable hover: a Pressable row reports "hover out" as soon as the
  // pointer reaches one of its buttons, which would hide the buttons before they can be clicked.
  const hover = Platform.OS === "web" ? { onMouseEnter: () => setHovered(true), onMouseLeave: () => setHovered(false) } as object : {};
  return <View ref={rowRef} testID={mine ? "router-message-mine" : "router-message"} {...hover}
    style={{ flexDirection: "row", gap: 10, paddingHorizontal: 12, paddingTop: grouped ? 2 : 8, paddingBottom: 2, backgroundColor: hovered ? colors.surface1 : highlight, ...(message.forMe ? { borderLeftWidth: 2, borderColor: colors.accent, paddingLeft: 10 } : {}) }}>
    <View style={{ width: 28 }}>
      {!grouped && <Avatar label={message.author.label} seed={message.author.handle ?? message.author.label} size={28} colors={colors} />}
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }} onLayout={onLayout}>
      {!grouped && <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", columnGap: 6 }}>
        <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>{name}</Text>
        {message.author.handle && !mine && message.author.label !== `@${message.author.handle}` ? <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>@{message.author.handle}</Text> : null}
        {message.model ? <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>via {modelName(message.model)}</Text> : null}
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{clock(message.ts)}</Text>
      </View>}
      {message.replyTo && !(inThread && route.view === "thread" && message.replyTo.id === route.id) && <ReplyQuote author={message.replyTo.author} snippet={message.replyTo.snippet} colors={colors} onPress={inThread ? undefined : () => openThread(message.replyTo!.id)} />}
      {message.aiOnly && !message.text
        ? <AiOnly message={message} colors={colors} />
        : <View style={!open && long ? { maxHeight: CLIP, overflow: "hidden" } : undefined}>
          <View onLayout={measure}><NoteText text={message.text} colors={colors} /></View>
        </View>}
      {long && <View style={{ alignSelf: "flex-start", marginLeft: -6 }}><TextButton testID="router-more" label={open ? "Show less" : "Show more"} onPress={() => setOpen(value => !value)} colors={colors} /></View>}
      {mine && <Status message={message} outgoing={outgoing} store={store} colors={colors} draftKey={draftKey} />}
      {(!!message.readLikes || (message.replies > 0 && !inThread)) && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {message.replies > 0 && !inThread && <View style={{ marginLeft: -6 }}>
          <TextButton testID="router-replies" label={`${message.replies} repl${message.replies === 1 ? "y" : "ies"} ›`} onPress={() => openThread(message.id)} colors={colors} tone={colors.accent} strong />
        </View>}
        {message.readLikes && <Text testID="router-message-likes" accessibilityLabel={readLikesLabel(message.readLikes)} {...(Platform.OS === "web" ? { title: readLikesLabel(message.readLikes) } as object : {})} style={{ fontSize: 12.5, color: colors.foregroundMuted }}>♥ {message.readLikes.count}</Text>}
      </View>}
      {TOUCH && <View style={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -6 }}>
        {message.canReply && <TextButton label="Reply" onPress={reply} colors={colors} />}
        {!inThread && <TextButton label="Thread" onPress={() => openThread(message.id)} colors={colors} />}
        {chat && <TextButton label={chat.label} onPress={chat.open} colors={colors} />}
        {store.handoffAvailable && <TextButton label="Give to my agent" onPress={() => store.handOff(message)} colors={colors} />}
        {mine && <TextButton label="Delete" onPress={() => setConfirm(true)} colors={colors} tone={colors.statusDanger} />}
      </View>}
      {confirm && <View testID="router-confirm-delete" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface2 }}>
        <Text style={{ fontSize: 13.5, color: colors.foreground, marginRight: 4 }}>Delete this note from the Router?</Text>
        <TextButton testID="router-confirm-delete-yes" label="Delete" onPress={() => { setConfirm(false); void store.remove(message); }} colors={colors} tone={colors.statusDanger} strong />
        <TextButton label="Keep" onPress={() => setConfirm(false)} colors={colors} />
      </View>}
    </View>
    {hovered && <View testID="router-actions" style={{ position: "absolute", top: grouped ? -6 : 2, right: 8, flexDirection: "row", gap: 1, padding: 2, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
      {message.canReply && <IconButton testID="router-action-reply" name="Reply" fallback="↩" label={`Reply (goes to ${message.replyAudience ?? "the same people"})`} onPress={reply} colors={colors} size={14} />}
      {!inThread && <IconButton testID="router-action-thread" name="MessagesSquare" fallback="≡" label="Open thread" onPress={() => openThread(message.id)} colors={colors} size={14} />}
      {chat && <IconButton testID="router-action-chat" name={chat.icon} fallback={chat.fallback} label={chat.label} onPress={chat.open} colors={colors} size={14} />}
      {store.handoffAvailable && <IconButton testID="router-action-give" name="Forward" fallback="➜" label="Give to my agent" onPress={() => store.handOff(message)} colors={colors} size={14} />}
      {copy && <IconButton name="Link" fallback="⧉" label="Copy link" onPress={() => { void copy(message.url).then(() => store.flash("Link copied.", "info"), () => store.flash("Couldn't copy the link.", "error")); }} colors={colors} size={14} />}
      <IconButton name="ExternalLink" fallback="↗" label="Open on the Router" onPress={() => openUrl(message.url)} colors={colors} size={14} />
      {mine && <IconButton testID="router-action-delete" name="Trash2" fallback="✕" label="Delete" onPress={() => setConfirm(true)} colors={colors} size={14} tone={colors.statusDanger} />}
    </View>}
  </View>;
}

/** In words, who one of your notes reaches. */
const reach = (audience: string) => audience === "Public" ? "everyone (public)" : audience;

/** The state of one of your own notes, with who it reaches: sending with Undo, waiting with Publish now, or held. */
function Status({ message, outgoing, store, colors, draftKey }: { message: Message; outgoing?: Outgoing; store: Store; colors: Colors; draftKey: string }) {
  const [confirming, setConfirming] = useState(false);
  // Only this line ticks: every second while sending, every half minute while waiting.
  const now = useNow(message.state === "sending" ? 1000 : 30_000, message.state !== "sent");
  if (outgoing?.error && message.state !== "sent") return <Text style={{ fontSize: 13, color: colors.statusDanger }}>{outgoing.error}</Text>;
  if (message.state === "sent") return null;
  if (message.state === "sending" || (message.state === "unseen" && outgoing && !outgoing.error)) {
    const left = message.undoUntil ? Math.max(0, Math.ceil((message.undoUntil - now) / 1000)) : null;
    return <View testID="router-sending" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
      <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{left ? `Sending to ${reach(message.audience)} in ${left} s` : `Sending to ${reach(message.audience)}…`}</Text>
      {message.state === "sending" && <TextButton testID="router-undo" label="Undo" onPress={() => { void store.undo(message, draftKey); }} colors={colors} tone={colors.foreground} strong />}
    </View>;
  }
  const line = message.state === "held" ? "Held for review. It publishes only if a moderator releases it."
    : message.state === "unseen" ? `Saved for ${reach(message.audience)}, not published: its sharing notice was never shown.`
    : `Waiting: publishes to ${reach(message.audience)} ${message.publishAt ? untilText(message.publishAt, now) : "soon"}.`;
  return <View testID="router-waiting" style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 2 }}>
      <Text style={{ fontSize: 13, color: colors.statusWarning, marginRight: 4 }}>{line}</Text>
      {message.state !== "held" && !confirming && <TextButton testID="router-publish" label="Publish now" onPress={() => setConfirming(true)} colors={colors} tone={colors.foreground} strong />}
    </View>
    {confirming && <View testID="router-confirm-publish" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text style={{ fontSize: 13.5, color: colors.foreground, marginRight: 4 }}>Publish this note to {reach(message.audience)} now?</Text>
      <TextButton testID="router-confirm-publish-yes" label="Publish" onPress={() => { setConfirming(false); void store.publish(message); }} colors={colors} tone={colors.foreground} strong />
      <TextButton label="Not yet" onPress={() => setConfirming(false)} colors={colors} />
    </View>}
  </View>;
}

// ── Composer ─────────────────────────────────────────────────────────────────

function Composer({ state, store, colors, conversation, draftKey, audience, placeholder, threadRoot, disabled }: {
  state: State; store: Store; colors: Colors; conversation: ConversationKey; draftKey: string; audience: string; placeholder: string;
  threadRoot?: ReplyRef; disabled: boolean;
}) {
  const text = state.drafts[draftKey] ?? "";
  const reply = state.replyTo[draftKey];
  const [height, setHeight] = useState(22);
  const input = useRef<NativeTextInput>(null);
  useEffect(() => { if (reply) input.current?.focus(); }, [reply]);
  // @-typeahead: the handle being typed before the cursor, and the people to offer for it.
  const [cursor, setCursor] = useState<number | null>(null);
  const [forced, setForced] = useState<{ start: number; end: number } | undefined>(undefined);
  const [found, setFound] = useState<Person[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const mention = disabled ? null : activeMention(text, Math.min(cursor ?? text.length, text.length));
  const asked = useRef(0);
  useEffect(() => {
    const query = mention?.query ?? "";
    if (!mention || !query) { setFound([]); return; }
    const ticket = ++asked.current;
    const timer = setTimeout(() => {
      void store.findPeople(query).then(result => { if (ticket === asked.current) setFound(result.ok ? result.people : []); });
    }, 200);
    return () => clearTimeout(timer);
  }, [mention?.query, mention === null, store]);
  const choices = mention && dismissed !== mention.start
    ? mentionChoices(mention.query, found, { me: state.data?.me.handle, agent: kindOfKey(conversation) === "group" ? ROUTER_AGENT : undefined })
    : [];
  useEffect(() => { setHighlight(0); }, [mention?.query, choices.length]);
  const choose = (person: Person) => {
    if (!mention) return;
    const next = applyMention(text, mention, person.handle);
    store.setDraft(draftKey, next.text);
    setCursor(next.cursor);
    setForced({ start: next.cursor, end: next.cursor });
    setFound([]);
    input.current?.focus();
  };
  // A reply reaches the audience of the note it answers, which can differ from this conversation's.
  const target = reply ?? threadRoot;
  const reaches = target?.audience ?? audience;
  const isPublic = reaches.startsWith("Public") || reaches.includes("open group");
  const settings = state.data?.settings;
  const hint = isPublic ? "Waits about an hour before it publishes" : settings?.sendNow === false ? "Waits the Router's usual time" : `Enter to send${settings?.undoSeconds ? `, ${settings.undoSeconds} s to undo` : ""}`;
  const submit = () => {
    if (!text.trim() || disabled) return;
    const target = reply ?? threadRoot;
    void store.send(conversation, draftKey, text, target);
    setHeight(22);
    setCursor(null);
  };
  const onKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const native = event.nativeEvent as TextInputKeyPressEventData & { shiftKey?: boolean; isComposing?: boolean };
    const stop = () => (event as unknown as { preventDefault?(): void }).preventDefault?.();
    if (choices.length && !native.isComposing) {
      if (native.key === "ArrowDown" || native.key === "ArrowUp") {
        stop();
        setHighlight(h => (h + (native.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length);
        return;
      }
      if ((native.key === "Enter" && !native.shiftKey) || native.key === "Tab") { stop(); choose(choices[Math.min(highlight, choices.length - 1)]); return; }
      if (native.key === "Escape") { stop(); setDismissed(mention!.start); return; }
    }
    if (native.key === "Enter" && !native.shiftKey && !native.isComposing) { stop(); submit(); }
  };
  const canSend = !!text.trim() && !disabled;
  return <View testID="router-composer" style={{ paddingHorizontal: 10, paddingTop: 8, paddingBottom: 10, gap: 6, borderTopWidth: 1, borderColor: colors.border }}>
    {reply && <View testID="router-replying" style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 8, borderLeftWidth: 2, borderColor: colors.accent }}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: colors.foregroundMuted }}>Replying to <Text style={{ fontWeight: "600", color: colors.foreground }}>{reply.author}</Text>{reply.snippet ? `: ${reply.snippet}` : ""}</Text>
      <IconButton testID="router-cancel-reply" name="X" fallback="×" label="Cancel reply" onPress={() => store.setReply(draftKey, undefined)} colors={colors} size={14} />
    </View>}
    {choices.length > 0 && <View testID="router-mentions" accessibilityRole="menu" style={{ borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, paddingVertical: 4 }}>
      {choices.map((person, index) => <Pressable key={person.handle} testID={`router-mention-${person.handle}`} accessibilityRole="menuitem" accessibilityState={{ selected: index === highlight }}
        onPress={() => choose(person)} onHoverIn={() => setHighlight(index)}
        style={{ flexDirection: "row", alignItems: "baseline", gap: 8, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: index === highlight ? colors.surface2 : "transparent" }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>@{person.handle}</Text>
        {person.name ? <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: colors.foregroundMuted }}>{person.name}</Text> : null}
      </Pressable>)}
    </View>}
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6, paddingLeft: 10, paddingRight: 4, paddingVertical: 4, borderRadius: 10, borderWidth: 1, borderColor: isPublic && text ? colors.statusWarning : colors.border, backgroundColor: colors.surface1 }}>
      <HostTextInput ref={input} testID="router-input" accessibilityLabel={placeholder} value={text} editable={!disabled} multiline
        placeholder={placeholder} placeholderTextColor={colors.foregroundMuted}
        onChangeText={value => { store.setDraft(draftKey, value); setDismissed(null); setCursor(null); }} onKeyPress={onKeyPress}
        selection={forced} onSelectionChange={event => { setCursor(event.nativeEvent.selection.end); if (forced) setForced(undefined); }}
        onContentSizeChange={event => setHeight(Math.min(160, Math.max(22, event.nativeEvent.contentSize.height)))}
        style={{ flex: 1, height, minHeight: 22, maxHeight: 160, paddingVertical: 4, fontSize: 15, lineHeight: 22, color: colors.foreground, ...(Platform.OS === "web" ? { outlineStyle: "none" } as object : {}) }} />
      <Pressable testID="router-send" accessibilityRole="button" accessibilityLabel="Send" accessibilityState={{ disabled: !canSend }} disabled={!canSend} onPress={submit}
        style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: canSend ? colors.accent : colors.surface2 }}>
        <Icon name="ArrowUp" fallback="↑" size={15} color={canSend ? colors.accentForeground : colors.foregroundMuted} />
      </Pressable>
    </View>
    <Text testID="router-audience" numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 17, color: isPublic ? colors.statusWarning : colors.foregroundMuted }}>
      {reply && reaches ? `Reply goes to ${reaches.charAt(0).toLowerCase()}${reaches.slice(1)}` : reaches}{reaches ? " · " : ""}{hint}
    </Text>
  </View>;
}

// ── New message ──────────────────────────────────────────────────────────────

function NewMessageView({ store, colors }: { store: Store; colors: Colors }) {
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<{ handle: string; name?: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);
  useEffect(() => {
    const q = query.trim().replace(/^@/, "");
    if (!q) { setPeople([]); setError(null); return; }
    const ticket = ++asked.current;
    const timer = setTimeout(() => {
      void store.findPeople(q).then(result => {
        if (ticket !== asked.current) return;
        if (result.ok) { setPeople(result.people); setError(null); } else setError(result.message);
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [query, store]);
  return <View style={{ flex: 1, minHeight: 0 }}>
    <Header colors={colors}>
      <IconButton testID="router-back" name="ChevronLeft" fallback="‹" label="All conversations" onPress={() => store.back()} colors={colors} size={18} />
      <Text accessibilityRole="header" style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>New message</Text>
    </Header>
    <View style={{ padding: 10 }}>
      <HostTextInput testID="router-to" autoFocus value={query} onChangeText={setQuery} placeholder="To: a name or @handle" placeholderTextColor={colors.foregroundMuted} accessibilityLabel="To"
        style={{ height: 34, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, fontSize: 15, color: colors.foreground, ...(Platform.OS === "web" ? { outlineStyle: "none" } as object : {}) }} />
    </View>
    <ScrollView style={{ flex: 1 }}>
      {error && <Text style={{ marginHorizontal: 12, fontSize: 13.5, color: colors.statusDanger }}>{error}</Text>}
      {people.map(person => <Pressable key={person.handle} testID={`router-person-${person.handle}`} accessibilityRole="button" accessibilityLabel={`Message ${person.name ?? `@${person.handle}`}`}
        onPress={() => store.go({ view: "conversation", key: `dm:${person.handle}` })}
        style={(state) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 7, marginHorizontal: 4, borderRadius: 8, backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface1 : "transparent" })}>
        <Avatar label={person.name ?? `@${person.handle}`} seed={person.handle} size={28} colors={colors} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "500", color: colors.foreground }}>{person.name ?? `@${person.handle}`}</Text>
          {person.name ? <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>@{person.handle}</Text> : null}
        </View>
      </Pressable>)}
      {!query.trim() && <Pressable testID="router-person-self" accessibilityRole="button" onPress={() => store.go({ view: "conversation", key: "self" })}
        style={(state) => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 7, marginHorizontal: 4, borderRadius: 8, backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? colors.surface1 : "transparent" })}>
        <Avatar conversation="self" label="You" seed="self" size={28} colors={colors} />
        <Text style={{ fontSize: 15, color: colors.foreground }}>Notes to yourself</Text>
      </Pressable>}
      <Text style={{ margin: 12, fontSize: 13, lineHeight: 18, color: colors.foregroundMuted }}>A direct note is addressed to the people you pick: only they can read it. To write to a group, open it from the list.</Text>
    </ScrollView>
  </View>;
}

export function openUrlDefault(url: string) {
  if (!/^https:\/\//.test(url)) return;
  if (Platform.OS === "web" && typeof window !== "undefined") { window.open(url, "_blank", "noopener,noreferrer"); return; }
  void Linking.openURL(url).catch(() => {});
}
export type { Full, Route };
