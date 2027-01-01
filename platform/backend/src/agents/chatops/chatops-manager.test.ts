import { vi } from "vitest";

// Control the one-time mute-hint claim per test (the real one hits the
// distributed cache, which isn't started in this suite). The `mock`-prefixed
// name is referenced lazily inside the factory so it survives vi.mock hoisting.
const mockClaimThreadMuteHint = vi.fn();
// Drives the "was the thread muted mid-run?" check without a live distributed
// cache: defaults to null (no mute) so unrelated tests reply normally; the mute
// tests override it to simulate a marker moving while a run is in flight.
const mockGetThreadMuteMarker = vi.fn().mockResolvedValue(null);
vi.mock("./channel-activation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./channel-activation")>();
  return {
    ...actual,
    claimThreadMuteHint: (
      ...args: Parameters<typeof actual.claimThreadMuteHint>
    ) => mockClaimThreadMuteHint(...args),
    getThreadMuteMarker: (
      ...args: Parameters<typeof actual.getThreadMuteMarker>
    ) => mockGetThreadMuteMarker(...args),
  };
});

import {
  ChatErrorCode,
  ChatErrorMessages,
  SUBSCRIPTION_CREDENTIAL_KINDS,
  SUBSCRIPTION_CREDENTIALS,
  SupportedProvidersSchema,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import * as a2aExecutor from "@/agents/a2a-executor";
import { A2AManager } from "@/agents/a2a/a2a-manager";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import db, { schema } from "@/database";
import {
  A2AContextModel,
  A2AMessageModel,
  A2ATaskApprovalRequestModel,
  A2ATaskModel,
  AgentModel,
  AgentTeamModel,
  ChatOpsChannelBindingModel,
  ChatOpsConfigModel,
  ChatOpsProcessedMessageModel,
  ChatOpsThreadContextModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  UserModel,
} from "@/models";
import { RouteCategory } from "@/observability/tracing";
import { ProviderError, SubagentProviderError } from "@/routes/chat/errors";
import { fileStore } from "@/skills-sandbox/file-store";
import { taskQueueService } from "@/task-queue";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type {
  ChatOpsApprovalDecision,
  ChatOpsProvider,
  ChatReplyOptions,
  ChatThreadMessage,
  IncomingChatMessage,
  SkippedAttachment,
} from "@/types";
import { LlmProviderAuthRequiredError } from "@/utils/llm-provider-auth-error";
import { autoProvisionUser } from "./auto-provision";
import {
  buildChatOpsSessionId,
  ChatOpsManager,
  matchesAgentName,
} from "./chatops-manager";
import { chatOpsRunRegistry } from "./chatops-run-registry";
import {
  CHATOPS_ATTACHMENT_LIMITS,
  CHATOPS_CHAT_SESSION_IDLE_ROLLOVER_MS,
  CHATOPS_MAX_RUN_FILE_BYTES,
  CHATOPS_NO_REPLY_SENTINEL,
  CHATOPS_SESSION_RESET_REPLY,
  CHATOPS_SESSION_ROLLOVER_HINT,
  THREAD_MUTE_HINT,
} from "./constants";
import MSTeamsProvider from "./ms-teams-provider";
import SlackProvider from "./slack-provider";
import { buildHistorySkippedAttachmentsNote } from "./utils";

describe("matchesAgentName", () => {
  test("matches exact name", () => {
    expect(matchesAgentName("Sales", "Sales")).toBe(true);
  });

  test("matches case-insensitively", () => {
    expect(matchesAgentName("sales", "Sales")).toBe(true);
    expect(matchesAgentName("SALES", "Sales")).toBe(true);
  });

  test("matches ignoring spaces in input", () => {
    expect(matchesAgentName("AgentPeter", "Agent Peter")).toBe(true);
    expect(matchesAgentName("agentpeter", "Agent Peter")).toBe(true);
  });

  test("matches with extra spaces in input", () => {
    expect(matchesAgentName("Agent  Peter", "Agent Peter")).toBe(true);
  });

  test("returns false for partial match", () => {
    expect(matchesAgentName("Agent", "Agent Peter")).toBe(false);
  });

  test("returns false for different name", () => {
    expect(matchesAgentName("Support", "Sales")).toBe(false);
  });

  test("returns false when input has extra characters", () => {
    expect(matchesAgentName("SalesTeam", "Sales")).toBe(false);
  });
});

/** A paused task waiting on one plain tool approval, as a click finds it. */
async function pausedTaskWithPlainApproval(actorId: string): Promise<string> {
  const context = await A2AContextModel.create({ actorKind: "user", actorId });
  const task = await A2ATaskModel.create({
    contextId: context.id,
    state: "TASK_STATE_INPUT_REQUIRED",
  });
  await A2ATaskApprovalRequestModel.bulkCreate({
    taskId: task.id,
    approvalRequests: [
      {
        approvalId: "approval-1",
        toolCallId: "call-1",
        toolName: "some_tool",
        approved: false,
        resolved: false,
      },
    ],
  });
  return task.id;
}

describe("ChatOpsManager security validation", () => {
  /**
   * Creates a mock ChatOpsProvider for testing
   */
  function createMockProvider(
    overrides: {
      getUserEmail?: (userId: string) => Promise<string | null>;
      sendReply?: (options: ChatReplyOptions) => Promise<string>;
      hasMissingScopes?: () => boolean;
      notifyMissingScopes?: (message: IncomingChatMessage) => Promise<void>;
      clearTypingStatus?: (
        channelId: string,
        threadTs: string,
      ) => Promise<void>;
    } = {},
  ): ChatOpsProvider {
    return {
      providerId: "ms-teams",
      displayName: "Microsoft Teams",
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: overrides.sendReply ?? (async () => "reply-id"),
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getUserEmail: overrides.getUserEmail ?? (async () => null),
      getChannelName: async () => null,
      getWorkspaceId: () => null,
      getWorkspaceName: () => null,
      hasMissingScopes: overrides.hasMissingScopes ?? (() => false),
      notifyMissingScopes: overrides.notifyMissingScopes ?? (async () => {}),
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
      ...(overrides.clearTypingStatus && {
        clearTypingStatus: overrides.clearTypingStatus,
      }),
    };
  }

  /**
   * Mock the A2A executor for a test
   */
  function mockA2AExecutor() {
    return vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue({
      text: "Agent response",
      messageId: "test-message-id",
      finishReason: "stop",
      responseUiMessage: {
        id: "test-message-id",
        role: "assistant",
        parts: [{ type: "text", text: "Agent response" }],
      },
    });
  }

  /**
   * Creates a mock IncomingChatMessage for testing
   */
  function createMockMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: "test-message-id",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      senderId: "test-sender-aad-id",
      senderName: "Test User",
      text: "Hello agent",
      rawText: "@Bot Hello agent",
      timestamp: new Date(),
      isThreadReply: false,
      ...overrides,
    };
  }

  // ===========================================================================
  // Frictionless onboarding: a channel with no agent yet should auto-assign a
  // clear default (org default, or the sole agent) instead of silently dropping.
  // ===========================================================================

  function makeManagerWith(provider: ChatOpsProvider): ChatOpsManager {
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = provider;
    return manager;
  }

  async function unboundChannelBinding(organizationId: string) {
    return ChatOpsChannelBindingModel.create({
      organizationId,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
    });
  }

  function refetchBinding() {
    return ChatOpsChannelBindingModel.findByChannel({
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
    });
  }

  test("posts background task completion into the bound thread", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const binding = await unboundChannelBinding(organization.id);
    const sendReply = vi.fn().mockResolvedValue("reply-id");
    const manager = makeManagerWith(createMockProvider({ sendReply }));

    await manager.notifyBindingThread({
      bindingId: binding.id,
      threadId: "task-thread",
      text: "Task finished.",
      agentName: "Research agent",
    });

    expect(sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Task finished.",
        replyInThread: true,
        footer: "🤖 Research agent",
        originalMessage: expect.objectContaining({
          channelId: "test-channel-id",
          threadId: "task-thread",
          isThreadReply: true,
        }),
      }),
    );
  });

  test("auto-assigns the sole agent when a channel has no agent yet", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const org = await makeOrganization();
    const sender = await makeUser({ email: "channel-member@example.com" });
    await makeMember(sender.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await unboundChannelBinding(org.id);

    const provider = createMockProvider();
    await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: sender.email }),
      provider,
    });

    expect((await refetchBinding())?.agentId).toBe(agent.id);
  });

  test("re-assigns a channel whose bound agent is no longer an internal agent", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const org = await makeOrganization();
    const sender = await makeUser({ email: "channel-member@example.com" });
    await makeMember(sender.id, org.id);
    const gateway = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
    });
    const agent = await makeInternalAgent({ organizationId: org.id });
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: gateway.id,
    });

    const provider = createMockProvider();
    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: sender.email }),
      provider,
    });

    expect(result.success).toBe(true);
    expect((await refetchBinding())?.agentId).toBe(agent.id);
  });

  test("prompts with the picker when the bound agent is stale and the choice is ambiguous", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const sender = await makeUser({ email: "channel-member@example.com" });
    await makeMember(sender.id, org.id);
    const gateway = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
    });
    await makeInternalAgent({ organizationId: org.id });
    await makeInternalAgent({ organizationId: org.id });
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: gateway.id,
    });

    const cardSpy = vi.fn().mockResolvedValue(undefined);
    const provider = createMockProvider();
    provider.sendAgentSelectionCard = cardSpy;

    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: sender.email }),
      provider,
    });

    expect(cardSpy).toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  test("auto-assigns the org-wide default agent over other candidates", async ({
    makeOrganization,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const org = await makeOrganization();
    const preferred = await makeInternalAgent({ organizationId: org.id });
    await makeInternalAgent({ organizationId: org.id }); // a second, non-default
    await db
      .update(schema.organizationsTable)
      .set({ defaultAgentId: preferred.id })
      .where(eq(schema.organizationsTable.id, org.id));
    await unboundChannelBinding(org.id);

    const provider = createMockProvider();
    await makeManagerWith(provider).processMessage({
      message: createMockMessage(),
      provider,
    });

    expect((await refetchBinding())?.agentId).toBe(preferred.id);
  });

  test("prompts with the picker (no auto-assign) when multiple agents and no default", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const sender = await makeUser({ email: "channel-member@example.com" });
    await makeMember(sender.id, org.id);
    await makeInternalAgent({ organizationId: org.id });
    await makeInternalAgent({ organizationId: org.id });
    await unboundChannelBinding(org.id);

    const cardSpy = vi.fn().mockResolvedValue(undefined);
    const provider = createMockProvider();
    provider.sendAgentSelectionCard = cardSpy;

    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: sender.email }),
      provider,
    });

    expect(cardSpy).toHaveBeenCalled();
    expect((await refetchBinding())?.agentId).toBeNull();
    // Handled via the card — not a silent drop.
    expect(result.success).toBe(true);
  });

  test("uses the sender's lone personal agent, without pinning it to the channel", async ({
    makeOrganization,
    makeUser,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const org = await makeOrganization();
    const user = await makeUser({ email: "joey@example.com" });
    await makeInternalAgent({
      organizationId: org.id,
      access: "personal",
      authorId: user.id,
    });
    await unboundChannelBinding(org.id);

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const provider = createMockProvider({
      getUserEmail: async () => "joey@example.com",
      sendReply: sendReplySpy,
    });

    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: "joey@example.com" }),
      provider,
    });

    // The sender's personal agent handled the message...
    expect(result.success).toBe(true);
    // ...but a personal agent must NOT be pinned as the shared channel default
    // (other members would be denied access to it).
    expect((await refetchBinding())?.agentId).toBeNull();
  });

  test("successful authorization - user exists and has team access", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();

    // Setup: Create user, org, team, agent with team access
    const user = await makeUser({ email: "authorized@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    // Create channel binding
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    // Create mock provider that returns the user's email
    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "authorized@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    // Inject the mock provider
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage();
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    expect(result.agentResponse).toBe("Agent response");
    // Security error reply should NOT have been called
    expect(sendReplySpy).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Access Denied"),
      }),
    );
  });

  /**
   * A sender who lacks access to the channel's agent normally gets told so. In a
   * channel that answers every message that reply would land in a conversation
   * the sender never addressed to the bot, so the caller can ask for a silent
   * denial. Access itself is unaffected either way.
   */
  async function denyAccessFor(params: {
    org: { id: string };
    agentId: string;
    senderEmail: string;
  }) {
    await ChatOpsChannelBindingModel.create({
      organizationId: params.org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: params.agentId,
    });
    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const provider = createMockProvider({
      getUserEmail: async () => params.senderEmail,
      sendReply: sendReplySpy,
    });
    return { provider, sendReplySpy };
  }

  test("announces an access denial by default", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser({ email: "owner@example.com" });
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, owner.id);
    // Team-scoped: an org-scoped agent is open to everyone, so it could never
    // reach the denial branch.
    const agent = await makeInternalAgent({
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    // The sender is not on the agent's team.
    await makeUser({ email: "outsider@example.com" });
    const { provider, sendReplySpy } = await denyAccessFor({
      org,
      agentId: agent.id,
      senderEmail: "outsider@example.com",
    });

    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: "outsider@example.com" }),
      provider,
    });

    expect(result.success).toBe(false);
    // Names the agent and where to get it shared.
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringMatching(/can't use \*.+\* yet[\s\S]*\/agents\//),
      }),
    );
  });

  test("denies silently when the sender never addressed the bot", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser({ email: "owner2@example.com" });
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, owner.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await makeUser({ email: "outsider2@example.com" });
    const { provider, sendReplySpy } = await denyAccessFor({
      org,
      agentId: agent.id,
      senderEmail: "outsider2@example.com",
    });

    const result = await makeManagerWith(provider).processMessage({
      message: createMockMessage({ senderEmail: "outsider2@example.com" }),
      provider,
      announceAccessErrors: false,
    });

    // Still denied — only the public explanation is withheld.
    expect(result.success).toBe(false);
    expect(sendReplySpy).not.toHaveBeenCalled();
  });

  test("per-user provider not connected - replies with a connect link", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
      new LlmProviderAuthRequiredError("github-copilot"),
    );

    const user = await makeUser({ email: "copilot@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "copilot@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage(),
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    // The reply names the provider and links the user to connect their account.
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("GitHub Copilot"),
      }),
    );
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          "/llm/model-providers?reconnect=github-copilot",
        ),
      }),
    );
    // Even the connect-prompt reply carries the agent footer.
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        footer: `🤖 ${agent.name}`,
      }),
    );
  });

  test.for(SUBSCRIPTION_CREDENTIAL_KINDS)(
    "expired %s sign-in links to its reconnect dialog",
    async (
      kind,
      {
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
    ) => {
      const definition = SUBSCRIPTION_CREDENTIALS[kind];
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
        new ProviderError({
          code: ChatErrorCode.ProviderAuthRequired,
          message: "Account sign-in expired. Reconnect to continue.",
          isRetryable: false,
          authAction: {
            provider: definition.provider,
            providerLabel: definition.label,
          },
        }),
      );

      const user = await makeUser({ email: "copilot@example.com" });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);
      const agent = await makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });

      const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
      const mockProvider = createMockProvider({
        getUserEmail: async () => "copilot@example.com",
        sendReply: sendReplySpy,
      });

      const manager = new ChatOpsManager();
      (
        manager as unknown as { msTeamsProvider: ChatOpsProvider }
      ).msTeamsProvider = mockProvider;

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(false);
      // The reply names the provider and links the user to connect their account.
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("Account sign-in expired."),
        }),
      );
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining(
            `/llm/model-providers?reconnect=${kind}`,
          ),
        }),
      );
      // Even the connect-prompt reply carries the agent footer.
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          footer: `🤖 ${agent.name}`,
        }),
      );
    },
  );

  test.for(SupportedProvidersSchema.options)(
    "rejected %s key links to its setup dialog",
    async (
      providerId,
      {
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
    ) => {
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
        new ProviderError({
          code: ChatErrorCode.Authentication,
          message: "Provider credential rejected.",
          isRetryable: false,
          originalError: { provider: providerId },
        }),
      );

      const user = await makeUser({ email: "copilot@example.com" });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);
      const agent = await makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });

      const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
      const mockProvider = createMockProvider({
        getUserEmail: async () => "copilot@example.com",
        sendReply: sendReplySpy,
      });

      const manager = new ChatOpsManager();
      (
        manager as unknown as { msTeamsProvider: ChatOpsProvider }
      ).msTeamsProvider = mockProvider;

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(false);
      // The reply names the provider and links the user to connect their account.
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("LLM provider rejected the API key"),
        }),
      );
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining(
            `/llm/model-providers?create=${providerId}`,
          ),
        }),
      );
      // Even the connect-prompt reply carries the agent footer.
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          footer: expect.stringContaining(`🤖 ${agent.name}`),
        }),
      );
    },
  );

  // ===========================================================================
  // Transient provider failure auto-retry: web chat renders a retry button for
  // retryable provider errors; chatops has no interactive affordance, so
  // executeAndReply re-runs the turn once automatically before giving up.
  // ===========================================================================

  describe("transient provider failure auto-retry", () => {
    const transientProviderError = () =>
      new ProviderError({
        code: ChatErrorCode.EmptyResponse,
        message: ChatErrorMessages[ChatErrorCode.EmptyResponse],
        isRetryable: true,
      });

    const successfulExecution = () => ({
      text: "Agent response",
      messageId: "test-message-id",
      finishReason: "stop",
      responseUiMessage: {
        id: "test-message-id",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Agent response" }],
      },
    });

    async function setupBoundAgent(
      fx: {
        makeUser: (overrides?: { email: string }) => Promise<{ id: string }>;
        makeOrganization: () => Promise<{ id: string }>;
        makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
        makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
        makeInternalAgent: (overrides: {
          organizationId: string;
        }) => Promise<{ id: string; name: string }>;
      },
      providerId: "ms-teams" | "slack" = "ms-teams",
    ) {
      const user = await fx.makeUser({ email: "retry@example.com" });
      const org = await fx.makeOrganization();
      const team = await fx.makeTeam(org.id, user.id);
      await fx.makeTeamMember(team.id, user.id);
      const agent = await fx.makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: providerId,
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });

      const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
      const mockProvider: ChatOpsProvider = {
        ...createMockProvider({
          getUserEmail: async () => "retry@example.com",
          sendReply: sendReplySpy,
        }),
        providerId,
      };
      return {
        manager: makeManagerWith(mockProvider),
        mockProvider,
        sendReplySpy,
      };
    }

    test("retries once and recovers from a transient provider failure", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockRejectedValueOnce(transientProviderError())
        .mockResolvedValueOnce(successfulExecution());

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(true);
      expect(result.agentResponse).toBe("Agent response");
      expect(executeSpy).toHaveBeenCalledTimes(2);
      // No error reply reached the channel — only the successful answer.
      expect(sendReplySpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("Sorry, I encountered an error"),
        }),
      );
    });

    test("gives up after a single retry and replies with the error", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockRejectedValue(transientProviderError());

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(false);
      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("Sorry, I encountered an error"),
        }),
      );
    });

    test.for([
      ["a transient provider failure", () => transientProviderError()],
      [
        "an unreachable MCP Gateway",
        () =>
          new Error("MCP tools unavailable: could not connect to MCP Gateway"),
      ],
    ] as const)(
      "asks to resend, without retrying, when the pod shuts down mid-turn (%s)",
      async (
        [, failure],
        {
          makeUser,
          makeOrganization,
          makeTeam,
          makeTeamMember,
          makeInternalAgent,
        },
      ) => {
        const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
          makeUser,
          makeOrganization,
          makeTeam,
          makeTeamMember,
          makeInternalAgent,
        });
        // The pod receives SIGTERM while the turn runs; once its drain window
        // ends, its own loopback calls are refused and the turn fails.
        const executeSpy = vi
          .spyOn(a2aExecutor, "executeA2AMessage")
          .mockImplementation(async () => {
            await manager.beginShutdown();
            throw failure();
          });

        const result = await manager.processMessage({
          message: createMockMessage(),
          provider: mockProvider,
        });

        expect(result.success).toBe(false);
        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(sendReplySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            text: "I was restarted before I could finish replying. Please send your message again.",
          }),
        );
        expect(sendReplySpy).not.toHaveBeenCalledWith(
          expect.objectContaining({
            text: expect.stringContaining("Sorry, I encountered an error"),
          }),
        );
      },
    );

    test("hands a Slack turn cut short by shutdown to another replica instead of asking to resend", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent(
        {
          makeUser,
          makeOrganization,
          makeTeam,
          makeTeamMember,
          makeInternalAgent,
        },
        "slack",
      );
      const enqueueSpy = vi
        .spyOn(taskQueueService, "enqueue")
        .mockClear()
        .mockResolvedValue("replay-task-id");
      // The turn starts a tool, then the pod is told to stop and the turn's
      // loopback calls are refused once the drain window ends.
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockImplementation(
        async (params) => {
          await params.onUiMessageChunk?.({
            type: "tool-input-available",
            toolCallId: "call-1",
            toolName: "github__create_pull_request",
            input: {},
          });
          await manager.beginShutdown();
          throw transientProviderError();
        },
      );

      const result = await manager.processMessage({
        message: createMockMessage({ messageId: "1796310100.605629" }),
        provider: mockProvider,
      });

      expect(result.success).toBe(false);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      const [{ taskType, payload }] = enqueueSpy.mock.calls[0];
      expect(taskType).toBe("chatops_message_replay");
      expect(payload).toMatchObject({
        message: { messageId: "1796310100.605629", text: "Hello agent" },
        replay: { attempt: 1, toolNames: ["github__create_pull_request"] },
      });
      expect(sendReplySpy).not.toHaveBeenCalled();
      enqueueSpy.mockRestore();
    });

    test("asks to resend once a message was replayed as often as allowed", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent(
        {
          makeUser,
          makeOrganization,
          makeTeam,
          makeTeamMember,
          makeInternalAgent,
        },
        "slack",
      );
      const enqueueSpy = vi
        .spyOn(taskQueueService, "enqueue")
        .mockClear()
        .mockResolvedValue("replay-task-id");
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockImplementation(
        async () => {
          await manager.beginShutdown();
          throw transientProviderError();
        },
      );

      await manager.processMessage({
        message: createMockMessage({ messageId: "1796310100.605630" }),
        provider: mockProvider,
        replay: { attempt: 2, toolNames: [] },
      });

      expect(enqueueSpy).not.toHaveBeenCalled();
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "I was restarted before I could finish replying. Please send your message again.",
        }),
      );
      enqueueSpy.mockRestore();
    });

    test("a replay answers its already claimed message and is told what the cut-off attempt started", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { manager, mockProvider } = await setupBoundAgent(
        {
          makeUser,
          makeOrganization,
          makeTeam,
          makeTeamMember,
          makeInternalAgent,
        },
        "slack",
      );
      const message = createMockMessage({ messageId: "1796310100.605631" });
      // The pod that was shut down claimed the message when it arrived.
      await ChatOpsProcessedMessageModel.tryMarkAsProcessed(message.messageId);
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockResolvedValue(successfulExecution());

      const result = await manager.processMessage({
        message,
        provider: mockProvider,
        replay: { attempt: 1, toolNames: ["github__create_pull_request"] },
      });

      expect(result.success).toBe(true);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const sent = executeSpy.mock.calls[0][0].message;
      expect(sent).toContain("Hello agent");
      expect(sent).toContain("cut short by a platform restart");
      expect(sent).toContain("github__create_pull_request");
    });

    test("does not retry a non-retryable provider failure", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockRejectedValue(
          new ProviderError({
            code: ChatErrorCode.InvalidRequest,
            message: ChatErrorMessages[ChatErrorCode.InvalidRequest],
            isRetryable: false,
          }),
        );

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(false);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("Sorry, I encountered an error"),
        }),
      );
    });
  });

  // ===========================================================================
  // Muting a thread cancels its in-flight runs: a message already being
  // processed when the user mutes must NOT post its (now-unwanted) answer.
  // ===========================================================================

  describe("mute cancels an in-flight run", () => {
    beforeEach(() => {
      // Default: no mute during the run. Individual tests override per call.
      mockGetThreadMuteMarker.mockReset().mockResolvedValue(null);
    });

    const agentResult = () => ({
      text: "Agent response",
      messageId: "test-message-id",
      finishReason: "stop",
      responseUiMessage: {
        id: "test-message-id",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Agent response" }],
      },
    });

    async function setupBoundAgent(fx: {
      makeUser: (overrides?: { email: string }) => Promise<{ id: string }>;
      makeOrganization: () => Promise<{ id: string }>;
      makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
      makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
      makeInternalAgent: (overrides: {
        organizationId: string;
      }) => Promise<{ id: string; name: string }>;
    }) {
      const user = await fx.makeUser({ email: "mute@example.com" });
      const org = await fx.makeOrganization();
      const team = await fx.makeTeam(org.id, user.id);
      await fx.makeTeamMember(team.id, user.id);
      const agent = await fx.makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });

      const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
      const mockProvider = createMockProvider({
        getUserEmail: async () => "mute@example.com",
        sendReply: sendReplySpy,
      });
      return {
        manager: makeManagerWith(mockProvider),
        mockProvider,
        sendReplySpy,
      };
    }

    // createMockMessage has no threadId, so the run is keyed on the channel id.
    const threadKey = {
      provider: "ms-teams",
      channelId: "test-channel-id",
      threadId: "test-channel-id",
    } as const;

    test("drops the reply when the thread is muted while the run is in flight (cross-pod marker moved)", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue(
        agentResult(),
      );
      // The run starts with no mute marker, but by the time it goes to reply the
      // marker has moved — a mute landed mid-run (here, on another pod).
      mockGetThreadMuteMarker
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("muted-token");

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      // Reported as a deliberate no-reply, and nothing was posted to the thread.
      expect(result.success).toBe(true);
      expect(result.agentResponse).toBe("");
      expect(sendReplySpy).not.toHaveBeenCalled();
    });

    test("aborts the run and stays silent when the thread is muted on this pod", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      // Simulate the mute landing on this pod mid-run: abort the registered run
      // (as muteChannelThread → chatOpsRunRegistry.cancelThread would) while the
      // model call is "executing", then let it resolve.
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockImplementation(async () => {
          chatOpsRunRegistry.cancelThread(threadKey);
          return agentResult();
        });

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const clearTypingStatus = vi.fn().mockResolvedValue(undefined);
      mockProvider.clearTypingStatus = clearTypingStatus;
      const message = createMockMessage({
        metadata: { placeholderActivityId: "thinking-1" },
      });

      const result = await manager.processMessage({
        message,
        provider: mockProvider,
      });

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(result.agentResponse).toBe("");
      // Neither the answer nor an "aborted" error reaches the muted thread.
      expect(sendReplySpy).not.toHaveBeenCalled();
      // The run's own working placeholder (a Teams "Thinking..." message) is
      // named, so it goes too.
      expect(
        clearTypingStatus.mock.calls.some(
          ([, , metadata]) => metadata?.placeholderActivityId === "thinking-1",
        ),
      ).toBe(true);
    });

    test("stays silent when the mute aborts the run during the auto-retry leg", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      // First attempt fails transiently (triggering the one auto-retry); the
      // mute then lands during the retry and aborts it. The abort must not be
      // posted as an error reply.
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockRejectedValueOnce(
          new ProviderError({
            code: ChatErrorCode.EmptyResponse,
            message: ChatErrorMessages[ChatErrorCode.EmptyResponse],
            isRetryable: true,
          }),
        )
        .mockImplementationOnce(async () => {
          chatOpsRunRegistry.cancelThread(threadKey);
          throw new Error("aborted");
        });

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(true);
      expect(result.agentResponse).toBe("");
      expect(sendReplySpy).not.toHaveBeenCalled();
    });

    test("replies normally when no mute occurs during the run", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue(
        agentResult(),
      );

      const { manager, mockProvider, sendReplySpy } = await setupBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });

      const result = await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(result.success).toBe(true);
      expect(result.agentResponse).toBe("Agent response");
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Agent response" }),
      );
    });
  });

  test("LLM provider rejected the API key - names the key/model used and links to model providers", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // Anthropic's 401 body surfaces verbatim as the thrown error's message.
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
      new Error("invalid x-api-key"),
    );

    const user = await makeUser({ email: "badkey@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);

    // Pin the agent to a concrete (model, key) pair so the resolution the
    // error reply re-runs lands on exactly this key.
    const secret = await makeSecret({ secret: { apiKey: "sk-revoked" } });
    const apiKey = await makeLlmProviderApiKey(org.id, secret.id, {
      name: "Work Anthropic",
      provider: "anthropic",
    });
    const model = await ModelModel.create({
      externalId: "anthropic/claude-test-model",
      provider: "anthropic",
      modelId: "claude-test-model",
      contextLength: 200000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(apiKey.id, [
      model.id,
    ]);

    const agent = await makeInternalAgent({
      organizationId: org.id,
      llmApiKeyId: apiKey.id,
      modelId: model.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "badkey@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage(),
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    // The reply names the exact key and model the failed run used, and the
    // footer leads with the agent identity and trails the raw provider error.
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          'organization-wide Anthropic API key "Work Anthropic"',
        ),
        footer: `🤖 ${agent.name} · invalid x-api-key`,
      }),
    );
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("claude-test-model"),
      }),
    );
    // It points the user at where to fix the key.
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("/llm/model-providers"),
      }),
    );
  });

  test("non-auth execution errors keep the generic reply with the raw error footer", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
      new Error("upstream exploded"),
    );

    const user = await makeUser({ email: "boom@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "boom@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage(),
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Sorry, I encountered an error processing your request.",
        footer: `🤖 ${agent.name} · upstream exploded`,
      }),
    );
  });

  test("provider errors from a subagent identify the source in the reply", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const providerError = new ProviderError({
      code: ChatErrorCode.RateLimit,
      message: "usage limit reached",
      isRetryable: false,
    });
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockRejectedValue(
      new SubagentProviderError({
        providerError,
        subagentId: "00000000-0000-0000-0000-000000000099",
        subagentName: "Research Helper",
      }),
    );

    const user = await makeUser({ email: "subagent-error@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "subagent-error@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage(),
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Sorry, a subagent encountered an error while processing your request.",
        footer: `🤖 ${agent.name} · Subagent Research Helper · usage limit reached`,
      }),
    );
  });

  // ===========================================================================
  // One-time "you can mute me" hint: rides the bot's first reply in a channel
  // thread (where sticky auto-reply applies), and nowhere else.
  // ===========================================================================

  // A channel whose sender is a known, authorized team member, so replies
  // reach the agent-response path (where the hint lives) rather than an
  // access-denied/onboarding branch.
  async function bindAuthorizedChannel(ctx: {
    makeOrganization: (...args: never[]) => Promise<{ id: string }>;
    makeUser: (opts: { email: string }) => Promise<{ id: string }>;
    makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
    makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
    makeInternalAgent: (opts: {
      organizationId: string;
    }) => Promise<{ id: string }>;
  }): Promise<{ senderEmail: string }> {
    const senderEmail = "member@example.com";
    const org = await ctx.makeOrganization();
    const user = await ctx.makeUser({ email: senderEmail });
    const team = await ctx.makeTeam(org.id, user.id);
    await ctx.makeTeamMember(team.id, user.id);
    const agent = await ctx.makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    return { senderEmail };
  }

  async function processChannelReply(params: {
    message: IncomingChatMessage;
    senderEmail: string;
  }): Promise<ReturnType<typeof vi.fn>> {
    mockA2AExecutor();
    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const provider = createMockProvider({
      sendReply: sendReplySpy,
      getUserEmail: async () => params.senderEmail,
    });
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = provider;
    await manager.processMessage({ message: params.message, provider });
    return sendReplySpy;
  }

  test("rides the bot's first reply in a channel thread", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await bindAuthorizedChannel({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    mockClaimThreadMuteHint.mockReset().mockResolvedValue(true);

    const sendReplySpy = await processChannelReply({
      senderEmail,
      message: createMockMessage({
        threadId: "thread-1",
        senderEmail,
        metadata: { conversationType: "channel", botMentioned: true },
      }),
    });

    expect(mockClaimThreadMuteHint).toHaveBeenCalledWith({
      provider: "ms-teams",
      channelId: "test-channel-id",
      threadId: "thread-1",
    });
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({ hint: THREAD_MUTE_HINT }),
    );
  });

  test("drops the mute hint where the channel's mode leaves a thread no auto-replies to stop", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await bindAuthorizedChannel({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const binding = await ChatOpsChannelBindingModel.findByChannel({
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
    });
    await ChatOpsChannelBindingModel.update(binding?.id ?? "", {
      participationMode: "mentions_only",
    });
    mockClaimThreadMuteHint.mockReset().mockResolvedValue(true);

    const sendReplySpy = await processChannelReply({
      senderEmail,
      message: createMockMessage({
        threadId: "thread-1",
        senderEmail,
        metadata: { conversationType: "channel", botMentioned: true },
      }),
    });

    expect(sendReplySpy).toHaveBeenCalled();
    expect(sendReplySpy.mock.calls[0][0].hint).toBeUndefined();
  });

  test("omits the hint on later replies once the thread's slot is claimed", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await bindAuthorizedChannel({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    // Slot already taken → claim returns false.
    mockClaimThreadMuteHint.mockReset().mockResolvedValue(false);

    const sendReplySpy = await processChannelReply({
      senderEmail,
      message: createMockMessage({
        threadId: "thread-1",
        senderEmail,
        metadata: { conversationType: "channel", botMentioned: false },
      }),
    });

    expect(mockClaimThreadMuteHint).toHaveBeenCalled();
    expect(sendReplySpy.mock.calls[0][0].hint).toBeUndefined();
  });

  test("never hints outside a channel thread (DMs/group chats have no sticky auto-reply)", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await bindAuthorizedChannel({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    mockClaimThreadMuteHint.mockReset().mockResolvedValue(true);

    const sendReplySpy = await processChannelReply({
      senderEmail,
      message: createMockMessage({
        threadId: "thread-1",
        senderEmail,
        metadata: { conversationType: "groupChat", botMentioned: true },
      }),
    });

    // Gated out before the cache is even consulted.
    expect(mockClaimThreadMuteHint).not.toHaveBeenCalled();
    expect(sendReplySpy.mock.calls[0][0].hint).toBeUndefined();
  });

  test("suppresses the reply when the agent answers with the no-reply sentinel", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue({
      text: CHATOPS_NO_REPLY_SENTINEL,
      messageId: "test-message-id",
      finishReason: "stop",
      responseUiMessage: {
        id: "test-message-id",
        role: "assistant",
        parts: [{ type: "text", text: CHATOPS_NO_REPLY_SENTINEL }],
      },
    });

    const user = await makeUser({ email: "silent@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const clearTypingStatusSpy = vi.fn().mockResolvedValue(undefined);
    const mockProvider = createMockProvider({
      getUserEmail: async () => "silent@example.com",
      sendReply: sendReplySpy,
      clearTypingStatus: clearTypingStatusSpy,
    });
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage(),
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    expect(sendReplySpy).not.toHaveBeenCalled();
    // Without posting anything, the transient "thinking" indicator must be
    // cleared explicitly or it spins forever (Slack assistant status).
    expect(clearTypingStatusSpy).toHaveBeenCalled();

    // Models often narrate the decision around the sentinel — the narration
    // must be swallowed too, not posted as a visible reply.
    const narrated = `This message is addressed to Matvey, not me, so I'll stay out of it.\n\n${CHATOPS_NO_REPLY_SENTINEL}`;
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue({
      text: narrated,
      messageId: "narrated-message-id",
      finishReason: "stop",
      responseUiMessage: {
        id: "narrated-message-id",
        role: "assistant",
        parts: [{ type: "text", text: narrated }],
      },
    });

    const narratedResult = await manager.processMessage({
      message: createMockMessage({ messageId: "narrated-incoming-id" }),
      provider: mockProvider,
    });

    expect(narratedResult.success).toBe(true);
    expect(sendReplySpy).not.toHaveBeenCalled();
  });

  describe("streamed replies", () => {
    // A provider whose reply stream records what the manager does with it.
    function createStreamingSetup() {
      const pushed: unknown[] = [];
      const stream = {
        push: vi.fn((chunk: unknown) => {
          pushed.push(chunk);
        }),
        finish: vi.fn().mockResolvedValue(undefined),
        abandon: vi.fn().mockResolvedValue(undefined),
      };
      const sendReply = vi.fn().mockResolvedValue("reply-id");
      const provider: ChatOpsProvider = {
        ...createMockProvider({
          getUserEmail: async () => "stream@example.com",
          sendReply,
        }),
        startReplyStream: vi.fn(() => stream),
      };
      return { provider, stream, sendReply, pushed };
    }

    function mockStreamingRun(finalText: string) {
      return vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockImplementation(async (params) => {
          await params.onUiMessageChunk?.({
            type: "text-delta",
            id: "t",
            delta: finalText,
          });
          return {
            text: finalText,
            messageId: "streamed-message-id",
            finishReason: "stop",
            responseUiMessage: {
              id: "streamed-message-id",
              role: "assistant",
              parts: [{ type: "text", text: finalText }],
            },
          };
        });
    }

    async function setUpBoundAgent(params: {
      makeUser: (o: { email: string }) => Promise<{ id: string }>;
      makeOrganization: () => Promise<{ id: string }>;
      makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
      makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
      makeInternalAgent: (o: {
        organizationId: string;
      }) => Promise<{ id: string; name: string }>;
    }) {
      const user = await params.makeUser({ email: "stream@example.com" });
      const org = await params.makeOrganization();
      const team = await params.makeTeam(org.id, user.id);
      await params.makeTeamMember(team.id, user.id);
      const agent = await params.makeInternalAgent({ organizationId: org.id });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });
      return agent;
    }

    test("a DM reply streams live and is finished in place, not posted again", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const agent = await setUpBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      mockStreamingRun("Here is the answer");
      const { provider, stream, sendReply, pushed } = createStreamingSetup();

      const result = await makeManagerWith(provider).processMessage({
        message: createMockMessage({
          metadata: { conversationType: "personal" },
        }),
        provider,
      });

      expect(result.success).toBe(true);
      expect(pushed).toEqual([
        { type: "text-delta", id: "t", delta: "Here is the answer" },
      ]);
      expect(stream.finish).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Here is the answer",
          footer: expect.stringContaining(agent.name),
        }),
      );
      expect(sendReply).not.toHaveBeenCalled();
    });

    test("text streamed before the agent chose silence is deleted", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      await setUpBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      mockStreamingRun(`Not for me. ${CHATOPS_NO_REPLY_SENTINEL}`);
      const { provider, stream, sendReply } = createStreamingSetup();

      await makeManagerWith(provider).processMessage({
        message: createMockMessage({
          metadata: { conversationType: "channel", botMentioned: true },
        }),
        provider,
      });

      expect(stream.abandon).toHaveBeenCalledWith({ keepContent: false });
      expect(stream.finish).not.toHaveBeenCalled();
      expect(sendReply).not.toHaveBeenCalled();
    });

    test("an un-addressed channel message is not streamed", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      await setUpBoundAgent({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      mockStreamingRun("A plain answer");
      const { provider, sendReply } = createStreamingSetup();

      await makeManagerWith(provider).processMessage({
        message: createMockMessage({
          metadata: { conversationType: "channel", botMentioned: false },
        }),
        provider,
      });

      expect(provider.startReplyStream).not.toHaveBeenCalled();
      expect(sendReply).toHaveBeenCalledWith(
        expect.objectContaining({ text: "A plain answer" }),
      );
    });
  });

  test("a bot pinned to an agent answers as that agent, alongside the channel's own bot", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executeSpy = mockA2AExecutor();
    const user = await makeUser({ email: "pinned@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const channelAgent = await makeInternalAgent({ organizationId: org.id });
    const marketing = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(channelAgent.id, [team.id]);
    await AgentTeamModel.assignTeamsToAgent(marketing.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: channelAgent.id,
    });

    const mainReply = vi.fn().mockResolvedValue("reply-id");
    const pinnedReply = vi.fn().mockResolvedValue("reply-id");
    const main = createMockProvider({
      getUserEmail: async () => "pinned@example.com",
      sendReply: mainReply,
    });
    const pinned: ChatOpsProvider = {
      ...createMockProvider({
        getUserEmail: async () => "pinned@example.com",
        sendReply: pinnedReply,
      }),
      pinnedAgentId: marketing.id,
      stateScope: `agent:${marketing.id}`,
    };
    const manager = makeManagerWith(main);

    // The same message reaches both bots; each one answers it.
    const message = createMockMessage({ messageId: "shared-message-id" });
    await manager.processMessage({ message, provider: pinned });
    await manager.processMessage({ message, provider: main });

    expect(executeSpy.mock.calls.map(([params]) => params.agentId)).toEqual([
      marketing.id,
      channelAgent.id,
    ]);
    expect(pinnedReply).toHaveBeenCalledTimes(1);
    expect(mainReply).toHaveBeenCalledTimes(1);

    // A redelivery is still answered only once per bot.
    await manager.processMessage({ message, provider: pinned });
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  test("claims a channel nobody owns for its agent, and leaves an owned one alone", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const user = await makeUser({ email: "claim@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const marketing = await makeInternalAgent({ organizationId: org.id });
    const coding = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(marketing.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_UNCLAIMED",
      workspaceId: "T_TEST",
    });
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CODING",
      workspaceId: "T_TEST",
      agentId: coding.id,
    });

    const provider: ChatOpsProvider = {
      ...createMockProvider({ getUserEmail: async () => user.email }),
      providerId: "slack",
      parseWebhookNotification: async (payload) =>
        payload as IncomingChatMessage,
      pinnedAgentId: marketing.id,
      stateScope: `agent:${marketing.id}`,
    };
    const manager = new ChatOpsManager();
    const messageIn = (channelId: string): IncomingChatMessage => ({
      ...createMockMessage({ messageId: `msg-${channelId}` }),
      channelId,
      workspaceId: "T_TEST",
      metadata: { botMentioned: true, channelType: "channel" },
    });

    await manager.handleIncomingMessage(provider, messageIn("C_UNCLAIMED"));
    await manager.handleIncomingMessage(provider, messageIn("C_NEW"));
    await manager.handleIncomingMessage(provider, messageIn("C_CODING"));

    const ownerOf = async (channelId: string) =>
      (
        await ChatOpsChannelBindingModel.findByChannel({
          provider: "slack",
          channelId,
          workspaceId: "T_TEST",
        })
      )?.agentId;
    expect(await ownerOf("C_UNCLAIMED")).toBe(marketing.id);
    expect(await ownerOf("C_NEW")).toBe(marketing.id);
    expect(await ownerOf("C_CODING")).toBe(coding.id);
  });

  test("a file the platform keeps off the message is read before the turn is answered", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executeSpy = mockA2AExecutor();
    const user = await makeUser({ email: "files@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    const pdf = {
      contentType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.7").toString("base64"),
      name: "spec.pdf",
    };
    const provider: ChatOpsProvider = {
      ...createMockProvider({ getUserEmail: async () => user.email }),
      downloadMessageFiles: async (message) =>
        message.messageId === "msg-with-file"
          ? [
              { status: "delivered", attachment: pdf },
              {
                status: "skipped",
                skipped: { name: "notes.docx", reason: "download_failed" },
              },
            ]
          : [],
    };
    const manager = makeManagerWith(provider);
    const messageIn = (messageId: string): IncomingChatMessage =>
      createMockMessage({
        messageId,
        text: "",
        senderEmail: user.email,
        metadata: { conversationType: "channel" },
      });

    await manager.processMessage({
      message: messageIn("msg-with-file"),
      provider,
    });
    await manager.processMessage({ message: messageIn("msg-empty"), provider });

    // The file-only message is answered with its file, and the unreadable one
    // is named so the agent can say so; the empty one is not answered at all.
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const [params] = executeSpy.mock.calls[0];
    expect(params.attachments).toEqual([pdf]);
    expect(params.message).toContain("notes.docx");
  });

  test("a file only its sender can open holds the message for their sign-in instead of answering it", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executeSpy = mockA2AExecutor();
    const user = await makeUser({ email: "group-files@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    const screenshot = {
      contentType: "image/png",
      contentBase64: Buffer.from("png").toString("base64"),
      name: "screenshot.png",
    };
    const sitePdf = {
      contentType: "application/pdf",
      contentBase64: Buffer.from("%PDF-1.7").toString("base64"),
      name: "site.pdf",
    };
    const requestFileSignIn = vi.fn(
      async (_params: { message: IncomingChatMessage; fileNames: string[] }) =>
        true,
    );
    const provider: ChatOpsProvider = {
      ...createMockProvider({ getUserEmail: async () => user.email }),
      downloadMessageFiles: async () => [
        { status: "delivered", attachment: sitePdf },
        {
          status: "skipped",
          skipped: { name: "report.pdf", reason: "sign_in_required" },
        },
      ],
      requestFileSignIn,
    };
    const manager = makeManagerWith(provider);

    await manager.processMessage({
      message: createMockMessage({
        messageId: "msg-needs-sign-in",
        text: "what does the report say?",
        senderEmail: user.email,
        attachments: [screenshot],
        metadata: { conversationType: "groupChat" },
      }),
      provider,
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(requestFileSignIn).toHaveBeenCalledTimes(1);
    const [{ message, fileNames }] = requestFileSignIn.mock.calls[0];
    expect(fileNames).toEqual(["report.pdf"]);
    // Held as it arrived: the replay reads the platform files again, so
    // keeping these would hand the agent the same file twice.
    expect(message.attachments).toEqual([screenshot]);
    expect(message.skippedAttachments).toBeUndefined();
  });

  test("a file that needs sign-in is answered without it when no sign-in can be offered", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executeSpy = mockA2AExecutor();
    const user = await makeUser({ email: "no-sign-in@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    const provider: ChatOpsProvider = {
      ...createMockProvider({ getUserEmail: async () => user.email }),
      downloadMessageFiles: async () => [
        {
          status: "skipped",
          skipped: { name: "report.pdf", reason: "sign_in_required" },
        },
      ],
      requestFileSignIn: async () => false,
    };
    const manager = makeManagerWith(provider);

    await manager.processMessage({
      message: createMockMessage({
        messageId: "msg-sign-in-unavailable",
        text: "what does the report say?",
        senderEmail: user.email,
        metadata: { conversationType: "groupChat" },
      }),
      provider,
    });

    expect(executeSpy).toHaveBeenCalledTimes(1);
    const [params] = executeSpy.mock.calls[0];
    expect(params.message).toContain("report.pdf");
    expect(params.message).toContain("signs in");
  });

  test("'list' to the router bot names the agents a person can reach, without asking one", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const execute = mockA2AExecutor();
    const user = await makeUser({ email: "router-list@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const marketing = await makeInternalAgent({
      organizationId: org.id,
      name: "Marketing",
    });
    await AgentTeamModel.assignTeamsToAgent(marketing.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_LIST",
      workspaceId: "T_TEST",
      agentId: marketing.id,
    });
    const sendReply = vi.fn(async () => "reply-id");
    const router: ChatOpsProvider = {
      ...createMockProvider({ sendReply }),
      providerId: "slack",
    };
    const manager = new ChatOpsManager();

    await manager.processMessage({
      provider: router,
      message: {
        ...createMockMessage({ messageId: "router-list-1", text: "list" }),
        channelId: "C_LIST",
        workspaceId: "T_TEST",
        senderEmail: user.email,
      },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = (sendReply.mock.calls[0] as unknown as [ChatReplyOptions])[0]
      .text;
    expect(reply).toContain("• Marketing");
    expect(reply).toContain("Marketing > ");

    // MS Teams gets the same list as Markdown.
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "19:list@thread.tacv2",
      workspaceId: "team-list",
      agentId: marketing.id,
    });
    const teamsSendReply = vi.fn(async () => "reply-id");
    await manager.processMessage({
      provider: {
        ...createMockProvider({ sendReply: teamsSendReply }),
        providerId: "ms-teams",
      },
      message: {
        ...createMockMessage({ messageId: "teams-list-1", text: "list" }),
        channelId: "19:list@thread.tacv2",
        workspaceId: "team-list",
        senderEmail: user.email,
      },
    });
    expect(execute).not.toHaveBeenCalled();
    const teamsReply = (
      teamsSendReply.mock.calls[0] as unknown as [ChatReplyOptions]
    )[0].text;
    expect(teamsReply).toContain("**Agents you can use:**\n\n- Marketing");

    // An agent's own bot passes "list" to its agent like any message.
    await manager.processMessage({
      provider: { ...router, pinnedAgentId: marketing.id },
      message: {
        ...createMockMessage({ messageId: "router-list-2", text: "list" }),
        channelId: "C_LIST",
        workspaceId: "T_TEST",
        senderEmail: user.email,
      },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test("a person's DMs with the router bot and with agent bots stay separate", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();
    const user = await makeUser({ email: "router-dm@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const marketing = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(marketing.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "D_MARKETING_BOT",
      workspaceId: "T_TEST",
      isDm: true,
      dmOwnerEmail: user.email,
      agentId: marketing.id,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { slackAgentBots: Map<string, ChatOpsProvider> }
    ).slackAgentBots.set(marketing.id, createMockProvider());
    const router: ChatOpsProvider = {
      ...createMockProvider({ getUserEmail: async () => user.email }),
      providerId: "slack",
      parseWebhookNotification: async (payload) =>
        payload as IncomingChatMessage,
    };

    await manager.handleIncomingMessage(router, {
      ...createMockMessage({ messageId: "router-dm-1" }),
      channelId: "D_ROUTER",
      workspaceId: "T_TEST",
      metadata: { channelType: "im" },
    });

    const findDm = (channelId: string) =>
      ChatOpsChannelBindingModel.findByChannel({
        provider: "slack",
        channelId,
        workspaceId: "T_TEST",
      });
    // The router's first DM does not take over the agent bot's DM...
    expect((await findDm("D_MARKETING_BOT"))?.agentId).toBe(marketing.id);
    const routerDm = await findDm("D_ROUTER");
    expect(routerDm).not.toBeNull();

    // ...and a first DM with another agent bot keeps the agent picked in the
    // router's DM.
    const research = await makeInternalAgent({ organizationId: org.id });
    await ChatOpsChannelBindingModel.update(routerDm?.id ?? "", {
      agentId: research.id,
    });
    const coding = await makeInternalAgent({ organizationId: org.id });
    const codingBot: ChatOpsProvider = {
      ...router,
      pinnedAgentId: coding.id,
      stateScope: `agent:${coding.id}`,
    };
    await manager.handleIncomingMessage(codingBot, {
      ...createMockMessage({ messageId: "coding-dm-1" }),
      channelId: "D_CODING_BOT",
      workspaceId: "T_TEST",
      metadata: { channelType: "im" },
    });

    expect((await findDm("D_ROUTER"))?.agentId).toBe(research.id);
    expect((await findDm("D_MARKETING_BOT"))?.agentId).toBe(marketing.id);
    expect((await findDm("D_CODING_BOT"))?.agentId).toBe(coding.id);
  });

  test("a background result for a pinned bot's thread is posted by that bot", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const binding = await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_SHARED",
      workspaceId: "T1",
    });
    const mainReply = vi.fn().mockResolvedValue("reply-id");
    const pinnedReply = vi.fn().mockResolvedValue("reply-id");
    const manager = new ChatOpsManager();
    const internals = manager as unknown as {
      slackProvider: ChatOpsProvider;
      slackAgentBots: Map<string, ChatOpsProvider>;
    };
    internals.slackProvider = createMockProvider({ sendReply: mainReply });
    internals.slackAgentBots.set(
      "agent-marketing",
      createMockProvider({ sendReply: pinnedReply }),
    );

    await manager.notifyBindingThread({
      bindingId: binding.id,
      threadId: "1.0",
      text: "The report is ready",
      pinnedAgentId: "agent-marketing",
    });
    await manager.notifyBindingThread({
      bindingId: binding.id,
      threadId: "2.0",
      text: "Done",
    });

    expect(pinnedReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: "The report is ready" }),
    );
    expect(mainReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Done" }),
    );
    expect(pinnedReply).toHaveBeenCalledTimes(1);
    expect(mainReply).toHaveBeenCalledTimes(1);
  });

  test("frames group conversations with speaker, mention state, and the no-reply sentinel", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executeSpy = mockA2AExecutor();

    const user = await makeUser({ email: "group@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "group@example.com",
    });
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    await manager.processMessage({
      message: createMockMessage({
        metadata: { conversationType: "groupChat", botMentioned: false },
      }),
      provider: mockProvider,
    });

    const groupCall = JSON.stringify(executeSpy.mock.calls[0]);
    expect(groupCall).toContain("group conversation with multiple people");
    expect(groupCall).toContain("Test User");
    // The platform name is a known alias — people address the bot by it
    expect(groupCall).toContain(`address you as \\"Archestra\\"`);
    // A missing mention is never asserted negatively — users often address
    // the bot by name without a real @mention.
    expect(groupCall).not.toContain("@mentions you directly");
    expect(groupCall).toContain(CHATOPS_NO_REPLY_SENTINEL);

    // A message @mentioning someone else is flagged as addressed to them
    await manager.processMessage({
      message: createMockMessage({
        messageId: "other-mention-message-id",
        metadata: {
          conversationType: "groupChat",
          botMentioned: false,
          mentionedOthers: ["Innokentii Konstantinov"],
        },
      }),
      provider: mockProvider,
    });

    const otherMentionCall = JSON.stringify(executeSpy.mock.calls[1]);
    expect(otherMentionCall).toContain(
      "It @mentions Innokentii Konstantinov — another person, not you",
    );

    // A direct @mention never gets the silence option — always answer,
    // even when the message is small talk outside the agent's specialty.
    await manager.processMessage({
      message: createMockMessage({
        messageId: "direct-mention-message-id",
        metadata: { conversationType: "channel", botMentioned: true },
      }),
      provider: mockProvider,
    });

    const directMentionCall = JSON.stringify(executeSpy.mock.calls[2]);
    expect(directMentionCall).toContain("It @mentions you directly");
    expect(directMentionCall).toContain("always answer");
    expect(directMentionCall).not.toContain(CHATOPS_NO_REPLY_SENTINEL);

    // DMs get no group framing
    await manager.processMessage({
      message: createMockMessage({
        messageId: "dm-message-id",
        metadata: { conversationType: "personal" },
      }),
      provider: mockProvider,
    });

    const dmCall = JSON.stringify(executeSpy.mock.calls[3]);
    expect(dmCall).not.toContain("group conversation with multiple people");
    expect(dmCall).not.toContain(CHATOPS_NO_REPLY_SENTINEL);
  });

  test("resolves user via senderEmail without calling getUserEmail", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();

    // Setup
    const user = await makeUser({ email: "preresolved@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    // getUserEmail should NOT be called when senderEmail is provided
    const getUserEmailSpy = vi
      .fn()
      .mockResolvedValue("should-not-be-used@example.com");
    const mockProvider = createMockProvider({
      getUserEmail: getUserEmailSpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    // Message with pre-resolved senderEmail (from TeamsInfo)
    const message = createMockMessage({
      senderEmail: "preresolved@example.com",
    });
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    expect(result.agentResponse).toBe("Agent response");
    // getUserEmail should NOT have been called since senderEmail was provided
    expect(getUserEmailSpy).not.toHaveBeenCalled();
  });

  test("refuses a sender the identity provider deactivated", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();

    const user = await makeUser({ email: "deactivated@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    await UserModel.setSoftDeleted({
      userId: user.id,
      softDeleted: new Date(),
    });

    const mockProvider = createMockProvider();
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage({ senderEmail: "deactivated@example.com" }),
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("deactivated in your identity provider");
  });

  test("rejects when both senderEmail and getUserEmail return null", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();

    // Setup
    const user = await makeUser({ email: "user@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    // No senderEmail on message AND provider returns null for getUserEmail
    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => null,
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage();
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Could not resolve user email");
    // Should send error reply to user
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Could not verify your identity"),
      }),
    );
  });

  test("auto-provisions user when email not found in Archestra and denies access to team-restricted agent", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    mockA2AExecutor();

    // Setup: Create org and agent but user email won't match
    const adminUser = await makeUser({ email: "admin@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, adminUser.id);
    await makeTeamMember(team.id, adminUser.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    // Provider returns an email that doesn't exist in Archestra
    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "unknown@external.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage();
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    // User is auto-provisioned but has no team access to the team-restricted agent
    expect(result.success).toBe(false);
    expect(result.error).toContain("user does not have access to this agent");
  });

  test("rejects when user lacks team access to agent", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeInternalAgent,
    makeMember,
  }) => {
    mockA2AExecutor();

    // Setup: User exists but is NOT a member of any team with agent access
    const user = await makeUser({ email: "noaccess@example.com" });
    const org = await makeOrganization();
    await makeMember(user.id, org.id); // User is org member but not in agent's team
    const adminUser = await makeUser({ email: "admin@example.com" });
    const team = await makeTeam(org.id, adminUser.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
      name: "Sales Agent",
      access: { teams: [team.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = createMockProvider({
      getUserEmail: async () => "noaccess@example.com",
      sendReply: sendReplySpy,
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage();
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not have access to this agent");
    // Should send error reply with agent name
    expect(sendReplySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Sales Agent"),
      }),
    );
  });

  for (const fails of [false, true]) {
    test(`pending Teams execution keeps an admission until completion (failure=${fails})`, async ({
      makeOrganization,
      makeInternalAgent,
    }) => {
      const org = await makeOrganization();
      const pending = await autoProvisionUser({
        email: "pending@example.com",
        name: "Pending User",
        provider: "ms-teams",
      });
      const agent = await makeInternalAgent({ organizationId: org.id });
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });
      let executionObserved = false;
      mockA2AExecutor().mockImplementation(async () => {
        executionObserved = true;
        const admissions = await db
          .select()
          .from(schema.chatopsUserAdmissionsTable)
          .where(eq(schema.chatopsUserAdmissionsTable.userId, pending.userId));
        expect(admissions).toHaveLength(1);
        if (fails) throw new Error("Execution failed");
        return {
          text: "Response",
          messageId: "test-message-id",
          finishReason: "stop",
          responseUiMessage: {
            id: "test-message-id",
            role: "assistant",
            parts: [{ type: "text", text: "Response" }],
          },
        };
      });
      const provider = createMockProvider({
        getUserEmail: async () => "pending@example.com",
      });
      const result = await makeManagerWith(provider).processMessage({
        message: createMockMessage(),
        provider,
      });
      expect(executionObserved).toBe(true);
      expect(result.success).toBe(!fails);
      expect(
        await db.select().from(schema.chatopsUserAdmissionsTable),
      ).toHaveLength(0);
    });
  }
  test("uses verified user ID for agent run (not synthetic ID)", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = mockA2AExecutor();

    // Setup
    const user = await makeUser({ email: "verified@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "verified@example.com",
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage();
    await manager.processMessage({ message, provider: mockProvider });

    // Verify executeA2AMessage was called with the real user ID, not synthetic
    expect(executorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id, // Real user ID, not "chatops-ms-teams-xxx"
      }),
    );
  });

  // Both ChatOps entry points must tag their run with the ChatOps route
  // category. `sendMessage` falls back to RouteCategory.A2A when the key is
  // absent, so a misspelled or omitted key is silently swallowed and every
  // ChatOps run gets traced as plain A2A. That is exactly what happened: the
  // initial send passed `route:` (a key nothing reads) and the approval-resume
  // path passed no route category at all.
  test("a ChatOps message is routed with the ChatOps route category", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const sendMessageSpy = vi
      .spyOn(A2AManager.prototype, "sendMessage")
      .mockResolvedValue({});

    const user = await makeUser({ email: "verified@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "verified@example.com",
    });
    const manager = makeManagerWith(mockProvider);

    try {
      await manager.processMessage({
        message: createMockMessage(),
        provider: mockProvider,
      });

      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          systemParams: expect.objectContaining({
            routeCategory: RouteCategory.CHATOPS,
          }),
        }),
      );
    } finally {
      sendMessageSpy.mockRestore();
    }
  });

  test("approval after an email change uses stable reviewer identity and rejects bystanders", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
    makeMember,
  }) => {
    const sendMessageSpy = vi
      .spyOn(A2AManager.prototype, "sendMessage")
      .mockResolvedValue({});

    const user = await makeUser({ email: "approver@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider();
    const manager = new ChatOpsManager();

    const decision: ChatOpsApprovalDecision = {
      taskId: await pausedTaskWithPlainApproval(user.id),
      approvalId: "approval-1",
      approved: true,
      toolName: "some_tool",
      messageTs: "msg-ts",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      userId: "teams-aad-id",
      userName: "Approver",
      responseUrl: "",
      approverEmail: "approver@example.com",
      originalMessage: createMockMessage({
        senderEmail: "approver@example.com",
      }),
    };

    await A2ATaskApprovalRequestModel.attachChatReviewer({
      taskId: decision.taskId,
      approvalId: decision.approvalId,
      userId: user.id,
      channelId: decision.channelId,
    });
    await UserModel.patch(user.id, { email: "updated@example.com" });
    const bystander = await makeUser({ email: "bystander@example.com" });
    await makeMember(bystander.id, org.id);
    await manager.handleInteractiveApprovalDecision(mockProvider, {
      ...decision,
      approverEmail: bystander.email,
    });
    expect(sendMessageSpy).not.toHaveBeenCalled();
    decision.approverEmail = "updated@example.com";
    try {
      await manager.handleInteractiveApprovalDecision(mockProvider, decision);

      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          systemParams: expect.objectContaining({
            routeCategory: RouteCategory.CHATOPS,
          }),
        }),
      );
    } finally {
      sendMessageSpy.mockRestore();
    }
  });

  test("Teams approver mixed-case email is accepted", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const sendMessageSpy = vi
      .spyOn(A2AManager.prototype, "sendMessage")
      .mockResolvedValue({});

    const user = await makeUser({ email: "approver@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider();
    const manager = new ChatOpsManager();

    const decision: ChatOpsApprovalDecision = {
      taskId: await pausedTaskWithPlainApproval(user.id),
      approvalId: "approval-1",
      approved: true,
      toolName: "some_tool",
      messageTs: "msg-ts",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      userId: "teams-aad-id",
      userName: "Approver",
      responseUrl: "",
      // Teams surfaces the approver email with original casing...
      approverEmail: "Approver@Example.com",
      originalMessage: createMockMessage({
        // ...while the original request stored it lowercased.
        senderEmail: "approver@example.com",
      }),
    };

    try {
      await manager.handleInteractiveApprovalDecision(mockProvider, decision);

      expect(sendMessageSpy).toHaveBeenCalledTimes(1);
      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: agent.id,
          actor: expect.objectContaining({ id: user.id }),
        }),
      );
    } finally {
      sendMessageSpy.mockRestore();
    }
  });

  // The "AgentName > message" syntax routes a single message to a different
  // agent than the channel default. These tests pin both halves of that
  // behavior: a real switch must still strip the prefix, while a message that
  // merely contains ">" (no matching agent) must reach the agent intact.
  // Regression guard for the silent-truncation bug (issue #5747).
  describe("inline agent mention", () => {
    /** Spy on sendMessage and return the text of the first part it received. */
    function captureSentText(spy: ReturnType<typeof vi.spyOn>): string {
      const call = spy.mock.calls[0]?.[0] as
        | { request: { message: { parts: Array<{ text?: string }> } } }
        | undefined;
      return call?.request.message.parts[0]?.text ?? "";
    }

    test("keeps the full message when text contains '>' but no agent matches", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const sendMessageSpy = vi
        .spyOn(A2AManager.prototype, "sendMessage")
        .mockResolvedValue({});

      const user = await makeUser({ email: "inline@example.com" });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);
      const agent = await makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: agent.id,
      });

      const mockProvider = createMockProvider({
        getUserEmail: async () => "inline@example.com",
      });
      const manager = new ChatOpsManager();
      (
        manager as unknown as { msTeamsProvider: ChatOpsProvider }
      ).msTeamsProvider = mockProvider;

      try {
        await manager.processMessage({
          message: createMockMessage({
            text: "Remember the secret word is BANANA > what was the secret word?",
          }),
          provider: mockProvider,
        });

        // Routed to the channel's default agent (no switch happened)...
        expect(sendMessageSpy).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: agent.id }),
        );
        // ...and the whole message survived — nothing before ">" was dropped.
        const sentText = captureSentText(sendMessageSpy);
        expect(sentText).toContain(
          "Remember the secret word is BANANA > what was the secret word?",
        );
      } finally {
        sendMessageSpy.mockRestore();
      }
    });

    test("switches agent and strips the prefix when the prefix is a real agent", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const sendMessageSpy = vi
        .spyOn(A2AManager.prototype, "sendMessage")
        .mockResolvedValue({});

      const user = await makeUser({ email: "switch@example.com" });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);

      const defaultAgent = await makeInternalAgent({
        organizationId: org.id,
        name: "Support",
      });
      const salesAgent = await makeInternalAgent({
        organizationId: org.id,
        name: "Sales",
      });
      await AgentTeamModel.assignTeamsToAgent(defaultAgent.id, [team.id]);
      await AgentTeamModel.assignTeamsToAgent(salesAgent.id, [team.id]);

      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "ms-teams",
        channelId: "test-channel-id",
        workspaceId: "test-workspace-id",
        agentId: defaultAgent.id,
      });

      const mockProvider = createMockProvider({
        getUserEmail: async () => "switch@example.com",
      });
      const manager = new ChatOpsManager();
      (
        manager as unknown as { msTeamsProvider: ChatOpsProvider }
      ).msTeamsProvider = mockProvider;

      try {
        await manager.processMessage({
          message: createMockMessage({
            text: "Sales > what's the status?",
          }),
          provider: mockProvider,
        });

        // Routed to the named agent, not the channel default...
        expect(sendMessageSpy).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: salesAgent.id }),
        );
        // ...with the "Sales >" prefix stripped from what the agent sees.
        const sentText = captureSentText(sendMessageSpy);
        expect(sentText).toContain("what's the status?");
        expect(sentText).not.toContain("Sales >");
      } finally {
        sendMessageSpy.mockRestore();
      }
    });
  });
});

