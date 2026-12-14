import { randomUUID } from "node:crypto";
import { ClientSecretCredential } from "@azure/identity";
import {
  Activity,
  ActivityTypes,
  type ConversationReference,
} from "@microsoft/agents-activity";
import {
  type AuthConfiguration,
  authorizeJWT,
  CloudAdapter,
  type Request,
  TurnContext,
  type WebResponse,
} from "@microsoft/agents-hosting";
import { AzureIdentityAuthenticationProvider } from "@microsoft/kiota-authentication-azure";
import {
  createGraphServiceClient,
  GraphRequestAdapter,
  type GraphServiceClient,
} from "@microsoft/msgraph-sdk";
import type {
  ChatMessage,
  ChatMessageAttachment,
} from "@microsoft/msgraph-sdk/models";
// Register the chats, teams, and users fluent API extensions
import "@microsoft/msgraph-sdk-chats";
import "@microsoft/msgraph-sdk-teams";
import "@microsoft/msgraph-sdk-users";
import { msTeamsDirectory } from "@/agents/chatops/ms-teams-directory";
import {
  type MsTeamsOAuthClient,
  type MsTeamsSignInOutcome,
  msTeamsUserSignIn,
} from "@/agents/chatops/ms-teams-user-sign-in";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import {
  type AllowedCacheKey,
  CacheKey,
  cacheManager,
  LRUCacheManager,
} from "@/cache-manager";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import logger from "@/logging";
import { ChatOpsChannelBindingModel } from "@/models";
import { mimeFromExtension } from "@/skills-sandbox/mime-sniff";
import type {
  AddApprovalRequestFormOptions,
  ChatOpsApprovalDecision,
  ChatOpsEventHandler,
  ChatOpsProvider,
  ChatOpsProviderType,
  ChatOpsReplyStream,
  ChatReplyOptions,
  ChatThreadMessage,
  ChatThreadMessageFile,
  DiscoveredChannel,
  IncomingChatMessage,
  MsTeamsDbConfig,
  SkippedAttachment,
  ThreadFileOutcome,
  ThreadHistoryParams,
  UpdateApprovalRequestOptions,
} from "@/types";
import type { A2AAttachment } from "@/types/a2a-attachment";
import type { GeneratedImage } from "@/types/generated-image";
import { detectImageType } from "@/utils/detect-image-type";
import { stripHtmlTags } from "@/utils/strip-html";
import { isUuid } from "@/utils/uuid";
import { isMuteReaction, stopChannelThreadReply } from "./channel-activation";
import {
  CHATOPS_ATTACHMENT_LIMITS,
  CHATOPS_TEAM_CACHE,
  CHATOPS_THREAD_HISTORY,
} from "./constants";
import { generatedImageUrl } from "./generated-image-links";
import { isMsTeamsConfigured } from "./ms-teams-config";
import {
  type AdaptiveCard,
  answerMsTeamsQuestionSubmit,
  createMsTeamsQuestionElicitation,
  parseMsTeamsQuestionSubmit,
} from "./ms-teams-question";
import { createMsTeamsReplyStream } from "./ms-teams-reply-stream";
import { resolveMSTeamsUserEmail } from "./ms-teams-user";
import {
  errorMessage,
  formatApprovalAlsoAccepts,
  formatApprovalReviewText,
  stripDuplicateAgentFooter,
} from "./utils";

/**
 * MS Teams provider using Microsoft 365 Agents SDK.
 *
 * Security:
 * - JWT validation runs before the adapter processes any activity
 * - Supports single-tenant and multi-tenant Azure Bot configurations
 */
class MSTeamsProvider implements ChatOpsProvider {
  readonly providerId: ChatOpsProviderType = "ms-teams";
  readonly displayName = "Microsoft Teams";

  private adapter: CloudAdapter | null = null;
  private authorize: ReturnType<typeof authorizeJWT> | null = null;
  private graphClient: GraphServiceClient | null = null;
  private graphCredential: ClientSecretCredential | null = null;
  private eventHandler: ChatOpsEventHandler | null = null;
  private config: MsTeamsDbConfig;

  constructor(msTeamsConfig: MsTeamsDbConfig) {
    this.config = msTeamsConfig;
  }

  setEventHandler(handler: ChatOpsEventHandler): void {
    this.eventHandler = handler;
  }

  isConfigured(): boolean {
    return isMsTeamsConfigured(this.config);
  }

  /**
   * Channel threads read their history from Graph. 1:1 and group chats have
   * no reply threads, so each chat is one server-side session instead.
   */
  /** Teams drops a bot's typing indicator after a few seconds. */
  readonly typingRefreshIntervalMs = 3000;

  usesServerSideSessionsFor(message: IncomingChatMessage): boolean {
    const type = message.metadata?.conversationType;
    return type === "personal" || type === "groupChat";
  }

  /**
   * A sender's newer message replaces their running turn wherever the new run
   * still sees the earlier one: chats keep it in their server-side session,
   * channel threads return it from Graph.
   */
  supersedesFollowUpsFor(message: IncomingChatMessage): boolean {
    return (
      this.usesServerSideSessionsFor(message) ||
      (message.metadata?.conversationType === "channel" &&
        this.graphClient !== null)
    );
  }

  async initialize(): Promise<void> {
    if (!this.isConfigured()) {
      logger.info("[MSTeamsProvider] Not configured, skipping initialization");
      return;
    }

    const { appId, appSecret, tenantId } = this.config;
    const graph = {
      tenantId: this.config.graphTenantId,
      clientId: this.config.graphClientId,
      clientSecret: this.config.graphClientSecret,
    };

    const connection: AuthConfiguration = {
      clientId: appId,
      clientSecret: appSecret,
      // Legacy multi-tenant bots acquire connector tokens from this tenant.
      tenantId: tenantId || "botframework.com",
      validateIssuer: true,
    };
    const auth: AuthConfiguration = {
      ...connection,
      connections: new Map([["teams", connection]]),
      connectionsMap: [{ serviceUrl: "*", connection: "teams" }],
    };
    this.authorize = authorizeJWT(auth);
    this.adapter = new CloudAdapter(auth, undefined, undefined, {
      validateServiceUrl: true,
    });
    this.adapter.onTurnError = async (_context, error) => {
      logger.error(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Agents SDK turn error",
      );
    };

    logger.info(
      { tenantMode: tenantId ? "single-tenant" : "multi-tenant" },
      "[MSTeamsProvider] Agents SDK adapter initialized",
    );

    // Initialize Graph client if configured
    if (graph?.tenantId && graph?.clientId && graph?.clientSecret) {
      const credential = new ClientSecretCredential(
        graph.tenantId,
        graph.clientId,
        graph.clientSecret,
      );
      const authProvider = new AzureIdentityAuthenticationProvider(credential, [
        GRAPH_DEFAULT_SCOPE,
      ]);
      const requestAdapter = new GraphRequestAdapter(authProvider);
      this.graphClient = createGraphServiceClient(requestAdapter);
      this.graphCredential = credential;
      logger.info("[MSTeamsProvider] Graph client initialized");
    } else {
      logger.info(
        "[MSTeamsProvider] Graph API not configured, thread history unavailable",
      );
    }
  }

  async cleanup(): Promise<void> {
    this.adapter = null;
    this.authorize = null;
    this.graphClient = null;
    this.graphCredential = null;
    this.eventHandler = null;
    logger.info("[MSTeamsProvider] Cleaned up");
  }

