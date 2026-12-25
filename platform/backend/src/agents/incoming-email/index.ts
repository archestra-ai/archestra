import crypto from "node:crypto";
import { executeA2AMessage } from "@/agents/a2a-executor";
import { watchTaskCompletion } from "@/agents/task-completion-watcher";
import config from "@/config";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import AgentTeamModel from "@/models/agent-team";
import IncomingEmailSubscriptionModel from "@/models/incoming-email-subscription";
import OrganizationModel from "@/models/organization";
import ProcessedEmailModel from "@/models/processed-email";
import TeamModel from "@/models/team";
import UserModel from "@/models/user";
import { productAnalytics } from "@/observability/product-analytics";
import { RouteCategory, startActiveChatSpan } from "@/observability/tracing";
import { resolveAgentRuntime } from "@/services/agent-runtime/pod-run";
import { startDetachedAgentTask } from "@/services/agent-runtime/start-task";
import { ResourcePermissions } from "@/services/resource-permissions";
import type {
  AgentIncomingEmailProvider,
  EmailProviderConfig,
  EmailProviderType,
  IncomingEmail,
  SubscriptionInfo,
} from "@/types";
import type { A2AAttachment } from "@/types/a2a-attachment";
import {
  EMAIL_SUBSCRIPTION_RENEW_WITHIN_MS,
  EMAIL_SUBSCRIPTION_REVIVE_WITHIN_MS,
  getDefaultAgentEmailName,
  MAX_EMAIL_BODY_SIZE,
  PROCESSED_EMAIL_RETENTION_MS,
} from "./constants";
import { OutlookEmailProvider } from "./outlook-provider";
import { verifySenderAuthentication } from "./sender-authentication";

export {
  EMAIL_SUBSCRIPTION_RENEWAL_INTERVAL,
  PROCESSED_EMAIL_CLEANUP_INTERVAL_MS,
} from "./constants";
export { OutlookEmailProvider } from "./outlook-provider";

/**
 * Atomically check and mark an email as processed using database.
 * Uses INSERT with unique constraint for distributed deduplication across pods.
 *
 * @param messageId - The email provider's message ID
 * @returns true if successfully marked (first to process), false if already processed
 * @public — exported for testability
 */
export async function tryMarkEmailAsProcessed(
  messageId: string,
): Promise<boolean> {
  return ProcessedEmailModel.tryMarkAsProcessed(messageId);
}

/**
 * Derive a short, deterministic session ID from an email conversation ID.
 * The raw Outlook conversation ID is too long (90+ chars) and exceeds
 * upstream label size limits (e.g., Vertex AI 128 UTF-8 char constraint).
 * Returns undefined when no conversation ID is available.
 * @public — exported for testability
 */
export function buildEmailSessionId(
  conversationId: string | undefined,
): string | undefined {
  if (!conversationId) return undefined;
  const hash = crypto
    .createHash("sha256")
    .update(conversationId)
    .digest("hex")
    .substring(0, 16);
  return `email-${hash}`;
}

/**
 * Clean up old processed email records.
 * Should be called periodically to prevent unbounded table growth.
 */
export async function cleanupOldProcessedEmails(): Promise<void> {
  const olderThan = new Date(Date.now() - PROCESSED_EMAIL_RETENTION_MS);
  await ProcessedEmailModel.cleanupOldRecords(olderThan);
}

/**
 * Singleton instance of the configured email provider
 */
let emailProviderInstance: AgentIncomingEmailProvider | null = null;

/**
 * Get the email provider configuration from environment variables
 */
function getEmailProviderConfig(): EmailProviderConfig {
  return config.agents.incomingEmail;
}

/**
 * Create an email provider instance based on configuration
 * @public — exported for testability
 */
export function createEmailProvider(
  providerType: EmailProviderType,
  providerConfig: EmailProviderConfig,
): AgentIncomingEmailProvider {
  switch (providerType) {
    case "outlook": {
      if (!providerConfig.outlook) {
        throw new Error("Outlook provider configuration is missing");
      }
      return new OutlookEmailProvider(providerConfig.outlook);
    }
    default:
      throw new Error(`Unknown email provider type: ${providerType}`);
  }
}

/**
 * Flag to track if we've already attempted initialization
 * Prevents repeated initialization attempts for unconfigured providers
 */
