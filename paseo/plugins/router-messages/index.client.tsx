import type { PluginButtonRegistration, PluginClientContext, PluginSurfaceProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as pluginClient from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import * as hostUi from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, type ComponentType, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { RouterPanel, openUrlDefault } from "./client/panel.js";
import { RouterSettingsPanel, type RouterSettingsApi } from "./client/router-settings-panel.js";
import { Store, type Source } from "./client/store.js";
import type { AgentBridge, ChatChoice } from "./client/handoff.js";
import {
  deleteMessage, findPeople, listQuestShares, markBadgesSeen, markConversationRead, messageShown, messagesSettings, publishMessage, revokeQuestShare, sendMessage, sendQuestNote, shareQuest, syncMessages, undoMessage,
} from "./shared/contracts.js";
import {
  createGroupInviteRpc, exportRecoveryBackup, onboardingStatus, savePostingRulesRpc, savePrivacySettingsRpc,
} from "./shared/onboarding-contracts.js";

/**
 * Router in Paseo's right-hand column. The Explorer sidebar (Files, Changes) gets a third tab, Router:
 * your groups, direct notes and the public notebook as a live messaging client. It can also open as an
 * ordinary tab. Every workspace header gets a Router button that opens it there and shows how many new
 * notes are for you. Command Center: "Open Router messages".
 */
function openUrl(url: string) {
  if (!/^https:\/\//.test(url)) return;
  const open = (pluginClient as { openExternalUrl?: (url: string) => Promise<void> }).openExternalUrl;
  if (typeof open === "function") void open(url).catch(() => openUrlDefault(url)); else openUrlDefault(url);
}

function openOnboardingEvent() {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("router:open-onboarding"));
  }
}

export default function contribute(client: PluginClientContext) {
  // One store for this host: every Router tab and header badge shows the same place and the same counts.
  const store = new Store();
  if (typeof client.rpc === "function") store.attach({
    sync: input => client.rpc(syncMessages, input), send: input => client.rpc(sendMessage, input), shown: input => client.rpc(messageShown, input),
    undo: input => client.rpc(undoMessage, input), publish: input => client.rpc(publishMessage, input), remove: input => client.rpc(deleteMessage, input),
    read: input => client.rpc(markConversationRead, input), people: input => client.rpc(findPeople, input), questNote: input => client.rpc(sendQuestNote, input),
    listQuestShares: input => client.rpc(listQuestShares, input), shareQuest: input => client.rpc(shareQuest, input), revokeQuestShare: input => client.rpc(revokeQuestShare, input),
    badgesSeen: input => client.rpc(markBadgesSeen, input),
  } as Source);

  function Panel(props: PluginWorkspacePanelProps) {
    const sync = useRpc(syncMessages), send = useRpc(sendMessage), shown = useRpc(messageShown), undo = useRpc(undoMessage);
    const publish = useRpc(publishMessage), remove = useRpc(deleteMessage), read = useRpc(markConversationRead), people = useRpc(findPeople), questNote = useRpc(sendQuestNote), badgesSeen = useRpc(markBadgesSeen);
    const questSharesList = useRpc(listQuestShares), questShareCreate = useRpc(shareQuest), questShareRevoke = useRpc(revokeQuestShare);
    const createInvite = useRpc(createGroupInviteRpc);
    const source = useMemo<Source>(() => ({
      sync, send, shown, undo, publish, remove, read, people, questNote,
      listQuestShares: questSharesList, shareQuest: questShareCreate, revokeQuestShare: questShareRevoke,
      badgesSeen,
    }), [sync, send, shown, undo, publish, remove, read, people, questNote, questSharesList, questShareCreate, questShareRevoke, badgesSeen]);
    store.attach(source);
    useEffect(() => { store.attach(source); }, [source]);
    // One of your agents' notes can open the chat that wrote it, where the app lets a plugin open a chat.
    const openAgent = props.navigation?.openAgent, hostId = props.host.id;
    const openChat = useMemo(() => openAgent ? (agentId: string) => openAgent({ agentId, serverId: hostId }) : undefined, [openAgent, hostId]);
    const agents = useMemo(() => openChat && client.paseo?.agents ? agentBridge(client, props.workspaceId, openChat) : undefined, [openChat, props.workspaceId]);
    const onInviteGroup = useMemo(() => async (groupId: string) => {
      const res = await createInvite({ groupId, expiresInHours: 168, maxUses: 10 });
      return res.ok ? { ok: true, inviteUrl: res.inviteUrl } : { ok: false, message: res.message };
    }, [createInvite]);
    store.handoffAvailable = !!agents;
    return <RouterPanel store={store} colors={props.theme.colors} compact={props.layout.compact} openUrl={openUrl} openChat={openChat} agents={agents} onOpenSetup={openOnboardingEvent} onInviteGroup={onInviteGroup} />;
  }

  const cleanups: (() => void)[] = [];
  cleanups.push(client.addWorkspacePanel({ id: "messages", title: "Router", icon: "MessagesSquare", context: "workspace", locations: ["explorer", "workspace"], Component: Panel }));
  cleanups.push(client.addCommandCenterItem({
    id: "open-messages", title: "Open Router messages", icon: "MessagesSquare", context: "workspace",
    keywords: ["router", "messages", "direct", "dm", "groups", "notes", "chat", "notebook"],
    onSelect: context => context.openPanel("messages", { location: "explorer" }),
  }));
  cleanups.push(client.addSettingsScreen({ id: "messages", title: "Router messages", icon: "MessagesSquare", Component: Settings }));
  cleanups.push(headerButtons(client, store));
  return () => { for (const cleanup of cleanups) { try { cleanup(); } catch { /* keep unloading */ } } store.dispose(); };
}