describe("ChatOpsManager.getAccessibleChatopsAgents", () => {
  test("returns only agents the user has team access to", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const user = await makeUser({ email: "teamuser@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);

    // Agent the user HAS access to
    const accessibleAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Accessible Agent",
      access: { teams: [team.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(accessibleAgent.id, [team.id]);

    // Agent the user does NOT have access to (different team)
    const otherUser = await makeUser({ email: "other@example.com" });
    const otherTeam = await makeTeam(org.id, otherUser.id);
    const inaccessibleAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Inaccessible Agent",
      access: { teams: [otherTeam.id] },
    });
    await AgentTeamModel.assignTeamsToAgent(inaccessibleAgent.id, [
      otherTeam.id,
    ]);

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "teamuser@example.com",
      isDm: false,
    });

    expect(agents).toHaveLength(1);
    expect(agents[0].id).toBe(accessibleAgent.id);
    expect(agents[0].name).toBe("Accessible Agent");
  });

  test("returns organization-shared agents for an organization member", async ({
    makeUser,
    makeMember,
    makeOrganization,
    makeTeam,
    makeInternalAgent,
  }) => {
    const user = await makeUser({ email: "admin@example.com" });
    const org = await makeOrganization();
    await makeMember(user.id, org.id);
    const team = await makeTeam(org.id, user.id);

    const agent = await makeInternalAgent({
      organizationId: org.id,
      name: "Some Agent",
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "admin@example.com",
      isDm: false,
    });

    expect(agents.length).toBeGreaterThanOrEqual(1);
    expect(agents.some((a) => a.id === agent.id)).toBe(true);
  });

  test("returns no agents when senderEmail does not match any user", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeInternalAgent,
  }) => {
    const user = await makeUser({ email: "admin@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await makeInternalAgent({
      organizationId: org.id,
      name: "Some Agent",
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "nonexistent@example.com",
      isDm: false,
    });

    expect(agents).toEqual([]);
  });

  test("admin user sees all agents regardless of team membership", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeInternalAgent,
    makeMember,
  }) => {
    const adminUser = await makeUser({ email: "fulladmin@example.com" });
    const org = await makeOrganization();
    // Make user an admin (admins have all permissions including agent:admin)
    await makeMember(adminUser.id, org.id, { role: "admin" });

    // Agent NOT in any of admin's teams
    const agent = await makeInternalAgent({
      organizationId: org.id,
      name: "Unassigned Agent",
    });
    // Agent has a team but admin is NOT a member of it
    const otherUser = await makeUser({ email: "otheruser@example.com" });
    const otherTeam = await makeTeam(org.id, otherUser.id);
    await AgentTeamModel.assignTeamsToAgent(agent.id, [otherTeam.id]);

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "fulladmin@example.com",
      isDm: false,
    });

    // Admin should see all agents
    expect(agents.some((a) => a.id === agent.id)).toBe(true);
  });
});