  async validateWebhookRequest(
    _payload: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<boolean> {
    const authHeader = headers.authorization || headers.Authorization;
    if (!authHeader) {
      logger.warn("[MSTeamsProvider] Missing Authorization header");
      return false;
    }
    return true;
  }

  handleValidationChallenge(_payload: unknown): unknown | null {
    return null;
  }

  async parseWebhookNotification(
    payload: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<IncomingChatMessage | null> {
    if (!this.adapter) {
      logger.error("[MSTeamsProvider] Adapter not initialized");
      return null;
    }

    const activity = payload as {
      type?: string;
      id?: string;
      text?: string;
      channelId?: string;
      conversation?: {
        id?: string;
        tenantId?: string;
        conversationType?: string;
      };
      from?: { id?: string; name?: string; aadObjectId?: string };
      recipient?: { id?: string; name?: string };
      timestamp?: string;
      replyToId?: string;
      serviceUrl?: string;
      channelData?: {
        team?: { id?: string; aadGroupId?: string };
        channel?: { id?: string };
        tenant?: { id?: string };
      };
      entities?: Array<{
        type?: string;
        mentioned?: { id?: string; name?: string };
      }>;
      attachments?: Array<{
        contentType?: string;
        contentUrl?: string;
        content?: string;
        name?: string;
      }>;
    };

    logger.debug(
      {
        conversationType: activity.conversation?.conversationType,
        teamId: activity.channelData?.team?.id,
        aadGroupId: activity.channelData?.team?.aadGroupId,
        isReply: Boolean(activity.replyToId),
      },
      "[MSTeamsProvider] Parsing activity",
    );

    if (activity.type !== ActivityTypes.Message) {
      return null;
    }

    // A file-only message (empty text but with a real file attachment) is still
    // meaningful, so accept it; only drop messages that carry neither text nor
    // a downloadable file. Adaptive Cards / hero cards are not files (and are
    // filtered out before download), so a card-only message stays dropped.
    // Addressing/mention gating is enforced by the webhook route, not here, so
    // this does not widen who the bot responds to.
    const hasFileAttachment = Boolean(
      activity.attachments?.some(
        (a) =>
          a.contentUrl &&
          a.contentType &&
          !a.contentType.startsWith("application/vnd.microsoft.card."),
      ),
    );

    // Extract channel ID, stripping thread suffix if present
    let channelId =
      activity.channelData?.channel?.id || activity.conversation?.id;
    if (channelId?.includes(";messageid=")) {
      channelId = channelId.split(";messageid=")[0];
    }

    if (!channelId) {
      logger.warn(
        "[MSTeamsProvider] Cannot determine channel ID from activity",
      );
      return null;
    }

    const mentionlessText = cleanBotMention(
      activity.text ?? "",
      activity.recipient?.name,
    );
    // Older installed manifests can submit the menu description as prompt text.
    const cleanedText =
      LEGACY_MENU_COMMANDS.get(mentionlessText.toLowerCase()) ??
      mentionlessText;
    // Channel and group-chat files can be absent from the activity; they
    // are then read from Graph once the bot decides to answer (see
    // downloadMessageFiles), so a message that looks empty here may still
    // carry one.
    const mayCarryGraphFiles =
      this.graphClient !== null &&
      isGraphFileConversation(activity.conversation?.conversationType);
    if (!cleanedText && !hasFileAttachment && !mayCarryGraphFiles) {
      return null;
    }

    // Note: in team channels the bot stays quiet until @mentioned, then keeps
    // replying to the thread. That gating is enforced by the webhook route via
    // wasBotMentioned() + channel-activation, not here, so parsing stays pure.

    // Only team channels have reply threads. A 1:1 or group chat is one flat
    // stream: a quoted reply there still carries a replyToId, which must not
    // split the chat into separate sessions.
    const threadId = isTeamsChannel(activity)
      ? extractThreadId(activity)
      : undefined;
    const conversationId = activity.conversation?.id;
    const isThreadReply =
      isTeamsChannel(activity) &&
      (Boolean(activity.replyToId) ||
        Boolean(conversationId?.includes(";messageid=")));

    // Extract team ID - prefer aadGroupId (proper UUID) over team.id (may be conversation ID)
    const teamData = activity.channelData?.team;
    const workspaceId = teamData?.aadGroupId || teamData?.id || null;

    // Download file attachments (skip Adaptive Cards and other non-file
    // attachments). Files that could not be delivered are passed on as
    // skipped, so the agent explains the miss instead of saying it sees
    // nothing.
    const activityFiles = filterTeamsFileAttachments(activity.attachments);
    const fileOutcomes = await this.downloadTeamsFiles(
      activityFiles,
      activity.serviceUrl,
    );
    const attachments = fileOutcomes.flatMap((o) =>
      o.status === "delivered" ? [o.attachment] : [],
    );
    const skippedAttachments = fileOutcomes.flatMap((o) =>
      o.status === "skipped" ? [o.skipped] : [],
    );

    // A file-only message (empty text) is answered when a file was delivered
    // or skipped: a skipped screenshot still deserves "I couldn't open it".
    if (
      !cleanedText &&
      attachments.length === 0 &&
      skippedAttachments.length === 0 &&
      !mayCarryGraphFiles
    ) {
      return null;
    }

    return {
      messageId: activity.id || `teams-${Date.now()}`,
      channelId,
      workspaceId,
      threadId,
      senderId: activity.from?.aadObjectId || activity.from?.id || "unknown",
      senderName: activity.from?.name || "Unknown User",
      text: cleanedText,
      rawText: activity.text ?? "",
      timestamp: activity.timestamp ? new Date(activity.timestamp) : new Date(),
      isThreadReply,
      metadata: {
        tenantId:
          activity.channelData?.tenant?.id || activity.conversation?.tenantId,
        serviceUrl: activity.serviceUrl,
        conversationReference:
          Activity.fromObject(activity).getConversationReference(),
        authHeader: headers.authorization || headers.Authorization,
        // Lets the manager frame group conversations for the agent ("personal",
        // "groupChat", or "channel") and tell it whether it was addressed.
        conversationType: activity.conversation?.conversationType,
        botMentioned: this.wasBotMentioned(activity),
        botName: activity.recipient?.name,
        // Graph may return the same files already processed from this activity.
        teamsActivityFileUrls:
          activity.conversation?.conversationType === "channel"
            ? activityFiles.map((file) => file.contentUrl)
            : [],
        // Names of OTHER people @mentioned in the message — a message
        // @mentioning someone else is most likely addressed to them.
        mentionedOthers: extractMentionedOthers(activity),
      },
      ...(attachments.length > 0 && { attachments }),
      ...(skippedAttachments.length > 0 && { skippedAttachments }),
    };
  }

  /**
   * Whether this activity @mentions the bot.
   *
   * Normalizes IDs before comparing (strips the "28:" prefix, case-insensitive)
   * since Teams may format recipient.id and the mention's id differently. The
   * webhook route uses this to gate team-channel replies (see channel-activation).
   */
  wasBotMentioned(activity: {
    recipient?: { id?: string } | null;
    entities?: Array<{
      type?: string;
      mentioned?: { id?: string } | null;
    } | null> | null;
  }): boolean {
    const botId = activity.recipient?.id;
    if (!botId) {
      return false;
    }
    return Boolean(
      activity.entities?.some(
        (e) =>
          e?.type === "mention" &&
          e.mentioned?.id != null &&
          normalizeTeamsId(e.mentioned.id) === normalizeTeamsId(botId),
      ),
    );
  }

  /**
   * If this is a "mute the thread" reaction on one of the bot's channel
   * messages, return the channel + thread to mute; otherwise null.
   *
   * Teams only delivers messageReaction events for the bot's OWN messages, so
   * no sender check is needed. The thread is taken from `conversation.id`'s
   * `;messageid=<root>` — NOT `replyToId`, which on a reaction points at the
   * reacted (bot reply) message rather than the thread root the activation was
   * keyed on. If the root can't be resolved we return null and the caller
   * no-ops loudly (no false "muted") rather than guessing a key — guessing the
   * channelId fallback could clear a different thread's activation.
   */
  parseMuteReaction(activity: {
    type?: string;
    conversation?: { id?: string; conversationType?: string };
    channelData?: { channel?: { id?: string } };
    reactionsAdded?: Array<{ type?: string } | null> | null;
  }): { channelId: string; threadId: string } | null {
    if (activity.type !== "messageReaction") return null;
    const hasMuteReaction = Boolean(
      activity.reactionsAdded?.some((r) => r?.type && isMuteReaction(r.type)),
    );
    if (!hasMuteReaction) return null;

    // Sticky auto-reply (and thus muting) only applies in team channels.
    if (activity.conversation?.conversationType !== "channel") return null;

    const conversationId = activity.conversation?.id;
    // Match how the gate derived the activation key's channelId
    // (parseWebhookNotification): prefer channelData.channel.id, else the
    // thread-suffix-stripped conversation id. Uses `||` (not `??`) to match the
    // gate exactly, so an empty channel.id falls through to the conversation id.
    const channelId =
      activity.channelData?.channel?.id || stripThreadSuffix(conversationId);
    // Assumes the activation key's threadId equals the conversation's
    // `;messageid=<root>`. Teams channel threads are flat (every reply's
    // replyToId is the root), so the gate's extractThreadId (replyToId-first)
    // and this resolve to the same root. If a payload ever breaks that, the
    // mute no-ops loudly (returns null → no false "muted") rather than guessing.
    const threadId = extractThreadIdFromConversationId(conversationId);
    if (!channelId || !threadId) return null;

    return { channelId, threadId };
  }

  /**
   * A reply's text with its hints and footer, in parts that each fit one
   * Teams message.
   */
  private replyParts(
    options: Pick<
      ChatReplyOptions,
      "text" | "footer" | "hint" | "conversationUrl"
    >,
  ): string[] {
    // The model sometimes signs off with the branding footer itself, having
    // seen it on earlier bot replies replayed as thread history; drop that echo
    // so the reply renders exactly one footer.
    const body = options.footer
      ? stripDuplicateAgentFooter(options.text, options.footer)
      : options.text;
    let trailer = "";
    // An even-more-subtle hint (e.g. the one-time mute tip) on its own italic
    // line ABOVE the footer, so the agent footer stays the last line. Italics
    // keep it visually quieter than the footer.
    const hints = [
      options.hint,
      options.conversationUrl &&
        `[Open conversation](${options.conversationUrl})`,
    ].filter(Boolean);
    if (hints.length > 0) {
      trailer += `\n\n---\n\n_${hints.join(" · ")}_`;
    }
    if (options.footer) {
      trailer +=
        hints.length > 0
          ? `\n\n${options.footer}`
          : `\n\n---\n\n${options.footer}`;
    }
    // Teams rejects a message over about 28 KB, so a long reply goes out as
    // several, each but the last saying it continues, the trailer on the last.
    const parts = splitTeamsReplyText(body).map((part, index, all) =>
      index < all.length - 1 ? `${part}\n\n_(continued below)_` : part,
    );
    parts[parts.length - 1] += trailer;
    return parts;
  }

  async sendReply(options: ChatReplyOptions): Promise<string> {
    if (!this.adapter) {
      throw new Error("MSTeamsProvider not initialized");
    }
    // Stops the typing heartbeat from showing the bot as typing again.
    if (options.originalMessage.metadata) {
      options.originalMessage.metadata.replySent = true;
    }

    const [replyText, ...moreParts] = this.replyParts(options);

    // If a placeholder "Thinking..." message was sent (Teams channels),
    // update it with the actual response instead of sending a new message.
    const placeholderActivityId = options.originalMessage.metadata
      ?.placeholderActivityId as string | undefined;
    const turnContext = options.originalMessage.metadata?.turnContext;
    if (placeholderActivityId && turnContext instanceof TurnContext) {
      try {
        await turnContext.updateActivity(
          Activity.fromObject({
            id: placeholderActivityId,
            type: ActivityTypes.Message,
            text: replyText,
            // Replaces the placeholder's Stop card.
            attachments: [],
          }),
        );
        delete options.originalMessage.metadata?.placeholderActivityId;
        for (const part of moreParts) await turnContext.sendActivity(part);
        return placeholderActivityId;
      } catch (error) {
        logger.debug(
          { error: errorMessage(error) },
          "[MSTeamsProvider] Failed to update placeholder, sending new message",
        );
        // Fall through to send a new message
      }
    }

    const ref =
      (options.conversationReference as ConversationReference | undefined) ||
      (options.originalMessage.metadata?.conversationReference as
        | ConversationReference
        | undefined);

    if (!ref) {
      throw new Error("No conversation reference available for reply");
    }

    let messageId = "";
    try {
      await this.adapter.continueConversation(
        this.config.appId,
        ref,
        async (context) => {
          if (placeholderActivityId && !(turnContext instanceof TurnContext)) {
            try {
              await context.updateActivity(
                Activity.fromObject({
                  id: placeholderActivityId,
                  type: ActivityTypes.Message,
                  text: replyText,
                  attachments: [],
                }),
              );
              delete options.originalMessage.metadata?.placeholderActivityId;
              messageId = placeholderActivityId;
              for (const part of moreParts) await context.sendActivity(part);
              return;
            } catch (error) {
              logger.debug(
                { error: errorMessage(error) },
                "[MSTeamsProvider] Failed to update detached placeholder, sending new message",
              );
            }
          }
          const response = await context.sendActivity(replyText);
          messageId = response?.id || "";
          for (const part of moreParts) await context.sendActivity(part);
        },
      );
    } catch (error) {
      logger.error(
        { error: errorMessage(error) },
        "[MSTeamsProvider] continueConversation failed",
      );
      throw error;
    }

    return messageId;
  }

  async getThreadHistory(
    params: ThreadHistoryParams,
  ): Promise<ChatThreadMessage[]> {
    if (!this.graphClient) {
      logger.warn(
        "[MSTeamsProvider] Graph client not initialized, skipping thread history",
      );
      return [];
    }

    const limit = Math.min(
      params.limit || CHATOPS_THREAD_HISTORY.DEFAULT_LIMIT,
      CHATOPS_THREAD_HISTORY.MAX_LIMIT,
    );

    try {
      // Determine if this is a group chat vs team channel:
      // - Group chats: no workspaceId, or workspaceId starts with "19:" (thread ID format)
      // - Team channels: workspaceId is a UUID (the team's aadGroupId), channelId contains @thread.tacv2
      let workspaceId = params.workspaceId;
      const isValidTeamId = workspaceId && isUuid(workspaceId);

      // If workspaceId isn't a valid UUID but channel looks like a team channel,
      // try to look up the actual team ID
      const looksLikeTeamChannel = params.channelId.includes("@thread.tacv2");
      if (!isValidTeamId && looksLikeTeamChannel) {
        // workspaceId should already be resolved by the route handler via msTeamsDirectory.
        // Falling back to lookupTeamIdFromChannel (requires Azure AD app permissions).
        logger.warn(
          { channelId: params.channelId, workspaceId },
          "[MSTeamsProvider] workspaceId not resolved to UUID — falling back to Graph API lookup",
        );
        const resolvedTeamId = await this.lookupTeamIdFromChannel(
          params.channelId,
          workspaceId || undefined,
        );
        if (resolvedTeamId) {
          workspaceId = resolvedTeamId;
        }
      }

      const isTeamIdValid = workspaceId && isUuid(workspaceId);
      const isTeamChannel = isTeamIdValid && looksLikeTeamChannel;
      const isGroupChat = !isTeamChannel;

      logger.debug(
        { isGroupChat, isTeamChannel, channelId: params.channelId },
        "[MSTeamsProvider] Fetching thread history",
      );

      const effectiveParams = { ...params, workspaceId };
      const messages = isGroupChat
        ? await this.fetchGroupChatHistory(effectiveParams, limit)
        : await this.fetchTeamChannelHistory(effectiveParams, limit);

      const converted = this.convertToThreadMessages(
        messages,
        params.excludeMessageId,
      );

      logger.debug(
        { historyCount: converted.length },
        "[MSTeamsProvider] Thread history fetched",
      );

      return converted;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), channelId: params.channelId },
        "[MSTeamsProvider] Failed to fetch thread history",
      );
      return [];
    }
  }

  async addApprovalRequestForm(
    options: AddApprovalRequestFormOptions,
  ): Promise<void> {
    if (!this.adapter) {
      throw new Error("MSTeamsProvider not initialized");
    }

    const approvalCard = buildApprovalRequestCard(options);
    const approvalMessage = Activity.fromObject({
      type: ActivityTypes.Message,
      text: "",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: approvalCard,
        },
      ],
    });

    const turnContext = options.originalMessage.metadata?.turnContext;
    if (turnContext instanceof TurnContext) {
      await turnContext.sendActivity(approvalMessage);
      return;
    }

    const conversationReference = options.originalMessage.metadata
      ?.conversationReference as ConversationReference | undefined;
    if (!conversationReference) {
      throw new Error(
        "No conversation reference available for Teams approval request",
      );
    }

    await this.adapter.continueConversation(
      this.config.appId,
      conversationReference,
      async (context) => {
        await context.sendActivity(approvalMessage);
      },
    );
  }

  /**
   * Show the run's ordinary ask_user questions in the sender's conversation
   * as an Adaptive Card, answerable only by that sender. The "Thinking..."
   * placeholder goes first, so the reply that follows the answer is posted
   * below the question instead of above it.
   */
  createQuestionElicitation(params: {
    message: IncomingChatMessage;
    abortSignal?: AbortSignal;
    beforeQuestion?: () => Promise<void>;
  }): Pick<ChatMcpElicitationBridge, "elicit"> | undefined {
    const { message } = params;
    const ref = message.metadata?.conversationReference as
      | ConversationReference
      | undefined;
    if (!this.adapter || !ref || !message.senderId) return undefined;
    const card = (content: AdaptiveCard) => ({
      type: ActivityTypes.Message,
      text: "",
      attachments: [
        { contentType: "application/vnd.microsoft.card.adaptive", content },
      ],
    });
    const asker = createMsTeamsQuestionElicitation({
      requesterId: message.senderId,
      requesterName: message.senderName,
      typedReplyAnswers: this.supersedesFollowUpsFor(message),
      abortSignal: params.abortSignal,
      beforeQuestion: async () => {
        await params.beforeQuestion?.();
        await this.clearTypingStatus(
          message.channelId,
          message.threadId ?? message.messageId,
          message.metadata,
        );
      },
      sendCard: async (content) => {
        let activityId: string | undefined;
        await this.continueConversation(ref, async (context) => {
          activityId = (
            await context.sendActivity(Activity.fromObject(card(content)))
          )?.id;
        });
        return activityId;
      },
      updateCard: async (activityId, content) => {
        await this.continueConversation(ref, async (context) => {
          await context.updateActivity(
            Activity.fromObject({ id: activityId, ...card(content) }),
          );
        });
      },
    });
    // While a question waits for the person, the bot is not "typing".
    const metadata = message.metadata;
    return {
      elicit: async (request) => {
        if (metadata) {
          metadata.questionsOpen = Number(metadata.questionsOpen ?? 0) + 1;
        }
        try {
          return await asker.elicit(request);
        } finally {
          if (metadata) {
            metadata.questionsOpen = Number(metadata.questionsOpen ?? 1) - 1;
          }
        }
      },
    };
  }

  /**
   * A Teams link that opens the message: built, not looked up. Channel and
   * group-chat messages only; a bot's 1:1 chat has no id the client can open.
   */
  async getMessagePermalink(params: {
    channelId: string;
    messageId: string;
    threadId?: string;
    workspaceId?: string | null;
  }): Promise<string | null> {
    return buildTeamsMessageLink({
      ...params,
      tenantId: this.config.tenantId || this.config.graphTenantId,
    });
  }

  /**
   * Tells the run's conversation that its runtime waits for input, with a
   * link to the run. Resolves to the card's activity id.
   */
  async postGeneratedImages(params: {
    originalMessage: IncomingChatMessage;
    images: GeneratedImage[];
  }): Promise<void> {
    const urls = params.images.flatMap((image) => {
      const url = generatedImageUrl(image);
      return url ? [{ url, alt: image.filename }] : [];
    });
    if (urls.length === 0) {
      logger.warn(
        "[MSTeamsProvider] Cannot link the images the run drew: no auth secret is configured",
      );
      return;
    }
    await this.sendActivityToConversation(
      params.originalMessage,
      Activity.fromObject(generatedImagesActivity(urls)),
    );
  }

  async postRuntimeAttentionNotice(params: {
    conversationReference: Record<string, unknown>;
    runUrl: string;
  }): Promise<string> {
    let activityId: string | undefined;
    await this.continueConversation(
      params.conversationReference as unknown as ConversationReference,
      async (context) => {
        const response = await context.sendActivity(
          runtimeAttentionActivity(params.runUrl, false),
        );
        activityId = response?.id;
      },
    );
    if (!activityId)
      throw new Error("MS Teams runtime notice returned no activity id");
    return activityId;
  }

  async resolveRuntimeAttentionNotice(params: {
    conversationReference: Record<string, unknown>;
    activityId: string;
    runUrl: string;
  }): Promise<void> {
    await this.continueConversation(
      params.conversationReference as unknown as ConversationReference,
      async (context) => {
        const activity = runtimeAttentionActivity(params.runUrl, true);
        activity.id = params.activityId;
        await context.updateActivity(activity);
      },
    );
  }

  async updateApprovalRequest(
    _options: UpdateApprovalRequestOptions,
  ): Promise<void> {
    // In ms-teams we use a callback for status update instead of this function.
  }

  getAdapter(): CloudAdapter | null {
    return this.adapter;
  }

  /**
   * Look up the team ID (UUID) from a channel ID using Graph API.
   * This is needed when the Bot Framework doesn't provide the team's aadGroupId.
   * Caches results to avoid repeated lookups.
   *
   * @param channelId - The specific channel ID where the message was sent
   * @param teamChannelHint - Optional: the team.id from activity (often the General channel ID)
   */
  private channelDescriptionCache = new LRUCacheManager<string>({
    maxSize: 1000,
    defaultTtl: 10 * 60 * 1000,
  });

  /**
   * A team channel's description, read from Graph (needs the
   * ChannelSettings.Read.All permission). Chats have none.
   */
  async getChannelDescription(
    channelId: string,
    workspaceId?: string | null,
  ): Promise<string | null> {
    if (
      !this.graphClient ||
      !workspaceId ||
      !isUuid(workspaceId) ||
      !channelId.endsWith("@thread.tacv2")
    ) {
      return null;
    }
    const key = `${workspaceId}:${channelId}`;
    const cached = this.channelDescriptionCache.get(key);
    if (cached !== undefined) return cached || null;
    try {
      const channel = await this.graphClient.teams
        .byTeamId(workspaceId)
        .channels.byChannelId(channelId)
        .get({ queryParameters: { select: ["description"] } });
      const description = stripHtmlTags(channel?.description ?? "").trim();
      this.channelDescriptionCache.set(key, description);
      return description || null;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), channelId },
        "[MSTeamsProvider] Failed to get channel description",
      );
      // Answer without it for a minute rather than wait on Graph every reply.
      this.channelDescriptionCache.set(key, "", 60 * 1000);
      return null;
    }
  }

  private teamIdCache = new LRUCacheManager<string | null>({
    maxSize: CHATOPS_TEAM_CACHE.MAX_SIZE,
    defaultTtl: CHATOPS_TEAM_CACHE.TTL_MS,
  });

  private async lookupTeamIdFromChannel(
    channelId: string,
    teamChannelHint?: string,
  ): Promise<string | null> {
    // Use composite cache key including hint to ensure we re-lookup when hint changes
    const cacheKey = teamChannelHint
      ? `${channelId}|${teamChannelHint}`
      : channelId;

    const cached = this.teamIdCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    if (!this.graphClient) {
      logger.warn("[MSTeamsProvider] No graph client for team lookup");
      return null;
    }

    try {
      // List all teams the app has access to and find the one containing this channel.
      // Requires Team.ReadBasic.All and Channel.ReadBasic.All application permissions.
      // Paginate through all teams since Graph API defaults to 20 per page.

      // Build set of channel IDs to match - both the specific channel and the team hint (often General channel)
      const channelsToMatch = new Set([channelId]);
      if (teamChannelHint && teamChannelHint !== channelId) {
        channelsToMatch.add(teamChannelHint);
      }

      let teamsResponse = await this.graphClient.teams.get({
        queryParameters: { top: 999 },
      });

      while (teamsResponse) {
        const teams = teamsResponse.value || [];

        for (const team of teams) {
          if (!team.id) continue;

          try {
            const channelsResponse = await this.graphClient.teams
              .byTeamId(team.id)
              .channels.get();
            const channels = channelsResponse?.value || [];

            // Check if any of the team's channels matches either channelId or teamChannelHint
            const matchedChannel = channels.find(
              (ch) => ch.id && channelsToMatch.has(ch.id),
            );
            if (matchedChannel) {
              logger.info(
                {
                  channelId,
                  matchedChannelId: matchedChannel.id,
                  teamId: team.id,
                  teamName: team.displayName,
                },
                "[MSTeamsProvider] Found team for channel",
              );
              this.teamIdCache.set(cacheKey, team.id);
              return team.id;
            }
          } catch (err) {
            logger.debug(
              { teamId: team.id, error: errorMessage(err) },
              "[MSTeamsProvider] Could not access team channels",
            );
          }
        }

        // Follow @odata.nextLink for the next page of teams
        if (teamsResponse.odataNextLink) {
          teamsResponse = await this.graphClient.teams
            .withUrl(teamsResponse.odataNextLink)
            .get();
        } else {
          break;
        }
      }

      logger.warn(
        { channelId },
        "[MSTeamsProvider] Could not find team for channel - thread history may be limited",
      );
      this.teamIdCache.set(cacheKey, null);
      return null;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), channelId },
        "[MSTeamsProvider] Failed to lookup team from channel. " +
          "This is only needed with Azure AD application permissions (not RSC). " +
          "Team.ReadBasic.All and Channel.ReadBasic.All permissions are required.",
      );
      this.teamIdCache.set(cacheKey, null);
      return null;
    }
  }

  /**
   * Get user's email from their AAD Object ID using Microsoft Graph API.
   * Fallback method when msTeamsDirectory.getMember() is unavailable.
   * Requires User.Read.All application permission.
   */
  async getUserEmail(aadObjectId: string): Promise<string | null> {
    if (!this.graphClient) {
      logger.warn(
        "[MSTeamsProvider] Graph client not configured, cannot resolve user email",
      );
      return null;
    }

    try {
      const user = await this.graphClient.users.byUserId(aadObjectId).get();
      return user
        ? await resolveMSTeamsUserEmail({
            email: user.mail,
            userPrincipalName: user.userPrincipalName,
          })
        : null;
    } catch (error) {
      logger.error(
        { error: errorMessage(error), aadObjectId },
        "[MSTeamsProvider] Failed to fetch user email via Graph API fallback. User.Read.All permission may be missing.",
      );
      return null;
    }
  }

  async getChannelName(_channelId: string): Promise<string | null> {
    // MS Teams channel names are resolved during discoverChannels via TurnContext
    return null;
  }

  getWorkspaceId(): string | null {
    // MS Teams requires a TurnContext to determine the team — no eager discovery
    return null;
  }

  getWorkspaceName(): string | null {
    // MS Teams workspace name is per-team — resolved from TurnContext at message time
    return null;
  }

  async discoverChannels(
    context: unknown,
  ): Promise<DiscoveredChannel[] | null> {
    if (!(context instanceof TurnContext)) return null;

    const teamData = context.activity.channelData?.team as
      | { id?: string; aadGroupId?: string }
      | undefined;
    if (!teamData?.id) return null;

    const [channels, teamDetails] = await Promise.all([
      msTeamsDirectory.getTeamChannels(context),
      msTeamsDirectory.getTeamDetails(context).catch(() => null),
    ]);

    if (!channels?.length) return null;

    // Prefer aadGroupId (stable UUID) over thread-format team.id.
    // channelData.team.aadGroupId is often absent, so fall back to
    // the value returned by msTeamsDirectory.getTeamDetails().
    const workspaceId =
      teamData.aadGroupId || teamDetails?.aadGroupId || teamData.id;

    return channels
      .filter((ch): ch is typeof ch & { id: string } => !!ch.id)
      .map((ch) => ({
        channelId: ch.id,
        channelName: ch.name ?? "General",
        workspaceId,
        workspaceName: teamDetails?.name ?? null,
      }));
  }

  async sendEphemeralMessage(params: {
    channelId: string;
    userId: string;
    text: string;
    threadId?: string;
  }): Promise<void> {
    // Teams doesn't have true ephemeral messages.
    // Send a 1:1 DM to the user via proactive messaging if possible.
    if (!this.adapter) return;
    // For now, log a note — the welcome message is sent as part of the
    // regular reply flow in the Teams route handler via context.sendActivity.
    logger.debug(
      { userId: params.userId },
      "[MSTeamsProvider] Ephemeral message requested (sent via turn context in route handler)",
    );
  }

  async setTypingStatus(
    _channelId: string,
    _threadTs: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    try {
      const turnContext = metadata?.turnContext;
      const conversationType =
        turnContext instanceof TurnContext
          ? turnContext.activity.conversation?.conversationType
          : metadata?.conversationType;

      if (conversationType === "channel") {
        // Teams channels don't render typing indicators from bots. Post a
        // placeholder, once, that the reply then replaces.
        if (
          metadata?.placeholderPosted ||
          !(turnContext instanceof TurnContext)
        )
          return;
        // A card, so the person can stop the answer while it is worked on.
        const requesterId =
          turnContext.activity.from?.aadObjectId ||
          turnContext.activity.from?.id;
        const response = await turnContext.sendActivity(
          Activity.fromObject(
            thinkingCardActivity(
              requesterId
                ? stopReplyData({
                    channelId: _channelId,
                    threadId: _threadTs || _channelId,
                    requesterId,
                  })
                : undefined,
            ),
          ),
        );
        if (metadata) {
          metadata.placeholderPosted = true;
          if (response?.id) metadata.placeholderActivityId = response.id;
        }
        return;
      }

      // DMs and group chats show a native typing indicator for a few seconds;
      // the manager resends it every typingRefreshIntervalMs. Not once the
      // reply is out, nor while a question waits for the person.
      if (
        metadata?.replySent ||
        metadata?.streamActive ||
        Number(metadata?.questionsOpen ?? 0) > 0
      )
        return;
      const typing = Activity.fromObject({ type: ActivityTypes.Typing });
      if (turnContext instanceof TurnContext) {
        try {
          await turnContext.sendActivity(typing);
          return;
        } catch {
          // The turn has ended; send it proactively below.
        }
      }
      const ref = metadata?.conversationReference as
        | ConversationReference
        | undefined;
      if (!this.adapter || !ref) return;
      await this.adapter.continueConversation(
        this.config.appId,
        ref,
        async (context) => {
          await context.sendActivity(typing);
        },
      );
    } catch (error) {
      logger.debug(
        { error: errorMessage(error) },
        "[MSTeamsProvider] setTypingStatus failed (non-fatal)",
      );
    }
  }

  async clearTypingStatus(
    _channelId: string,
    _threadTs: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const placeholderActivityId = metadata?.placeholderActivityId;
    if (typeof placeholderActivityId !== "string") return;
    const turnContext = metadata?.turnContext;
    if (turnContext instanceof TurnContext) {
      await turnContext.deleteActivity(placeholderActivityId);
    } else {
      const ref = metadata?.conversationReference as
        | ConversationReference
        | undefined;
      if (!this.adapter || !ref) return;
      await this.adapter.continueConversation(
        this.config.appId,
        ref,
        async (context) => {
          await context.deleteActivity(placeholderActivityId);
        },
      );
    }
    delete metadata?.placeholderActivityId;
  }

  async removeRunPlaceholder(
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    // The placeholder is the run's own message; nothing else in the thread.
    await this.clearTypingStatus("", "", metadata);
  }

  async processActivity(
    req: {
      body: unknown;
      headers: Record<string, string | string[] | undefined>;
    },
    res: {
      status: (code: number) => { send: (data?: unknown) => void };
      send: (data?: unknown) => void;
    },
    handler: (context: TurnContext) => Promise<void>,
  ): Promise<void> {
    if (!this.adapter || !this.authorize) {
      throw new Error("MSTeamsProvider not initialized");
    }

    // The Agents SDK adapter trusts request.user; it does not authenticate
    // requests itself. Keep Microsoft's JWT middleware in front of it.
    const request: Request = {
      body: req.body as Record<string, unknown>,
      headers: {
        ...req.headers,
        authorization: req.headers.authorization ?? req.headers.Authorization,
      },
      method: "POST",
    };
    let status = 200;
    const response: WebResponse = {
      headersSent: false,
      writableEnded: false,
      status(code) {
        status = code;
        return this;
      },
      setHeader() {
        return this;
      },
      send(body) {
        if (!this.writableEnded) {
          this.headersSent = true;
          this.writableEnded = true;
          res.status(status).send(body);
        }
        return this;
      },
      end() {
        return this.send();
      },
    };
    let authenticated = false;
    await this.authorize(request, response, () => {
      authenticated = true;
    });
    if (!authenticated) return;

    await this.adapter.process(request, response, async (context) => {
      // Acknowledge ordinary activities before doing any network/agent work.
      // Keep this callback alive until all work finishes: returning it early
      // revokes the TurnContext used for cards, typing and threaded replies.
      // Invoke and expectReplies activities require the SDK's response body.
      if (
        context.activity.type !== ActivityTypes.Invoke &&
        context.activity.deliveryMode !== "expectReplies"
      ) {
        response.status(200).end();
      }
      const stopSubmit = parseStopReplySubmit(context.activity.value);
      if (stopSubmit) {
        await this.handleStopReplySubmit(context, stopSubmit);
        return;
      }
      const questionSubmit = parseMsTeamsQuestionSubmit(context.activity.value);
      if (questionSubmit) {
        await this.handleQuestionSubmit(context, questionSubmit);
        return;
      }
      const approvalPayload = this.parseApprovalDecisionPayload(
        context.activity.value,
      );
      if (approvalPayload) {
        await this.handleApprovalDecisionSubmission(context, approvalPayload);
        return;
      }
      await handler(context);
    });
  }

  parseInteractivePayload(_payload: unknown): {
    agentId: string;
    channelId: string;
    workspaceId: string | null;
    threadTs?: string;
    userId: string;
    userName: string;
    responseUrl: string;
  } | null {
    // MS Teams handles interactive selections inline via Adaptive Card submissions
    // in the route handler (TurnContext.activity.value), not through this method.
    return null;
  }

  private parseApprovalDecisionPayload(payload: unknown): {
    approvalId: string;
    approved: boolean;
    toolName?: string;
    toolLabel?: string;
    taskId: string;
    channelId?: string;
    workspaceId?: string | null;
    threadId?: string;
    originalSenderEmail?: string;
    messageId?: string;
  } | null {
    const p = payload as { action?: string };
    if (p?.action !== "approvalDecision") {
      return null;
    }
    const value = payload as {
      action?: string;
      approvalId?: unknown;
      approved?: unknown;
      toolName?: unknown;
      toolLabel?: unknown;
      taskId?: unknown;
      channelId?: unknown;
      workspaceId?: unknown;
      threadId?: unknown;
      originalSenderEmail?: unknown;
      messageId?: unknown;
    };
    return {
      approvalId: value.approvalId as string,
      approved: value.approved as boolean,
      toolName: value.toolName as string | undefined,
      toolLabel:
        typeof value.toolLabel === "string" ? value.toolLabel : undefined,
      taskId: value.taskId as string,
      channelId: value.channelId as string | undefined,
      workspaceId: value.workspaceId as string | null | undefined,
      threadId: value.threadId as string | undefined,
      originalSenderEmail: value.originalSenderEmail as string | undefined,
      messageId: value.messageId as string | undefined,
    };
  }

  /**
   * Shows the answer while it is written: Teams' streaming API in a 1:1 chat,
   * an edited message elsewhere. Both offer Stop.
   */
  startReplyStream(message: IncomingChatMessage): ChatOpsReplyStream {
    message.metadata ??= {};
    const metadata = message.metadata;
    const ref = metadata.conversationReference as
      | ConversationReference
      | undefined;
    const withConversation = async (
      logic: (context: TurnContext) => Promise<void>,
    ) => {
      if (!ref) throw new Error("No conversation reference to stream into");
      await this.continueConversation(ref, logic);
    };
    const threadId = message.threadId ?? message.channelId;
    return createMsTeamsReplyStream({
      mode: metadata.conversationType === "personal" ? "native" : "edit",
      metadata,
      transport: {
        send: async (activity) => {
          let id: string | undefined;
          await withConversation(async (context) => {
            id = (await context.sendActivity(Activity.fromObject(activity)))
              ?.id;
          });
          return id;
        },
        update: (activityId, activity) =>
          withConversation(async (context) => {
            await context.updateActivity(
              Activity.fromObject({ ...activity, id: activityId }),
            );
          }),
        remove: (activityId) =>
          withConversation(async (context) => {
            await context.deleteActivity(activityId);
          }),
      },
      composeParts: (reply) => this.replyParts(reply),
      sendUnstreamed: async (reply) => {
        await this.sendReply({ ...reply, originalMessage: message });
      },
      stopData: stopReplyData({
        channelId: message.channelId,
        threadId,
        requesterId: message.senderId,
      }),
      onStoppedByUser: () =>
        stopChannelThreadReply({
          provider: this.providerId,
          channelId: message.channelId,
          threadId,
        }),
    });
  }

  /** A click on an answer's Stop button: only the person who asked stops it. */
  private async handleStopReplySubmit(
    context: TurnContext,
    submit: NonNullable<ReturnType<typeof parseStopReplySubmit>>,
  ): Promise<void> {
    const clickerId =
      context.activity.from?.aadObjectId || context.activity.from?.id;
    if (clickerId !== submit.requesterId) {
      await context.sendActivity(
        "Only the person who asked can stop this answer.",
      );
      return;
    }
    logger.info(
      { channelId: submit.channelId, threadId: submit.threadId },
      "[MSTeamsProvider] Answer stopped by the person who asked",
    );
    await stopChannelThreadReply({
      provider: this.providerId,
      channelId: submit.channelId,
      threadId: submit.threadId,
    });
  }

  private async continueConversation(
    ref: ConversationReference,
    logic: (context: TurnContext) => Promise<void>,
  ): Promise<void> {
    if (!this.adapter) throw new Error("MSTeamsProvider not initialized");
    await this.adapter.continueConversation(this.config.appId, ref, logic);
  }

  /** A click on an ask_user question card: answer it, then show the answer. */
  private async handleQuestionSubmit(
    context: TurnContext,
    submit: NonNullable<ReturnType<typeof parseMsTeamsQuestionSubmit>>,
  ): Promise<void> {
    const outcome = await answerMsTeamsQuestionSubmit({
      submit,
      clickerId:
        context.activity.from?.aadObjectId || context.activity.from?.id || "",
      clickerName: context.activity.from?.name || "Someone",
    });
    try {
      const cardActivityId = context.activity.replyToId;
      if ("card" in outcome && cardActivityId) {
        await context.updateActivity(
          Activity.fromObject({
            id: cardActivityId,
            type: ActivityTypes.Message,
            text: "",
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                content: outcome.card,
              },
            ],
          }),
        );
      } else if ("reply" in outcome) {
        await context.sendActivity(outcome.reply);
      }
    } catch (error) {
      logger.debug(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Could not show a question's answer",
      );
    }
  }

  private async handleApprovalDecisionSubmission(
    context: TurnContext,
    payload: {
      approvalId: string;
      approved: boolean;
      toolName?: string;
      toolLabel?: string;
      taskId: string;
      channelId?: string;
      workspaceId?: string | null;
      threadId?: string;
      messageId?: string;
      originalSenderEmail?: string;
    },
  ): Promise<void> {
    const senderId =
      context.activity.from?.aadObjectId ||
      context.activity.from?.id ||
      "unknown";
    let senderEmail: string | null = null;
    try {
      const member = await msTeamsDirectory.getMember(
        context,
        context.activity.from?.id || senderId,
      );
      if (member?.email || member?.userPrincipalName) {
        senderEmail = await resolveMSTeamsUserEmail(member);
      }
    } catch (error) {
      logger.debug(
        { error: error instanceof Error ? error.message : String(error) },
        "[MSTeamsProvider] msTeamsDirectory.getMember failed for approval decision, will fall back to Graph API if configured",
      );
    }

    if (!senderEmail) {
      senderEmail = await this.getUserEmail(senderId);
    }
    if (!senderEmail) {
      logger.warn(
        { senderId },
        "[MSTeamsProvider] Could not resolve user email for approval decision",
      );
      return;
    }

    const teamData = context.activity.channelData?.team as
      | { id?: string; aadGroupId?: string }
      | undefined;
    const channelId =
      payload.channelId ||
      context.activity.channelData?.channel?.id ||
      context.activity.conversation?.id ||
      "";
    const workspaceId =
      payload.workspaceId !== undefined
        ? payload.workspaceId
        : teamData?.aadGroupId || teamData?.id || null;
    const threadId =
      payload.threadId ||
      (isTeamsChannel(context.activity)
        ? extractThreadId(context.activity)
        : undefined) ||
      undefined;
    const messageId =
      payload.messageId ||
      context.activity.replyToId ||
      context.activity.id ||
      `teams-${Date.now()}`;

    const originalMessage: IncomingChatMessage = {
      messageId,
      channelId,
      workspaceId,
      threadId,
      senderId,
      senderEmail: payload.originalSenderEmail,
      senderName: context.activity.from?.name || "Unknown User",
      text: "",
      rawText: "",
      timestamp: context.activity.timestamp
        ? new Date(context.activity.timestamp)
        : new Date(),
      isThreadReply: Boolean(threadId),
      metadata: {
        conversationType: context.activity.conversation?.conversationType,
        turnContext: context,
        conversationReference: context.activity.getConversationReference(),
      },
    };

    const decision: ChatOpsApprovalDecision = {
      taskId: payload.taskId,
      approvalId: payload.approvalId,
      approved: payload.approved,
      toolName: payload.toolName || "",
      messageTs: messageId,
      channelId,
      workspaceId,
      originalMessage,
      threadTs: threadId,
      userId: senderId,
      userName: originalMessage.senderName,
      responseUrl: "",
      approverEmail: senderEmail,
    };

    const updateApprovalRequestCallback = async (): Promise<void> => {
      const approvalMessageId =
        context.activity.replyToId || context.activity.id;
      if (!approvalMessageId) {
        return;
      }

      await context.updateActivity(
        Activity.fromObject({
          id: approvalMessageId,
          type: ActivityTypes.Message,
          text: "",
          attachments: [
            {
              contentType: "application/vnd.microsoft.card.adaptive",
              content: buildApprovalDecisionCard({
                toolLabel: payload.toolLabel,
                approved: payload.approved,
                deciderName: context.activity.from?.name,
              }),
            },
          ],
        }),
      );
    };

    if (!this.eventHandler) {
      logger.warn(
        "[MSTeamsProvider] No event handler registered for approval decision",
      );
      return;
    }

    await this.eventHandler.handleInteractiveApprovalDecision(
      this,
      decision,
      updateApprovalRequestCallback,
    );
  }

  async sendAgentSelectionCard(params: {
    message: IncomingChatMessage;
    agents: { id: string; name: string }[];
    isWelcome: boolean;
    providerContext?: unknown;
  }): Promise<void> {
    const context = params.providerContext;
    if (!(context instanceof TurnContext)) {
      throw new Error(
        "MSTeamsProvider.sendAgentSelectionCard requires a TurnContext",
      );
    }

    const choices = params.agents.map((agent) => ({
      title: agent.name,
      value: agent.id,
    }));

    // Check for existing binding to pre-select
    const existingBinding = await ChatOpsChannelBindingModel.findByChannel({
      provider: "ms-teams",
      channelId: params.message.channelId,
      workspaceId: params.message.workspaceId,
    });

    const cardBody = existingBinding?.agentId
      ? [
          {
            type: "TextBlock",
            size: "Medium",
            weight: "Bolder",
            text: "Change Default Agent",
          },
          {
            type: "TextBlock",
            text: "Select a different agent to handle messages in this channel:",
            wrap: true,
          },
          {
            type: "Input.ChoiceSet",
            id: "agentId",
            style: "compact",
            value: existingBinding.agentId,
            choices,
          },
        ]
      : [
          {
            type: "TextBlock",
            text: "Each Microsoft Teams channel needs a **default agent** assigned to it. This agent will handle all your requests in this channel by default.",
            wrap: true,
            spacing: "Small",
          },
          {
            type: "TextBlock",
            text: `**Tip:** You can use other agents with the syntax **AgentName >** (e.g., @${archestraMcpBranding.appName} Sales > what's the status?).`,
            wrap: true,
            spacing: "Small",
          },
          {
            type: "TextBlock",
            text: "**Available commands:**",
            wrap: true,
            spacing: "Medium",
          },
          {
            type: "FactSet",
            spacing: "Small",
            facts: [
              {
                title: "/select-agent",
                value:
                  "Change the default agent handling requests in the channel",
              },
              {
                title: "/status",
                value:
                  "Check the current agent handling requests in the channel",
              },
              { title: "/help", value: "Show available commands" },
            ],
          },
          {
            type: "TextBlock",
            text: "**Let's set the default agent for this channel:**",
            wrap: true,
            spacing: "Medium",
          },
          {
            type: "Input.ChoiceSet",
            id: "agentId",
            style: "compact",
            value: choices[0]?.value || "",
            choices,
          },
        ];

    const card = {
      type: "AdaptiveCard",
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      version: "1.4",
      body: cardBody,
      actions: [
        {
          type: "Action.Submit",
          title: "Confirm Selection",
          data: {
            action: "selectAgent",
            channelId: params.message.channelId,
            workspaceId: params.message.workspaceId,
            originalMessageText: params.message.text || undefined,
            pendingAttachmentsKey: await this.stashAgentSelectionAttachments(
              params.message,
            ),
          },
        },
      ],
    };

    await context.sendActivity(
      Activity.fromObject({
        type: ActivityTypes.Message,
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: card,
          },
        ],
      }),
    );
  }

  hasMissingScopes(): boolean {
    return false;
  }

  async notifyMissingScopes(): Promise<void> {
    // No-op: MS Teams permissions are managed in Azure AD and can't be detected at runtime
  }

  /**
   * Files of the message that triggered an agent-selection card, so the
   * replay after **Confirm Selection** answers the whole message. Only the
   * original sender, in the original conversation, receives them, once.
   */
  async takeAgentSelectionAttachments(params: {
    key: string;
    senderId: string;
    channelId: string;
  }): Promise<A2AAttachment[]> {
    if (!isUuid(params.key)) return [];
    const cacheKey =
      `${CacheKey.TeamsAgentSelectionAttachments}-${params.key}` as const;
    const pending =
      await cacheManager.get<PendingAgentSelectionAttachments>(cacheKey);
    if (
      !pending ||
      pending.senderId !== params.senderId ||
      pending.channelId !== params.channelId
    ) {
      return [];
    }
    await cacheManager.delete(cacheKey);
    return pending.attachments;
  }

  async downloadFiles(
    files: ChatThreadMessageFile[],
  ): Promise<ThreadFileOutcome[]> {
    // No serviceUrl for history messages: Azure Blob URLs are pre-authenticated
    // and Graph hosted-content images authenticate with the Graph app token.
    return this.downloadTeamsFiles(
      files.map((f) => ({
        contentType: f.mimetype,
        contentUrl: f.url,
        name: f.name,
        size: f.size,
      })),
    );
  }

  /**
   * Download the files of a channel or group-chat message. Teams does not put
   * them on every bot activity: each is a SharePoint `reference` attachment
   * that only Graph returns. Reading the message uses the app's RSC message
   * permission; reading the file needs the app's Graph `Sites.Selected`
   * permission plus a read grant on the team's site, and without one the
   * file comes back as skipped.
   *
   * With file sign-in on, the sender's own delegated access covers what the
   * app's grant does not, and a file comes back as `sign_in_required` until
   * the sender has signed in. Group-chat files sit in each sender's OneDrive,
   * which a site grant never covers. A channel file is still tried with the
   * app's grant first, so a team an admin already granted needs no sign-in.
   */
  async downloadMessageFiles(
    message: IncomingChatMessage,
  ): Promise<ThreadFileOutcome[]> {
    const conversationType = message.metadata?.conversationType;
    if (
      !this.graphClient ||
      typeof conversationType !== "string" ||
      !isGraphFileConversation(conversationType)
    ) {
      return [];
    }
    const graphMessageId = sourceMessageId(message);
    // A replayed card submit carries the card activity's id, which Graph does
    // not know; real Teams message ids are numeric.
    if (!TEAMS_MESSAGE_ID.test(graphMessageId)) return [];
    try {
      const graphMessage =
        conversationType === "channel"
          ? await this.getChannelMessage(message)
          : await this.graphClient.chats
              .byChatId(message.channelId)
              .messages.byChatMessageId(graphMessageId)
              .get();
      const files: TeamsFileAttachment[] = (graphMessage?.attachments ?? [])
        .filter(
          (a) =>
            a.contentType === GRAPH_REFERENCE_ATTACHMENT &&
            a.contentUrl &&
            !(
              Array.isArray(message.metadata?.teamsActivityFileUrls) &&
              message.metadata.teamsActivityFileUrls.includes(a.contentUrl)
            ),
        )
        .map((a) => ({
          contentType: GRAPH_REFERENCE_ATTACHMENT,
          contentUrl: a.contentUrl as string,
          name: a.name ?? undefined,
        }));
      if (files.length === 0) return [];

      const userClient = this.userSignInClient(message);
      if (userClient && conversationType === "channel") {
        return await this.downloadChannelFilesAsSender({
          message,
          files,
          client: userClient,
        });
      }
      if (!userClient || !files.some((f) => isOneDriveUrl(f.contentUrl))) {
        return this.downloadTeamsFiles(files);
      }
      const userAccessToken = await msTeamsUserSignIn.getAccessToken({
        tenantId: userClient.tenantId,
        aadObjectId: message.senderId,
        client: userClient,
        access: "own",
      });
      if (!userAccessToken) {
        // Files outside any OneDrive are still tried with the app's grant.
        const outcomes = await this.downloadTeamsFiles(
          files.filter((f) => !isOneDriveUrl(f.contentUrl)),
        );
        return [
          ...outcomes,
          ...files
            .filter((f) => isOneDriveUrl(f.contentUrl))
            .map((f): ThreadFileOutcome => ({
              status: "skipped",
              skipped: { name: f.name, reason: "sign_in_required" },
            })),
        ];
      }
      return this.downloadTeamsFiles(files, undefined, { userAccessToken });
    } catch (error) {
      logger.warn(
        {
          error: errorMessage(error),
          channelId: message.channelId,
          conversationType,
        },
        "[MSTeamsProvider] Could not read the message's files from Graph",
      );
      return [];
    }
  }

  /**
   * Ask the sender of a channel or group-chat message to sign in so the bot
   * can read the files they shared, and hold the message until they have.
   * The card goes to the conversation itself (Teams has no private message
   * there), but its link only completes for the sender's own account. A
   * channel sign-in asks for every file the sender can open, since channel
   * files live in the team's site rather than the sender's OneDrive.
   * @returns Whether the card was posted and the message is now held
   */
  async requestFileSignIn(params: {
    message: IncomingChatMessage;
    fileNames: string[];
  }): Promise<boolean> {
    const { message, fileNames } = params;
    const client = this.userSignInClient(message);
    if (!client) return false;
    try {
      const signInUrl = await msTeamsUserSignIn.createPendingSignIn({
        tenantId: client.tenantId,
        message,
        access:
          message.metadata?.conversationType === "channel" ? "all" : "own",
      });
      await this.sendActivityToConversation(
        message,
        Activity.fromObject({
          type: ActivityTypes.Message,
          attachments: [
            buildFileSignInCard({
              senderName: message.senderName,
              fileNames,
              signInUrl,
            }),
          ],
        }),
      );
      return true;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Could not post the file sign-in card",
      );
      return false;
    }
  }

  /** Microsoft's sign-in URL for a sign-in card's link, or null once expired. */
  async beginUserSignIn(key: string): Promise<string | null> {
    const client = this.oauthClient();
    if (!client) return null;
    return msTeamsUserSignIn.beginSignIn({ key, client });
  }

  /** Finish a sign-in started from a sign-in card. */
  async completeUserSignIn(params: {
    code: string;
    state: string;
  }): Promise<MsTeamsSignInOutcome> {
    const client = this.oauthClient();
    if (!client) return { status: "failed" };
    return msTeamsUserSignIn.completeSignIn({ ...params, client });
  }

  /** Forget the sender's sign-in. Returns whether they had one. */
  async signOutUser(message: IncomingChatMessage): Promise<boolean> {
    const tenantId = message.metadata?.tenantId;
    if (typeof tenantId !== "string" || !tenantId) return false;
    return msTeamsUserSignIn.signOut({
      tenantId,
      aadObjectId: message.senderId,
    });
  }

  // ===========================================================================
  // Private Methods

  /**
   * The bot's Graph app as an OAuth client, when its credentials are set.
   */
  private oauthClient(): MsTeamsOAuthClient | null {
    const { graphTenantId, graphClientId, graphClientSecret } = this.config;
    if (!graphTenantId || !graphClientId || !graphClientSecret) return null;
    return {
      tenantId: graphTenantId,
      clientId: graphClientId,
      clientSecret: graphClientSecret,
    };
  }

  /**
   * The OAuth client to sign this message's sender in with, or null when
   * group-chat sign-in is off or the sender is from another tenant than the
   * bot's app (which cannot sign them in).
   */
  private userSignInClient(
    message: IncomingChatMessage,
  ): MsTeamsOAuthClient | null {
    if (!this.config.groupChatFileSignIn) return null;
    const client = this.oauthClient();
    const tenantId = message.metadata?.tenantId;
    if (!client || typeof tenantId !== "string") return null;
    return tenantId.toLowerCase() === client.tenantId.toLowerCase()
      ? { ...client, tenantId }
      : null;
  }

  /**
   * Send to the message's conversation: through its live turn when the
   * webhook is still open, else proactively.
   */
  private async sendActivityToConversation(
    message: IncomingChatMessage,
    activity: Activity,
  ): Promise<void> {
    const turnContext = message.metadata?.turnContext;
    if (turnContext instanceof TurnContext) {
      await turnContext.sendActivity(activity);
      return;
    }
    const ref = message.metadata?.conversationReference as
      | ConversationReference
      | undefined;
    if (!this.adapter || !ref) {
      throw new Error("No conversation to send to");
    }
    await this.adapter.continueConversation(
      this.config.appId,
      ref,
      async (context) => {
        await context.sendActivity(activity);
      },
    );
  }

  private async getChannelMessage(
    message: IncomingChatMessage,
  ): Promise<ChatMessage | undefined> {
    const client = this.graphClient;
    if (!client) return undefined;
    const teamId = await this.channelTeamId(message);
    if (!teamId) return undefined;
    const messages = client.teams
      .byTeamId(teamId)
      .channels.byChannelId(message.channelId).messages;
    const rootId = message.threadId;
    const messageId = sourceMessageId(message);
    return rootId && rootId !== messageId
      ? messages
          .byChatMessageId(rootId)
          .replies.byChatMessageId1(messageId)
          .get()
      : messages.byChatMessageId(messageId).get();
  }

  private async channelTeamId(
    message: IncomingChatMessage,
  ): Promise<string | null> {
    return message.workspaceId && isUuid(message.workspaceId)
      ? message.workspaceId
      : this.lookupTeamIdFromChannel(
          message.channelId,
          message.workspaceId || undefined,
        );
  }

  /**
   * A channel message's files, with file sign-in on. Until the sender has
   * signed in for channel files, the app's site grant is tried, and a file it
   * is denied comes back as `sign_in_required` only when a sign-in could read
   * it. Once they have, files in the channel's own folder are read with their
   * token, and any other file still with the app's grant.
   */
  private async downloadChannelFilesAsSender(params: {
    message: IncomingChatMessage;
    files: TeamsFileAttachment[];
    client: MsTeamsOAuthClient;
  }): Promise<ThreadFileOutcome[]> {
    const { message, files, client } = params;
    const userAccessToken = await msTeamsUserSignIn.getAccessToken({
      tenantId: client.tenantId,
      aadObjectId: message.senderId,
      client,
      access: "all",
    });
    if (!userAccessToken) {
      const folderWebUrl = await this.knownChannelFolderWebUrl(message);
      return this.downloadTeamsFiles(files, undefined, {
        signInCanRead: (fileUrl) =>
          isOneDriveUrl(fileUrl) ||
          !folderWebUrl ||
          itemPathWithin(fileUrl, folderWebUrl) !== null,
      });
    }
    const channelFolder = await this.getChannelFilesFolder({
      message,
      accessToken: userAccessToken,
    });
    if (channelFolder) {
      await this.rememberChannelFolderWebUrl({
        message,
        webUrl: channelFolder.webUrl,
      });
    }
    return this.downloadTeamsFiles(files, undefined, {
      userAccessToken,
      channelFolder: channelFolder ?? undefined,
    });
  }

  /**
   * The page URL of the channel's files folder, as last seen through a
   * sender's sign-in. The app's own `Sites.Selected` grant cannot look it
   * up, so before anyone in the channel has signed in it is unknown.
   */
  private async knownChannelFolderWebUrl(
    message: IncomingChatMessage,
  ): Promise<string | null> {
    const teamId = await this.channelTeamId(message);
    if (!teamId) return null;
    return (
      (await cacheManager.get<string>(
        channelFolderCacheKey(teamId, message.channelId),
      )) ?? null
    );
  }

  private async rememberChannelFolderWebUrl(params: {
    message: IncomingChatMessage;
    webUrl: string;
  }): Promise<void> {
    const teamId = await this.channelTeamId(params.message);
    if (!teamId) return;
    try {
      await cacheManager.set(
        channelFolderCacheKey(teamId, params.message.channelId),
        params.webUrl,
        CHANNEL_FOLDER_CACHE_TTL_MS,
      );
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Could not remember the channel's files folder",
      );
    }
  }

  /**
   * The channel's files folder, as the signed-in sender sees it. Teams keeps
   * a file sent in a channel there, in its team's (or private channel's)
   * SharePoint site.
   */
  private async getChannelFilesFolder(params: {
    message: IncomingChatMessage;
    accessToken: string;
  }): Promise<ChannelFilesFolder | null> {
    const teamId = await this.channelTeamId(params.message);
    if (!teamId) return null;
    try {
      const response = await fetch(
        `${GRAPH_V1}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(params.message.channelId)}/filesFolder`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } },
      );
      if (!response.ok) {
        logger.info(
          { status: response.status },
          "[MSTeamsProvider] The sender's sign-in could not open the channel's files folder",
        );
        return null;
      }
      const folder = (await response.json()) as {
        id?: string;
        webUrl?: string;
        parentReference?: { driveId?: string };
      };
      const driveId = folder.parentReference?.driveId;
      if (!folder.id || !folder.webUrl || !driveId) return null;
      return { driveId, folderId: folder.id, webUrl: folder.webUrl };
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Could not look up the channel's files folder",
      );
      return null;
    }
  }

  /**
   * Fetch a file shared from SharePoint or OneDrive. With the sender's token,
   * a file in the channel's own folder or in the sender's own OneDrive is
   * read as them; anything else only with the app's site grant.
   */
  private async fetchReferencedFile(params: {
    fileUrl: string;
    userAccessToken?: string;
    channelFolder?: ChannelFilesFolder;
  }): Promise<Response> {
    const { fileUrl, userAccessToken, channelFolder } = params;
    if (userAccessToken) {
      const folderPath =
        channelFolder && itemPathWithin(fileUrl, channelFolder.webUrl);
      if (channelFolder && folderPath) {
        // Follow only validated download redirects, dropping credentials across origins.
        return fetchTeamsFile(
          `${GRAPH_V1}/drives/${encodeURIComponent(channelFolder.driveId)}/items/${encodeURIComponent(channelFolder.folderId)}:/${encodeGraphPath(folderPath)}:/content`,
          { headers: { Authorization: `Bearer ${userAccessToken}` } },
        );
      }
      if (isOneDriveUrl(fileUrl)) {
        return this.fetchOneDriveFileAsUser({
          fileUrl,
          accessToken: userAccessToken,
        });
      }
    }
    return this.fetchSharePointFile(fileUrl);
  }

  /**
   * Fetch a SharePoint or OneDrive file by its page URL through Graph. The
   * URL is resolved to its site and document library rather than through
   * `/shares`, so a `Sites.Selected` grant on that one site is enough.
   * Failures come back as an error response, for the caller's skip handling.
   */
  private async fetchSharePointFile(fileUrl: string): Promise<Response> {
    const token = await this.getGraphToken();
    if (!token) return new Response(null, { status: 401 });
    const headers = { Authorization: `Bearer ${token}` };
    const location = await this.locateSharePointFile({ fileUrl, headers });
    if ("status" in location) {
      if (location.status === 401 || location.status === 403) {
        logger.warn(
          { host: safeHostname(fileUrl), status: location.status },
          "[MSTeamsProvider] Graph denied a Teams file. Grant the app Sites.Selected and read access to this site",
        );
      }
      return new Response(null, { status: location.status });
    }
    // Follow only validated download redirects, dropping credentials across origins.
    return fetchTeamsFile(
      `${GRAPH_V1}/drives/${encodeURIComponent(location.driveId)}/root:/${encodeGraphPath(location.itemPath)}:/content`,
      { headers },
    );
  }

  /**
   * Fetch a file from the signed-in sender's own OneDrive with their delegated
   * token. `Files.Read` reaches only `/me/drive`, so the file's page URL is
   * matched against that drive's URL; a file in anyone else's OneDrive is
   * not found.
   */
  private async fetchOneDriveFileAsUser(params: {
    fileUrl: string;
    accessToken: string;
  }): Promise<Response> {
    const headers = { Authorization: `Bearer ${params.accessToken}` };
    const driveResponse = await fetch(
      `${GRAPH_V1}/me/drive?$select=id,webUrl`,
      {
        headers,
      },
    );
    if (!driveResponse.ok) {
      return new Response(null, { status: driveResponse.status });
    }
    const drive = (await driveResponse.json()) as {
      id?: string;
      webUrl?: string;
    };
    if (!drive.id || !drive.webUrl) return new Response(null, { status: 404 });
    const itemPath = itemPathWithin(params.fileUrl, drive.webUrl);
    if (!itemPath) {
      logger.info(
        { host: safeHostname(params.fileUrl) },
        "[MSTeamsProvider] A shared file is not in its sender's OneDrive",
      );
      return new Response(null, { status: 404 });
    }
    // Follow only validated download redirects, dropping credentials across origins.
    return fetchTeamsFile(
      `${GRAPH_V1}/drives/${encodeURIComponent(drive.id)}/root:/${encodeGraphPath(itemPath)}:/content`,
      { headers },
    );
  }

  private async locateSharePointFile(params: {
    fileUrl: string;
    headers: Record<string, string>;
  }): Promise<{ driveId: string; itemPath: string[] } | { status: number }> {
    const url = new URL(params.fileUrl);
    const segments = sharePointFileSegments(url.pathname);
    // `/sites/<name>`, `/teams/<name>` or `/personal/<user>`, then the
    // library, then the file.
    if (segments.length < 4) return { status: 404 };
    const sitePath = segments.slice(0, 2);
    const cacheKey = `${url.hostname}/${sitePath.join("/")}`;
    let drives = this.sharePointDriveCache.get(cacheKey);
    if (!drives) {
      const siteResponse = await fetch(
        `${GRAPH_V1}/sites/${url.hostname}:/${encodeGraphPath(sitePath)}?$select=id`,
        { headers: params.headers },
      );
      if (!siteResponse.ok) return { status: siteResponse.status };
      const site = (await siteResponse.json()) as { id?: string };
      if (!site.id) return { status: 404 };
      const drivesResponse = await fetch(
        `${GRAPH_V1}/sites/${encodeURIComponent(site.id)}/drives?$select=id,webUrl`,
        { headers: params.headers },
      );
      if (!drivesResponse.ok) return { status: drivesResponse.status };
      const body = (await drivesResponse.json()) as {
        value?: Array<{ id?: string; webUrl?: string }>;
      };
      drives = (body.value ?? []).flatMap((drive) =>
        drive.id && drive.webUrl
          ? [
              {
                id: drive.id,
                segments: pathSegments(new URL(drive.webUrl).pathname),
              },
            ]
          : [],
      );
      this.sharePointDriveCache.set(cacheKey, drives);
    }
    // The library whose URL is the longest prefix of the file's URL.
    const drive = drives
      .filter((candidate) =>
        candidate.segments.every((segment, i) => segments[i] === segment),
      )
      .sort((a, b) => b.segments.length - a.segments.length)[0];
    if (!drive || drive.segments.length >= segments.length) {
      return { status: 404 };
    }
    return {
      driveId: drive.id,
      itemPath: segments.slice(drive.segments.length),
    };
  }

  private sharePointDriveCache = new LRUCacheManager<
    Array<{ id: string; segments: string[] }>
  >({
    maxSize: CHATOPS_TEAM_CACHE.MAX_SIZE,
    defaultTtl: CHATOPS_TEAM_CACHE.TTL_MS,
  });

  /**
   * Hold the message's files until the agent is picked. The card carries only
   * the returned key: Teams echoes card data back from the client, so file
   * references placed in it could be swapped for another conversation's.
   */
  private async stashAgentSelectionAttachments(
    message: IncomingChatMessage,
  ): Promise<string | undefined> {
    if (!message.attachments?.length) return undefined;
    const key = randomUUID();
    const pending: PendingAgentSelectionAttachments = {
      senderId: message.senderId,
      channelId: message.channelId,
      attachments: message.attachments,
    };
    try {
      await cacheManager.set(
        `${CacheKey.TeamsAgentSelectionAttachments}-${key}`,
        pending,
        AGENT_SELECTION_ATTACHMENTS_TTL_MS,
      );
      return key;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Could not hold attachments for the agent-selection replay",
      );
      return undefined;
    }
  }

  /**
   * Download Teams file attachments and convert to A2AAttachment format.
   *
   * Returns exactly one outcome per input file, positionally aligned with
   * `files` — the delivered attachment or the reason it was dropped — so
   * callers can attribute every skip to the message the file came from.
   *
   * Authentication: Files uploaded directly in Teams chat use pre-authenticated Azure
   * Blob Storage URLs. Files shared from SharePoint/OneDrive may require a Bearer token.
   * When the contentUrl hostname matches the Bot Framework serviceUrl, we authenticate
   * using client credentials (appId/appSecret) to obtain a Bot Connector token.
   * Images pasted inline into a message reach thread history only as Graph
   * hosted-content URLs, which take the Graph app token instead.
   */
  private async downloadTeamsFiles(
    files: TeamsFileAttachment[],
    serviceUrl?: string,
    options?: {
      /**
       * The sender's delegated token, for files in their own OneDrive or in
       * `channelFolder`.
       */
      userAccessToken?: string;
      channelFolder?: ChannelFilesFolder;
      /**
       * Whether the sender's sign-in could read a shared file. One Graph
       * denies comes back as `sign_in_required` then, not `download_failed`.
       */
      signInCanRead?: (fileUrl: string) => boolean;
    },
  ): Promise<ThreadFileOutcome[]> {
    if (files.length === 0) return [];

    const outcomes: ThreadFileOutcome[] = [];
    const skip = (skipped: SkippedAttachment): void => {
      outcomes.push({ status: "skipped", skipped });
    };
    let totalSize = 0;
    let deliveredCount = 0;
    // Once the combined budget is spent, every remaining file is recorded as
    // over-budget rather than silently dropped (the old code `break`-ed here).
    let budgetExhausted = false;

    // Lazily obtain a Bot Connector token when needed for authenticated downloads
    let botToken: string | null = null;

    for (const [index, attachment] of files.entries()) {
      // Anything past the per-message cap is dropped from processing; record
      // it rather than letting it vanish silently.
      if (index >= CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE) {
        skip({
          name: attachment.name,
          sizeBytes: attachment.size,
          reason: "too_many",
        });
        continue;
      }

      if (budgetExhausted) {
        skip({
          name: attachment.name,
          sizeBytes: attachment.size,
          reason: "total_limit_reached",
        });
        continue;
      }

      // SSRF protection: only allow downloads from known Microsoft domains
      if (!isAllowedTeamsFileHost(attachment.contentUrl, serviceUrl)) {
        logger.warn(
          {
            name: attachment.name,
            host: safeHostname(attachment.contentUrl),
          },
          "[MSTeamsProvider] Skipping attachment from unexpected domain",
        );
        skip({
          name: attachment.name,
          sizeBytes: attachment.size,
          reason: "download_failed",
        });
        continue;
      }

      try {
        const isSharePointReference =
          attachment.contentType === GRAPH_REFERENCE_ATTACHMENT ||
          (!attachment.preAuthenticated &&
            isSharePointFilePage(attachment.contentUrl));
        if (
          isSharePointReference &&
          !isSharePointFilePage(attachment.contentUrl)
        ) {
          logger.warn(
            {
              name: attachment.name,
              hostname: safeHostname(attachment.contentUrl),
            },
            "[MSTeamsProvider] Skipping unsupported file reference URL",
          );
          skip({ name: attachment.name, reason: "download_failed" });
          continue;
        }
        // Determine if the URL needs authentication (same host as serviceUrl)
        const headers: Record<string, string> = {};
        if (isSharePointReference) {
          // Resolved below through Graph; the page URL itself is not fetchable.
        } else if (isGraphUrl(attachment.contentUrl)) {
          const graphToken = await this.getGraphToken();
          if (graphToken) {
            headers.Authorization = `Bearer ${graphToken}`;
          }
        } else if (
          serviceUrl &&
          needsBotAuth(attachment.contentUrl, serviceUrl)
        ) {
          if (!botToken) {
            botToken = await this.getBotConnectorToken();
          }
          if (botToken) {
            headers.Authorization = `Bearer ${botToken}`;
          }
        }

        const response = isSharePointReference
          ? await this.fetchReferencedFile({
              fileUrl: attachment.contentUrl,
              userAccessToken: options?.userAccessToken,
              channelFolder: options?.channelFolder,
            })
          : await fetchTeamsFile(
              attachment.contentUrl,
              { headers },
              serviceUrl,
            );

        if (!response.ok) {
          logger.warn(
            {
              name: attachment.name,
              contentType: attachment.contentType,
              status: response.status,
            },
            "[MSTeamsProvider] Failed to download attachment",
          );
          const denied = response.status === 401 || response.status === 403;
          skip({
            name: attachment.name,
            sizeBytes: attachment.size,
            reason:
              isSharePointReference &&
              denied &&
              options?.signInCanRead?.(attachment.contentUrl)
                ? "sign_in_required"
                : "download_failed",
          });
          continue;
        }

        // Pre-check Content-Length to avoid buffering oversized files
        const contentLength = Number.parseInt(
          response.headers.get("content-length") || "0",
          10,
        );
        if (
          contentLength > 0 &&
          contentLength > CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENT_SIZE
        ) {
          logger.info(
            { name: attachment.name, contentLength },
            "[MSTeamsProvider] Skipping oversized attachment (Content-Length)",
          );
          skip({
            name: attachment.name,
            sizeBytes: attachment.size || contentLength,
            reason: "too_large",
          });
          continue;
        }

        const buffer = Buffer.from(await response.arrayBuffer());

        // Skip files that exceed individual size limit
        if (buffer.length > CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENT_SIZE) {
          logger.info(
            {
              name: attachment.name,
              size: buffer.length,
              maxSize: CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENT_SIZE,
            },
            "[MSTeamsProvider] Skipping attachment exceeding size limit",
          );
          skip({
            name: attachment.name,
            sizeBytes: buffer.length,
            reason: "too_large",
          });
          continue;
        }

        // Skip if total size would exceed limit
        if (
          totalSize + buffer.length >
          CHATOPS_ATTACHMENT_LIMITS.MAX_TOTAL_ATTACHMENTS_SIZE
        ) {
          logger.info(
            {
              name: attachment.name,
              totalSize,
              maxTotalSize:
                CHATOPS_ATTACHMENT_LIMITS.MAX_TOTAL_ATTACHMENTS_SIZE,
            },
            "[MSTeamsProvider] Total attachments size limit reached",
          );
          skip({
            name: attachment.name,
            sizeBytes: buffer.length,
            reason: "total_limit_reached",
          });
          budgetExhausted = true;
          continue;
        }

        totalSize += buffer.length;
        deliveredCount++;
        // Resolve content type: prefer HTTP header when specific, fall back to
        // attachment metadata, and detect from magic bytes as last resort when
        // both are generic (e.g. "application/octet-stream" or "image/*").
        const httpContentType =
          response.headers.get("content-type")?.split(";")[0]?.trim() || "";
        const isGenericContentType = (ct: string) =>
          !ct || ct === "application/octet-stream" || ct.includes("*");
        // A SharePoint reference names no media type; its extension does.
        const declaredContentType = isSharePointReference
          ? mimeFromExtension(attachment.name ?? "")
          : attachment.contentType;
        const resolvedContentType = !isGenericContentType(httpContentType)
          ? httpContentType
          : !isGenericContentType(declaredContentType)
            ? declaredContentType
            : detectImageType(buffer);
        outcomes.push({
          status: "delivered",
          attachment: {
            contentType: resolvedContentType,
            contentBase64: buffer.toString("base64"),
            name: attachment.name,
          },
        });

        logger.debug(
          {
            name: attachment.name,
            contentType: attachment.contentType,
            size: buffer.length,
          },
          "[MSTeamsProvider] Downloaded Teams attachment",
        );
      } catch (error) {
        logger.warn(
          { name: attachment.name, error: errorMessage(error) },
          "[MSTeamsProvider] Error downloading attachment",
        );
        skip({
          name: attachment.name,
          sizeBytes: attachment.size,
          reason: "download_failed",
        });
      }
    }

    if (deliveredCount > 0) {
      logger.info(
        {
          fileCount: deliveredCount,
          totalSize,
          originalCount: files.length,
        },
        "[MSTeamsProvider] Downloaded attachments from Teams message",
      );
    }

    return outcomes;
  }

  /**
   * Graph app token for hosted-content downloads. The credential caches and
   * refreshes the token itself, so this does not hold one.
   */
  private async getGraphToken(): Promise<string | null> {
    if (!this.graphCredential) return null;
    try {
      const accessToken =
        await this.graphCredential.getToken(GRAPH_DEFAULT_SCOPE);
      return accessToken?.token ?? null;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Error obtaining Graph token for attachment download",
      );
      return null;
    }
  }

  /**
   * Obtain a Bot Connector token via OAuth2 client credentials grant.
   * Used to authenticate downloads from the Bot Framework service URL.
   * Cached for 50 minutes (tokens expire after 60 minutes).
   */
  private botConnectorTokenCache: { token: string; expiresAt: number } | null =
    null;

  private async getBotConnectorToken(): Promise<string | null> {
    // Return cached token if still valid (with 10-minute safety margin)
    if (
      this.botConnectorTokenCache &&
      Date.now() < this.botConnectorTokenCache.expiresAt
    ) {
      return this.botConnectorTokenCache.token;
    }

    const { appId, appSecret, tenantId } = this.config;
    if (!appId || !appSecret) return null;

    const tokenTenant = tenantId || "botframework.com";
    const tokenUrl = `https://login.microsoftonline.com/${tokenTenant}/oauth2/v2.0/token`;

    try {
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: appId,
          client_secret: appSecret,
          scope: "https://api.botframework.com/.default",
        }),
      });

      if (!response.ok) {
        logger.warn(
          { status: response.status },
          "[MSTeamsProvider] Failed to obtain Bot Connector token for attachment download",
        );
        return null;
      }

      const data = (await response.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      const token = data.access_token ?? null;

      if (token) {
        // Cache with 10-minute safety margin before expiry (default 60 min)
        const expiresInMs = ((data.expires_in ?? 3600) - 600) * 1000;
        this.botConnectorTokenCache = {
          token,
          expiresAt: Date.now() + expiresInMs,
        };
      }

      return token;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[MSTeamsProvider] Error obtaining Bot Connector token",
      );
      return null;
    }
  }

  // ===========================================================================

  private async fetchGroupChatHistory(
    params: ThreadHistoryParams,
    limit: number,
  ): Promise<ChatMessage[]> {
    const client = this.graphClient;
    if (!client) return [];

    const chatMessages = client.chats.byChatId(params.channelId).messages;

    // For thread replies, fetch parent message and attempt to get replies
    if (params.threadId && !params.threadId.includes("@thread")) {
      const parentMessage = await chatMessages
        .byChatMessageId(params.threadId)
        .get();

      try {
        const repliesResponse = await chatMessages
          .byChatMessageId(params.threadId)
          .replies.get({ queryParameters: { top: limit - 1 } });
        return [parentMessage, ...(repliesResponse?.value || [])].filter(
          (msg): msg is ChatMessage => msg !== undefined,
        );
      } catch (error) {
        // /replies endpoint not supported for group chats - use parent message only
        logger.warn(
          { error: errorMessage(error), threadId: params.threadId },
          "[MSTeamsProvider] Thread replies unavailable for group chat (API limitation)",
        );
        return parentMessage ? [parentMessage] : [];
      }
    }

    // No thread - fetch recent messages
    const response = await chatMessages.get({
      queryParameters: { top: limit },
    });
    return response?.value || [];
  }

  private async fetchTeamChannelHistory(
    params: ThreadHistoryParams,
    limit: number,
  ): Promise<ChatMessage[]> {
    const client = this.graphClient;
    if (!client || !params.workspaceId) return [];

    const channelMessages = client.teams
      .byTeamId(params.workspaceId)
      .channels.byChannelId(params.channelId).messages;

    const isThreadReply =
      params.threadId &&
      params.threadId !== params.channelId &&
      !params.threadId.includes("@thread");

    if (isThreadReply) {
      const messageBuilder = channelMessages.byChatMessageId(params.threadId);
      try {
        const [parentResponse, repliesResponse] = await Promise.all([
          messageBuilder.get(),
          messageBuilder.replies.get({ queryParameters: { top: limit - 1 } }),
        ]);
        return [parentResponse, ...(repliesResponse?.value || [])].filter(
          (msg): msg is ChatMessage => msg !== undefined,
        );
      } catch (error) {
        logger.warn(
          { error: errorMessage(error), threadId: params.threadId },
          "[MSTeamsProvider] Failed to fetch thread, falling back to replies only",
        );
        const response = await messageBuilder.replies.get({
          queryParameters: { top: limit },
        });
        return response?.value || [];
      }
    }

    const response = await channelMessages.get({
      queryParameters: { top: limit },
    });
    return response?.value || [];
  }

  private convertToThreadMessages(
    messages: ChatMessage[],
    excludeMessageId?: string,
  ): ChatThreadMessage[] {
    const botAppId = this.config.appId;

    return (
      messages
        .filter((msg) => msg.id && msg.id !== excludeMessageId)
        .map((msg) => {
          const isUserMessage = Boolean(msg.from?.user);

          // Extract file attachment metadata from Graph API ChatMessage.attachments,
          // plus images pasted inline: Graph lists those only in the HTML body.
          const files: ChatThreadMessageFile[] = [
            ...(msg.attachments ?? [])
              .filter(
                (a) =>
                  a.contentUrl &&
                  a.contentType &&
                  !a.contentType.startsWith("application/vnd.microsoft.card."),
              )
              .map((a) => ({
                url: a.contentUrl as string,
                mimetype: a.contentType as string,
                name: a.name ?? undefined,
              })),
            ...extractHostedContentImages(msg.body?.content ?? undefined),
          ];

          return {
            messageId: msg.id as string,
            senderId: isUserMessage
              ? msg.from?.user?.id || "unknown"
              : msg.from?.application?.id || "unknown",
            senderName: isUserMessage
              ? msg.from?.user?.displayName || "Unknown"
              : msg.from?.application?.displayName || "App",
            text: extractMessageText(
              msg.body?.content ?? undefined,
              msg.attachments ?? undefined,
            ),
            timestamp: msg.createdDateTime
              ? new Date(msg.createdDateTime)
              : new Date(),
            isFromBot:
              msg.from?.user?.id === botAppId ||
              msg.from?.application?.id === botAppId,
            ...(files.length > 0 && { files }),
          };
        })
        // Keep text-less USER messages that carry files: a screenshot posted
        // alone is a turn the model must know about — its file is either
        // delivered or surfaced as skipped by the manager. Bot file-only
        // messages stay filtered: the manager never downloads bot files, so
        // retaining them would render a turn with no file and no skip note.
        .filter(
          (msg) =>
            msg.text.trim().length > 0 ||
            (!msg.isFromBot && (msg.files?.length ?? 0) > 0),
        )
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
    );
  }
}

