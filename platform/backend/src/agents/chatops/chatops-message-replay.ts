import logger from "@/logging";
import ChatOpsConfigModel from "@/models/chatops-config";
import { getHiddenMessagingChannels } from "@/services/integration-overrides";
import {
  type ChatOpsMessageReplayPayload,
  chatOpsManager,
} from "./chatops-manager";
import SlackProvider from "./slack-provider";

/**
 * Answers a Slack message whose turn a platform shutdown cut short, so the
 * sender does not have to send it again. The pod that was shutting down queued
 * it; this runs on another replica.
 *
 * A replica that already holds the bot's Slack connection answers through it.
 * A worker without one connects reply-only: it neither opens a second Socket
 * Mode connection nor receives events.
 */
export async function handleChatOpsMessageReplay(
  payload: Record<string, unknown>,
): Promise<void> {
  const { pinnedAgentId, message, replay } = parsePayload(payload);
  if ((await getHiddenMessagingChannels()).has("slack")) return;

  const live = chatOpsManager.getSlackProvider(pinnedAgentId);
  let provider: SlackProvider;
  let ownsProvider = false;
  if (live?.isConfigured() && live.getWorkspaceId()) {
    provider = live;
  } else {
    const slackConfig = pinnedAgentId
      ? (await ChatOpsConfigModel.getSlackAgentBots()).find(
          (bot) => bot.agentId === pinnedAgentId,
        )
      : await ChatOpsConfigModel.getSlackConfig();
    const created = slackConfig
      ? new SlackProvider(slackConfig, { pinnedAgentId })
      : null;
    // The bot was removed or disabled since the message arrived.
    if (!created?.isConfigured()) {
      logger.info(
        { messageId: message.messageId, pinnedAgentId },
        "[ChatOps] Dropped a replay: its Slack bot is no longer configured",
      );
      return;
    }
    await created.initialize({ intake: false });
    provider = created;
    ownsProvider = true;
  }

  try {
    await chatOpsManager.processMessage({
      message,
      provider,
      sendReply: true,
      replay,
    });
  } finally {
    if (ownsProvider) await provider.cleanup();
  }
}

// === Internal helpers ===

function parsePayload(
  payload: Record<string, unknown>,
): ChatOpsMessageReplayPayload {
  const { pinnedAgentId, message, replay } =
    payload as Partial<ChatOpsMessageReplayPayload>;
  if (
    !message ||
    typeof message.messageId !== "string" ||
    typeof message.channelId !== "string" ||
    !replay ||
    typeof replay.attempt !== "number" ||
    !Array.isArray(replay.toolNames)
  ) {
    throw new Error("Invalid chatops_message_replay payload");
  }
  return {
    pinnedAgentId:
      typeof pinnedAgentId === "string" ? pinnedAgentId : undefined,
    // JSON turned the timestamp into a string.
    message: { ...message, timestamp: new Date(message.timestamp) },
    replay,
  };
}