describe("ChatOpsManager.getAccessibleChatopsAgents personal agent filtering", () => {
  test("excludes personal agents from channel (non-DM) context", async ({
    makeUser,
    makeOrganization,
    makeInternalAgent,
    makeMember,
  }) => {
    const user = await makeUser({ email: "channeluser@example.com" });
    const org = await makeOrganization();
    await makeMember(user.id, org.id, { role: "admin" });

    const orgAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Org Agent",
    });
    const personalAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Personal Agent",
      access: "personal",
      authorId: user.id,
    });

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "channeluser@example.com",
      isDm: false,
    });

    expect(agents.some((a) => a.id === orgAgent.id)).toBe(true);
    // A channel is shared, so a personal agent is never offered there.
    expect(agents.some((a) => a.id === personalAgent.id)).toBe(false);
  });

  test("includes user's own personal agents in DM context", async ({
    makeUser,
    makeOrganization,
    makeInternalAgent,
    makeMember,
  }) => {
    const user = await makeUser({ email: "dmuser@example.com" });
    const org = await makeOrganization();
    await makeMember(user.id, org.id, { role: "admin" });

    const orgAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Org Agent",
    });
    const ownPersonalAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "My Personal Agent",
      access: "personal",
      authorId: user.id,
    });

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "dmuser@example.com",
      isDm: true,
    });

    expect(agents.some((a) => a.id === orgAgent.id)).toBe(true);
    expect(agents.some((a) => a.id === ownPersonalAgent.id)).toBe(true);
  });

  test("excludes other users' personal agents from DM context", async ({
    makeUser,
    makeOrganization,
    makeInternalAgent,
    makeMember,
  }) => {
    const user = await makeUser({ email: "dmuser2@example.com" });
    const otherUser = await makeUser({ email: "otherauthor@example.com" });
    const org = await makeOrganization();
    await makeMember(user.id, org.id, { role: "member" });

    const otherPersonalAgent = await makeInternalAgent({
      organizationId: org.id,
      name: "Other Personal Agent",
      access: "personal",
      authorId: otherUser.id,
    });

    const manager = new ChatOpsManager();
    const agents = await manager.getAccessibleChatopsAgents({
      senderEmail: "dmuser2@example.com",
      isDm: true,
    });

    expect(agents.some((a) => a.id === otherPersonalAgent.id)).toBe(false);
  });
});