export default MSTeamsProvider;

// =============================================================================
// Internal Helpers
// =============================================================================

interface PendingAgentSelectionAttachments {
  senderId: string;
  channelId: string;
  attachments: A2AAttachment[];
}

/** How long an unanswered agent-selection card can still replay its files. */
const AGENT_SELECTION_ATTACHMENTS_TTL_MS = 60 * 60 * 1000;

/** A Teams attachment that points at a downloadable file (not a card). */
interface TeamsFileAttachment {
  contentType: string;
  contentUrl: string;
  name?: string;
  size?: number;
  /** Teams supplied a signed download URL rather than a SharePoint page. */
  preAuthenticated?: boolean;
}

/**
 * Keep only file/image attachments (skip Adaptive Cards, hero cards, and
 * entries without a download URL).
 */
function filterTeamsFileAttachments(
  attachments?: Array<{
    contentType?: string;
    contentUrl?: string;
    content?: unknown;
    name?: string;
  }>,
): TeamsFileAttachment[] {
  return (attachments ?? []).flatMap((a): TeamsFileAttachment[] => {
    // A file sent in a 1:1 chat is uploaded to the sender's OneDrive. Its
    // `contentUrl` is the SharePoint page, which the bot cannot open; the
    // pre-signed `downloadUrl` returns the bytes without any credential.
    if (a.contentType === TEAMS_FILE_DOWNLOAD_INFO) {
      const downloadUrl = readDownloadUrl(a.content);
      return downloadUrl
        ? [
            {
              contentType: mimeFromExtension(a.name ?? ""),
              contentUrl: downloadUrl,
              name: a.name,
              preAuthenticated: true,
            },
          ]
        : [];
    }
    return a.contentUrl &&
      a.contentType &&
      !a.contentType.startsWith("application/vnd.microsoft.card.")
      ? [{ contentType: a.contentType, contentUrl: a.contentUrl, name: a.name }]
      : [];
  });
}