let providerInitializationAttempted = false;

/**
 * Get the configured email provider instance (singleton)
 * Returns null if no provider is configured
 */
export function getEmailProvider(): AgentIncomingEmailProvider | null {
  // Return cached instance if available
  if (emailProviderInstance) {
    return emailProviderInstance;
  }

  // If we've already tried and failed, don't retry
  if (providerInitializationAttempted) {
    return null;
  }

  const providerConfig = getEmailProviderConfig();
  if (!providerConfig.provider) {
    providerInitializationAttempted = true;
    return null;
  }

  try {
    const provider = createEmailProvider(
      providerConfig.provider,
      providerConfig,
    );

    if (!provider.isConfigured()) {
      logger.warn(
        { provider: providerConfig.provider },
        "[IncomingEmail] Provider is not fully configured",
      );
      providerInitializationAttempted = true;
      return null;
    }

    // Only cache if successfully configured
    emailProviderInstance = provider;
    providerInitializationAttempted = true;
    return emailProviderInstance;
  } catch (error) {
    logger.error(
      {
        provider: providerConfig.provider,
        error: error instanceof Error ? error.message : String(error),
      },
      "[IncomingEmail] Failed to create email provider",
    );
    providerInitializationAttempted = true;
    return null;
  }
}

/**
 * The newest subscription, unless it lapsed so long ago that nobody uses it.
 */
async function getSubscriptionToKeep() {
  const subscription = await IncomingEmailSubscriptionModel.getMostRecent();
  const lapsedMs =
    subscription && Date.now() - subscription.expiresAt.getTime();
  return subscription && lapsedMs <= EMAIL_SUBSCRIPTION_REVIVE_WITHIN_MS
    ? subscription
    : null;
}

/**
 * Auto-setup subscription with retry logic
 * Retries with exponential backoff if webhook validation fails (e.g., tunnel not ready)
 */