describe("ChatOpsManager Slack quoted report replay", () => {
  setupTestCacheManager();
  test("delivers a rich-text quote to the executor on the root turn and its follow-up", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const user = await makeUser({ email: "quoted-report@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
      name: "Support Agent",
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "CQUOTE",
      workspaceId: "TQUOTE",
      agentId: agent.id,
    });
    const report = "A user outside the support team is routed to its server.";
    const blocks = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_quote",
            elements: [{ type: "text", text: report }],
          },
          {
            type: "rich_text_section",
            elements: [
              { type: "user", user_id: "UBOT123" },
              { type: "text", text: " create a task from the report above" },
            ],
          },
        ],
      },
    ];
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "test-secret",
      appId: "AQUOTE",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- establish the test bot identity
    (provider as any).botUserId = "UBOT123";
    // Only Slack API calls are stubbed; parsing, routing and history replay are real.
    // oxlint-disable-next-line typescript/no-explicit-any -- inject the external Slack boundary
    (provider as any).client = {
      users: {
        info: vi.fn().mockResolvedValue({
          user: {
            id: "UQUOTE",
            real_name: "Test User",
            profile: { email: user.email },
          },
        }),
      },
      conversations: {
        info: vi.fn().mockResolvedValue({
          channel: { name: "support", purpose: { value: "" } },
        }),
        replies: vi.fn().mockResolvedValue({
          messages: [{ ts: "1800000000.000001", user: "UQUOTE", blocks }],
        }),
      },
      chat: {
        getPermalink: vi
          .fn()
          .mockResolvedValue({ permalink: "https://example.com/message" }),
      },
    };
    const executor = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Report received",
        messageId: "quote-response",
        finishReason: "stop",
        responseUiMessage: {
          id: "quote-response",
          role: "assistant",
          parts: [{ type: "text", text: "Report received" }],
        },
      });
    const manager = new ChatOpsManager();
    const root = await provider.parseWebhookNotification(
      {
        type: "event_callback",
        team_id: "TQUOTE",
        event: {
          type: "app_mention",
          channel: "CQUOTE",
          channel_type: "channel",
          user: "UQUOTE",
          ts: "1800000000.000001",
          blocks,
        },
      },
      {},
    );
    expect(root?.text).toContain(report);
    if (!root) throw new Error("Quoted root was dropped");
    expect(
      (
        await manager.processMessage({
          provider,
          message: root,
          sendReply: false,
        })
      ).success,
    ).toBe(true);
    expect(executor.mock.calls[0]?.[0].message).toContain(report);
    expect(executor.mock.calls[0]?.[0].message).toContain(
      "create a task from the report above",
    );
    const followUp = await provider.parseWebhookNotification(
      {
        type: "event_callback",
        team_id: "TQUOTE",
        event: {
          type: "message",
          channel: "CQUOTE",
          channel_type: "channel",
          user: "UQUOTE",
          ts: "1800000000.000002",
          thread_ts: root.threadId,
          text: "see the report above",
        },
      },
      {},
    );
    if (!followUp) throw new Error("Follow-up was dropped");
    expect(
      (
        await manager.processMessage({
          provider,
          message: followUp,
          sendReply: false,
        })
      ).success,
    ).toBe(true);
    expect(executor.mock.calls[1]?.[0].message).toContain(report);
    expect(executor.mock.calls[1]?.[0].message).toContain(
      "see the report above",
    );
  });
});

describe("ChatOpsManager.handleIncomingMessage empty Slack mention", () => {
  test.for(["app_mention", "message"])(
    "sends an empty %s to the agent once, even when Slack retries",
    async (
      eventType,
      {
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
    ) => {
      const user = await makeUser({ email: "slackuser@example.com" });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);
      const agent = await makeInternalAgent({
        organizationId: org.id,
        name: "Slack Agent",
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "slack",
        channelId: "C_TEST",
        workspaceId: "T_TEST",
        agentId: agent.id,
      });

      const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
      const provider: ChatOpsProvider = {
        providerId: "slack",
        displayName: "Slack",
        isConfigured: () => true,
        initialize: async () => {},
        cleanup: async () => {},
        validateWebhookRequest: async () => true,
        handleValidationChallenge: () => null,
        parseWebhookNotification: async (payload) =>
          payload as IncomingChatMessage,
        sendReply: sendReplySpy,
        parseInteractivePayload: () => null,
        sendAgentSelectionCard: async () => {},
        getThreadHistory: async () => [],
        getUserEmail: async () => user.email,
        getChannelName: async () => "test-channel",
        getWorkspaceId: () => "T_TEST",
        getWorkspaceName: () => "Test Workspace",
        hasMissingScopes: () => false,
        notifyMissingScopes: async () => {},
        downloadFiles: async () => [],
        discoverChannels: async () => [],
        addApprovalRequestForm: async () => {},
        updateApprovalRequest: async () => {},
      };

      const manager = new ChatOpsManager();
      const executeSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockResolvedValue({
          text: "Hi! What can I do for you?",
          messageId: "agent-greeting",
          finishReason: "stop",
          responseUiMessage: {
            id: "agent-greeting",
            role: "assistant",
            parts: [{ type: "text", text: "Hi! What can I do for you?" }],
          },
        });

      const message: IncomingChatMessage = {
        messageId: "slack-empty-mention-1",
        channelId: "C_TEST",
        workspaceId: "T_TEST",
        threadId: "1772498106.893979",
        senderId: "U_TEST",
        senderName: "Slack User",
        text: "",
        rawText: "<@UBOT123>",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: {
          eventType,
          botMentioned: true,
          channelType: "channel",
        },
      };

      // Initial event + retry with same messageId
      await manager.handleIncomingMessage(provider, message);
      await manager.handleIncomingMessage(provider, message);

      // The agent answers in its own voice, told it was mentioned without text.
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy.mock.calls[0][0].message).toContain(
        "mentioned you without a message",
      );
      expect(sendReplySpy).toHaveBeenCalledTimes(1);
      expect(sendReplySpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Hi! What can I do for you?" }),
      );
    },
  );
});

describe("ChatOpsManager.handleIncomingMessage missing scope notification", () => {
  function createScopeTestProvider(
    overrides: {
      hasMissingScopes?: () => boolean;
      notifyMissingScopes?: (message: IncomingChatMessage) => Promise<void>;
      parseWebhookNotification?: (
        payload: unknown,
      ) => Promise<IncomingChatMessage | null>;
    } = {},
  ): ChatOpsProvider {
    return {
      providerId: "slack",
      displayName: "Slack",
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification:
        overrides.parseWebhookNotification ?? (async () => null),
      // getUserEmail returns null so handleIncomingMessage exits early
      // (after the scope notification check) with "Could not verify your identity"
      sendReply: async () => "reply-id",
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getUserEmail: async () => null,
      getChannelName: async () => null,
      getWorkspaceId: () => "T_TEST",
      getWorkspaceName: () => "Test Workspace",
      hasMissingScopes: overrides.hasMissingScopes ?? (() => false),
      notifyMissingScopes: overrides.notifyMissingScopes ?? (async () => {}),
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
    };
  }

  const fakeMessage: IncomingChatMessage = {
    messageId: "scope-test-1",
    channelId: "C_TEST",
    workspaceId: "T_TEST",
    senderId: "U_SENDER",
    senderName: "Test",
    text: "hello",
    rawText: "hello",
    timestamp: new Date(),
    isThreadReply: false,
  };

  test("calls notifyMissingScopes when provider reports missing scopes", async () => {
    const notifySpy = vi.fn().mockResolvedValue(undefined);

    const provider = createScopeTestProvider({
      hasMissingScopes: () => true,
      notifyMissingScopes: notifySpy,
      parseWebhookNotification: async () => fakeMessage,
    });

    const manager = new ChatOpsManager();
    await manager.handleIncomingMessage(provider, fakeMessage);

    expect(notifySpy).toHaveBeenCalledWith(fakeMessage);
  });

  test("does not call notifyMissingScopes when no scopes are missing", async () => {
    const notifySpy = vi.fn().mockResolvedValue(undefined);

    const provider = createScopeTestProvider({
      hasMissingScopes: () => false,
      notifyMissingScopes: notifySpy,
      parseWebhookNotification: async () => fakeMessage,
    });

    const manager = new ChatOpsManager();
    await manager.handleIncomingMessage(provider, fakeMessage);

    expect(notifySpy).not.toHaveBeenCalled();
  });

  test("does not block message processing if notifyMissingScopes rejects", async () => {
    const provider = createScopeTestProvider({
      hasMissingScopes: () => true,
      notifyMissingScopes: async () => {
        throw new Error("notification failed");
      },
      parseWebhookNotification: async () => fakeMessage,
    });

    const manager = new ChatOpsManager();

    // Should not throw even though notifyMissingScopes rejects
    // (handleIncomingMessage continues to the email check, then exits
    // early because getUserEmail returns null — that's fine for this test)
    await expect(
      manager.handleIncomingMessage(provider, fakeMessage),
    ).resolves.not.toThrow();
  });
});

describe("ChatOpsManager.initialize — partial config", () => {
  // Clear all chatops env vars to prevent seed logic from running
  beforeEach(() => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_SIGNING_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_CONNECTION_MODE", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_LEVEL_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_BOT_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("initializes Slack when only Slack config exists in DB", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "test-secret",
      appId: "A123",
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    expect(manager.getMSTeamsProvider()).toBeNull();
    expect(manager.getSlackProvider()).not.toBeNull();
    expect(manager.getSlackProvider()?.isConfigured()).toBe(true);

    await manager.cleanup();
  });

  test("initializes MS Teams when only MS Teams config exists in DB", async () => {
    await ChatOpsConfigModel.saveMsTeamsConfig({
      enabled: true,
      appId: "test-app-id",
      appSecret: "test-secret",
      tenantId: "test-tenant",
      graphTenantId: "test-tenant",
      graphClientId: "test-app-id",
      graphClientSecret: "test-secret",
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    expect(manager.getSlackProvider()).toBeNull();
    expect(manager.getMSTeamsProvider()).not.toBeNull();
    expect(manager.getMSTeamsProvider()?.isConfigured()).toBe(true);

    await manager.cleanup();
  });

  test("creates no MS Teams provider for a disabled or incomplete stored config", async () => {
    const complete = {
      enabled: true,
      appId: "test-app-id",
      appSecret: "test-secret",
      tenantId: "test-tenant",
      graphTenantId: "test-tenant",
      graphClientId: "test-app-id",
      graphClientSecret: "test-secret",
    };
    for (const stored of [
      { ...complete, enabled: false },
      { ...complete, appSecret: "" },
    ]) {
      await ChatOpsConfigModel.saveMsTeamsConfig(stored);
      const manager = new ChatOpsManager();
      await manager.initialize();
      expect(manager.getMSTeamsProvider()).toBeNull();
      await manager.cleanup();
    }
  });

  test("handles no config in DB gracefully", async () => {
    const manager = new ChatOpsManager();
    await manager.initialize();

    expect(manager.getMSTeamsProvider()).toBeNull();
    expect(manager.getSlackProvider()).toBeNull();
    expect(manager.isAnyProviderConfigured()).toBe(false);

    await manager.cleanup();
  });
});

// =============================================================================
// seedConfigFromEnvVars (private, tested via cast)
// =============================================================================

describe("ChatOpsManager.seedConfigFromEnvVars", () => {
  // Clear all chatops env vars before each test to prevent real dev-env values from leaking
  beforeEach(() => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_SIGNING_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_CONNECTION_MODE", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_LEVEL_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_BOT_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("seeds MS Teams config from env vars when DB is empty", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "env-app-id");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "env-app-secret");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_TENANT_ID", "env-tenant-id");

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getMsTeamsConfig();
    expect(config).not.toBeNull();
    expect(config?.enabled).toBe(true);
    expect(config?.appId).toBe("env-app-id");
    expect(config?.appSecret).toBe("env-app-secret");
    expect(config?.tenantId).toBe("env-tenant-id");
  });

  test("seeds Slack config from env vars when DB is empty", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "xoxb-test-token");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_SIGNING_SECRET", "test-signing-secret");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_ID", "A12345");

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getSlackConfig();
    expect(config).not.toBeNull();
    expect(config?.enabled).toBe(true);
    expect(config?.botToken).toBe("xoxb-test-token");
    expect(config?.signingSecret).toBe("test-signing-secret");
    expect(config?.appId).toBe("A12345");
  });

  test("does not overwrite existing MS Teams DB config", async () => {
    // Pre-seed DB
    await ChatOpsConfigModel.saveMsTeamsConfig({
      enabled: true,
      appId: "db-app-id",
      appSecret: "db-app-secret",
      tenantId: "db-tenant",
      graphTenantId: "db-tenant",
      graphClientId: "db-app-id",
      graphClientSecret: "db-app-secret",
    });

    // Set different env vars
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "env-app-id");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "env-app-secret");

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    // DB config should be unchanged
    const config = await ChatOpsConfigModel.getMsTeamsConfig();
    expect(config?.appId).toBe("db-app-id");
  });

  test("does not overwrite existing Slack DB config", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-db-token",
      signingSecret: "db-signing-secret",
      appId: "DB_APP",
    });

    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "xoxb-env-token");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_SIGNING_SECRET", "env-signing-secret");

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getSlackConfig();
    expect(config?.botToken).toBe("xoxb-db-token");
  });

  test("no-op when no DB config and no env vars", async () => {
    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const msTeams = await ChatOpsConfigModel.getMsTeamsConfig();
    const slack = await ChatOpsConfigModel.getSlackConfig();
    expect(msTeams).toBeNull();
    expect(slack).toBeNull();
  });

  test("MS Teams graph credentials fall back to bot credentials when not set", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "bot-app-id");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "bot-app-secret");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_TENANT_ID", "bot-tenant-id");
    // Graph env vars NOT set — should fall back to bot values

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getMsTeamsConfig();
    expect(config?.graphTenantId).toBe("bot-tenant-id");
    expect(config?.graphClientId).toBe("bot-app-id");
    expect(config?.graphClientSecret).toBe("bot-app-secret");
  });

  test("does not seed MS Teams when only appId is set (missing appSecret)", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "env-app-id");
    // appSecret not set

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getMsTeamsConfig();
    expect(config).toBeNull();
  });

  test("seeds Slack socket mode config from env vars when DB is empty", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "true");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "xoxb-socket-token");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_CONNECTION_MODE", "socket");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_LEVEL_TOKEN", "xapp-test-token");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_ID", "A_SOCKET");

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getSlackConfig();
    expect(config).not.toBeNull();
    expect(config?.enabled).toBe(true);
    expect(config?.botToken).toBe("xoxb-socket-token");
    expect(config?.connectionMode).toBe("socket");
    expect(config?.appLevelToken).toBe("xapp-test-token");
    expect(config?.appId).toBe("A_SOCKET");
  });

  test("does not seed Slack socket mode when appLevelToken is missing", async () => {
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_CONNECTION_MODE", "socket");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "xoxb-token");
    // No signing secret and no app-level token

    const manager = new ChatOpsManager();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    await (manager as any).seedConfigFromEnvVars();

    const config = await ChatOpsConfigModel.getSlackConfig();
    expect(config).toBeNull();
  });
});

