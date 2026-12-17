import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deleteMessage, findPeople, listQuestShares, markBadgesSeen, markConversationRead, messageShown, messagesSettings, publishMessage, revokeQuestShare, sendMessage, sendQuestNote, shareQuest, syncMessages, undoMessage,
} from "./shared/contracts";
import { LocalChats } from "./server/chats";
import { RouterMessages } from "./server/service";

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
  });
  server.handle(syncMessages, input => messages.sync(input));
  server.handle(sendMessage, input => messages.send(input));
  server.handle(messageShown, input => messages.shown(input));
  server.handle(undoMessage, input => messages.undo(input));
  server.handle(publishMessage, input => messages.publish(input));
  server.handle(deleteMessage, input => messages.remove(input));
  server.handle(markConversationRead, input => messages.markRead(input));
  server.handle(findPeople, input => messages.people(input));
  server.handle(sendQuestNote, input => messages.questNote(input));
  server.handle(listQuestShares, input => messages.listQuestShares(input));
  server.handle(shareQuest, input => messages.shareQuest(input));
  server.handle(revokeQuestShare, input => messages.revokeQuestShare(input));
  server.handle(markBadgesSeen, input => messages.markBadgesSeen(input));
  return () => messages.close();
}