async function autoSetupSubscriptionWithRetry(
  provider: OutlookEmailProvider,
  webhookUrl: string,
  maxRetries = 5,
  initialDelayMs = 5000,
): Promise<void> {
  let attempt = 0;
  let delayMs = initialDelayMs;

  while (attempt < maxRetries) {
    attempt++;

    try {
      // Check if there's already an active subscription (might have been created manually)
      const existingSubscription =
        await IncomingEmailSubscriptionModel.getActiveSubscription();

      if (
        existingSubscription &&
        (await provider.isSubscriptionSigned(
          existingSubscription.subscriptionId,
        ))
      ) {
        logger.info(
          {
            subscriptionId: existingSubscription.subscriptionId,
            expiresAt: existingSubscription.expiresAt,
          },
          "[IncomingEmail] Active subscription already exists, stopping auto-setup retries",
        );
        return;
      }

      logger.info(
        { webhookUrl, attempt, maxRetries },
        "[IncomingEmail] Creating subscription",
      );

      // Clean up ALL existing subscriptions from Microsoft Graph first
      // This prevents stale subscriptions from causing clientState mismatch errors
      const deleted = await provider.deleteAllGraphSubscriptions();
      if (deleted > 0) {
        logger.info(
          { deleted },
          "[IncomingEmail] Cleaned up existing Graph subscriptions before auto-setup",
        );
      }

      const subscription = await provider.createSubscription(webhookUrl);
      logger.info(
        {
          subscriptionId: subscription.subscriptionId,
          expiresAt: subscription.expiresAt,
        },
        "[IncomingEmail] Auto-setup subscription created successfully",
      );
      return; // Success!
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const isValidationError =
        errorMessage.includes("validation request failed") ||
        errorMessage.includes("BadGateway") ||
        errorMessage.includes("502");

      if (isValidationError && attempt < maxRetries) {
        logger.warn(
          {
            webhookUrl,
            attempt,
            maxRetries,
            nextRetryInMs: delayMs,
            error: errorMessage,
          },
          "[IncomingEmail] Webhook validation failed, will retry (tunnel may not be ready yet)",
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.min(delayMs * 2, 60000); // Exponential backoff, max 1 minute
      } else {
        logger.error(
          {
            webhookUrl,
            attempt,
            error: errorMessage,
          },
          "[IncomingEmail] Auto-setup subscription failed",
        );
        return; // Give up on non-validation errors or max retries reached
      }
    }
  }

  logger.error(
    { webhookUrl, maxRetries },
    "[IncomingEmail] Auto-setup subscription failed after all retries",
  );
}

/**
 * Initialize the email provider (call on server startup)
 * If webhookUrl is configured, automatically creates subscription
 */
export async function initializeEmailProvider(): Promise<void> {
  const provider = getEmailProvider();
  if (!provider) {
    logger.debug(
      "[IncomingEmail] No email provider configured, skipping initialization",
    );
    return;
  }

  try {
    await provider.initialize();
    logger.info(
      { provider: provider.providerId },
      "[IncomingEmail] Email provider initialized successfully",
    );
  } catch (error) {
    logger.error(
      {
        provider: provider.providerId,
        error: error instanceof Error ? error.message : String(error),
      },
      "[IncomingEmail] Failed to initialize email provider",
    );
    // Don't throw - allow server to start even if email provider fails
    return;
  }

  // Set up the subscription if webhookUrl is configured, or if one made in the
  // UI needs replacing.
  // Run in background with retries to handle tunnel not being ready
  const providerConfig = getEmailProviderConfig();
  const webhookUrl =
    providerConfig.outlook?.webhookUrl ||
    (await getSubscriptionToKeep())?.webhookUrl;

  if (webhookUrl && provider instanceof OutlookEmailProvider) {
    // Fire and forget - don't block server startup
    autoSetupSubscriptionWithRetry(provider, webhookUrl).catch((error) => {
      logger.error(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        "[IncomingEmail] Unexpected error in auto-setup background task",
      );
    });
  }
}

/**
 * Renew the subscription if it's about to expire, or set it up again if it
 * lapsed or its notifications aren't signed.
 * Called periodically by background job
 */
export async function renewEmailSubscriptionIfNeeded(): Promise<void> {
  const provider = getEmailProvider();
  if (!provider || !(provider instanceof OutlookEmailProvider)) {
    return;
  }

  const subscription = await getSubscriptionToKeep();
  if (!subscription) {
    logger.debug("[IncomingEmail] No subscription to renew");
    return;
  }

  const msUntilExpiry = subscription.expiresAt.getTime() - Date.now();
  if (
    msUntilExpiry <= 0 ||
    !(await provider.isSubscriptionSigned(subscription.subscriptionId))
  ) {
    await autoSetupSubscriptionWithRetry(provider, subscription.webhookUrl);
    return;
  }

  if (msUntilExpiry <= EMAIL_SUBSCRIPTION_RENEW_WITHIN_MS) {
    const hoursUntilExpiry = msUntilExpiry / (1000 * 60 * 60);
    logger.info(
      {
        subscriptionId: subscription.subscriptionId,
        hoursUntilExpiry: hoursUntilExpiry.toFixed(1),
      },
      "[IncomingEmail] Subscription expiring soon, renewing",
    );

    try {
      const newExpiresAt = await provider.renewSubscription(
        subscription.subscriptionId,
      );
      logger.info(
        {
          subscriptionId: subscription.subscriptionId,
          newExpiresAt,
        },
        "[IncomingEmail] Subscription renewed successfully",
      );
    } catch (error) {
      logger.error(
        {
          subscriptionId: subscription.subscriptionId,
          error: error instanceof Error ? error.message : String(error),
        },
        "[IncomingEmail] Failed to renew subscription",
      );
    }
  }
}

/**
 * Get the current subscription status
 */
export async function getSubscriptionStatus(): Promise<SubscriptionInfo | null> {
  const provider = getEmailProvider();
  if (!provider || !(provider instanceof OutlookEmailProvider)) {
    return null;
  }

  return provider.getSubscriptionStatus();
}

/**
 * Cleanup the email provider (call on server shutdown)
 */
export async function cleanupEmailProvider(): Promise<void> {
  if (emailProviderInstance) {
    try {
      await emailProviderInstance.cleanup();
      logger.info(
        { provider: emailProviderInstance.providerId },
        "[IncomingEmail] Email provider cleaned up",
      );
    } catch (error) {
      logger.warn(
        {
          provider: emailProviderInstance.providerId,
          error: error instanceof Error ? error.message : String(error),
        },
        "[IncomingEmail] Error during email provider cleanup",
      );
    }
    emailProviderInstance = null;
  }
  // Reset the initialization flag to allow reinitialization after cleanup
  providerInitializationAttempted = false;
}

/**
 * Get email provider information for the features endpoint
 */
export function getEmailProviderInfo(): {
  enabled: boolean;
  provider: EmailProviderType | undefined;
  displayName: string | undefined;
  emailDomain: string | undefined;
} {
  const provider = getEmailProvider();

  if (!provider) {
    return {
      enabled: false,
      provider: undefined,
      displayName: undefined,
      emailDomain: undefined,
    };
  }

  return {
    enabled: true,
    provider: provider.providerId as EmailProviderType,
    displayName: provider.displayName,
    emailDomain: provider.getEmailDomain(),
  };
}

/**
 * Options for processing incoming emails
 */
interface ProcessIncomingEmailOptions {
  /**
   * Whether to send the agent's response back via email reply
   * @default false
   */
  sendReply?: boolean;
}

/**
 * Process an incoming email and invoke the appropriate agent
 * @param email - The incoming email to process
 * @param provider - The email provider instance
 * @param options - Optional processing options
 * @returns The agent's response text if sendReply is enabled
 */
export async function processIncomingEmail(
  email: IncomingEmail,
  provider: AgentIncomingEmailProvider | null,
  options: ProcessIncomingEmailOptions = {},
): Promise<string | undefined> {
  const { sendReply: shouldSendReply = false } = options;
  if (!provider) {
    throw new Error("No email provider configured");
  }

  // Atomic deduplication: try to mark email as processed using database unique constraint
  // This prevents race conditions when multiple pods receive the same webhook notification
  const isFirstToProcess = await tryMarkEmailAsProcessed(email.messageId);
  if (!isFirstToProcess) {
    logger.info(
      { messageId: email.messageId },
      "[IncomingEmail] Skipping duplicate email (already processed by another pod)",
    );
    return undefined;
  }

  logger.info(
    {
      messageId: email.messageId,
      toAddress: email.toAddress,
      fromAddress: email.fromAddress,
      // subject is message content — deliberately not logged
    },
    "[IncomingEmail] Processing incoming email",
  );

  // Extract agentId from the email address (this is an internal agent ID)
  let agentId: string | null = null;

  if (provider.providerId === "outlook") {
    const outlookProvider = provider as OutlookEmailProvider;
    // Note: method still named extractPromptIdFromEmail for backwards compat, but returns agentId
    agentId = outlookProvider.extractPromptIdFromEmail(email.toAddress);
  }

  if (!agentId) {
    throw new Error(
      `Could not extract agentId from email address: ${email.toAddress}`,
    );
  }

  // Verify agent exists and is internal (only internal agents can handle emails)
  const agent = await AgentModel.findById(agentId);
  if (!agent) {
    throw new Error(`Agent ${agentId} not found`);
  }

  if (agent.agentType !== "agent") {
    throw new Error(
      `Agent ${agentId} is not an internal agent (email requires agents with agentType='agent')`,
    );
  }

  // Check if incoming email is enabled for this agent
  if (!agent.incomingEmailEnabled) {
    logger.warn(
      {
        messageId: email.messageId,
        agentId,
        fromAddress: email.fromAddress,
      },
      "[IncomingEmail] Incoming email is not enabled for this agent",
    );
    throw new Error(`Incoming email is not enabled for agent ${agent.name}`);
  }

  // Apply security mode validation
  const securityMode = agent.incomingEmailSecurityMode;
  const senderEmail = email.fromAddress.toLowerCase();
  const senderUser = await UserModel.findByEmail(senderEmail);
  if (senderUser?.softDeleted) {
    logger.warn(
      { messageId: email.messageId, agentId },
      "[IncomingEmail] Sender was deactivated in the identity provider",
    );
    throw new Error(
      "The sender's account was deactivated in the identity provider",
    );
  }

  logger.debug(
    {
      messageId: email.messageId,
      agentId,
      securityMode,
      senderEmail,
    },
    "[IncomingEmail] Applying security mode validation",
  );

  // Private and internal modes trust the From address, so it must be authenticated.
  if (securityMode === "private" || securityMode === "internal") {
    const senderAuth = verifySenderAuthentication({
      headers: email.headers,
      fromAddress: senderEmail,
    });
    if (!senderAuth.authenticated) {
      logger.warn(
        {
          messageId: email.messageId,
          agentId,
          securityMode,
          senderEmail,
          reason: senderAuth.reason,
        },
        "[IncomingEmail] Sender authentication failed",
      );
      throw new Error(
        `Unauthorized: sender ${senderEmail} could not be authenticated (${senderAuth.reason})`,
      );
    }
  }

  // Determine userId for the request (used for 'private' mode).
  let userId: string = "system";

  switch (securityMode) {
    case "private": {
      // Private mode: Sender must be an Archestra user with access to the agent
      const user = senderUser;
      if (!user) {
        logger.warn(
          {
            messageId: email.messageId,
            agentId,
            senderEmail,
          },
          "[IncomingEmail] Private mode: sender email not found in Archestra users",
        );
        throw new Error(
          // white-label-ok: internal error sentinel matched by the ChatOps handler; the user-facing sentence is branded there
          `Unauthorized: email sender ${senderEmail} is not a registered Archestra user`,
        );
      }

      // Check if user is an agent admin (can access all agents)
      const isAgentAdmin = await ResourcePermissions.allows({
        userId: user.id,
        organizationId: agent.organizationId,
        resource: "agent",
        scope: "*",
        action: "update",
      });

      // Check if user has access to the agent via team membership or admin permission
      const hasAccess = await AgentTeamModel.userHasAgentAccess({
        userId: user.id,
        agentId: agentId,
        isAgentAdmin: isAgentAdmin,
        action: "use",
      });

      if (!hasAccess) {
        logger.warn(
          {
            messageId: email.messageId,
            agentId,
            userId: user.id,
            senderEmail,
            isAgentAdmin,
          },
          "[IncomingEmail] Private mode: user does not have access to this agent",
        );
        throw new Error(
          `Unauthorized: user ${senderEmail} does not have access to this agent`,
        );
      }

      // Use the verified user ID for execution context
      userId = user.id;

      logger.info(
        {
          messageId: email.messageId,
          agentId,
          userId: user.id,
          senderEmail,
          isAgentAdmin,
        },
        "[IncomingEmail] Private mode: sender authenticated via email",
      );
      break;
    }

    case "internal": {
      // Internal mode: Sender email domain must match the allowed domain
      const allowedDomain = agent.incomingEmailAllowedDomain?.toLowerCase();
      if (!allowedDomain) {
        throw new Error(
          `Internal mode is configured but no allowed domain is set for agent ${agent.name}`,
        );
      }

      const senderDomain = senderEmail.split("@")[1];
      if (!senderDomain || senderDomain !== allowedDomain) {
        logger.warn(
          {
            messageId: email.messageId,
            agentId,
            senderEmail,
            senderDomain,
            allowedDomain,
          },
          "[IncomingEmail] Internal mode: sender domain not allowed",
        );
        throw new Error(
          `Unauthorized: emails from domain ${senderDomain} are not allowed for this agent. Only @${allowedDomain} is permitted.`,
        );
      }

      logger.info(
        {
          messageId: email.messageId,
          agentId,
          senderEmail,
          allowedDomain,
        },
        "[IncomingEmail] Internal mode: sender domain verified",
      );
      break;
    }

    case "public": {
      // Public mode: No restrictions on sender
      logger.info(
        {
          messageId: email.messageId,
          agentId,
          senderEmail,
        },
        "[IncomingEmail] Public mode: allowing email from any sender",
      );
      break;
    }

    default: {
      // Unknown security mode - treat as private (most restrictive)
      logger.warn(
        {
          messageId: email.messageId,
          agentId,
          securityMode,
        },
        "[IncomingEmail] Unknown security mode, treating as private",
      );
      throw new Error(
        `Unknown security mode: ${securityMode}. Email rejected for security.`,
      );
    }
  }

  // Get organization from agent's team, or fall back to first org for teamless agents
  const agentTeamIds = await AgentTeamModel.getTeamsForAgent(agent.id);
  let organization: string;
  if (agentTeamIds.length > 0) {
    const teams = await TeamModel.findByIds(agentTeamIds);
    if (teams.length === 0 || !teams[0].organizationId) {
      throw new Error(`No organization found for agent ${agent.id}`);
    }
    organization = teams[0].organizationId;
  } else {
    const firstOrg = await OrganizationModel.getFirst();
    if (!firstOrg) {
      throw new Error(`No organization found for teamless agent ${agent.id}`);
    }
    organization = firstOrg.id;
  }

  // Fetch conversation history if this is part of a thread
  let conversationContext = "";
  if (email.conversationId && provider.getConversationHistory) {
    try {
      const history = await provider.getConversationHistory(
        email.conversationId,
        email.messageId,
      );

      if (history.length > 0) {
        logger.info(
          {
            messageId: email.messageId,
            conversationId: email.conversationId,
            historyCount: history.length,
          },
          "[IncomingEmail] Including conversation history in agent context",
        );

        // Format conversation history for the agent
        const formattedHistory = history
          .map((msg) => {
            const role = msg.isAgentMessage ? "You (Agent)" : "User";
            const name = msg.fromName ? ` (${msg.fromName})` : "";
            return `[${role}${name}]: ${msg.body.trim()}`;
          })
          .join("\n\n---\n\n");

        conversationContext = `<conversation_history>
The following is the previous conversation in this email thread. Use this context to understand the full conversation.

${formattedHistory}
</conversation_history>

`;
      }
    } catch (error) {
      logger.warn(
        {
          messageId: email.messageId,
          conversationId: email.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        "[IncomingEmail] Failed to fetch conversation history, continuing without it",
      );
    }
  }

  // Use email body as the message to invoke the agent
  // If body is empty, use the subject line
  const currentMessage =
    email.body.trim() || email.subject || "No message content";

  // Combine conversation context with current message
  let message = conversationContext
    ? `${conversationContext}[Current message from user]: ${currentMessage}`
    : currentMessage;

  // Truncate message if it exceeds the maximum size to prevent excessive LLM context usage
  if (Buffer.byteLength(message, "utf8") > MAX_EMAIL_BODY_SIZE) {
    // Truncate to MAX_EMAIL_BODY_SIZE bytes and add truncation notice
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf8", { fatal: false });
    const encoded = encoder.encode(message);
    const truncated = decoder.decode(encoded.slice(0, MAX_EMAIL_BODY_SIZE));
    message = `${truncated}\n\n[Message truncated - original size exceeded ${
      MAX_EMAIL_BODY_SIZE / 1024
    }KB limit]`;
    logger.warn(
      {
        messageId: email.messageId,
        originalSize: Buffer.byteLength(email.body, "utf8"),
        maxSize: MAX_EMAIL_BODY_SIZE,
      },
      "[IncomingEmail] Email body truncated due to size limit",
    );
  }

  // Transform email attachments to source-agnostic A2A format
  // Only include attachments that have content (contentBase64)
  const a2aAttachments: A2AAttachment[] = (email.attachments ?? [])
    .filter((a): a is typeof a & { contentBase64: string } => !!a.contentBase64)
    .map((a) => ({
      contentType: a.contentType,
      contentBase64: a.contentBase64,
      name: a.name,
    }));

  logger.info(
    {
      agentId,
      agentName: agent.name,
      organizationId: organization,
      messageLength: message.length,
      hasConversationHistory: conversationContext.length > 0,
      attachmentCount: email.attachments?.length ?? 0,
      a2aAttachmentCount: a2aAttachments.length,
    },
    "[IncomingEmail] Invoking agent with email content",
  );

  // Only private mode authenticates the sender as a platform user. Internal
  // and public messages run as the system actor even when the address happens
  // to match a user, so they cannot consume that user's personal credentials.
  const emailUser = userId === "system" ? null : senderUser;

  productAnalytics.capture("incoming_email_handled", {
    userId: emailUser?.id,
    properties: {
      provider: provider.providerId,
      security_mode: securityMode,
    },
  });

  const runtime = resolveAgentRuntime(agent);
  if (runtime) {
    try {
      const task = await startDetachedAgentTask({
        actor: emailUser
          ? {
              id: emailUser.id,
              kind: "user",
              organizationId: organization,
            }
          : {
              id: "system",
              kind: "system",
              organizationId: organization,
            },
        agentId,
        message,
        attachments: a2aAttachments.length > 0 ? a2aAttachments : undefined,
        systemParams: {
          sessionId: buildEmailSessionId(email.conversationId),
          source: "email",
          routeCategory: RouteCategory.EMAIL,
          completionTarget: shouldSendReply
            ? {
                type: "email",
                providerId: provider.providerId,
                originalMessageId: email.messageId,
                fromAddress: email.fromAddress,
                toAddress: email.toAddress,
                subject: email.subject ?? null,
              }
            : undefined,
        },
      });
      if (shouldSendReply) {
        void watchTaskCompletion({
          taskId: task.id,
          target: {
            type: "email",
            providerId: provider.providerId,
            originalMessageId: email.messageId,
            fromAddress: email.fromAddress,
            toAddress: email.toAddress,
            subject: email.subject ?? null,
          },
          agentName: agent.name || getDefaultAgentEmailName(),
        });
      }
      logger.info(
        { agentId, taskId: task.id, originalMessageId: email.messageId },
        "[IncomingEmail] Started Agent Runtime for email",
      );
      return undefined;
    } catch (error) {
      await ProcessedEmailModel.deleteByMessageId(email.messageId);
      throw error;
    }
  }

  // Execute using the shared A2A service, wrapped in a parent span so all
  // LLM and MCP tool calls appear as children of a single unified trace.
  // userId is determined by security mode:
  // - private: actual user ID from email lookup
  // - internal/public: "system" (anonymous)
  // The email was optimistically marked as processed above for cross-pod
  // dedup. If the agent run fails for a transient reason (provider 429/5xx,
  // timeout), release that claim so a provider redelivery is reprocessed
  // instead of being deduplicated away and lost forever. Validation failures
  // (missing/disabled agent, etc.) throw earlier and stay marked, since
  // retrying them won't help.
  let result: Awaited<ReturnType<typeof executeA2AMessage>>;
  try {
    result = await startActiveChatSpan({
      agentName: agent.name,
      agentId,
      teams: await AgentTeamModel.getTeamLabelInfoForAgent(agentId),
      userTeams: emailUser
        ? await TeamModel.getTeamLabelInfoForUser({
            userId: emailUser.id,
            organizationId: organization,
          })
        : [],
      routeCategory: RouteCategory.EMAIL,
      triggerSource: "email",
      user: emailUser
        ? { id: emailUser.id, email: emailUser.email, name: emailUser.name }
        : null,
      callback: async () => {
        return executeA2AMessage({
          agentId,
          message,
          organizationId: organization,
          userId,
          sessionId: buildEmailSessionId(email.conversationId),
          source: "email",
          attachments: a2aAttachments.length > 0 ? a2aAttachments : undefined,
        });
      },
    });
  } catch (error) {
    await ProcessedEmailModel.deleteByMessageId(email.messageId);
    logger.warn(
      {
        messageId: email.messageId,
        agentId,
        error: error instanceof Error ? error.message : String(error),
      },
      "[IncomingEmail] Agent run failed; released processed marker so a redelivery can retry",
    );
    throw error;
  }

  logger.info(
    {
      agentId,
      messageId: result.messageId,
      responseLength: result.text.length,
      finishReason: result.finishReason,
    },
    "[IncomingEmail] Agent run completed",
  );

  // Optionally send the agent's response back via email reply
  if (shouldSendReply && result.text) {
    try {
      // Use the agent name for the email reply
      const replyAgentName = agent.name || getDefaultAgentEmailName();

      const replyId = await provider.sendReply({
        originalEmail: email,
        body: result.text,
        agentName: replyAgentName,
      });

      logger.info(
        {
          agentId,
          originalMessageId: email.messageId,
          replyId,
        },
        "[IncomingEmail] Sent email reply with agent response",
      );
    } catch (error) {
      // Log but don't fail the entire operation if reply fails
      logger.error(
        {
          agentId,
          originalMessageId: email.messageId,
          error: error instanceof Error ? error.message : String(error),
        },
        "[IncomingEmail] Failed to send email reply",
      );
    }

    return result.text;
  }

  // No reply sent - return undefined explicitly for clarity
  return undefined;
}