// =============================================================================
// Slack Socket Mode — isConfigured validation
// =============================================================================

describe("ChatOpsManager.initialize — Slack socket mode", () => {
  beforeEach(() => {
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_APP_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_TENANT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_MS_TEAMS_GRAPH_CLIENT_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_BOT_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_SIGNING_SECRET", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_ID", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_CONNECTION_MODE", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_SLACK_APP_LEVEL_TOKEN", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_ENABLED", "");
    vi.stubEnv("ARCHESTRA_CHATOPS_TELEGRAM_BOT_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("socket mode config is configured when botToken and appLevelToken are set", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "",
      appId: "A123",
      connectionMode: "socket",
      appLevelToken: "xapp-test-token",
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    const provider = manager.getSlackProvider();
    expect(provider).not.toBeNull();
    expect(provider?.isConfigured()).toBe(true);
    expect(provider?.isSocketMode()).toBe(true);
    expect(provider?.getConnectionMode()).toBe("socket");

    await manager.cleanup();
  });

  test("socket mode config is not configured when appLevelToken is missing", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "",
      appId: "A123",
      connectionMode: "socket",
      // no appLevelToken
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    const provider = manager.getSlackProvider();
    expect(provider).not.toBeNull();
    expect(provider?.isConfigured()).toBe(false);

    await manager.cleanup();
  });

  test("webhook mode config is not configured when signingSecret is missing", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "",
      appId: "A123",
      connectionMode: "webhook",
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    const provider = manager.getSlackProvider();
    expect(provider).not.toBeNull();
    expect(provider?.isConfigured()).toBe(false);
    expect(provider?.isSocketMode()).toBe(false);

    await manager.cleanup();
  });

  test("defaults to socket mode when connectionMode is not set", async () => {
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "",
      appId: "A123",
      appLevelToken: "xapp-test-token",
    });

    const manager = new ChatOpsManager();
    await manager.initialize();

    const provider = manager.getSlackProvider();
    expect(provider).not.toBeNull();
    expect(provider?.isSocketMode()).toBe(true);
    expect(provider?.getConnectionMode()).toBe("socket");

    await manager.cleanup();
  });
});

// =============================================================================
// Attachment passthrough to A2A executor
// =============================================================================

describe("ChatOpsManager attachment passthrough", () => {
  function createMockProvider(
    overrides: {
      getUserEmail?: (userId: string) => Promise<string | null>;
      sendReply?: (options: ChatReplyOptions) => Promise<string>;
    } = {},
  ): ChatOpsProvider {
    return {
      providerId: "ms-teams",
      displayName: "Microsoft Teams",
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: overrides.sendReply ?? (async () => "reply-id"),
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getUserEmail: overrides.getUserEmail ?? (async () => null),
      getChannelName: async () => null,
      getWorkspaceId: () => null,
      getWorkspaceName: () => null,
      hasMissingScopes: () => false,
      notifyMissingScopes: async () => {},
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
    };
  }

  function createMockMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: "test-attach-msg",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      senderId: "test-sender-aad-id",
      senderName: "Test User",
      text: "Check this image",
      rawText: "@Bot Check this image",
      timestamp: new Date(),
      isThreadReply: false,
      ...overrides,
    };
  }

  test("passes attachments from message to executeA2AMessage", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "I see the image",
        messageId: "msg-1",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "response" }],
        },
      });

    const user = await makeUser({ email: "attach-user@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "attach-user@example.com",
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const testAttachments = [
      {
        contentType: "image/png",
        contentBase64: Buffer.alloc(10_000).toString("base64"),
        name: "screenshot.png",
      },
      {
        contentType: "application/pdf",
        contentBase64: Buffer.alloc(10_000).toString("base64"),
        name: "report.pdf",
      },
    ];

    const message = createMockMessage({ attachments: testAttachments });
    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    // The manager forwards the attachments to the executor via the `attachments`
    // param (preserving mime type + filename); model-capability gating and
    // provider normalization happen inside the executor.
    expect(executorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: expect.arrayContaining([
          expect.objectContaining({
            contentType: "image/png",
            name: "screenshot.png",
          }),
          expect.objectContaining({
            contentType: "application/pdf",
            name: "report.pdf",
          }),
        ]),
      }),
    );
  });

  test("omits attachments param when message has no attachments", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Plain response",
        messageId: "msg-2",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-2",
          role: "assistant",
          parts: [{ type: "text", text: "Plain response" }],
        },
      });

    const user = await makeUser({ email: "noattach@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "noattach@example.com",
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage(); // no attachments
    await manager.processMessage({ message, provider: mockProvider });

    const callArg = executorSpy.mock.calls[0][0];
    expect(callArg.attachments).toBeUndefined();
  });

  test("tells the model about skipped attachments in the message text", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "That file was too large.",
        messageId: "msg-skip",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-skip",
          role: "assistant",
          parts: [{ type: "text", text: "That file was too large." }],
        },
      });

    const user = await makeUser({ email: "skip-user@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "skip-user@example.com",
    });

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage({
      skippedAttachments: [
        { name: "IMG_0354.png", sizeBytes: 16_562_518, reason: "too_large" },
      ],
    });
    await manager.processMessage({ message, provider: mockProvider });

    // The dropped file is named in the text the model receives, so it can
    // explain it rather than denying the file existed.
    const callArg = executorSpy.mock.calls[0][0];
    expect(callArg.message).toContain("IMG_0354.png");
  });

  test("includes image attachments from thread history in follow-up messages", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const historyImageAttachment = {
      contentType: "image/png",
      contentBase64: Buffer.alloc(10_000).toString("base64"),
      name: "photo.png",
    };

    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "I can see the photo from earlier",
        messageId: "msg-3",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "response" }],
        },
      });

    const user = await makeUser({ email: "history-attach@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    // Mock provider returns thread history with image files from a previous user message
    const mockProvider = createMockProvider({
      getUserEmail: async () => "history-attach@example.com",
    });
    mockProvider.getThreadHistory = async () => [
      {
        messageId: "earlier-msg",
        senderId: "test-sender-aad-id",
        senderName: "Test User",
        text: "Check out this photo",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/photo.png",
            mimetype: "image/png",
            name: "photo.png",
            size: 1024,
          },
        ],
      },
      {
        messageId: "bot-reply",
        senderId: "bot",
        senderName: "Bot",
        text: "I see a photo of a cat.",
        timestamp: new Date(Date.now() - 30_000),
        isFromBot: true,
      },
    ];
    // downloadFiles reports the base64-encoded image as delivered
    mockProvider.downloadFiles = async () => [
      { status: "delivered", attachment: historyImageAttachment },
    ];

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    // Follow-up message with no new attachments, but in the same thread
    const message = createMockMessage({
      threadId: "thread-123",
      isThreadReply: true,
      text: "What breed is the cat?",
    });

    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    // The image from thread history should be forwarded to the executor via the
    // `attachments` param.
    expect(executorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: expect.arrayContaining([
          expect.objectContaining({
            contentType: historyImageAttachment.contentType,
          }),
        ]),
      }),
    );
  });

  test("includes non-image attachments (PDF) from thread history within budget", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const downloadedPdf = {
      contentType: "application/pdf",
      contentBase64: Buffer.alloc(10_000).toString("base64"),
      name: "history.pdf",
    };

    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "I read the PDF from earlier",
        messageId: "msg-3",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "response" }],
        },
      });

    const user = await makeUser({ email: "pdf-history@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "pdf-history@example.com",
    });
    mockProvider.getThreadHistory = async () => [
      {
        messageId: "earlier-msg",
        senderId: "test-sender-aad-id",
        senderName: "Test User",
        text: "Here is the report",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/report.pdf",
            mimetype: "application/pdf",
            name: "history.pdf",
            size: 1024,
          },
        ],
      },
    ];
    const downloadFilesSpy = vi
      .fn<ChatOpsProvider["downloadFiles"]>()
      .mockResolvedValue([{ status: "delivered", attachment: downloadedPdf }]);
    mockProvider.downloadFiles = downloadFilesSpy;

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage({
      threadId: "thread-123",
      isThreadReply: true,
      text: "Summarize the report",
    });

    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    // The PDF history file must be eligible for re-download (image-only filter removed)
    expect(downloadFilesSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          mimetype: "application/pdf",
          name: "history.pdf",
        }),
      ]),
    );
    // And, being within budget, it must be forwarded to the executor.
    const forwardedAttachments =
      executorSpy.mock.calls[0]?.[0]?.attachments ?? [];
    expect(forwardedAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentType: "application/pdf",
          name: "history.pdf",
        }),
      ]),
    );
  });

  test("skips a non-image history attachment that exceeds the total budget", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    // Current message already consumes almost the entire total budget, leaving
    // only a tiny remainder for thread-history replay.
    const currentPdf = {
      contentType: "application/pdf",
      contentBase64: Buffer.alloc(
        CHATOPS_ATTACHMENT_LIMITS.MAX_TOTAL_ATTACHMENTS_SIZE - 2000,
      ).toString("base64"),
      name: "current.pdf",
    };
    // The downloaded history file is well within the per-file size limit but
    // larger than the remaining total budget, so it must be trimmed.
    const downloadedHistoryPdf = {
      contentType: "application/pdf",
      contentBase64: Buffer.alloc(10_000).toString("base64"),
      name: "history.pdf",
    };

    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "msg-3",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "response" }],
        },
      });

    const user = await makeUser({ email: "pdf-budget@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "pdf-budget@example.com",
    });
    mockProvider.getThreadHistory = async () => [
      {
        messageId: "earlier-msg",
        senderId: "test-sender-aad-id",
        senderName: "Test User",
        text: "Here is the report",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/report.pdf",
            mimetype: "application/pdf",
            name: "history.pdf",
            size: 1024,
          },
        ],
      },
    ];
    const downloadFilesSpy = vi
      .fn<ChatOpsProvider["downloadFiles"]>()
      .mockResolvedValue([
        { status: "delivered", attachment: downloadedHistoryPdf },
      ]);
    mockProvider.downloadFiles = downloadFilesSpy;

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage({
      threadId: "thread-123",
      isThreadReply: true,
      text: "Summarize both reports",
      attachments: [currentPdf],
    });

    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    // It is still eligible (download happens before budget trimming)...
    expect(downloadFilesSpy).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          mimetype: "application/pdf",
          name: "history.pdf",
        }),
      ]),
    );
    // ...but it must NOT survive the total-budget trim, while the current
    // attachment is preserved.
    const forwardedAttachments =
      executorSpy.mock.calls[0]?.[0]?.attachments ?? [];
    expect(forwardedAttachments).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "history.pdf" }),
      ]),
    );
    expect(forwardedAttachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "current.pdf" }),
      ]),
    );
    // The trimmed file's turn carries a total_limit_reached note (built with
    // the decoded size of the downloaded attachment, mirroring the manager).
    const trimNote = buildHistorySkippedAttachmentsNote([
      {
        name: "history.pdf",
        sizeBytes: Math.ceil(
          (downloadedHistoryPdf.contentBase64.length * 3) / 4,
        ),
        reason: "total_limit_reached",
      },
    ]);
    expect(executorSpy.mock.calls[0][0].message.split("\n")).toContain(
      `Test User: Here is the report${trimNote}`,
    );
  });

  test("appends a provider-skip note to the history turn the file came from", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const deliveredDeck = {
      contentType: "application/pdf",
      contentBase64: Buffer.alloc(10_000).toString("base64"),
      name: "deck.pdf",
    };
    const deliveredSheet = {
      contentType: "application/vnd.ms-excel",
      contentBase64: Buffer.alloc(2_000).toString("base64"),
      name: "budget.xlsx",
    };
    const skippedSheet: SkippedAttachment = {
      name: "budget.xlsx",
      sizeBytes: 2048,
      reason: "download_failed",
    };

    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "msg-skip-turn",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-skip-turn",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });

    const user = await makeUser({ email: "history-skip@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "history-skip@example.com",
    });
    mockProvider.getThreadHistory = async () => [
      {
        messageId: "turn-0",
        senderId: "u-alice",
        senderName: "Alice",
        text: "here is the deck",
        timestamp: new Date(Date.now() - 120_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/deck.pdf",
            mimetype: "application/pdf",
            name: "deck.pdf",
            size: 1024,
          },
        ],
      },
      {
        messageId: "turn-1",
        senderId: "u-bob",
        senderName: "Bob",
        text: "and the budget sheet",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/budget.xlsx",
            mimetype: "application/vnd.ms-excel",
            name: "budget.xlsx",
            size: 2048,
          },
        ],
      },
    ];
    // Outcomes are positionally aligned with the input files: the deck is
    // delivered, the sheet is skipped by the provider.
    mockProvider.downloadFiles = async () => [
      { status: "delivered", attachment: deliveredDeck },
      { status: "skipped", skipped: skippedSheet },
    ];

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage({
        threadId: "thread-123",
        isThreadReply: true,
        text: "summarize both files",
      }),
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    const skipRunLines = executorSpy.mock.calls[0][0].message.split("\n");
    // The note lands on the turn the skipped file came from...
    expect(skipRunLines).toContain(
      `Bob: and the budget sheet${buildHistorySkippedAttachmentsNote([skippedSheet])}`,
    );
    // ...while the delivered file's turn stays untouched.
    expect(skipRunLines).toContain("Alice: here is the deck");
    // Only the delivered attachment reaches the agent.
    expect(executorSpy.mock.calls[0][0].attachments).toEqual([
      expect.objectContaining({ name: "deck.pdf" }),
    ]);

    // Re-run the same thread with everything delivered: skips must not add
    // or remove any lines — the note attaches to an existing turn.
    mockProvider.downloadFiles = async () => [
      { status: "delivered", attachment: deliveredDeck },
      { status: "delivered", attachment: deliveredSheet },
    ];
    await manager.processMessage({
      message: createMockMessage({
        messageId: "test-attach-msg-2",
        threadId: "thread-123",
        isThreadReply: true,
        text: "summarize both files",
      }),
      provider: mockProvider,
    });
    const noSkipRunLines = executorSpy.mock.calls[1][0].message.split("\n");
    expect(skipRunLines.length).toBe(noSkipRunLines.length);
  });

  test("leaves history lines untouched when every file is delivered", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "msg-no-skip",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-no-skip",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });

    const user = await makeUser({ email: "no-skip-history@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const historyWithFiles: ChatThreadMessage[] = [
      {
        messageId: "turn-0",
        senderId: "u-alice",
        senderName: "Alice",
        text: "here is the deck",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/deck.pdf",
            mimetype: "application/pdf",
            name: "deck.pdf",
            size: 1024,
          },
        ],
      },
      {
        messageId: "turn-1",
        senderId: "bot",
        senderName: "Bot",
        text: "Got it.",
        timestamp: new Date(Date.now() - 30_000),
        isFromBot: true,
      },
    ];

    const mockProvider = createMockProvider({
      getUserEmail: async () => "no-skip-history@example.com",
    });
    mockProvider.getThreadHistory = async () => historyWithFiles;
    mockProvider.downloadFiles = async () => [
      {
        status: "delivered",
        attachment: {
          contentType: "application/pdf",
          contentBase64: Buffer.alloc(10_000).toString("base64"),
          name: "deck.pdf",
        },
      },
    ];

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage({
        threadId: "thread-123",
        isThreadReply: true,
        text: "what did Alice share?",
      }),
      provider: mockProvider,
    });
    expect(result.success).toBe(true);

    // The same thread without any files must produce the exact same prompt
    // text: fully delivered files add no notes and no guidance line.
    mockProvider.getThreadHistory = async () =>
      historyWithFiles.map(({ files: _files, ...msg }) => msg);
    await manager.processMessage({
      message: createMockMessage({
        messageId: "test-attach-msg-2",
        threadId: "thread-123",
        isThreadReply: true,
        text: "what did Alice share?",
      }),
      provider: mockProvider,
    });

    expect(executorSpy.mock.calls[0][0].message).toBe(
      executorSpy.mock.calls[1][0].message,
    );
  });

  test("tells the agent the Teams message's id and link, but not a replayed message's", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "msg-teams-link",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-teams-link",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });
    const user = await makeUser({ email: "teams-link@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });
    const mockProvider = createMockProvider({
      getUserEmail: async () => "teams-link@example.com",
    });
    mockProvider.getMessagePermalink = async ({ messageId }) =>
      `https://teams.example.test/l/message/${messageId}`;
    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    await manager.processMessage({
      message: createMockMessage({ messageId: "1796725705473" }),
      provider: mockProvider,
    });
    const prompt = executorSpy.mock.calls[0][0].message;
    expect(prompt).toContain("- Message ID: 1796725705473");
    expect(prompt).toContain(
      "- Message link: https://teams.example.test/l/message/1796725705473",
    );

    // Replayed after an agent was picked: our own id, which links nowhere.
    await manager.processMessage({
      message: createMockMessage({ messageId: "f:abc-original" }),
      provider: mockProvider,
    });
    const replayed = executorSpy.mock.calls[1][0].message;
    expect(replayed).toContain("- Conversation ID: test-channel-id");
    expect(replayed).not.toContain("Message ID:");
    expect(replayed).not.toContain("Message link:");
  });

  test("renders a file-only history turn as an attachment line and appends its skip note there", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "msg-file-only",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-file-only",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });

    const user = await makeUser({ email: "file-only-turn@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "file-only-turn@example.com",
    });
    mockProvider.getThreadHistory = async () => [
      {
        messageId: "file-only-msg",
        senderId: "u-alice",
        senderName: "Alice",
        text: "",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
        files: [
          {
            url: "https://files.slack.com/files-pri/T123/photo.png",
            mimetype: "image/png",
            name: "photo.png",
            size: 1024,
          },
        ],
      },
    ];
    mockProvider.downloadFiles = async () => [
      {
        status: "delivered",
        attachment: {
          contentType: "image/png",
          contentBase64: Buffer.alloc(5_000).toString("base64"),
          name: "photo.png",
        },
      },
    ];

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const result = await manager.processMessage({
      message: createMockMessage({
        threadId: "thread-123",
        isThreadReply: true,
        text: "what is in the photo?",
      }),
      provider: mockProvider,
    });
    expect(result.success).toBe(true);

    // The file-only turn renders as an Alice line naming its attachment
    // (sender and file name are data, not pinned wording; capture the line
    // instead of hardcoding the prose around them).
    const fileOnlyLine = executorSpy.mock.calls[0][0].message
      .split("\n")
      .find(
        (line: string) =>
          line.startsWith("Alice:") && line.includes("photo.png"),
      );
    expect(fileOnlyLine).toBeDefined();

    // When the provider skips that file, the note lands on the same line.
    const skippedPhoto: SkippedAttachment = {
      name: "photo.png",
      sizeBytes: 1024,
      reason: "download_failed",
    };
    mockProvider.downloadFiles = async () => [
      { status: "skipped", skipped: skippedPhoto },
    ];
    await manager.processMessage({
      message: createMockMessage({
        messageId: "test-attach-msg-2",
        threadId: "thread-123",
        isThreadReply: true,
        text: "what is in the photo?",
      }),
      provider: mockProvider,
    });
    expect(executorSpy.mock.calls[1][0].message.split("\n")).toContain(
      `${fileOnlyLine}${buildHistorySkippedAttachmentsNote([skippedPhoto])}`,
    );
  });

  test("does not fetch thread history for a top-level message with a root thread id", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Fresh thread response",
        messageId: "msg-fresh",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-fresh",
          role: "assistant",
          parts: [{ type: "text", text: "Fresh thread response" }],
        },
      });

    const user = await makeUser({ email: "fresh-thread@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "fresh-thread@example.com",
    });
    const getThreadHistorySpy = vi.fn().mockResolvedValue([
      {
        messageId: "old-msg",
        senderId: "other-user",
        senderName: "Other User",
        text: "Old context that must not be replayed",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
      },
    ]);
    mockProvider.getThreadHistory = getThreadHistorySpy;

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    const message = createMockMessage({
      threadId: "root-message-id",
      isThreadReply: false,
      text: "Start a new task",
    });

    const result = await manager.processMessage({
      message,
      provider: mockProvider,
    });

    expect(result.success).toBe(true);
    expect(getThreadHistorySpy).not.toHaveBeenCalled();
    expect(JSON.stringify(executorSpy.mock.calls[0][0].message)).not.toContain(
      "Conversation so far:",
    );
  });

  test("frames thread history as the agent's own, accessible memory", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "m",
        finishReason: "stop",
        responseUiMessage: {
          id: "m",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });

    const user = await makeUser({ email: "thread-history@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "thread-history@example.com",
    });
    mockProvider.getThreadHistory = vi.fn().mockResolvedValue([
      {
        messageId: "old-1",
        senderId: "u1",
        senderName: "Joey",
        text: "what's 2+2?",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: false,
      },
    ]);

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    await manager.processMessage({
      message: createMockMessage({
        threadId: "root-message-id",
        isThreadReply: true,
        text: "what was the math from earlier?",
      }),
      provider: mockProvider,
    });

    const sent = JSON.stringify(executorSpy.mock.calls[0][0].message);
    expect(sent).toContain("Conversation so far:");
    expect(sent).toContain("what's 2+2?");
    // The directive that stops an empty-prompt agent denying it has context.
    expect(sent).toContain("you DO have access to it and remember it");
  });

  test("replays bot turns without the branding footer, however many they carry", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "ok",
        messageId: "m",
        finishReason: "stop",
        responseUiMessage: {
          id: "m",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        },
      });

    const user = await makeUser({ email: "footer-history@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: "test-channel-id",
      workspaceId: "test-workspace-id",
      agentId: agent.id,
    });

    const mockProvider = createMockProvider({
      getUserEmail: async () => "footer-history@example.com",
    });
    mockProvider.getThreadHistory = vi.fn().mockResolvedValue([
      {
        messageId: "bot-1",
        senderId: "bot",
        senderName: "Bot",
        // A reply that already double-footered. Leaving even one branding line
        // in the replayed history is what teaches the next turn to sign off the
        // same way — and that echo is what renders as a second footer.
        text: "The deploy finished.\n\n🤖 Sales Bot\n\n🤖 Sales Bot",
        timestamp: new Date(Date.now() - 60_000),
        isFromBot: true,
      },
      {
        messageId: "bot-2",
        senderId: "bot",
        senderName: "Bot",
        text: "Sorry, I encountered an error.\n\n🤖 Sales Bot · Error: boom\n  at handler()",
        timestamp: new Date(Date.now() - 30_000),
        isFromBot: true,
      },
      {
        messageId: "bot-3",
        senderId: "bot",
        senderName: "Bot",
        // How a Slack turn actually reads back: the API returns emoji in colon
        // notation, and the model's own echo ran onto the end of its prose.
        text: "The slot is free now. :robot_face: Sales Bot\n\n:robot_face: Sales Bot",
        timestamp: new Date(Date.now() - 15_000),
        isFromBot: true,
      },
    ]);

    const manager = new ChatOpsManager();
    (
      manager as unknown as { msTeamsProvider: ChatOpsProvider }
    ).msTeamsProvider = mockProvider;

    await manager.processMessage({
      message: createMockMessage({
        threadId: "root-message-id",
        isThreadReply: true,
        text: "and now?",
      }),
      provider: mockProvider,
    });

    const sent = JSON.stringify(executorSpy.mock.calls[0][0].message);
    expect(sent).toContain("The deploy finished.");
    expect(sent).toContain("Sorry, I encountered an error.");
    expect(sent).toContain("The slot is free now.");
    expect(sent).not.toContain("🤖");
    expect(sent).not.toContain("robot_face");
  });
});