const TEAMS_FILE_DOWNLOAD_INFO =
  "application/vnd.microsoft.teams.file.download.info";

function readDownloadUrl(content: unknown): string | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const downloadUrl = (content as { downloadUrl?: unknown }).downloadUrl;
  return typeof downloadUrl === "string" ? downloadUrl : undefined;
}

function cleanBotMention(text: string, botName?: string): string {
  let cleaned = text.replace(/<at>.*?<\/at>/gi, "").trim();
  if (botName) {
    const escapedName = escapeRegExp(botName);
    cleaned = cleaned
      .replace(new RegExp(`@${escapedName}\\s*`, "gi"), "")
      .trim();
  }
  return cleaned;
}

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check if a content URL likely needs Bot Framework authentication.
 * URLs hosted on the same domain as the Bot Framework serviceUrl
 * (e.g., smba.trafficmanager.net) require a Bot Connector token.
 * Azure Blob Storage URLs (*.blob.core.windows.net) are pre-authenticated.
 */
function needsBotAuth(contentUrl: string, serviceUrl: string): boolean {
  try {
    const contentHost = new URL(contentUrl).hostname;
    const serviceHost = new URL(serviceUrl).hostname;
    return contentHost === serviceHost;
  } catch {
    return false;
  }
}

/**
 * Extract thread message ID from Teams activity.
 * Teams format: "channelId;messageid=messageId" for thread replies.
 *
 * Prefers replyToId, which on a normal message points at the thread root. For
 * REACTION activities replyToId instead points at the reacted message, so the
 * reaction path uses extractThreadIdFromConversationId directly instead.
 */