type AgentEntry = { agent: { id: string; title: string | null; provider: string; model: string | null; workspaceId?: string; currentModeId?: string | null; thinkingOptionId?: string | null; archivedAt?: string | null; status: string; labels?: Record<string, string> } };

/**
 * "Give to my agent" for one workspace. A new chat copies the agent, model, mode and thinking of the
 * newest chat in this workspace (else the newest anywhere on this host), so it starts the way the person
 * last worked here. An existing chat gets the note as its next message. Either way the chat opens.
 */
function agentBridge(client: PluginClientContext, workspaceId: string, open: (agentId: string) => void): AgentBridge {
  const newest = async (): Promise<AgentEntry[]> => {
    const result = await client.paseo.agents.list({ sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 60 } });
    return (result.entries as unknown as AgentEntry[]).filter(entry => !entry.agent.archivedAt);
  };
  return {
    async recent(): Promise<ChatChoice[]> {
      const entries = await newest();
      return entries.filter(entry => entry.agent.workspaceId === workspaceId)
        .map(entry => ({ id: entry.agent.id, title: entry.agent.title ?? "", running: entry.agent.status === "running" }));
    },
    async start({ prompt, title, target, labels }) {
      try {
        if (target !== "new") {
          await client.paseo.agents.ref(target).send(prompt);
          open(target);
          return { ok: true, agentId: target };
        }
        const entries = await newest();
        const model = entries.find(entry => entry.agent.workspaceId === workspaceId && entry.agent.model) ?? entries.find(entry => entry.agent.model);
        if (!model) return { ok: false, message: "No chat to copy settings from yet. Start one chat in this workspace first." };
        const a = model.agent;
        const handle = await client.paseo.workspaces.ref(workspaceId).agents.create({
          config: { provider: `${a.provider}/${a.model}`, ...(a.currentModeId ? { modeId: a.currentModeId } : {}), ...(a.thinkingOptionId ? { thinkingOptionId: a.thinkingOptionId } : {}) },
          title, prompt,
          ...(labels && Object.keys(labels).length ? { labels } : {}),
        });
        open(handle.id);
        return { ok: true, agentId: handle.id };
      } catch (error) {
        return { ok: false, message: `Couldn't start the chat: ${error instanceof Error ? error.message.slice(0, 160) : "the app refused"}.` };
      }
    },
  };
}

/**
 * A Router button in each workspace's header, most recently active first (up to 200, plus any that
 * appear while Paseo is open). It opens the Router tab in that workspace's right-hand column. Its label
 * counts unread notes for you (direct notes, mentions, replies to your notes); with none of those, a dot
 * says there are new posts in your groups (and public ones, if the person turned that on).
 */
function headerButtons(client: PluginClientContext, store: Store) {
  if (typeof client.addHeaderButton !== "function" || !client.paseo?.workspaces) return () => {};
  const buttons = new Map<string, PluginButtonRegistration>();
  let count = 0, dot = false, tip: string | undefined = undefined, stopped = false;
  const title = () => {
    const base = count ? `Router: ${count} new for you` : dot ? "Router: new posts in your groups" : "Router messages";
    return tip ? `${base} — ${tip}` : base;
  };
  const label = () => count ? String(count) : dot ? "•" : undefined;
  const register = (workspaceId: string, attempt = 0) => {
    if (stopped || buttons.has(workspaceId)) return;
    try {
      buttons.set(workspaceId, client.addHeaderButton({ id: "router", workspaceId, button: {
        title: title(), icon: "MessagesSquare", ...(label() ? { label: label() } : {}),
        behavior: { kind: "action", onPress() { client.openPanel("messages", { workspaceId, location: "explorer" }); } },
      } }));
    } catch {
      // A workspace the app hasn't loaded yet: try again shortly.
      if (attempt < 5) setTimeout(() => register(workspaceId, attempt + 1), 2000 * (attempt + 1));
    }
  };
  const unwatch = store.watch(() => {
    const next = store.forMe(), nextDot = store.hasNew(), nextTip = store.activityTooltip();
    if (next === count && nextDot === dot && nextTip === tip) return;
    count = next; dot = nextDot; tip = nextTip;
    for (const button of buttons.values()) button.update({ title: title(), label: label() });
  });
  const unsubscribe = client.paseo.workspaces.subscribe(update => {
    const payload = (update as { payload?: { kind?: string; id?: string; workspace?: { id?: string; archivedAt?: string | null } } }).payload;
    if (payload?.kind === "upsert" && payload.workspace?.id && !payload.workspace.archivedAt) register(payload.workspace.id);
    if (payload?.kind === "remove" && payload.id) { buttons.get(payload.id)?.remove(); buttons.delete(payload.id); }
  });
  // The app may still be connecting when this runs: retry soon, then less often. A list that doesn't
  // answer within 8 s counts as failed.
  const waits = [1000, 2000, 4000, 8000, 15_000, 30_000, 60_000, 60_000, 60_000];
  let attempt = 0;
  const status = { listed: 0, registered: 0, attempts: 0, lastError: "" };
  // For checking from the page's console: globalThis.__routerMessagesHeader. Counts only.
  (globalThis as { __routerMessagesHeader?: typeof status }).__routerMessagesHeader = status;
  const load = () => {
    if (stopped) return;
    status.attempts++;
    const listed = client.paseo.workspaces.list({ sort: [{ key: "activity_at", direction: "desc" }], page: { limit: 200 } });
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer in 8 s")), 8000));
    Promise.race([listed, timeout])
      .then(result => {
        status.listed = result.entries.length;
        for (const workspace of result.entries) if (!(workspace as { archivedAt?: string | null }).archivedAt) register(workspace.id);
        status.registered = buttons.size;
      })
      .catch(error => { status.lastError = error instanceof Error ? error.message.slice(0, 200) : "failed"; if (attempt < waits.length) setTimeout(load, waits[attempt++]); });
  };
  load();
  return () => { stopped = true; unwatch(); unsubscribe(); for (const button of buttons.values()) button.remove(); buttons.clear(); };
}