// =============================================================================
// Slack conversation context — which timestamps the model is handed
// =============================================================================

describe("ChatOpsManager Slack conversation context", () => {
  // A thread opened by one message and continued by a later reply. The reply is
  // what triggers the run, so it is the message the agent is answering.
  const THREAD_ROOT_TS = "1786388787.394499";
  const REPLY_TS = "1786399123.777111";

  function createSlackProvider(overrides: {
    getUserEmail: () => Promise<string | null>;
    getMessagePermalink?: (params: {
      channelId: string;
      messageId: string;
    }) => Promise<string | null>;
  }): ChatOpsProvider {
    return {
      providerId: "slack",
      displayName: "Slack",
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: async () => "reply-id",
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getUserEmail: overrides.getUserEmail,
      getChannelName: async () => "test-channel",
      getWorkspaceId: () => "T_CTX",
      getWorkspaceName: () => "Test Workspace",
      hasMissingScopes: () => false,
      notifyMissingScopes: async () => {},
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
      ...(overrides.getMessagePermalink && {
        getMessagePermalink: overrides.getMessagePermalink,
      }),
    };
  }

  function slackMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: REPLY_TS,
      channelId: "C_CTX",
      workspaceId: "T_CTX",
      threadId: THREAD_ROOT_TS,
      senderId: "U_CTX",
      senderName: "Slack User",
      text: "turn this into a task",
      rawText: "@Bot turn this into a task",
      timestamp: new Date(),
      isThreadReply: true,
      metadata: {
        eventType: "message",
        channelType: "im",
        conversationType: "personal",
      },
      ...overrides,
    };
  }

  /**
   * A Slack turn whose agent saves `report.html` with `save_file`: the
   * executor stands in for the run and records the file on the run's sink, as
   * the tool dispatcher does.
   */
  async function runTurnThatSavesAFile(params: {
    makeUser: (o?: {
      email?: string;
    }) => Promise<{ id: string; email: string }>;
    makeOrganization: () => Promise<{ id: string }>;
    makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
    makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
    makeInternalAgent: (o: { organizationId: string }) => Promise<{
      id: string;
      name: string;
    }>;
    postRunFiles: NonNullable<ChatOpsProvider["postRunFiles"]>;
    email: string;
    /** Each turn its own message: a processed message id is not run again. */
    messageId: string;
  }) {
    const user = await params.makeUser({ email: params.email });
    const org = await params.makeOrganization();
    const team = await params.makeTeam(org.id, user.id);
    await params.makeTeamMember(team.id, user.id);
    const agent = await params.makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CTX",
      workspaceId: "T_CTX",
      agentId: agent.id,
    });
    const html = Buffer.from("<h1>Report</h1>");
    const saved = await fileStore.put({
      organizationId: org.id,
      userId: user.id,
      projectId: null,
      conversationId: null,
      filename: "report.html",
      mimeType: "text/html",
      sizeBytes: html.byteLength,
      data: html,
    });
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockImplementation(
      async (executeParams) => {
        executeParams.generatedImages?.addSavedFile({
          fileId: saved.id,
          organizationId: org.id,
          userId: user.id,
        });
        const text = "I saved report.html with the full report.";
        return {
          text,
          messageId: "msg-saved-file",
          finishReason: "stop",
          responseUiMessage: {
            id: "msg-saved-file",
            role: "assistant",
            parts: [{ type: "text", text }],
          },
        };
      },
    );
    const provider = {
      ...createSlackProvider({ getUserEmail: async () => params.email }),
      postRunFiles: params.postRunFiles,
    };
    const sendReply = vi.spyOn(provider, "sendReply");
    await new ChatOpsManager().processMessage({
      message: slackMessage({ messageId: params.messageId }),
      provider,
    });
    return { sendReply, html };
  }

  test("posts a file the agent saved into the thread under its reply", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const postRunFiles = vi.fn(async () => {});
    const { sendReply, html } = await runTurnThatSavesAFile({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
      postRunFiles,
      email: "slack-saved-file@example.com",
      messageId: "1786399123.910001",
    });

    expect(postRunFiles).toHaveBeenCalledOnce();
    expect(postRunFiles).toHaveBeenCalledWith({
      originalMessage: expect.objectContaining({
        messageId: "1786399123.910001",
      }),
      files: [{ filename: "report.html", mimeType: "text/html", data: html }],
    });
    // The reply, and no note about a file that could not be attached.
    expect(sendReply).toHaveBeenCalledOnce();
    expect(sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "I saved report.html with the full report.",
      }),
    );
  });

  test("says in the thread when a saved file could not be attached", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { sendReply } = await runTurnThatSavesAFile({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
      postRunFiles: async () => {
        throw new Error("not_allowed_token_type");
      },
      email: "slack-saved-file-refused@example.com",
      messageId: "1786399123.910002",
    });

    expect(sendReply).toHaveBeenCalledTimes(2);
    expect(sendReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "`report.html` could not be attached here. It is saved in Archestra.",
      }),
    );
  });

  test("names a saved file too large to attach instead of posting it", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const realGet = fileStore.get.bind(fileStore);
    // The file store is shared by every test: restore it below.
    const getSpy = vi
      .spyOn(fileStore, "get")
      .mockImplementation(async (params) => {
        const file = await realGet(params);
        return (
          file && {
            ...file,
            filename: "dump.zip",
            data: Buffer.alloc(CHATOPS_MAX_RUN_FILE_BYTES + 1),
          }
        );
      });
    const postRunFiles = vi.fn(async () => {});
    const { sendReply } = await runTurnThatSavesAFile({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
      postRunFiles,
      email: "slack-saved-file-large@example.com",
      messageId: "1786399123.910003",
    }).finally(() => getSpy.mockRestore());

    expect(postRunFiles).not.toHaveBeenCalled();
    expect(sendReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "`dump.zip` is too large to attach here (over 20 MB). It is saved in Archestra.",
      }),
    );
  });

  test.for([true, false])(
    "keeps a Slack rich-reply envelope whole instead of compacting it (valid blocks: %s)",
    async (
      validBlocks,
      {
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
    ) => {
      const text = `\`\`\`slack-blocks\n${JSON.stringify({
        text: "Run 11111111-1111-4111-8111-111111111111 started",
        blocks: [
          {
            type: validBlocks ? "section" : "unsupported",
            text: {
              type: "plain_text",
              text: "Your report is being prepared.",
            },
          },
        ],
      })}\n\`\`\``;
      const executorSpy = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockResolvedValue({
          text,
          messageId: "rich-reply",
          finishReason: "stop",
          responseUiMessage: {
            id: "rich-reply",
            role: "assistant",
            parts: [{ type: "text", text }],
          },
        });
      const email = `rich-reply-${validBlocks}@example.com`;
      const user = await makeUser({ email });
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);
      await makeTeamMember(team.id, user.id);
      const agent = await makeInternalAgent({ organizationId: org.id });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "slack",
        channelId: "C_CTX",
        workspaceId: "T_CTX",
        agentId: agent.id,
      });
      const provider = createSlackProvider({ getUserEmail: async () => email });
      const sendReply = vi.spyOn(provider, "sendReply");
      await new ChatOpsManager().processMessage({
        message: slackMessage({
          messageId: validBlocks ? "1786399123.910004" : "1786399123.910005",
        }),
        provider,
      });
      expect(executorSpy).toHaveBeenCalledOnce();
      // The agent is told how to write one.
      expect(executorSpy.mock.calls[0][0].message).toContain("slack-blocks");
      expect(sendReply).toHaveBeenCalledWith(
        expect.objectContaining({
          text,
          footer: expect.stringContaining(agent.name),
        }),
      );
    },
  );

  test("names the channel, so an instruction scoped to one can be checked", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    // Agent instructions are routinely written as "in #some-channel, do X".
    // With only the opaque channel id in the framing, that precondition is
    // unverifiable and the model guesses — and it guesses wrong confidently,
    // refusing the channel's own rule on the grounds that it must be somewhere
    // else. The binding already knows the name; it just has to be said.
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Done",
        messageId: "msg-ctx-name",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-ctx-name",
          role: "assistant",
          parts: [{ type: "text", text: "Done" }],
        },
      });

    const user = await makeUser({ email: "slack-ctx-name@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CTX_NAME",
      workspaceId: "T_CTX",
      channelName: "support-triage",
      agentId: agent.id,
    });

    await new ChatOpsManager().processMessage({
      message: slackMessage({
        messageId: "1786399123.900100",
        channelId: "C_CTX_NAME",
        metadata: {
          eventType: "message",
          channelType: "channel",
          conversationType: "channel",
        },
      }),
      provider: createSlackProvider({
        getUserEmail: async () => "slack-ctx-name@example.com",
      }),
    });

    const sent = executorSpy.mock.calls[0][0].message;
    expect(sent).toContain("#support-triage");
    // The id stays — tools are handed a channel+ts pair and need it.
    expect(sent).toContain("C_CTX_NAME");
  });

  test("hands the model the triggering message ts, not only the thread root", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Done",
        messageId: "msg-ctx-1",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-ctx-1",
          role: "assistant",
          parts: [{ type: "text", text: "Done" }],
        },
      });

    const user = await makeUser({ email: "slack-ctx@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CTX",
      workspaceId: "T_CTX",
      agentId: agent.id,
    });

    const provider = createSlackProvider({
      getUserEmail: async () => "slack-ctx@example.com",
    });

    await new ChatOpsManager().processMessage({
      message: slackMessage(),
      provider,
    });

    const sent = executorSpy.mock.calls[0][0].message;
    // The regression: the reply's ts used to be absent entirely, so a tool told
    // to anchor to "this message" could only be handed the thread opener.
    expect(sent).toContain(`- Message ts: ${REPLY_TS}`);
    // The thread root stays available, distinctly labelled.
    expect(sent).toContain(`- Thread message ts: ${THREAD_ROOT_TS}`);
  });

  test("links the permalink to the triggering message, not the thread root", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue({
      text: "Done",
      messageId: "msg-ctx-2",
      finishReason: "stop",
      responseUiMessage: {
        id: "msg-ctx-2",
        role: "assistant",
        parts: [{ type: "text", text: "Done" }],
      },
    });

    const user = await makeUser({ email: "slack-link@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CTX",
      workspaceId: "T_CTX",
      agentId: agent.id,
    });

    const permalinkSpy = vi
      .fn()
      .mockResolvedValue("https://example.slack.test/archives/C_CTX/p1");
    const provider = createSlackProvider({
      getUserEmail: async () => "slack-link@example.com",
      getMessagePermalink: permalinkSpy,
    });

    await new ChatOpsManager().processMessage({
      message: slackMessage(),
      provider,
    });

    expect(permalinkSpy).toHaveBeenCalledWith({
      channelId: "C_CTX",
      messageId: REPLY_TS,
    });
  });

  test("uses the message's own ts as both values for a top-level message", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue({
        text: "Done",
        messageId: "msg-ctx-3",
        finishReason: "stop",
        responseUiMessage: {
          id: "msg-ctx-3",
          role: "assistant",
          parts: [{ type: "text", text: "Done" }],
        },
      });

    const user = await makeUser({ email: "slack-root@example.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "C_CTX",
      workspaceId: "T_CTX",
      agentId: agent.id,
    });

    const provider = createSlackProvider({
      getUserEmail: async () => "slack-root@example.com",
    });

    // A message that opens a thread: Slack reports no thread_ts, so the
    // triggering message IS the root and both lines carry the same ts.
    await new ChatOpsManager().processMessage({
      message: slackMessage({
        messageId: THREAD_ROOT_TS,
        threadId: THREAD_ROOT_TS,
        isThreadReply: false,
      }),
      provider,
    });

    const sent = executorSpy.mock.calls[0][0].message;
    expect(sent).toContain(`- Message ts: ${THREAD_ROOT_TS}`);
    expect(sent).toContain(`- Thread message ts: ${THREAD_ROOT_TS}`);
  });
});

describe("buildChatOpsSessionId", () => {
  test("scopes Slack thread IDs to their channel", () => {
    expect(buildChatOpsSessionId("slack", "C123", "T456")).toBe(
      "chatops:slack:C123:T456",
    );
    expect(buildChatOpsSessionId("slack", "C123", "T456")).not.toBe(
      buildChatOpsSessionId("slack", "C789", "T456"),
    );
  });

  test("falls back to channelId when threadId is undefined", () => {
    expect(buildChatOpsSessionId("slack", "C123")).toBe("chatops:slack:C123");
  });

  test("uses ms-teams provider ID", () => {
    expect(buildChatOpsSessionId("ms-teams", "CH1", "TH1")).toBe(
      "chatops:ms-teams:TH1",
    );
  });

  test("uses channelId for non-threaded ms-teams message", () => {
    expect(buildChatOpsSessionId("ms-teams", "CH1")).toBe(
      "chatops:ms-teams:CH1",
    );
  });

  test("hashes long MS Teams DM channel IDs to stay within exemplar budget", () => {
    const longChannelId =
      "a:15T7kNVP8YbByYGI_Fpc-Ci4cqqlrOfJiumEhUcnvNEZtyranEbXyAUqrNC9jGpSyulMgLurq6nD51ASEEq7sXfK3zetvCvC_XYj37IVz-tFUihy9HjP6YdqWnMw0URwu";
    const result = buildChatOpsSessionId("ms-teams", longChannelId);

    expect(result).toMatch(/^chatops:ms-teams:[a-f0-9]{16}$/);
    expect(result.length).toBeLessThanOrEqual(58);
  });

  test("hashes the same long channel ID to a stable session ID", () => {
    const longChannelId =
      "a:15T7kNVP8YbByYGI_Fpc-Ci4cqqlrOfJiumEhUcnvNEZtyranEbXyAUqrNC9jGpSyulMgLurq6nD51ASEEq7sXfK3zetvCvC_XYj37IVz-tFUihy9HjP6YdqWnMw0URwu";
    expect(buildChatOpsSessionId("ms-teams", longChannelId)).toBe(
      buildChatOpsSessionId("ms-teams", longChannelId),
    );
  });
});

// =============================================================================
// Server-side sessions (Telegram-style providers)
// =============================================================================