function extractThreadId(activity: {
  conversation?: { id?: string };
  replyToId?: string;
}): string | undefined {
  if (activity.replyToId) {
    return activity.replyToId;
  }
  return extractThreadIdFromConversationId(activity.conversation?.id);
}

/** Whether an activity belongs to a team channel, the only Teams surface with reply threads. */
function isTeamsChannel(activity: {
  conversation?: { conversationType?: string };
}): boolean {
  return activity.conversation?.conversationType === "channel";
}

/** The `;messageid=<root>` thread id encoded in a Teams conversation id, if any. */
function extractThreadIdFromConversationId(
  conversationId?: string,
): string | undefined {
  return conversationId?.match(/;messageid=(\d+)/)?.[1];
}

/** A Teams conversation id with any `;messageid=...` thread suffix removed. */
function stripThreadSuffix(conversationId?: string): string | undefined {
  return conversationId?.split(";messageid=")[0] || undefined;
}

/**
 * Extract text from message body and/or Adaptive Card attachments.
 */
function extractMessageText(
  bodyContent?: string,
  attachments?: ChatMessageAttachment[],
): string {
  const parts: string[] = [];

  if (bodyContent) {
    const cleanedBody = stripHtmlTags(bodyContent).trim();
    if (cleanedBody) parts.push(cleanedBody);
  }

  if (attachments?.length) {
    for (const attachment of attachments) {
      if (
        attachment.contentType === "application/vnd.microsoft.card.adaptive" &&
        attachment.content
      ) {
        try {
          const card =
            typeof attachment.content === "string"
              ? JSON.parse(attachment.content)
              : attachment.content;
          const cardText = extractAdaptiveCardText(card);
          if (cardText) parts.push(cardText);
        } catch {
          if (typeof attachment.content === "string") {
            parts.push(attachment.content);
          }
        }
      }
    }
  }

  return parts.join("\n\n");
}