type SwitchRow = ComponentType<{ label: string; hint?: string; value: boolean; onValueChange(value: boolean): void; disabled?: boolean; error?: string | null; testID?: string }>;
type Section = ComponentType<{ title: string; children: ReactNode }>;

function Settings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(messagesSettings);
  const getStatus = useRpc(onboardingStatus);
  const saveRules = useRpc(savePostingRulesRpc);
  const savePrivacy = useRpc(savePrivacySettingsRpc);
  const exportBackup = useRpc(exportRecoveryBackup);
  const settingsApi = useMemo<RouterSettingsApi>(() => ({
    loadStatus: () => getStatus({}),
    savePostingRules: (input) => saveRules(input),
    savePrivacy: (input) => savePrivacy(input),
    exportRecovery: (password) => exportBackup({ password }),
    onOpenSetup: openOnboardingEvent,
  }), [getStatus, saveRules, savePrivacy, exportBackup]);
  const HostSwitch = (hostUi as { SettingsSwitch?: SwitchRow }).SettingsSwitch;
  const HostSection = (hostUi as { SettingsSection?: Section }).SettingsSection;
  const ready = settings.status === "ready";
  const sendNow = ready ? settings.values.sendNow : true;
  const save = (value: boolean) => { if (settings.status === "ready") void settings.save({ ...settings.values, sendNow: value }, settings.revision); };
  const publicInBadge = ready ? settings.values.publicInBadge : false;
  const savePublic = (value: boolean) => { if (settings.status === "ready") void settings.save({ ...settings.values, publicInBadge: value }, settings.revision); };
  const publicHint = "On: new public notes also put a dot on the Router button and count on the back arrow. Off: only your groups and notes to you do; Everyone still shows its own count in the list.";
  const hint = "On: a message publishes a few seconds after you press Enter, and Undo takes it back until then. Off: it waits the Router's usual time (about an hour) and you can delete it until it publishes.";
  const error = settings.status === "error" || settings.status === "invalid" ? settings.error : settings.saveError;
  if (HostSwitch && HostSection) return <>
    <RouterSettingsPanel api={settingsApi} colors={theme.colors} />
    <HostSection title="Sending">
      <HostSwitch testID="router-send-now" label="Send right away" hint={hint} value={sendNow} onValueChange={save} disabled={!ready || settings.saving} error={error} />
    </HostSection>
    <HostSection title="New posts">
      <HostSwitch testID="router-public-badge" label="Count public notes" hint={publicHint} value={publicInBadge} onValueChange={savePublic} disabled={!ready || settings.saving} />
    </HostSection>
  </>;
  return <View style={{ gap: 8 }}>
    <RouterSettingsPanel api={settingsApi} colors={theme.colors} />
    <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text style={{ flex: 1, fontSize: 14, color: theme.colors.foreground }}>Send right away</Text>
        <Switch value={sendNow} onValueChange={save} disabled={!ready || settings.saving} />
      </View>
      <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{hint}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 8 }}>
        <Text style={{ flex: 1, fontSize: 14, color: theme.colors.foreground }}>Count public notes</Text>
        <Switch value={publicInBadge} onValueChange={savePublic} disabled={!ready || settings.saving} />
      </View>
      <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{publicHint}</Text>
      {error ? <Text style={{ fontSize: 12, color: theme.colors.statusDanger }}>{error}</Text> : null}
    </View>
  </View>;
}