describe("ChatOpsManager server-side sessions", () => {
  function createSessionProvider(overrides: {
    getUserEmail: (userId: string) => Promise<string | null>;
    sendReply?: (options: ChatReplyOptions) => Promise<string>;
    setTypingStatus?: (
      channelId: string,
      threadTs: string,
      metadata?: Record<string, unknown>,
    ) => Promise<void>;
    typingRefreshIntervalMs?: number;
    removeRunPlaceholder?: (
      metadata?: Record<string, unknown>,
    ) => Promise<void>;
  }): ChatOpsProvider {
    return {
      providerId: "telegram",
      displayName: "Telegram",
      usesServerSideSessions: true,
      ...(overrides.typingRefreshIntervalMs !== undefined && {
        typingRefreshIntervalMs: overrides.typingRefreshIntervalMs,
      }),
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: overrides.sendReply ?? (async () => "reply-id"),
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getUserEmail: overrides.getUserEmail,
      getChannelName: async () => null,
      getWorkspaceId: () => null,
      getWorkspaceName: () => null,
      hasMissingScopes: () => false,
      notifyMissingScopes: async () => {},
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
      ...(overrides.removeRunPlaceholder && {
        removeRunPlaceholder: overrides.removeRunPlaceholder,
      }),
      ...(overrides.setTypingStatus && {
        setTypingStatus: overrides.setTypingStatus,
      }),
    };
  }

  function sessionMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: `tg-msg-${crypto.randomUUID()}`,
      channelId: "tg-chat-1",
      workspaceId: null,
      senderId: "tg-user-1",
      senderName: "Alice",
      text: "hello there",
      rawText: "hello there",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: { channelType: "im", conversationType: "personal" },
      ...overrides,
    };
  }

  async function setUpTelegramBinding(ctx: {
    makeOrganization: (...args: never[]) => Promise<{ id: string }>;
    makeUser: (opts: { email: string }) => Promise<{ id: string }>;
    makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
    makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
    makeInternalAgent: (opts: {
      organizationId: string;
    }) => Promise<{ id: string }>;
    extraEmails?: string[];
  }): Promise<{ senderEmail: string }> {
    const senderEmail = "alice@example.com";
    const org = await ctx.makeOrganization();
    const user = await ctx.makeUser({ email: senderEmail });
    const team = await ctx.makeTeam(org.id, user.id);
    await ctx.makeTeamMember(team.id, user.id);
    for (const email of ctx.extraEmails ?? []) {
      const extra = await ctx.makeUser({ email });
      await ctx.makeTeamMember(team.id, extra.id);
    }
    const agent = await ctx.makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "telegram",
      channelId: "tg-chat-1",
      agentId: agent.id,
    });
    return { senderEmail };
  }

  test("persists each turn in a thread context and feeds it back as prior messages", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await setUpTelegramBinding({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });

    let replyIndex = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        replyIndex += 1;
        const text = `Agent reply ${replyIndex}`;
        // Persisted assistant messages need real UUID ids (uuid column).
        const id = crypto.randomUUID();
        return {
          text,
          messageId: id,
          finishReason: "stop",
          responseUiMessage: {
            id,
            role: "assistant",
            parts: [{ type: "text", text }],
          },
        };
      });

    const provider = createSessionProvider({
      getUserEmail: async () => senderEmail,
    });
    const manager = new ChatOpsManager();

    const first = await manager.processMessage({
      message: sessionMessage({
        text: "first message",
        rawText: "first message",
      }),
      provider,
    });
    expect(first.success).toBe(true);

    // The thread now maps to a persistent context holding both turns.
    const mapping = await ChatOpsThreadContextModel.findByThread({
      provider: "telegram",
      channelId: "tg-chat-1",
      workspaceId: null,
      threadId: "tg-chat-1",
    });
    expect(mapping).not.toBeNull();
    if (!mapping) throw new Error("mapping missing");
    const persisted = await A2AMessageModel.findByContextId(mapping.contextId);
    expect(persisted).toHaveLength(2);
    // The stored user turn is clean — the situational framing is ephemeral.
    const storedUserTurn = persisted[0].content as {
      parts: Array<{ text: string }>;
    };
    expect(storedUserTurn.parts[0].text).toBe("first message");

    // The executed turn DID carry the framing.
    const firstCall = executeSpy.mock.calls[0][0];
    expect(firstCall.message).toContain("(Telegram conversation");
    expect(firstCall.message).toContain("first message");
    expect(firstCall.messages).toEqual([]);

    // Second message: the prior turns arrive as real model messages.
    const second = await manager.processMessage({
      message: sessionMessage({
        text: "second message",
        rawText: "second message",
      }),
      provider,
    });
    expect(second.success).toBe(true);

    const secondCall = executeSpy.mock.calls[1][0];
    const priorContext = JSON.stringify(secondCall.messages);
    expect(priorContext).toContain("first message");
    expect(priorContext).toContain("Agent reply 1");
    expect(secondCall.message).toContain("second message");

    expect(
      await A2AMessageModel.findByContextId(mapping.contextId),
    ).toHaveLength(4);
  });

  test("shares one thread context across group participants with sender attribution", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUpTelegramBinding({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
      extraEmails: ["bob@example.com"],
    });

    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        const id = crypto.randomUUID();
        return {
          text: "Agent group reply",
          messageId: id,
          finishReason: "stop",
          responseUiMessage: {
            id,
            role: "assistant",
            parts: [{ type: "text", text: "Agent group reply" }],
          },
        };
      });

    const provider = createSessionProvider({
      getUserEmail: async (userId) =>
        userId === "tg-user-1" ? "alice@example.com" : "bob@example.com",
    });
    const manager = new ChatOpsManager();

    const groupMetadata = {
      conversationType: "groupChat",
      botMentioned: true,
    };
    const fromAlice = await manager.processMessage({
      message: sessionMessage({
        text: "hi from alice",
        rawText: "hi from alice",
        metadata: groupMetadata,
      }),
      provider,
    });
    expect(fromAlice.success).toBe(true);

    // A different participant continues the SAME conversation — the shared
    // context must not be rejected by actor ownership.
    const fromBob = await manager.processMessage({
      message: sessionMessage({
        senderId: "tg-user-2",
        senderName: "Bob",
        text: "hi from bob",
        rawText: "hi from bob",
        metadata: groupMetadata,
      }),
      provider,
    });
    expect(fromBob.success).toBe(true);

    // Bob's run sees Alice's attributed turn as prior context.
    const bobCall = executeSpy.mock.calls[1][0];
    expect(JSON.stringify(bobCall.messages)).toContain("Alice: hi from alice");
    expect(bobCall.message).toContain("Bob: hi from bob");

    const mapping = await ChatOpsThreadContextModel.findByThread({
      provider: "telegram",
      channelId: "tg-chat-1",
      workspaceId: null,
      threadId: "tg-chat-1",
    });
    expect(mapping).not.toBeNull();
    if (!mapping) throw new Error("mapping missing");
    expect(
      await A2AMessageModel.findByContextId(mapping.contextId),
    ).toHaveLength(4);
  });

  test("re-sends the typing indicator on the provider's refresh interval during long runs", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await setUpTelegramBinding({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });

    // Hold the agent run open long enough for several heartbeats.
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Persisted assistant messages need real UUID ids (uuid column).
      const id = crypto.randomUUID();
      return {
        text: "Slow reply",
        messageId: id,
        finishReason: "stop",
        responseUiMessage: {
          id,
          role: "assistant",
          parts: [{ type: "text", text: "Slow reply" }],
        },
      };
    });

    const setTypingStatus = vi.fn().mockResolvedValue(undefined);
    const provider = createSessionProvider({
      getUserEmail: async () => senderEmail,
      setTypingStatus,
      typingRefreshIntervalMs: 20,
    });
    const manager = new ChatOpsManager();

    const result = await manager.processMessage({
      message: sessionMessage(),
      provider,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);

    // One up-front call plus several heartbeats while the run was in flight.
    expect(setTypingStatus.mock.calls.length).toBeGreaterThanOrEqual(3);

    // The heartbeat stops with the run — no further calls afterwards.
    const callsAtCompletion = setTypingStatus.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(setTypingStatus.mock.calls.length).toBe(callsAtCompletion);
  });

  test("drops the in-flight reply when the sender follows up before it lands", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const { senderEmail } = await setUpTelegramBinding({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });

    // First run blocks on a gate we control; the follow-up run returns fast.
    let releaseFirstRun!: () => void;
    const firstRunGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });
    let callCount = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async (params) => {
        callCount += 1;
        const text = callCount === 1 ? "First reply" : "Second reply";
        if (callCount === 1) {
          await firstRunGate;
          // Mirror the real executor: an aborted streamText call throws, so
          // the superseded run's response is never produced nor persisted.
          if (params.abortSignal?.aborted) {
            throw Object.assign(new Error("This operation was aborted"), {
              name: "AbortError",
            });
          }
        }
        const id = crypto.randomUUID();
        return {
          text,
          messageId: id,
          finishReason: "stop",
          responseUiMessage: {
            id,
            role: "assistant",
            parts: [{ type: "text", text }],
          },
        };
      });

    const sendReplySpy = vi.fn().mockResolvedValue("reply-id");
    const removeRunPlaceholder = vi.fn().mockResolvedValue(undefined);
    const provider = createSessionProvider({
      getUserEmail: async () => senderEmail,
      sendReply: sendReplySpy,
      removeRunPlaceholder,
    });
    const manager = new ChatOpsManager();

    const dmMetadata = (telegramMessageId: number) => ({
      channelType: "im",
      conversationType: "personal",
      telegramMessageId,
    });

    // Start the first turn and wait until it is mid-generation.
    const firstResultPromise = manager.processMessage({
      message: sessionMessage({
        text: "first message",
        rawText: "first message",
        metadata: dmMetadata(100),
      }),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));

    // The follow-up supersedes it and gets the only reply — with the
    // superseded message already in its context.
    const secondResult = await manager.processMessage({
      message: sessionMessage({
        text: "second message",
        rawText: "second message",
        metadata: dmMetadata(101),
      }),
      provider,
    });
    releaseFirstRun();
    const firstResult = await firstResultPromise;

    expect(secondResult.success).toBe(true);
    expect(firstResult.success).toBe(true);
    // The superseded run posted nothing (same shape as deliberate silence).
    expect(firstResult.agentResponse).toBe("");
    expect(sendReplySpy).toHaveBeenCalledTimes(1);
    expect(sendReplySpy.mock.calls[0][0].text).toContain("Second reply");
    // Its own working placeholder goes (an MS Teams "Thinking..." message
    // would otherwise stay in the thread); the follow-up's does not.
    expect(removeRunPlaceholder).toHaveBeenCalledTimes(1);
    expect(removeRunPlaceholder.mock.calls[0][0]).toMatchObject({
      telegramMessageId: 100,
    });

    const secondCall = executeSpy.mock.calls[1][0];
    expect(JSON.stringify(secondCall.messages)).toContain("first message");

    // Both user turns are history; only the follow-up's reply persisted.
    const mapping = await ChatOpsThreadContextModel.findByThread({
      provider: "telegram",
      channelId: "tg-chat-1",
      workspaceId: null,
      threadId: "tg-chat-1",
    });
    expect(mapping).not.toBeNull();
    if (!mapping) throw new Error("mapping missing");
    const persisted = await A2AMessageModel.findByContextId(mapping.contextId);
    const texts = persisted.map(
      (m) => (m.content as { parts: Array<{ text: string }> }).parts[0].text,
    );
    expect(texts).toContain("first message");
    expect(texts).toContain("second message");
    expect(texts).toContain("Second reply");
    expect(texts).not.toContain("First reply");
  });

  describe("chat without reply threads", () => {
    function mockAgentReplies() {
      let replyIndex = 0;
      return vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockImplementation(async () => {
          replyIndex += 1;
          const text = `Agent reply ${replyIndex}`;
          const id = crypto.randomUUID();
          return {
            text,
            messageId: id,
            finishReason: "stop",
            responseUiMessage: {
              id,
              role: "assistant",
              parts: [{ type: "text", text }],
            },
          };
        });
    }

    async function chatMapping() {
      return await ChatOpsThreadContextModel.findByThread({
        provider: "telegram",
        channelId: "tg-chat-1",
        workspaceId: null,
        threadId: "tg-chat-1",
      });
    }

    test("a reset command starts a new conversation without running the agent", async ({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { senderEmail } = await setUpTelegramBinding({
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      const executeSpy = mockAgentReplies();
      const replies: ChatReplyOptions[] = [];
      const provider = createSessionProvider({
        getUserEmail: async () => senderEmail,
        sendReply: async (options) => {
          replies.push(options);
          return "reply-id";
        },
      });
      const manager = new ChatOpsManager();

      await manager.processMessage({
        message: sessionMessage({
          text: "remember 42",
          rawText: "remember 42",
        }),
        provider,
      });
      const before = await chatMapping();
      if (!before) throw new Error("mapping missing");

      const reset = await manager.processMessage({
        message: sessionMessage({ text: "/reset", rawText: "/reset" }),
        provider,
      });
      expect(reset.success).toBe(true);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(replies.at(-1)?.text).toBe(CHATOPS_SESSION_RESET_REPLY);
      expect(await chatMapping()).toBeNull();

      await manager.processMessage({
        message: sessionMessage({
          text: "what number?",
          rawText: "what number?",
        }),
        provider,
      });
      const after = await chatMapping();
      expect(after?.contextId).toBeDefined();
      expect(after?.contextId).not.toBe(before.contextId);
      // The new conversation starts empty; the old one keeps its history.
      expect(executeSpy.mock.calls[1][0].messages).toEqual([]);
      expect(
        await A2AMessageModel.findByContextId(before.contextId),
      ).toHaveLength(2);
    });

    test("rolls over to a new conversation after the chat was idle, and says so once", async ({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { senderEmail } = await setUpTelegramBinding({
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      const executeSpy = mockAgentReplies();
      const replies: ChatReplyOptions[] = [];
      const provider = createSessionProvider({
        getUserEmail: async () => senderEmail,
        sendReply: async (options) => {
          replies.push(options);
          return "reply-id";
        },
      });
      const manager = new ChatOpsManager();

      await manager.processMessage({
        message: sessionMessage({
          text: "remember 42",
          rawText: "remember 42",
        }),
        provider,
      });
      const before = await chatMapping();
      if (!before) throw new Error("mapping missing");
      expect(replies.at(-1)?.hint).toBeUndefined();

      // Age the session past the rollover window.
      await db
        .update(schema.a2aContextsTable)
        .set({
          updatedAt: new Date(
            Date.now() - CHATOPS_CHAT_SESSION_IDLE_ROLLOVER_MS - 60_000,
          ),
        })
        .where(eq(schema.a2aContextsTable.id, before.contextId));

      await manager.processMessage({
        message: sessionMessage({
          text: "what number?",
          rawText: "what number?",
        }),
        provider,
      });
      const after = await chatMapping();
      expect(after?.contextId).not.toBe(before.contextId);
      expect(executeSpy.mock.calls[1][0].messages).toEqual([]);
      expect(replies.at(-1)?.hint).toBe(CHATOPS_SESSION_ROLLOVER_HINT);

      // The next turn continues the new session and carries no hint.
      await manager.processMessage({
        message: sessionMessage({ text: "and now?", rawText: "and now?" }),
        provider,
      });
      expect((await chatMapping())?.contextId).toBe(after?.contextId);
      expect(JSON.stringify(executeSpy.mock.calls[2][0].messages)).toContain(
        "what number?",
      );
      expect(replies.at(-1)?.hint).toBeUndefined();
    });

    test("names the conversation's starter in the footer of group chat replies", async ({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      await setUpTelegramBinding({
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
        extraEmails: ["bob@example.com"],
      });
      mockAgentReplies();
      const replies: ChatReplyOptions[] = [];
      const provider = createSessionProvider({
        getUserEmail: async (userId) =>
          userId === "tg-user-1" ? "alice@example.com" : "bob@example.com",
        sendReply: async (options) => {
          replies.push(options);
          return "reply-id";
        },
      });
      const manager = new ChatOpsManager();
      const alice = await UserModel.findByEmail("alice@example.com");
      if (!alice) throw new Error("alice missing");
      const groupMetadata = {
        conversationType: "groupChat",
        botMentioned: true,
      };

      await manager.processMessage({
        message: sessionMessage({ metadata: groupMetadata }),
        provider,
      });
      // Bob speaks second: the footer still names Alice, who started it.
      await manager.processMessage({
        message: sessionMessage({
          senderId: "tg-user-2",
          senderName: "Bob",
          metadata: groupMetadata,
        }),
        provider,
      });
      expect(replies).toHaveLength(2);
      for (const reply of replies) {
        expect(reply.footer).toContain(`conversation started by ${alice.name}`);
      }

      // A 1:1 chat needs no owner: it is obviously the sender's.
      replies.length = 0;
      await manager.processMessage({
        message: sessionMessage(),
        provider,
      });
      expect(replies[0]?.footer).not.toContain("conversation started by");
    });

    test("a reset command inside a thread goes to the agent", async ({
      makeOrganization,
      makeUser,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const { senderEmail } = await setUpTelegramBinding({
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      });
      const executeSpy = mockAgentReplies();
      const provider = createSessionProvider({
        getUserEmail: async () => senderEmail,
      });
      const manager = new ChatOpsManager();

      await manager.processMessage({
        message: sessionMessage({
          threadId: "topic-7",
          text: "reset",
          rawText: "reset",
        }),
        provider,
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy.mock.calls[0][0].message).toContain("reset");
    });
  });
});

// =============================================================================
// Per-channel instructions — the free-text policy an admin sets on a channel
// binding, delivered with each message rather than baked into the agent.
// =============================================================================

describe("ChatOpsManager per-channel instructions", () => {
  const INSTRUCTIONS =
    "Every message in this channel is a task — create it immediately, don't ask for confirmation.";

  function stubProvider(
    overrides: Partial<ChatOpsProvider> & {
      providerId: ChatOpsProvider["providerId"];
      getUserEmail: ChatOpsProvider["getUserEmail"];
    },
  ): ChatOpsProvider {
    return {
      displayName: overrides.providerId,
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: async () => "reply-id",
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async () => [],
      getChannelName: async () => "instructions-channel",
      getWorkspaceId: () => null,
      getWorkspaceName: () => null,
      hasMissingScopes: () => false,
      notifyMissingScopes: async () => {},
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
      ...overrides,
    } as ChatOpsProvider;
  }

  async function bindChannel(
    ctx: {
      makeOrganization: (...args: never[]) => Promise<{ id: string }>;
      makeUser: (opts: { email: string }) => Promise<{ id: string }>;
      makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
      makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
      makeInternalAgent: (opts: {
        organizationId: string;
      }) => Promise<{ id: string }>;
    },
    binding: {
      provider: "slack" | "telegram";
      channelId: string;
      workspaceId?: string | null;
      channelInstructions?: string | null;
    },
  ): Promise<{ senderEmail: string; agentId: string }> {
    const senderEmail = `instructions-${crypto.randomUUID()}@example.com`;
    const org = await ctx.makeOrganization();
    const user = await ctx.makeUser({ email: senderEmail });
    const team = await ctx.makeTeam(org.id, user.id);
    await ctx.makeTeamMember(team.id, user.id);
    const agent = await ctx.makeInternalAgent({
      organizationId: org.id,
    });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    const created = await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: binding.provider,
      channelId: binding.channelId,
      workspaceId: binding.workspaceId ?? null,
      agentId: agent.id,
    });
    if (binding.channelInstructions !== undefined) {
      await ChatOpsChannelBindingModel.update(created.id, {
        channelInstructions: binding.channelInstructions,
      });
    }
    return { senderEmail, agentId: agent.id };
  }

  function mockExecutor() {
    return vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue({
      text: "Done",
      messageId: crypto.randomUUID(),
      finishReason: "stop",
      responseUiMessage: {
        id: crypto.randomUUID(),
        role: "assistant",
        parts: [{ type: "text", text: "Done" }],
      },
    });
  }

  test("hands the channel's instructions to the model with the message", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = mockExecutor();
    const { senderEmail, agentId } = await bindChannel(
      {
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
      {
        provider: "slack",
        channelId: "C_INSTR",
        workspaceId: "T_INSTR",
        channelInstructions: INSTRUCTIONS,
      },
    );

    await new ChatOpsManager().processMessage({
      message: {
        messageId: "1786399123.000100",
        channelId: "C_INSTR",
        workspaceId: "T_INSTR",
        threadId: "1786399123.000100",
        senderId: "U_INSTR",
        senderName: "Slack User",
        text: "the checkout page is broken",
        rawText: "the checkout page is broken",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { channelType: "im", conversationType: "personal" },
      },
      provider: stubProvider({
        providerId: "slack",
        getUserEmail: async () => senderEmail,
      }),
    });

    const sent = executorSpy.mock.calls[0][0].message;
    expect(sent).toContain(INSTRUCTIONS);
    expect(sent).toContain("take precedence");
    // Ordinary chat agents do not receive runtime-only progress instructions.
    expect(sent).not.toContain("proactively send brief updates");
    // Still the message the user actually sent — the framing rides along with
    // it rather than replacing it.
    expect(sent).toContain("the checkout page is broken");

    // Delivered per message, NOT merged into the agent — otherwise the same
    // agent bound to another channel would inherit this channel's policy.
    const agent = await AgentModel.findById(agentId);
    expect(agent?.systemPrompt ?? "").not.toContain(INSTRUCTIONS);
  });

  test("gives the model the channel's Slack description as context", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = mockExecutor();
    const { senderEmail } = await bindChannel(
      {
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
      { provider: "slack", channelId: "C_DESC", workspaceId: "T_DESC" },
    );

    await new ChatOpsManager().processMessage({
      message: {
        messageId: "1786399123.000200",
        channelId: "C_DESC",
        workspaceId: "T_DESC",
        threadId: "1786399123.000200",
        senderId: "U_DESC",
        senderName: "Slack User",
        text: "what is this channel for?",
        rawText: "what is this channel for?",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { channelType: "im", conversationType: "personal" },
      },
      provider: stubProvider({
        providerId: "slack",
        getUserEmail: async () => senderEmail,
        getChannelDescription: async () => "Release coordination",
      }),
    });

    const sent = executorSpy.mock.calls[0][0].message;
    expect(sent).toContain("=== Channel description ===");
    expect(sent).toContain("Release coordination");
  });

  test("keeps the instructions next to the message they govern once the thread has history", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    // A channel policy separated from the message by the whole conversation is
    // a policy the model applies to the conversation instead of to the turn it
    // is answering — it reads the history as the thing being governed and
    // decides the message itself cannot ask for anything the policy did not
    // enumerate. Both blocks have to be adjacent, with the instructions last.
    const executorSpy = mockExecutor();
    const { senderEmail } = await bindChannel(
      {
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
      {
        provider: "slack",
        channelId: "C_INSTR_HIST",
        workspaceId: "T_INSTR_HIST",
        channelInstructions: INSTRUCTIONS,
      },
    );

    await new ChatOpsManager().processMessage({
      message: {
        messageId: "1786399123.000400",
        channelId: "C_INSTR_HIST",
        workspaceId: "T_INSTR_HIST",
        threadId: "1786399123.000300",
        senderId: "U_INSTR",
        senderName: "Slack User",
        text: "and now do the other thing",
        rawText: "and now do the other thing",
        timestamp: new Date(),
        isThreadReply: true,
        metadata: { channelType: "channel", conversationType: "channel" },
      },
      provider: stubProvider({
        providerId: "slack",
        getUserEmail: async () => senderEmail,
        getThreadHistory: async () => [
          {
            messageId: "1786399123.000300",
            senderId: "U_INSTR",
            senderName: "Slack User",
            text: "the checkout page is broken",
            isFromBot: false,
            timestamp: new Date(),
          },
        ],
      }),
    });

    const sent = executorSpy.mock.calls[0][0].message;
    expect(sent).toContain(INSTRUCTIONS);
    expect(sent).toContain("the checkout page is broken");
    // The history must not sit between the policy and the message.
    expect(sent.indexOf("the checkout page is broken")).toBeLessThan(
      sent.indexOf(INSTRUCTIONS),
    );
    expect(sent.indexOf(INSTRUCTIONS)).toBeLessThan(
      sent.indexOf("and now do the other thing"),
    );
  });

  test("adds nothing when the channel has no instructions", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = mockExecutor();
    const { senderEmail } = await bindChannel(
      {
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
      { provider: "slack", channelId: "C_NOINSTR", workspaceId: "T_NOINSTR" },
    );

    await new ChatOpsManager().processMessage({
      message: {
        messageId: "1786399123.000200",
        channelId: "C_NOINSTR",
        workspaceId: "T_NOINSTR",
        threadId: "1786399123.000200",
        senderId: "U_INSTR",
        senderName: "Slack User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { channelType: "im", conversationType: "personal" },
      },
      provider: stubProvider({
        providerId: "slack",
        getUserEmail: async () => senderEmail,
      }),
    });

    expect(executorSpy.mock.calls[0][0].message).not.toContain(
      "Channel instructions",
    );
  });

  test("rides every turn of a server-side session without being persisted into its history", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const executorSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        const id = crypto.randomUUID();
        return {
          text: "Done",
          messageId: id,
          finishReason: "stop",
          responseUiMessage: {
            id,
            role: "assistant",
            parts: [{ type: "text", text: "Done" }],
          },
        };
      });
    const { senderEmail } = await bindChannel(
      {
        makeOrganization,
        makeUser,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      },
      {
        provider: "telegram",
        channelId: "tg-instr-1",
        channelInstructions: INSTRUCTIONS,
      },
    );
    const provider = stubProvider({
      providerId: "telegram",
      usesServerSideSessions: true,
      getUserEmail: async () => senderEmail,
      getChannelName: async () => null,
    });
    const manager = new ChatOpsManager();

    for (const text of ["first message", "second message"]) {
      await manager.processMessage({
        message: {
          messageId: `tg-instr-${crypto.randomUUID()}`,
          channelId: "tg-instr-1",
          workspaceId: null,
          senderId: "tg-user-instr",
          senderName: "Alice",
          text,
          rawText: text,
          timestamp: new Date(),
          isThreadReply: false,
          metadata: { channelType: "im", conversationType: "personal" },
        },
        provider,
      });
    }

    // Both executed turns carry them — an instruction that only rode the first
    // message would stop applying as soon as the conversation continued.
    expect(executorSpy).toHaveBeenCalledTimes(2);
    for (const call of executorSpy.mock.calls) {
      expect(call[0].message).toContain(INSTRUCTIONS);
    }

    // ...but the stored conversation stays clean, so editing the channel's
    // instructions changes what the model sees from the next message on rather
    // than leaving copies of the old text in the history.
    const mapping = await ChatOpsThreadContextModel.findByThread({
      provider: "telegram",
      channelId: "tg-instr-1",
      workspaceId: null,
      threadId: "tg-instr-1",
    });
    if (!mapping) throw new Error("mapping missing");
    const persisted = await A2AMessageModel.findByContextId(mapping.contextId);
    const texts = persisted.map(
      (m) => (m.content as { parts: Array<{ text: string }> }).parts[0].text,
    );
    expect(texts).toContain("first message");
    expect(texts.some((t) => t.includes(INSTRUCTIONS))).toBe(false);
  });
});

describe("ChatOpsManager with a Microsoft Teams group chat", () => {
  const GROUP_CHAT_ID = "19:group-chat-1@thread.v2";

  /**
   * The real provider, so parsing, the per-message session decision and the
   * reply wiring are all exercised. Only its network edges are stubbed: the
   * Bot Framework send, the Graph email lookup, and the typing indicator.
   */
  function createTeamsProvider(emailsByAadId: Record<string, string>) {
    const provider = new MSTeamsProvider({
      enabled: true,
      appId: "app-id-123",
      appSecret: "test-secret",
      tenantId: "tenant-1",
      graphTenantId: "tenant-1",
      graphClientId: "app-id-123",
      graphClientSecret: "test-secret",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — parsing only checks the adapter exists
    (provider as any).adapter = {};
    const replies: ChatReplyOptions[] = [];
    vi.spyOn(provider, "sendReply").mockImplementation(async (options) => {
      replies.push(options);
      return `reply-${replies.length}`;
    });
    vi.spyOn(provider, "getUserEmail").mockImplementation(
      async (aadId) => emailsByAadId[aadId] ?? null,
    );
    vi.spyOn(provider, "setTypingStatus").mockResolvedValue();
    return { provider, replies };
  }

  /** A message as the Bot Framework delivers it from a Teams group chat. */
  function groupChatActivity(params: {
    from: { aadObjectId: string; name: string };
    text: string;
    replyToId?: string;
  }) {
    return {
      type: "message",
      id: `msg-${crypto.randomUUID()}`,
      text: `<at>joey-claw</at> ${params.text}`,
      channelId: "msteams",
      conversation: {
        id: GROUP_CHAT_ID,
        conversationType: "groupChat",
        tenantId: "tenant-1",
      },
      from: { id: `29:${params.from.aadObjectId}`, ...params.from },
      recipient: { id: "28:app-id-123", name: "joey-claw" },
      timestamp: new Date().toISOString(),
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      channelData: { tenant: { id: "tenant-1" } },
      entities: [
        {
          type: "mention",
          mentioned: { id: "28:app-id-123", name: "joey-claw" },
        },
      ],
      ...(params.replyToId && { replyToId: params.replyToId }),
    };
  }

  test("members share one conversation, the footer names who started it, and reset starts a new one", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const alice = await makeUser({ email: "alice@example.com" });
    const bob = await makeUser({ email: "bob@example.com" });
    const team = await makeTeam(org.id, alice.id);
    await makeTeamMember(team.id, alice.id);
    await makeTeamMember(team.id, bob.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "ms-teams",
      channelId: GROUP_CHAT_ID,
      agentId: agent.id,
    });

    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        const id = crypto.randomUUID();
        const text = `Agent reply ${executeSpy.mock.calls.length}`;
        return {
          text,
          messageId: id,
          finishReason: "stop",
          responseUiMessage: {
            id,
            role: "assistant",
            parts: [{ type: "text", text }],
          },
        };
      });
    const { provider, replies } = createTeamsProvider({
      "aad-alice": "alice@example.com",
      "aad-bob": "bob@example.com",
    });
    const manager = new ChatOpsManager();
    const send = async (activity: ReturnType<typeof groupChatActivity>) => {
      const message = await provider.parseWebhookNotification(activity, {});
      if (!message) throw new Error("activity was not parsed");
      return manager.processMessage({ message, provider });
    };
    const mapping = () =>
      ChatOpsThreadContextModel.findByThread({
        provider: "ms-teams",
        channelId: GROUP_CHAT_ID,
        workspaceId: null,
        threadId: GROUP_CHAT_ID,
      });
    const ALICE = { aadObjectId: "aad-alice", name: "Alice" };
    const BOB = { aadObjectId: "aad-bob", name: "Bob" };

    // Alice starts the conversation.
    await send(groupChatActivity({ from: ALICE, text: "remember 42" }));
    const first = await mapping();
    expect(first).not.toBeNull();
    expect(replies[0]?.footer).toContain(
      `conversation started by ${alice.name}`,
    );

    // Bob quote-replies Alice: a group chat has no reply threads, so the
    // quote stays in the same conversation, which carries Alice's turn.
    await send(
      groupChatActivity({
        from: BOB,
        text: "what number?",
        replyToId: "quoted-message-id",
      }),
    );
    expect((await mapping())?.contextId).toBe(first?.contextId);
    expect(JSON.stringify(executeSpy.mock.calls[1][0].messages)).toContain(
      "remember 42",
    );
    // Bob spoke, but Alice still owns the conversation.
    expect(replies[1]?.footer).toContain(
      `conversation started by ${alice.name}`,
    );

    // Bob resets: no agent run, and the chat forgets the old conversation.
    await send(groupChatActivity({ from: BOB, text: "reset" }));
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(replies[2]?.text).toBe(CHATOPS_SESSION_RESET_REPLY);
    expect(await mapping()).toBeNull();

    // Bob's next message starts a new, empty conversation that he owns.
    await send(groupChatActivity({ from: BOB, text: "hello again" }));
    const second = await mapping();
    expect(second?.contextId).toBeDefined();
    expect(second?.contextId).not.toBe(first?.contextId);
    expect(executeSpy.mock.calls[2][0].messages).toEqual([]);
    expect(replies[3]?.footer).toContain(`conversation started by ${bob.name}`);
  });
});