function extractAdaptiveCardText(element: unknown): string {
  if (!element || typeof element !== "object") return "";

  const parts: string[] = [];
  const el = element as Record<string, unknown>;

  if (el.type === "TextBlock" && typeof el.text === "string") {
    parts.push(el.text);
  }

  if (el.type === "FactSet" && Array.isArray(el.facts)) {
    for (const fact of el.facts as { title?: string; value?: string }[]) {
      if (fact.title && fact.value) {
        parts.push(`${fact.title}: ${fact.value}`);
      }
    }
  }

  for (const key of ["body", "items", "columns"] as const) {
    if (Array.isArray(el[key])) {
      for (const item of el[key] as unknown[]) {
        const text = extractAdaptiveCardText(item);
        if (text) parts.push(text);
      }
    }
  }

  return parts.join("\n");
}

function normalizeTeamsId(id: string): string {
  return id.replace(/^28:/, "").toLowerCase();
}

/** Display names of @mentioned participants other than the bot itself. */
function extractMentionedOthers(activity: {
  recipient?: { id?: string };
  entities?: Array<{
    type?: string;
    mentioned?: { id?: string; name?: string };
  }>;
}): string[] {
  const botId = activity.recipient?.id;
  const names = (activity.entities ?? [])
    .filter(
      (e) =>
        e?.type === "mention" &&
        e.mentioned?.id != null &&
        (botId == null ||
          normalizeTeamsId(e.mentioned.id) !== normalizeTeamsId(botId)),
    )
    .map((e) => e.mentioned?.name)
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
}

