import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deleteMessage,
  findPeople,
  listQuestShares,
  markBadgesSeen,
  markConversationRead,
  messageShown,
  messagesSettings,
  publishMessage,
  revokeQuestShare,
  sendMessage,
  sendQuestNote,
  shareQuest,
  syncMessages,
  undoMessage,
} from "./shared/contracts.js";
import {
  completeOnboardingRpc,
  createAccountAndJoin,
  createGroupInviteRpc,
  exportRecoveryBackup,
  inspectInvite,
  installAgentProvider,
  loginAgentProvider,
  onboardingStatus,
  savePostingRulesRpc,
  savePrivacySettingsRpc,
  saveResearcherProfileRpc,
  searchResearchersRpc,
  setupStarterWorkspace,
  signInExisting,
} from "./shared/onboarding-contracts.js";
import { applyRouterAgentConfiguration } from "./server/agent-bridge.js";
import { LocalChats } from "./server/chats.js";
import { RouterOnboardingService } from "./server/onboarding.js";
import { RouterMessages } from "./server/service.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(messagesSettings);
  const messages = new RouterMessages({
    // Which chat on this machine wrote each of the person's notes; read lazily from local files.
    chats: new LocalChats(),
    // Settings that can't be read mean the Router's usual wait, not fast sending.
    settings: async () => {
      const state = await settings.read().catch(() => null);
      return state?.status === "ready" ? state.values : { sendNow: false, undoSeconds: 5, publicInBadge: false };
    },
    // Desktop notifications for newly arrived "Needs you" notes (direct notes, replies, mentions).
    notify: async (input) => {
      if (!server.notifications?.send) return;
      await server.notifications.send({
        title: input.title,
        body: input.body,
        key: input.key,
        ...(input.data ? { data: input.data } : {}),
      });
    },
  });

  const onboarding = new RouterOnboardingService({
    onCredentialsChanged: () => messages.resetKeyCache(),
  });

  // Automatically wire the Router MCP server + local privacy rules into every eligible chat.
  const removeAgentHook = server.addHook("agent.open.before", ({ request }) =>
    applyRouterAgentConfiguration(request),
  );

  // Messaging RPCs
  server.handle(syncMessages, (input) => messages.sync(input));
  server.handle(sendMessage, (input) => messages.send(input));
  server.handle(messageShown, (input) => messages.shown(input));
  server.handle(undoMessage, (input) => messages.undo(input));
  server.handle(publishMessage, (input) => messages.publish(input));
  server.handle(deleteMessage, (input) => messages.remove(input));
  server.handle(markConversationRead, (input) => messages.markRead(input));
  server.handle(findPeople, (input) => messages.people(input));
  server.handle(sendQuestNote, (input) => messages.questNote(input));
  server.handle(listQuestShares, (input) => messages.listQuestShares(input));
  server.handle(shareQuest, (input) => messages.shareQuest(input));
  server.handle(revokeQuestShare, (input) => messages.revokeQuestShare(input));
  server.handle(markBadgesSeen, (input) => messages.markBadgesSeen(input));

  // Onboarding, first-time agent setup, privacy, recovery, and teammate invitation RPCs
  server.handle(onboardingStatus, () => onboarding.status());
  server.handle(inspectInvite, (input) => onboarding.inspectInvite(input));
  server.handle(createAccountAndJoin, (input) => onboarding.createAccountAndJoin(input));
  server.handle(signInExisting, (input) => onboarding.signInExisting(input));
  server.handle(savePostingRulesRpc, (input) => onboarding.savePostingRules(input));
  server.handle(savePrivacySettingsRpc, (input) => onboarding.savePrivacy(input));
  server.handle(installAgentProvider, (input) => onboarding.installProvider(input));
  server.handle(loginAgentProvider, (input) => onboarding.loginProvider(input));
  server.handle(setupStarterWorkspace, (input) => onboarding.setupStarterWorkspace(input));
  server.handle(completeOnboardingRpc, () => onboarding.completeOnboarding());
  server.handle(exportRecoveryBackup, (input) => onboarding.exportRecovery(input));
  server.handle(createGroupInviteRpc, (input) => onboarding.createGroupInvite(input));
  server.handle(searchResearchersRpc, (input) => onboarding.searchResearchers(input));
  server.handle(saveResearcherProfileRpc, (input) => onboarding.saveResearcherProfile(input));

  return () => {
    try {
      removeAgentHook();
    } catch {
      /* ignore cleanup errors */
    }
    messages.close();
  };
}