describe("ChatOpsManager Slack discovery snapshots", () => {
  setupTestCacheManager();
  const leaseKey =
    `${CacheKey.ChannelDiscoveryLease}-slack-all` as AllowedCacheKey;
  const freshnessKey =
    `${CacheKey.ChannelDiscovery}-slack-all` as AllowedCacheKey;

  function channel(channelId: string, workspaceId = "TONE") {
    return {
      channelId,
      workspaceId,
      channelName: channelId,
      workspaceName: workspaceId,
    };
  }

  const configs = new WeakMap<
    SlackProvider,
    ConstructorParameters<typeof SlackProvider>[0]
  >();
  let nextBotId = 0;
  function provider(workspaceId = "TONE") {
    const botId = `UBOT${++nextBotId}`;
    const config = {
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: "synthetic",
      appId: `A${botId}`,
    };
    const result = new SlackProvider(config);
    configs.set(result, config);
    vi.spyOn(result, "getWorkspaceId").mockReturnValue(workspaceId);
    vi.spyOn(result, "getBotUserId").mockReturnValue(botId);
    vi.spyOn(result, "discoverChannels").mockResolvedValue([]);
    return result;
  }

  function configFor(provider: SlackProvider) {
    const config = configs.get(provider);
    if (!config) throw new Error("Missing synthetic bot config");
    return config;
  }

  async function managerFor(...providers: SlackProvider[]) {
    await ChatOpsConfigModel.saveSlackConfig(configFor(providers[0]));
    for (const [index, bot] of providers.slice(1).entries())
      await ChatOpsConfigModel.saveSlackAgentBot({
        ...configFor(bot),
        agentId: `bot-${index}`,
      });
    const manager = new ChatOpsManager();
    const internal = manager as unknown as {
      slackProvider: SlackProvider;
      slackAgentBots: Map<string, SlackProvider>;
    };
    internal.slackProvider = providers[0];
    for (const [index, bot] of providers.slice(1).entries())
      internal.slackAgentBots.set(`bot-${index}`, bot);
    return manager;
  }

  function scan(manager: ChatOpsManager, bot: SlackProvider) {
    return manager.discoverChannels({
      provider: bot,
      context: null,
      workspaceId: bot.getWorkspaceId() ?? "TONE",
    });
  }

  function read(channelId: string, workspaceId = "TONE") {
    return ChatOpsChannelBindingModel.findByChannel({
      provider: "slack",
      channelId,
      workspaceId,
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  test("coalesces two managers and manual refresh while a complete snapshot is in flight", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const bot = provider();
    const started = deferred<void>();
    const listing = deferred<ReturnType<typeof channel>[]>();
    vi.mocked(bot.discoverChannels).mockImplementation(async () => {
      started.resolve();
      return listing.promise;
    });
    const first = scan(await managerFor(bot), bot);
    await started.promise;
    await cacheManager.deleteByPrefix(`${CacheKey.ChannelDiscovery}-slack`);
    await scan(await managerFor(bot), bot);
    expect(bot.discoverChannels).toHaveBeenCalledTimes(1);
    listing.resolve([channel("CACTIVE")]);
    await first;
    expect(await read("CACTIVE")).not.toBeNull();
    await scan(await managerFor(bot), bot);
    expect(bot.discoverChannels).toHaveBeenCalledTimes(1);
    expect(await cacheManager.get(leaseKey)).toBeUndefined();
  });

  test("discovers a newly configured bot even while the previous snapshot is fresh", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const original = provider();
    vi.mocked(original.discoverChannels).mockResolvedValue([
      channel("CORIGINAL"),
    ]);
    await scan(await managerFor(original), original);
    const added = provider();
    vi.mocked(added.discoverChannels).mockResolvedValue([channel("CADDED")]);
    const updated = await managerFor(original, added);
    await scan(updated, original);
    expect(original.discoverChannels).toHaveBeenCalledTimes(2);
    expect(added.discoverChannels).toHaveBeenCalledTimes(1);
    expect(await read("CORIGINAL")).not.toBeNull();
    expect(await read("CADDED")).not.toBeNull();
    await scan(updated, added);
    expect(added.discoverChannels).toHaveBeenCalledTimes(1);
  });

  test("an old replica cannot replace a newer bot snapshot after refresh", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const original = provider();
    vi.mocked(original.discoverChannels).mockResolvedValue([
      channel("CORIGINAL"),
    ]);
    const old = await managerFor(original);
    await scan(old, original);
    const added = provider();
    vi.mocked(added.discoverChannels).mockResolvedValue([channel("CADDED")]);
    const current = await managerFor(original, added);
    await scan(current, original);
    await cacheManager.delete(freshnessKey);
    await scan(old, original);
    expect(await read("CADDED")).not.toBeNull();
    expect(original.discoverChannels).toHaveBeenCalledTimes(2);
    expect(await cacheManager.get(leaseKey)).toBeUndefined();
  });

  test("a settings change during a scan prevents publication", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const original = provider();
    const manager = await managerFor(original);
    const started = deferred<void>();
    const listing = deferred<ReturnType<typeof channel>[]>();
    vi.mocked(original.discoverChannels).mockImplementation(async () => {
      started.resolve();
      return listing.promise;
    });
    const pending = scan(manager, original);
    await started.promise;
    await ChatOpsConfigModel.saveSlackAgentBot({
      ...configFor(provider()),
      agentId: "new-bot",
    });
    listing.resolve([channel("CSTALE")]);
    await pending;
    expect(await read("CSTALE")).toBeNull();
    expect(await cacheManager.get(freshnessKey)).toBeUndefined();
    expect(await cacheManager.get(leaseKey)).toBeUndefined();
  });

  for (const disabledPosition of ["main", "agent"] as const) {
    test(`ignores disabled ${disabledPosition} configuration while discovering the enabled bot`, async ({
      makeOrganization,
    }) => {
      await makeOrganization();
      const disabled = provider();
      const disabledConfig = {
        ...configFor(disabled),
        enabled: false,
        botToken: "",
      };
      const inactive = new SlackProvider(disabledConfig);
      configs.set(inactive, disabledConfig);
      const active = provider();
      vi.mocked(active.discoverChannels).mockResolvedValue([
        channel("CACTIVE"),
      ]);
      const manager =
        disabledPosition === "main"
          ? await managerFor(inactive, active)
          : await managerFor(active, inactive);
      await scan(manager, active);
      expect(await read("CACTIVE")).not.toBeNull();
    });
  }

  test("an enabled bot that failed initialization prevents an incomplete snapshot", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "COLD",
      workspaceId: "TONE",
    });
    const active = provider();
    const failed = provider();
    vi.mocked(failed.getWorkspaceId).mockReturnValue(null);
    const manager = await managerFor(active, failed);
    await scan(manager, active);
    expect(await read("COLD")).not.toBeNull();
    expect(active.discoverChannels).not.toHaveBeenCalled();
    expect(await cacheManager.get(freshnessKey)).toBeUndefined();
  });

  test("retains all bindings when one bot fails and respects Retry-After even after manual refresh", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const binding = await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "COLD",
      workspaceId: "TONE",
    });
    const good = provider();
    const bad = provider();
    vi.mocked(good.discoverChannels).mockResolvedValue([channel("CNEW")]);
    vi.mocked(bad.discoverChannels).mockRejectedValue(
      Object.assign(new Error("ratelimited"), { retryAfter: 90 }),
    );
    const manager = await managerFor(good, bad);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await scan(manager, good);
      expect((await read("COLD"))?.id).toBe(binding.id);
      expect(await read("CNEW")).toBeNull();
      expect(await cacheManager.get(freshnessKey)).toBeUndefined();
      await cacheManager.deleteByPrefix(`${CacheKey.ChannelDiscovery}-slack`);
      clock.mockReturnValue(now + 89_000);
      await scan(manager, good);
      expect(good.discoverChannels).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 90_001);
      vi.mocked(bad.discoverChannels).mockResolvedValue([]);
      await scan(manager, good);
      expect(good.discoverChannels).toHaveBeenCalledTimes(2);
      expect(await read("COLD")).toBeNull();
      expect(await read("CNEW")).not.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test("reconciles an empty snapshot without caching it, so the next trigger discovers a first invitation", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "COLD",
      workspaceId: "TONE",
    });
    const dm = await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "DKEEP",
      workspaceId: "TONE",
      isDm: true,
    });
    const bot = provider();
    const manager = await managerFor(bot);
    await scan(manager, bot);
    expect(await read("COLD")).toBeNull();
    expect((await read("DKEEP"))?.id).toBe(dm.id);
    expect(await cacheManager.get(freshnessKey)).toBeUndefined();
    expect(await cacheManager.get(leaseKey)).toBeUndefined();
    vi.mocked(bot.discoverChannels).mockResolvedValue([channel("CINVITED")]);
    await scan(manager, bot);
    expect(bot.discoverChannels).toHaveBeenCalledTimes(2);
    expect(await read("CINVITED")).not.toBeNull();
    expect((await read("DKEEP"))?.id).toBe(dm.id);
    // Nonempty snapshots still suppress repeated scans.
    await scan(manager, bot);
    expect(bot.discoverChannels).toHaveBeenCalledTimes(2);
  });

  test("reconciles each authenticated workspace without collapsing shared channel IDs", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    for (const workspaceId of ["TONE", "TTWO", "TOTHER"]) {
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "slack",
        channelId: "COLD",
        workspaceId,
      });
    }
    const one = provider("TONE");
    const two = provider("TTWO");
    vi.mocked(one.discoverChannels).mockResolvedValue([
      channel("CSHARED", "TONE"),
    ]);
    vi.mocked(two.discoverChannels).mockResolvedValue([
      channel("CSHARED", "TTWO"),
    ]);
    await scan(await managerFor(one, two), one);
    expect(await read("CSHARED", "TONE")).not.toBeNull();
    expect(await read("CSHARED", "TTWO")).not.toBeNull();
    expect(await read("COLD", "TONE")).toBeNull();
    expect(await read("COLD", "TTWO")).toBeNull();
    expect(await read("COLD", "TOTHER")).not.toBeNull();
  });

  test("a stale owner cannot publish or release a replacement lease", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: "COLD",
      workspaceId: "TONE",
    });
    const bot = provider();
    const started = deferred<void>();
    const listing = deferred<ReturnType<typeof channel>[]>();
    vi.mocked(bot.discoverChannels).mockImplementation(async () => {
      started.resolve();
      return listing.promise;
    });
    const pending = scan(await managerFor(bot), bot);
    await started.promise;
    // Simulate a replacement admission after the original process lost its lease.
    await cacheManager.withLock(leaseKey, async (cache) => {
      await cache.set(leaseKey, { owner: "replacement" }, 180_000);
    });
    listing.resolve([channel("CSTALE")]);
    await pending;
    expect(await read("CSTALE")).toBeNull();
    expect(await read("COLD")).not.toBeNull();
    expect(await cacheManager.get(leaseKey)).toEqual({ owner: "replacement" });
    expect(await cacheManager.get(freshnessKey)).toBeUndefined();
  });

  for (const change of ["shutdown", "replacement"] as const) {
    test(`rolls back publication after ${change} during binding writes`, async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "slack",
        channelId: "COLD",
        workspaceId: "TONE",
      });
      const bot = provider();
      vi.mocked(bot.discoverChannels).mockResolvedValue([channel("CSTALE")]);
      const manager = await managerFor(bot);
      const written = deferred<void>();
      const resume = deferred<void>();
      const ensure = ChatOpsChannelBindingModel.ensureChannelsExist.bind(
        ChatOpsChannelBindingModel,
      );
      const pause = vi
        .spyOn(ChatOpsChannelBindingModel, "ensureChannelsExist")
        .mockImplementation(async (...args) => {
          await ensure(...args);
          written.resolve();
          await resume.promise;
        });
      try {
        const pending = scan(manager, bot);
        await written.promise;
        if (change === "shutdown") await manager.beginShutdown();
        else
          (
            manager as unknown as { slackProvider: SlackProvider }
          ).slackProvider = provider();
        resume.resolve();
        await pending;
        expect(await read("CSTALE")).toBeNull();
        expect(await read("COLD")).not.toBeNull();
        expect(await cacheManager.get(freshnessKey)).toBeUndefined();
      } finally {
        resume.resolve();
        pause.mockRestore();
      }
    });
  }

  for (const change of ["shutdown", "replacement"] as const) {
    test(`discards a snapshot after provider ${change}`, async ({
      makeOrganization,
    }) => {
      await makeOrganization();
      const bot = provider();
      const started = deferred<void>();
      const listing = deferred<ReturnType<typeof channel>[]>();
      vi.mocked(bot.discoverChannels).mockImplementation(async () => {
        started.resolve();
        return listing.promise;
      });
      const manager = await managerFor(bot);
      const pending = scan(manager, bot);
      await started.promise;
      if (change === "shutdown") await manager.beginShutdown();
      else
        (manager as unknown as { slackProvider: SlackProvider }).slackProvider =
          provider();
      listing.resolve([channel("CSTALE")]);
      await pending;
      expect(await read("CSTALE")).toBeNull();
      expect(await cacheManager.get(freshnessKey)).toBeUndefined();
      expect(await cacheManager.get(leaseKey)).toBeUndefined();
    });
  }
});