/**
 * SSRF protection: only allow Teams file downloads from known Microsoft domains.
 * Accepts Azure Blob Storage, SharePoint, and the Bot Framework service URL host.
 */
function isAllowedTeamsFileHost(
  contentUrl: string,
  serviceUrl?: string,
): boolean {
  try {
    const parsed = new URL(contentUrl);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return false;
    }
    const hostname = parsed.hostname;
    if (
      hostname.endsWith(".blob.core.windows.net") ||
      hostname.endsWith(".files.1drv.com") ||
      hostname.endsWith(".sharepoint.com") ||
      isGraphUrl(contentUrl)
    ) {
      return true;
    }
    // Also allow the Bot Framework serviceUrl host (e.g., smba.trafficmanager.net)
    if (serviceUrl) {
      const serviceHost = new URL(serviceUrl).hostname;
      if (hostname === serviceHost) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Validate every content redirect before following it; tokens stay on their origin. */
async function fetchTeamsFile(
  initialUrl: string,
  options: { headers: Record<string, string> },
  serviceUrl?: string,
): Promise<Response> {
  let url = initialUrl;
  let headers = options.headers;
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!isAllowedTeamsFileHost(url, serviceUrl)) {
      return new Response(null, { status: 400 });
    }
    const response = await fetch(url, { headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects === 5)
      return new Response(null, { status: 400 });
    const next = new URL(location, url);
    if (next.origin !== new URL(url).origin) headers = {};
    url = next.href;
  }
  return new Response(null, { status: 400 });
}

/** Office's direct sharing links wrap the server-relative file path in /:x:/r/. */
function sharePointFileSegments(pathname: string): string[] {
  const segments = pathSegments(pathname);
  return /^:[a-z]:$/i.test(segments[0] ?? "") && segments[1] === "r"
    ? segments.slice(2)
    : segments;
}

/**
 * A file's path inside a folder or library, given both page URLs, or null
 * when the file is not inside it.
 */
function itemPathWithin(
  fileUrl: string,
  containerUrl: string,
): string[] | null {
  try {
    const file = new URL(fileUrl);
    const container = new URL(containerUrl);
    const fileSegments = sharePointFileSegments(file.pathname);
    const containerSegments = pathSegments(container.pathname);
    const inside =
      file.hostname.toLowerCase() === container.hostname.toLowerCase() &&
      fileSegments.length > containerSegments.length &&
      containerSegments.every(
        (segment, i) =>
          fileSegments[i]?.toLowerCase() === segment.toLowerCase(),
      );
    return inside ? fileSegments.slice(containerSegments.length) : null;
  } catch {
    return null;
  }
}

/** A channel's files folder in its team's SharePoint document library. */
interface ChannelFilesFolder {
  driveId: string;
  folderId: string;
  webUrl: string;
}

/** A renamed channel moves its folder; a sender's next sign-in relearns it. */
const CHANNEL_FOLDER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function channelFolderCacheKey(
  teamId: string,
  channelId: string,
): AllowedCacheKey {
  return `${CacheKey.TeamsChannelFilesFolder}-${teamId}:${channelId}`;
}

/** A document page needs Graph; signed download URLs must stay untouched. */
function isSharePointFilePage(value: string): boolean {
  try {
    const url = new URL(value);
    const segments = sharePointFileSegments(url.pathname);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname.endsWith(".sharepoint.com") &&
      ["sites", "teams", "personal"].includes(segments[0]?.toLowerCase()) &&
      segments.length >= 4 &&
      !url.searchParams.has("tempauth")
    );
  } catch {
    return false;
  }
}

const GRAPH_DEFAULT_SCOPE = "https://graph.microsoft.com/.default";

const GRAPH_V1 = "https://graph.microsoft.com/v1.0";

/** How Graph lists a file shared in a Teams message: a link to SharePoint. */
const GRAPH_REFERENCE_ATTACHMENT = "reference";

/** The shape of a Teams message id: its epoch-millisecond timestamp. */
const TEAMS_MESSAGE_ID = /^\d+$/;

