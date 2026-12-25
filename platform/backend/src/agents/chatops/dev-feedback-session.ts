import { getAppVersion } from "@/app-version";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import ChatOpsChannelBindingModel from "@/models/chatops-channel-binding";
import ChatOpsConfigModel from "@/models/chatops-config";
import DevFeedbackConfigModel from "@/models/dev-feedback-config";
import { devFeedbackService } from "@/services/dev-feedback";
import type { IncomingChatMessage } from "@/types/chatops";
import type { CreateDevFeedbackCommentBody } from "@/types/dev-feedback";
import { trackBackgroundWork } from "@/utils/background-work";
import { withDrainScope } from "@/utils/drain-scope";
import { markChannelThreadActive } from "./channel-activation";
import { chatOpsManager } from "./chatops-manager";
import type SlackProvider from "./slack-provider";

/**
 * Hands a UI feedback comment to the chatops agent that answers in the
 * feedback channel, as if the commenter had asked it to fix the comment in
 * the comment's Slack thread. The agent runs as the commenter, with their
 * access and LLM credentials, and posts its replies (for a coding
 * orchestrator, the link to the session it starts) in that thread.
 */

type DevFeedbackAgent = {
  provider: SlackProvider;
  channelId: string;
  agentName: string;
};

/**
 * The agent that answers in the feedback channel: the agent of the bot that
 * posts the feedback when that bot is an agent's own, otherwise the agent the
 * channel is bound to. Null when there is none, so a comment never makes the
 * bot post an agent picker into its thread.
 */
async function resolveDevFeedbackAgent(): Promise<DevFeedbackAgent | null> {
  const setup = await DevFeedbackConfigModel.get();
  if (!setup) return null;
  const agentBot = (await ChatOpsConfigModel.getSlackAgentBots()).find(
    (bot) => bot.appId === setup.botId,
  );
  const provider = chatOpsManager.getSlackProvider(agentBot?.agentId);
  if (!provider) return null;
  const binding = await ChatOpsChannelBindingModel.findByChannel({
    provider: "slack",
    channelId: setup.channelId,
    workspaceId: provider.getWorkspaceId(),
  });
  const agentId = agentBot?.agentId ?? binding?.agentId;
  // Chatops answers only in a bound channel, whichever bot posts.
  if (!binding || !agentId) return null;
  const agent = await AgentModel.findById(agentId);
  if (!agent) return null;
  return { provider, channelId: setup.channelId, agentName: agent.name };
}

/** The agent's name for the overlay; null rather than failing the setup. */
export async function getDevFeedbackAgentName(): Promise<string | null> {
  try {
    return (await resolveDevFeedbackAgent())?.agentName ?? null;
  } catch (error) {
    logger.warn({ err: error }, "[DevFeedback] Failed to resolve the agent");
    return null;
  }
}

/**
 * Starts the agent in the background: the comment is already posted, and an
 * agent turn can take minutes.
 */
export function startDevFeedbackSession(params: {
  commentId: string;
  permalink: string | null;
  body: CreateDevFeedbackCommentBody;
  user: { email: string; name: string };
}): void {
  const work = withDrainScope(() => handOver(params)).catch((error) =>
    logger.warn(
      { err: error, commentId: params.commentId },
      "[DevFeedback] Failed to start an agent session",
    ),
  );
  trackBackgroundWork(work);
}

// ===

async function handOver(
  params: Parameters<typeof startDevFeedbackSession>[0],
): Promise<void> {
  const { commentId, user } = params;
  const target = await resolveDevFeedbackAgent();
  if (!target) return;
  const { provider, channelId } = target;

  // Chatops speaks to the person by their Slack id (access errors are
  // ephemeral messages to them), so the commenter must be in the workspace.
  const slackUserId = await devFeedbackService.findSlackUserIdByEmail(
    user.email,
  );
  if (!slackUserId) {
    await devFeedbackService.postThreadNotice({
      commentId,
      text: `${target.agentName} did not start: no Slack account in this workspace uses ${user.email}.`,
    });
    return;
  }

  // Replies in the thread keep going to the agent without an @mention, as
  // in a thread where someone @mentioned it.
  await markChannelThreadActive({
    provider: "slack",
    channelId,
    threadId: commentId,
    scope: provider.stateScope,
  });

  const text = buildRequest(params);
  const message: IncomingChatMessage = {
    // The comment's own ts: chatops never processes the bot's own message,
    // so the key is free, and a retry of this hand-over runs at most once.
    messageId: commentId,
    channelId,
    workspaceId: provider.getWorkspaceId(),
    threadId: commentId,
    senderId: slackUserId,
    senderEmail: user.email,
    senderName: user.name,
    text,
    rawText: text,
    timestamp: new Date(),
    isThreadReply: false,
    metadata: {
      conversationType: "channel",
      channelType: "channel",
      botMentioned: true,
    },
    ...(params.body.screenshot && {
      attachments: [
        {
          contentType: params.body.screenshot.mimeType,
          contentBase64: params.body.screenshot.base64,
          name:
            params.body.screenshot.mimeType === "image/png"
              ? "screenshot.png"
              : "screenshot.jpg",
        },
      ],
    }),
  };
  const result = await chatOpsManager.processMessage({ provider, message });
  if (!result.success) {
    logger.warn(
      { commentId, error: result.error },
      "[DevFeedback] The agent did not take the comment",
    );
  }
}

/**
 * The request the agent receives, as if the commenter had typed it in the
 * thread: an explicit ask to fix it, and everything needed to find the spot.
 */
function buildRequest(
  params: Parameters<typeof startDevFeedbackSession>[0],
): string {
  const { body, permalink } = params;
  const appName = archestraMcpBranding.appName;
  return [
    `Start a coding session to fix this UI feedback. I left it on this ${appName} deployment's own web UI with the in-app feedback overlay; the message this thread starts with is the comment, and the attached screenshot shows the page with the element outlined.`,
    "",
    `Feedback: ${body.text}`,
    `Page: ${body.url} (route ${body.route})`,
    `Element: ${body.label}`,
    `Selector: \`${body.selector}\``,
    `Viewport: ${body.viewport}`,
    `${appName} version: ${getAppVersion()}`,
    ...(permalink ? [`Slack thread: ${permalink}`] : []),
  ].join("\n");
}