/**
 * A personal OneDrive (`<tenant>-my.sharepoint.com/personal/<user>/...`),
 * where Teams keeps the files sent in group chats.
 */
function isOneDriveUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase().endsWith("-my.sharepoint.com") &&
      pathSegments(parsed.pathname)[0]?.toLowerCase() === "personal"
    );
  } catch {
    return false;
  }
}

/**
 * The Teams id of the message as Graph knows it. A message answered again
 * after its sender signed in carries a replay id of its own.
 */
function sourceMessageId(message: IncomingChatMessage): string {
  const source = message.metadata?.sourceMessageId;
  return typeof source === "string" && source ? source : message.messageId;
}

/**
 * The card that asks a channel or group-chat sender to sign in. Its button
 * opens Archestra's sign-in link in the browser.
 */
function buildFileSignInCard(params: {
  senderName: string;
  fileNames: string[];
  signInUrl: string;
}): { contentType: string; content: Record<string, unknown> } {
  const names = params.fileNames.filter(Boolean);
  const files =
    names.length === 0
      ? "the file you shared"
      : names.length === 1
        ? `**${names[0]}**`
        : `the ${names.length} files you shared`;
  return {
    contentType: "application/vnd.microsoft.card.adaptive",
    content: {
      type: "AdaptiveCard",
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      version: "1.4",
      body: [
        {
          type: "TextBlock",
          text: `${params.senderName}, sign in so I can read ${files}`,
          weight: "Bolder",
          wrap: true,
        },
        {
          type: "TextBlock",
          text: "I can only open this with your permission. Sign in once with your Microsoft account and I'll answer this message right after. I see only files you can already open, and only the ones you share with me.",
          wrap: true,
          spacing: "Small",
        },
      ],
      actions: [
        {
          type: "Action.OpenUrl",
          title: "Sign in with Microsoft",
          url: params.signInUrl,
        },
      ],
    },
  };
}

/** Channels and group chats keep files in SharePoint, reachable via Graph. */
function isGraphFileConversation(conversationType?: string): boolean {
  return conversationType === "channel" || conversationType === "groupChat";
}

function pathSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
}

function encodeGraphPath(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

/** An https URL on the Microsoft Graph host, the only one the Graph token may reach. */
function isGraphUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" && parsed.hostname === "graph.microsoft.com"
    );
  } catch {
    return false;
  }
}

/**
 * Images pasted inline into a message, read from its Graph HTML body. Graph
 * never lists them in `attachments`: each is an `<img>` pointing at the
 * message's hosted content, so thread history would otherwise drop them.
 */
function extractHostedContentImages(html?: string): ChatThreadMessageFile[] {
  if (!html) return [];
  const files: ChatThreadMessageFile[] = [];
  for (const match of html.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/gi)) {
    const url = match[1].replaceAll("&amp;", "&");
    if (isGraphUrl(url) && HOSTED_CONTENT_PATH.test(new URL(url).pathname)) {
      files.push({ url, mimetype: "image/*" });
    }
  }
  return files;
}

const HOSTED_CONTENT_PATH = /\/hostedContents\/[^/]+\/\$value$/;

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "invalid-url";
  }
}

// === Approval cards (Adaptive Card 1.4) ===
// Teams ignores Action `style` (positive/destructive), so the cards rely on
// labels and text color only.

const APPROVAL_ARGS_CONTAINER_ID = "args";
const APPROVAL_ACTIONS_SHOW_ID = "approval-actions-show";
const APPROVAL_ACTIONS_HIDE_ID = "approval-actions-hide";
const APPROVAL_ARG_VALUE_MAX_LENGTH = 500;

/**
 * The approval prompt: the tool, a line saying it waits for review, and its
 * arguments behind a "Show arguments" toggle. With only an OpenAPPA review
 * text (no structured tool), the text is shown in place of tool and arguments.
 */
function buildApprovalRequestCard(
  options: Pick<
    AddApprovalRequestFormOptions,
    | "approvalId"
    | "taskId"
    | "toolName"
    | "toolArgs"
    | "alsoAccepts"
    | "reviewText"
    | "channelId"
    | "threadId"
    | "originalMessage"
  >,
): Record<string, unknown> {
  const isReviewTextFallback = Boolean(options.reviewText);
  const decisionAction = (approved: boolean) => ({
    type: "Action.Submit",
    title: approved ? "Approve" : "Deny",
    data: {
      action: "approvalDecision",
      approvalId: options.approvalId,
      approved,
      taskId: options.taskId,
      toolName: options.toolName,
      // The name the decided card shows; absent when the prompt showed only
      // review text, whose tool is the remedy rather than the reviewed call.
      ...(isReviewTextFallback ? {} : { toolLabel: options.toolName }),
      channelId: options.channelId,
      workspaceId: options.originalMessage.workspaceId,
      threadId: options.threadId,
      originalSenderEmail: options.originalMessage.senderEmail,
      messageId: options.originalMessage.messageId,
    },
  });
  const decisionActions = [decisionAction(true), decisionAction(false)];

  const body: Array<Record<string, unknown>> = [
    {
      type: "TextBlock",
      text: "Approval required",
      weight: "Bolder",
      wrap: true,
    },
  ];

  if (options.reviewText) {
    body.push(
      {
        type: "TextBlock",
        text: formatApprovalReviewText(options.reviewText),
        wrap: true,
        fontType: "Monospace",
        spacing: "Small",
      },
      { type: "ActionSet", spacing: "Small", actions: decisionActions },
    );
    return approvalCardEnvelope(body, "Approval required");
  }

  body.push(
    {
      type: "TextBlock",
      text: options.toolName,
      fontType: "Monospace",
      wrap: true,
      spacing: "Small",
    },
    {
      type: "TextBlock",
      text: "Review this tool call before it can continue.",
      isSubtle: true,
      wrap: true,
      spacing: "Small",
    },
  );
  const alsoAccepts = formatApprovalAlsoAccepts(options.alsoAccepts);
  if (alsoAccepts)
    body.push({ type: "TextBlock", text: alsoAccepts, wrap: true });

  const facts = Object.entries(options.toolArgs ?? {}).map(([name, value]) => ({
    title: name,
    value: formatApprovalArgValue(value),
  }));
  if (facts.length === 0) {
    body.push({
      type: "ActionSet",
      spacing: "Small",
      actions: decisionActions,
    });
    return approvalCardEnvelope(body, `Approval required: ${options.toolName}`);
  }

  // Each toggle flips the arguments and swaps which ActionSet is visible, so
  // the button reads "Show arguments" or "Hide arguments" as appropriate.
  const toggleAction = (title: string) => ({
    type: "Action.ToggleVisibility",
    title,
    targetElements: [
      APPROVAL_ARGS_CONTAINER_ID,
      APPROVAL_ACTIONS_SHOW_ID,
      APPROVAL_ACTIONS_HIDE_ID,
    ],
  });
  body.push(
    {
      type: "Container",
      id: APPROVAL_ARGS_CONTAINER_ID,
      isVisible: false,
      spacing: "Small",
      items: [{ type: "FactSet", facts }],
    },
    {
      type: "ActionSet",
      id: APPROVAL_ACTIONS_SHOW_ID,
      spacing: "Small",
      actions: [...decisionActions, toggleAction("Show arguments")],
    },
    {
      type: "ActionSet",
      id: APPROVAL_ACTIONS_HIDE_ID,
      isVisible: false,
      spacing: "Small",
      actions: [...decisionActions, toggleAction("Hide arguments")],
    },
  );
  return approvalCardEnvelope(body, `Approval required: ${options.toolName}`);
}

/**
 * The card that replaces the prompt once someone approves or denies it.
 *
 * @internal exported for tests
 */
export function buildApprovalDecisionCard(params: {
  toolLabel?: string;
  approved: boolean;
  deciderName?: string;
}): Record<string, unknown> {
  const verdict = params.approved ? "Approved" : "Denied";
  const status = params.deciderName
    ? `${verdict} by ${params.deciderName}`
    : verdict;
  const body: Array<Record<string, unknown>> = [];
  if (params.toolLabel) {
    body.push({
      type: "TextBlock",
      text: params.toolLabel,
      fontType: "Monospace",
      wrap: true,
    });
  }
  body.push({
    type: "TextBlock",
    text: status,
    wrap: true,
    spacing: "Small",
    color: params.approved ? "Good" : "Attention",
    ...(params.approved ? { weight: "Bolder" } : {}),
  });
  return approvalCardEnvelope(
    body,
    params.toolLabel ? `${params.toolLabel}: ${status}` : status,
  );
}

function approvalCardEnvelope(
  body: Array<Record<string, unknown>>,
  fallbackText: string,
): Record<string, unknown> {
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    fallbackText,
    body,
  };
}

function formatApprovalArgValue(value: unknown): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > APPROVAL_ARG_VALUE_MAX_LENGTH
    ? `${text.slice(0, APPROVAL_ARG_VALUE_MAX_LENGTH)}… (truncated)`
    : text;
}

const LEGACY_MENU_COMMANDS = new Map([
  ["change which agent handles the conversation", "/select-agent"],
  ["change which agent handles this conversation", "/select-agent"],
  ["show current agent for this conversation", "/status"],
  ["show available commands", "/help"],
  ["stop the bot reading your group-chat files", "/sign-out"],
  ["stop the bot reading your files", "/sign-out"],
]);

/**
 * A reply's text in parts that each fit in one Teams message, split between
 * paragraphs, else between lines, else anywhere. Measured in UTF-8 bytes,
 * leaving room under Teams' ~28 KB message limit for the activity around it
 * and the trailer the last part carries.
 *
 * @public — exported for tests
 */
export function splitTeamsReplyText(
  text: string,
  maxBytes = TEAMS_REPLY_PART_MAX_BYTES,
): string[] {
  if (byteLength(text) <= maxBytes) return [text];
  const parts: string[] = [];
  let current = "";
  const pieces = text.split(/(\n\n+)/);
  for (const piece of pieces) {
    if (byteLength(current + piece) <= maxBytes) {
      current += piece;
      continue;
    }
    if (current.trim()) parts.push(current.trimEnd());
    current = "";
    if (/^\n+$/.test(piece)) continue;
    if (byteLength(piece) <= maxBytes) {
      current = piece;
      continue;
    }
    // One paragraph over the limit: by lines, then by characters.
    for (const line of piece.split("\n")) {
      const candidate = current ? `${current}\n${line}` : line;
      if (byteLength(candidate) <= maxBytes) {
        current = candidate;
        continue;
      }
      if (current) parts.push(current);
      current = "";
      let rest = line;
      while (byteLength(rest) > maxBytes) {
        let cut = Math.min(rest.length, maxBytes);
        while (byteLength(rest.slice(0, cut)) > maxBytes) {
          cut = Math.floor(cut * 0.9);
        }
        parts.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
    }
  }
  if (current.trim()) parts.push(current.trimEnd());
  return parts.length > 0 ? parts : [text];
}

/** Teams rejects a message over about 28 KB; this leaves room for the rest. */
const TEAMS_REPLY_PART_MAX_BYTES = 20_000;

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function runtimeAttentionActivity(runUrl: string, resolved: boolean): Activity {
  return Activity.fromObject({
    type: ActivityTypes.Message,
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: resolved
                ? "Resolved — the runtime no longer needs your input."
                : "The runtime needs your input.",
              wrap: true,
              ...(resolved ? { isSubtle: true } : { weight: "Bolder" }),
            },
          ],
          actions: [{ type: "Action.OpenUrl", title: "Open run", url: runUrl }],
        },
      },
    ],
  });
}

/** @public — exported for tests */
export function buildTeamsMessageLink(params: {
  channelId: string;
  messageId: string;
  threadId?: string;
  workspaceId?: string | null;
  tenantId?: string;
}): string | null {
  const conversationId = stripThreadSuffix(params.channelId);
  if (!conversationId?.startsWith("19:") || !/^\d+$/.test(params.messageId)) {
    return null;
  }
  const query = new URLSearchParams();
  if (params.tenantId) query.set("tenantId", params.tenantId);
  if (conversationId.endsWith("@thread.v2")) {
    query.set("context", JSON.stringify({ contextType: "chat" }));
  } else {
    if (params.workspaceId && isUuid(params.workspaceId)) {
      query.set("groupId", params.workspaceId);
    }
    query.set("parentMessageId", params.threadId ?? params.messageId);
  }
  return `https://teams.microsoft.com/l/message/${encodeURIComponent(conversationId)}/${params.messageId}?${query.toString()}`;
}

const STOP_REPLY_ACTION = "stopReply";

/** What an answer's Stop button submits: whose answer, in which thread. */
function stopReplyData(params: {
  channelId: string;
  threadId: string;
  requesterId: string;
}): Record<string, unknown> {
  return {
    action: STOP_REPLY_ACTION,
    c: params.channelId,
    t: params.threadId,
    u: params.requesterId,
  };
}

/** @public — exported for tests */
export function parseStopReplySubmit(value: unknown): {
  channelId: string;
  threadId: string;
  requesterId: string;
} | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    v.action !== STOP_REPLY_ACTION ||
    typeof v.c !== "string" ||
    typeof v.t !== "string" ||
    typeof v.u !== "string"
  ) {
    return null;
  }
  return { channelId: v.c, threadId: v.t, requesterId: v.u };
}

/** The channel placeholder an answer replaces, with Stop while it is worked on. */
/**
 * The images a run drew, as an Adaptive Card. Teams shows an image only from a
 * URL it fetches; a click opens it full size.
 */
function generatedImagesActivity(
  images: Array<{ url: string; alt: string }>,
): Record<string, unknown> {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          version: "1.4",
          msteams: { width: "Full" },
          body: images.map((image) => ({
            type: "Image",
            url: image.url,
            altText: image.alt,
            size: "Stretch",
            selectAction: { type: "Action.OpenUrl", url: image.url },
          })),
        },
      },
    ],
  };
}

function thinkingCardActivity(
  stopData: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    type: ActivityTypes.Message,
    text: "",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          version: "1.4",
          body: [{ type: "TextBlock", text: "Thinking...", isSubtle: true }],
          ...(stopData && {
            actions: [{ type: "Action.Submit", title: "Stop", data: stopData }],
          }),
        },
      },
    ],
  };
}
