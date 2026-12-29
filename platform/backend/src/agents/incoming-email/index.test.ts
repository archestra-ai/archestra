import type { IncomingEmailSecurityMode } from "@archestra/shared";
import { vi } from "vitest";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";

const { startDetachedAgentTask, watchTaskCompletion } = vi.hoisted(() => ({
  startDetachedAgentTask: vi.fn(),
  watchTaskCompletion: vi.fn(),
}));

// Mock the a2a-executor service - must be before other imports
vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: vi.fn(),
}));

vi.mock("@/services/agent-runtime/start-task", () => ({
  startDetachedAgentTask,
}));

vi.mock("@/agents/task-completion-watcher", () => ({
  watchTaskCompletion,
}));

// Mock the auth utils for permission checks
vi.mock("@/auth");

import { executeA2AMessage } from "@/agents/a2a-executor";
import { userHasPermission } from "@/auth";
import config from "@/config";
import db, { schema } from "@/database";
import { UserModel } from "@/models";
import IncomingEmailSubscriptionModel from "@/models/incoming-email-subscription";
import ProcessedEmailModel from "@/models/processed-email";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { grantEverywhere } from "@/test/wildcard-grants";
import type { AgentRuntime, IncomingEmail } from "@/types";
import { MAX_EMAIL_BODY_SIZE } from "./constants";
import {
  buildEmailSessionId,
  cleanupEmailProvider,
  createEmailProvider,
  processIncomingEmail,
  renewEmailSubscriptionIfNeeded,
  tryMarkEmailAsProcessed,
} from "./index";
import { OutlookEmailProvider } from "./outlook-provider";

/** Headers Exchange stamps on mail sent from inside the organization */
const INTERNAL_SENDER_HEADERS = [
  { name: "X-MS-Exchange-Organization-AuthAs", value: "Internal" },
];

/**
 * Helper to create an internal agent for testing with optional incoming email settings
 */
async function createTestInternalAgent(
  organizationId: string,
  options?: {
    incomingEmailEnabled?: boolean;
    incomingEmailSecurityMode?: IncomingEmailSecurityMode;
    incomingEmailAllowedDomain?: string;
    scope?: "org" | "team" | "personal";
    runtime?: AgentRuntime;
  },
) {
  const suffix = crypto.randomUUID().substring(0, 8);
  const [agent] = await db
    .insert(schema.agentsTable)
    .values({
      id: crypto.randomUUID(),
      organizationId,
      name: `Test Internal Agent ${suffix}`,
      agentType: "agent",
      systemPrompt: "You are a helpful assistant",
      scope: options?.scope ?? "org",
      incomingEmailEnabled: options?.incomingEmailEnabled ?? false,
      incomingEmailSecurityMode:
        options?.incomingEmailSecurityMode ?? "private",
      incomingEmailAllowedDomain: options?.incomingEmailAllowedDomain ?? null,
      runtime: options?.runtime ?? null,
    })
    .returning();
  return agent;
}

describe("createEmailProvider", () => {
  test("creates OutlookEmailProvider with valid config", () => {
    const provider = createEmailProvider("outlook", {
      provider: "outlook",
      outlook: {
        tenantId: "test-tenant",
        clientId: "test-client",
        clientSecret: "test-secret",
        mailboxAddress: "agents@test.com",
      },
    });

    expect(provider).toBeInstanceOf(OutlookEmailProvider);
    expect(provider.providerId).toBe("outlook");
  });

  test("throws error when outlook config is missing", () => {
    expect(() =>
      createEmailProvider("outlook", {
        provider: "outlook",
        outlook: undefined,
      }),
    ).toThrow("Outlook provider configuration is missing");
  });

  test("throws error for unknown provider type", () => {
    expect(() =>
      createEmailProvider("unknown" as "outlook", {
        provider: "unknown" as "outlook",
      }),
    ).toThrow("Unknown email provider type: unknown");
  });
});

describe("processIncomingEmail", () => {
  beforeEach(async () => {
    vi.clearAllMocks();

    // Set up default mock for executeA2AMessage
    vi.mocked(executeA2AMessage).mockResolvedValue({
      messageId: "msg-123",
      text: "Agent response",
      finishReason: "end_turn",
      responseUiMessage: {
        id: "msg-123",
        role: "assistant",
        parts: [{ type: "text", text: "Agent response" }],
      },
    });
  });

  test("throws error when provider is null", async () => {
    const email: IncomingEmail = {
      messageId: "test-msg-1",
      toAddress: "agents+agent-prompt-123@test.com",
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, null)).rejects.toThrow(
      "No email provider configured",
    );
  });

  test("throws error when agentId cannot be extracted", async () => {
    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => null,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-2",
      toAddress: "invalid-address@test.com",
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "Could not extract agentId from email address: invalid-address@test.com",
    );
  });

  test("throws error when agent is not found", async () => {
    const agentId = crypto.randomUUID();

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-3",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      `Agent ${agentId} not found`,
    );
  });

  test("processes email successfully with valid internal agent and team", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    // Create test data
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create an internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-4",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith({
      agentId,
      message: "Hello, agent!",
      organizationId: org.id,
      userId: "system",
      source: "email",
      sessionId: undefined,
      attachments: undefined,
    });
  });

  test("uses subject when body is empty", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-5",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Subject as message",
      body: "   ", // whitespace only
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Subject as message",
      }),
    );
  });

  test("uses default message when both body and subject are empty", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-6",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "",
      body: "",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "No message content",
      }),
    );
  });

  test("truncates email body exceeding size limit", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    // Create a body larger than MAX_EMAIL_BODY_SIZE
    const largeBody = "x".repeat(MAX_EMAIL_BODY_SIZE + 10000);

    const email: IncomingEmail = {
      messageId: "test-msg-7",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Large email",
      body: largeBody,
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    const calledMessage = vi.mocked(executeA2AMessage).mock.calls[0][0].message;

    // The message should be truncated and contain the truncation notice
    expect(calledMessage).toContain(
      `[Message truncated - original size exceeded ${MAX_EMAIL_BODY_SIZE / 1024}KB limit]`,
    );
    // The truncated message (without the notice) should be approximately MAX_EMAIL_BODY_SIZE
    expect(Buffer.byteLength(calledMessage, "utf8")).toBeLessThan(
      MAX_EMAIL_BODY_SIZE + 200,
    ); // Allow some overhead for the truncation notice
  });

  test("does not truncate email body within size limit", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    // Create a body just under MAX_EMAIL_BODY_SIZE
    const normalBody = "This is a normal sized email body.";

    const email: IncomingEmail = {
      messageId: "test-msg-8",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Normal email",
      body: normalBody,
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    const calledMessage = vi.mocked(executeA2AMessage).mock.calls[0][0].message;

    // The message should not be truncated
    expect(calledMessage).toBe(normalBody);
    expect(calledMessage).not.toContain("[Message truncated");
  });

  test("processes email for agent with no teams (org-wide agent)", async ({
    makeUser,
    makeOrganization,
  }) => {
    await makeUser(); // Need a user in the system
    const org = await makeOrganization();

    // Create internal agent WITHOUT assigning to any team (org-wide)
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-msg-9",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
    };

    // Teamless agents now fall back to the first organization
    await expect(
      processIncomingEmail(email, mockProvider),
    ).resolves.not.toThrow();
  });

  test("skips duplicate emails (deduplication)", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    // Create test data
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-dedup-msg-1",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    // First call should process the email
    await processIncomingEmail(email, mockProvider);
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledTimes(1);

    // Reset mock to track subsequent calls
    vi.mocked(executeA2AMessage).mockClear();

    // Second call with same messageId should be skipped (deduplication)
    await processIncomingEmail(email, mockProvider);
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("releases the processed marker when the agent run fails so a redelivery retries", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = internalAgent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-transient-failure-msg-1",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    // First delivery: the agent run fails transiently (e.g. provider 429/5xx).
    vi.mocked(executeA2AMessage).mockRejectedValueOnce(
      new Error("transient provider failure"),
    );

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "transient provider failure",
    );

    // The claim must have been released so the email is not stuck as processed.
    expect(await ProcessedEmailModel.isProcessed(email.messageId)).toBe(false);

    // Redelivery of the same email should be reprocessed, not deduplicated away.
    vi.mocked(executeA2AMessage).mockClear();
    await processIncomingEmail(email, mockProvider);
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledTimes(1);
    expect(await ProcessedEmailModel.isProcessed(email.messageId)).toBe(true);
  });

  test("keeps the email marked when validation fails (agent disabled), since retrying won't help", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();

    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: false,
    });
    const agentId = internalAgent.id;

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: "test-validation-failure-msg-1",
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    vi.mocked(executeA2AMessage).mockClear();

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      /not enabled/,
    );

    // Agent never ran, and the marker stays so redelivery is deduplicated away.
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
    expect(await ProcessedEmailModel.isProcessed(email.messageId)).toBe(true);
  });
});

describe("renewEmailSubscriptionIfNeeded", () => {
  const HOUR = 60 * 60 * 1000;
  const originalConfig = { ...config.agents.incomingEmail };
  const signed = vi.spyOn(
    OutlookEmailProvider.prototype,
    "isSubscriptionSigned",
  );
  const renew = vi.spyOn(OutlookEmailProvider.prototype, "renewSubscription");
  const removeAll = vi.spyOn(
    OutlookEmailProvider.prototype,
    "deleteAllGraphSubscriptions",
  );
  const create = vi.spyOn(OutlookEmailProvider.prototype, "createSubscription");

  beforeEach(async () => {
    await cleanupEmailProvider();
    Object.assign(config.agents.incomingEmail, {
      provider: "outlook",
      outlook: {
        tenantId: "tenant",
        clientId: "client",
        clientSecret: "secret",
        mailboxAddress: "agents@example.com",
      },
    });
    signed.mockReset().mockResolvedValue(true);
    renew.mockReset().mockResolvedValue(new Date());
    removeAll.mockReset().mockResolvedValue(0);
    create
      .mockReset()
      .mockResolvedValue({} as Awaited<ReturnType<typeof create>>);
  });

  afterEach(() => {
    Object.assign(config.agents.incomingEmail, originalConfig);
  });

  const subscriptionExpiringIn = (ms: number) =>
    IncomingEmailSubscriptionModel.create({
      subscriptionId: "sub-1",
      provider: "outlook",
      webhookUrl: "https://example.com/hook",
      clientState: "state",
      expiresAt: new Date(Date.now() + ms),
    });

  test("renews a subscription that is running out", async () => {
    await subscriptionExpiringIn(11 * HOUR);
    await renewEmailSubscriptionIfNeeded();
    expect(renew).toHaveBeenCalledWith("sub-1");
    expect(create).not.toHaveBeenCalled();
  });

  test("leaves a fresh subscription alone", async () => {
    await subscriptionExpiringIn(20 * HOUR);
    await renewEmailSubscriptionIfNeeded();
    expect(renew).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  test("replaces a subscription whose notifications are not signed", async () => {
    signed.mockResolvedValue(false);
    await subscriptionExpiringIn(60 * HOUR);
    await renewEmailSubscriptionIfNeeded();
    expect(create).toHaveBeenCalledWith("https://example.com/hook");
  });

  test("sets up a recently lapsed subscription again", async () => {
    await subscriptionExpiringIn(-2 * HOUR);
    await renewEmailSubscriptionIfNeeded();
    expect(create).toHaveBeenCalledWith("https://example.com/hook");
  });

  test("leaves a long-lapsed subscription dead", async () => {
    await subscriptionExpiringIn(-30 * 24 * HOUR);
    await renewEmailSubscriptionIfNeeded();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("email deduplication helpers", () => {
  test("tryMarkEmailAsProcessed returns true for new messageId", async () => {
    const messageId = `new-msg-${Date.now()}-${Math.random()}`;
    const result = await tryMarkEmailAsProcessed(messageId);
    expect(result).toBe(true);
  });

  test("tryMarkEmailAsProcessed returns false for already processed messageId", async () => {
    const messageId = `dup-msg-${Date.now()}-${Math.random()}`;

    // First call should succeed
    const firstResult = await tryMarkEmailAsProcessed(messageId);
    expect(firstResult).toBe(true);

    // Second call should fail (already processed)
    const secondResult = await tryMarkEmailAsProcessed(messageId);
    expect(secondResult).toBe(false);
  });

  test("tryMarkEmailAsProcessed handles concurrent calls atomically", async () => {
    const messageId = `concurrent-msg-${Date.now()}-${Math.random()}`;

    // Call concurrently - only one should succeed
    const results = await Promise.all([
      tryMarkEmailAsProcessed(messageId),
      tryMarkEmailAsProcessed(messageId),
      tryMarkEmailAsProcessed(messageId),
    ]);

    // Exactly one should be true, the rest should be false
    const successCount = results.filter((r) => r === true).length;
    const failCount = results.filter((r) => r === false).length;

    expect(successCount).toBe(1);
    expect(failCount).toBe(2);
  });
});

describe("processIncomingEmail with sendReply option", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(executeA2AMessage).mockResolvedValue({
      messageId: "msg-reply-test",
      text: "Agent response for reply",
      finishReason: "end_turn",
      responseUiMessage: {
        id: "msg-reply-test",
        role: "assistant",
        parts: [{ type: "text", text: "Agent response for reply" }],
      },
    });
  });

  test("does not send reply when sendReply option is false (default)", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockSendReply = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: mockSendReply,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-no-reply-${Date.now()}`,
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    expect(mockSendReply).not.toHaveBeenCalled();
  });

  test("sends reply when sendReply option is true", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockSendReply = vi.fn().mockResolvedValue("reply-id-123");
    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: mockSendReply,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-with-reply-${Date.now()}`,
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    const result = await processIncomingEmail(email, mockProvider, {
      sendReply: true,
    });

    expect(mockSendReply).toHaveBeenCalledWith({
      originalEmail: email,
      body: "Agent response for reply",
      agentName: internalAgent.name,
    });
    expect(result).toBe("Agent response for reply");
  });

  test("starts a detached execution and replies when its durable task finishes", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    await makeMember(user.id, org.id);
    const team = await makeTeam(org.id, user.id);
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
      runtime: {
        image: "example.invalid/runtime-agent:test",
        command: null,
        inferenceProtocol: "openai_responses",
        backend: "kubernetes",
        steerMode: "pipe",
        privileged: false,
        environment: null,
        credentials: null,
        ttlHours: null,
        idleTimeoutMinutes: null,
      },
    });
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockSendReply = vi.fn().mockResolvedValue("reply-id");
    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: mockSendReply,
    } as unknown as OutlookEmailProvider;
    const email: IncomingEmail = {
      messageId: `background-email-${crypto.randomUUID()}`,
      conversationId: "conversation-1",
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: user.email,
      subject: "Run this task",
      body: "Complete the background work",
      receivedAt: new Date(),
      attachments: [
        {
          id: "attachment-1",
          name: "requirements.txt",
          contentType: "text/plain",
          contentBase64: Buffer.from("durable input").toString("base64"),
          size: 13,
          isInline: false,
        },
      ],
    };
    const taskId = crypto.randomUUID();
    startDetachedAgentTask.mockResolvedValueOnce({ id: taskId });

    const result = await processIncomingEmail(email, mockProvider, {
      sendReply: true,
    });

    expect(result).toBeUndefined();
    expect(executeA2AMessage).not.toHaveBeenCalled();
    expect(startDetachedAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: {
          id: "system",
          kind: "system",
          organizationId: org.id,
        },
        agentId: internalAgent.id,
        message: email.body,
        attachments: [
          {
            name: "requirements.txt",
            contentType: "text/plain",
            contentBase64: Buffer.from("durable input").toString("base64"),
          },
        ],
        systemParams: expect.objectContaining({
          sessionId: buildEmailSessionId(email.conversationId),
          source: "email",
          completionTarget: {
            type: "email",
            providerId: "outlook",
            originalMessageId: email.messageId,
            fromAddress: email.fromAddress,
            toAddress: email.toAddress,
            subject: email.subject,
          },
        }),
      }),
    );
    expect(watchTaskCompletion).toHaveBeenCalledWith({
      taskId,
      target: {
        type: "email",
        providerId: "outlook",
        originalMessageId: email.messageId,
        fromAddress: email.fromAddress,
        toAddress: email.toAddress,
        subject: email.subject,
      },
      agentName: internalAgent.name,
    });
    expect(mockSendReply).not.toHaveBeenCalled();
  });

  test("returns agent response text when sendReply succeeds", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    vi.mocked(executeA2AMessage).mockResolvedValueOnce({
      messageId: "msg-specific",
      text: "Specific agent response",
      finishReason: "end_turn",
      responseUiMessage: {
        id: "msg-specific",
        role: "assistant",
        parts: [{ type: "text", text: "Specific agent response" }],
      },
    });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: vi.fn().mockResolvedValue("reply-123"),
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-return-value-${Date.now()}`,
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
    };

    const result = await processIncomingEmail(email, mockProvider, {
      sendReply: true,
    });

    expect(result).toBe("Specific agent response");
  });

  test("continues processing even if sendReply fails", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockSendReply = vi
      .fn()
      .mockRejectedValue(new Error("Failed to send reply"));
    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: mockSendReply,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-reply-failure-${Date.now()}`,
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test Subject",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    // Should not throw even if sendReply fails
    await expect(
      processIncomingEmail(email, mockProvider, { sendReply: true }),
    ).resolves.not.toThrow();

    expect(mockSendReply).toHaveBeenCalled();
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalled();
  });
});

describe("processIncomingEmail with conversation history", () => {
  beforeEach(() => {
    vi.mocked(executeA2AMessage).mockReset();
    vi.mocked(executeA2AMessage).mockResolvedValue({
      messageId: "conversation-response-123",
      text: "Agent response with context",
      finishReason: "end_turn",
      responseUiMessage: {
        id: "conversation-response-123",
        role: "assistant",
        parts: [{ type: "text", text: "Agent response with context" }],
      },
    });
  });

  test("includes conversation history in message when conversationId is present", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockGetConversationHistory = vi.fn().mockResolvedValue([
      {
        messageId: "prev-msg-1",
        fromAddress: "user@example.com",
        fromName: "Test User",
        body: "First message from user",
        receivedAt: new Date("2024-01-15T10:00:00Z"),
        isAgentMessage: false,
      },
      {
        messageId: "prev-msg-2",
        fromAddress: "agents@test.com",
        fromName: "Agent",
        body: "Agent's first response",
        receivedAt: new Date("2024-01-15T10:05:00Z"),
        isAgentMessage: true,
      },
    ]);

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: vi.fn().mockResolvedValue("reply-123"),
      getConversationHistory: mockGetConversationHistory,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-with-context-${Date.now()}`,
      conversationId: "conv-123",
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "user@example.com",
      subject: "Follow-up question",
      body: "What was my first message?",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider, { sendReply: false });

    // Verify getConversationHistory was called
    expect(mockGetConversationHistory).toHaveBeenCalledWith(
      "conv-123",
      email.messageId,
    );

    // Verify the message sent to the agent includes conversation history
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalled();
    const callArgs = vi.mocked(executeA2AMessage).mock.calls[0][0];
    expect(callArgs.message).toContain("<conversation_history>");
    expect(callArgs.message).toContain("First message from user");
    expect(callArgs.message).toContain("Agent's first response");
    expect(callArgs.message).toContain("[User (Test User)]:");
    expect(callArgs.message).toContain("[You (Agent) (Agent)]:");
    expect(callArgs.message).toContain("[Current message from user]:");
    expect(callArgs.message).toContain("What was my first message?");
  });

  test("processes email without conversation history when no conversationId", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockGetConversationHistory = vi.fn();

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: vi.fn().mockResolvedValue("reply-123"),
      getConversationHistory: mockGetConversationHistory,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-no-context-${Date.now()}`,
      // No conversationId
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "user@example.com",
      subject: "Standalone message",
      body: "Hello, agent!",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider, { sendReply: false });

    // getConversationHistory should NOT be called
    expect(mockGetConversationHistory).not.toHaveBeenCalled();

    // Message should not contain conversation history tags
    const callArgs = vi.mocked(executeA2AMessage).mock.calls[0][0];
    expect(callArgs.message).not.toContain("<conversation_history>");
    expect(callArgs.message).toBe("Hello, agent!");
  });

  test("continues processing when getConversationHistory fails", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create internal agent with incoming email enabled
    const internalAgent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId: internalAgent.id, teamId: team.id });

    const mockGetConversationHistory = vi
      .fn()
      .mockRejectedValue(new Error("Failed to fetch history"));

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => internalAgent.id,
      sendReply: vi.fn().mockResolvedValue("reply-123"),
      getConversationHistory: mockGetConversationHistory,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-error-handling-${Date.now()}`,
      conversationId: "conv-error",
      toAddress: `agents+agent-${internalAgent.id}@test.com`,
      fromAddress: "user@example.com",
      subject: "Test error handling",
      body: "Current message only",
      receivedAt: new Date(),
    };

    // Should not throw
    await expect(
      processIncomingEmail(email, mockProvider, { sendReply: false }),
    ).resolves.not.toThrow();

    // Agent should still be invoked with just the current message
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalled();
    const callArgs = vi.mocked(executeA2AMessage).mock.calls[0][0];
    expect(callArgs.message).toBe("Current message only");
    expect(callArgs.message).not.toContain("<conversation_history>");
  });
});

describe("processIncomingEmail security modes", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(executeA2AMessage).mockResolvedValue({
      messageId: "msg-security-test",
      text: "Agent security response",
      finishReason: "end_turn",
      responseUiMessage: {
        id: "msg-security-test",
        role: "assistant",
        parts: [{ type: "text", text: "Agent security response" }],
      },
    });
    // Default: user is not an agent admin
    vi.mocked(userHasPermission).mockResolvedValue(false);
  });

  test("rejects email when incoming email is disabled on the agent", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Create agent with incoming email disabled (default)
    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: false,
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-disabled-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "Incoming email is not enabled for agent",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("private mode: accepts email from registered user with access", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
  }) => {
    const user = await makeUser({ email: "authorized@company.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);
    // Add user as a team member (makeTeam only sets createdBy, not membership)
    await makeTeamMember(team.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "private",
      scope: "team",
    });
    const agentId = agent.id;
    const key = {
      organizationId: org.id,
      resource: "agent" as const,
      scope: agentId,
    };
    const policy = await ResourcePermissionPolicyModel.find(key);
    await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: policy?.revision ?? 0,
      grants: [
        { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
      ],
    });

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-private-authorized-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "authorized@company.com", // Same email as the user
      subject: "Test",
      body: "Private mode test",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        message: "Private mode test",
      }),
    );
  });

  test("private mode: rejects email from unknown sender", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser({ email: "authorized@company.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "private",
      scope: "team",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-private-unknown-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "unknown@external.com", // Unknown email
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "email sender unknown@external.com is not a registered Archestra user",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("private mode: rejects email from user without team access", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    // Create user without access to the agent's team
    const userWithAccess = await makeUser({ email: "authorized@company.com" });
    // userWithoutAccess exists but is not a team member - we only need to create it
    // to register the email address in the system
    await makeUser({
      email: "noaccess@company.com",
    });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, userWithAccess.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "private",
      scope: "team",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-private-noaccess-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "noaccess@company.com", // User exists but no team access
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "user noaccess@company.com does not have access to this agent",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("private mode: accepts email from admin user without team membership", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
  }) => {
    // Create an admin user (user exists but is not a team member)
    const adminUser = await makeUser({ email: "admin@company.com" });
    // Create another user who owns the team
    const teamOwner = await makeUser({ email: "owner@company.com" });
    const org = await makeOrganization();
    await makeMember(adminUser.id, org.id, { role: "admin" });
    // Create a team owned by teamOwner, admin is NOT a member
    const team = await makeTeam(org.id, teamOwner.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "private",
      scope: "team",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    // adminUser IS an agent admin: `update` on every agent, the grant the
    // retired agent:admin became.
    const allows = grantEverywhere(["agent"]);

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-private-admin-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "admin@company.com", // Admin user email
      subject: "Test",
      body: "Admin access test",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await processIncomingEmail(email, mockProvider);

    // Admin should be able to access agent even without team membership
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: adminUser.id,
        message: "Admin access test",
      }),
    );

    expect(allows).toHaveBeenCalledWith({
      userId: adminUser.id,
      organizationId: org.id,
      resource: "agent",
      scope: "*",
      action: "update",
    });
  });

  test("internal mode: accepts email from allowed domain", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "company.com",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-internal-allowed-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "anyone@company.com", // From allowed domain
      subject: "Test",
      body: "Internal domain test",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Internal domain test",
      }),
    );
  });

  test("internal mode: rejects email from different domain", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "company.com",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-internal-blocked-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "hacker@external.com", // From different domain
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "emails from domain external.com are not allowed",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("internal mode: domain comparison is case-insensitive", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "COMPANY.COM", // Uppercase
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-internal-case-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "user@company.com", // Lowercase domain
      subject: "Test",
      body: "Case test",
      receivedAt: new Date(),
      headers: INTERNAL_SENDER_HEADERS,
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalled();
  });

  describe("sender authentication", () => {
    async function setUpPrivateAgentWithMember(params: {
      makeUser: (opts: { email: string }) => Promise<{ id: string }>;
      makeOrganization: () => Promise<{ id: string }>;
      makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
      makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
    }) {
      const user = await params.makeUser({ email: "member@company.com" });
      const org = await params.makeOrganization();
      const team = await params.makeTeam(org.id, user.id);
      await params.makeTeamMember(team.id, user.id);
      const agent = await createTestInternalAgent(org.id, {
        incomingEmailEnabled: true,
        incomingEmailSecurityMode: "private",
        scope: "team",
      });
      const key = {
        organizationId: org.id,
        resource: "agent" as const,
        scope: agent.id,
      };
      const policy = await ResourcePermissionPolicyModel.find(key);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy?.revision ?? 0,
        grants: [
          { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
        ],
      });
      await db
        .insert(schema.agentTeamsTable)
        .values({ agentId: agent.id, teamId: team.id });
      return { user, agentId: agent.id };
    }

    function makeEmail(params: {
      agentId: string;
      fromAddress: string;
      headers?: IncomingEmail["headers"];
    }): IncomingEmail {
      return {
        messageId: `test-sender-auth-${crypto.randomUUID()}`,
        toAddress: `agents+agent-${params.agentId}@test.com`,
        fromAddress: params.fromAddress,
        subject: "Test",
        body: "Sender auth test",
        receivedAt: new Date(),
        headers: params.headers,
      };
    }

    function makeProvider(agentId: string) {
      return {
        providerId: "outlook",
        extractPromptIdFromEmail: () => agentId,
      } as unknown as OutlookEmailProvider;
    }

    test("private mode: accepts a registered sender whose From domain passed DMARC", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
    }) => {
      const { user, agentId } = await setUpPrivateAgentWithMember({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
      });

      await processIncomingEmail(
        makeEmail({
          agentId,
          fromAddress: "member@company.com",
          headers: [
            {
              name: "Authentication-Results",
              value:
                "spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=company.com; dkim=pass (signature was verified) header.d=company.com;dmarc=pass action=none header.from=company.com;compauth=pass reason=100",
            },
          ],
        }),
        makeProvider(agentId),
      );

      expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user.id }),
      );
    });

    test("private mode: rejects a registered sender whose authentication failed", async ({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
    }) => {
      const { agentId } = await setUpPrivateAgentWithMember({
        makeUser,
        makeOrganization,
        makeTeam,
        makeTeamMember,
      });

      await expect(
        processIncomingEmail(
          makeEmail({
            agentId,
            fromAddress: "member@company.com",
            headers: [
              {
                name: "Authentication-Results",
                value:
                  "spf=fail (sender IP is 192.0.2.1) smtp.mailfrom=company.com; dkim=none (message not signed) header.d=none;dmarc=fail action=none header.from=company.com;compauth=fail reason=000",
              },
            ],
          }),
          makeProvider(agentId),
        ),
      ).rejects.toThrow(
        "Unauthorized: sender member@company.com could not be authenticated",
      );
      expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
    });

    test("internal mode: rejects an allowed-domain sender without authentication headers", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const agent = await createTestInternalAgent(org.id, {
        incomingEmailEnabled: true,
        incomingEmailSecurityMode: "internal",
        incomingEmailAllowedDomain: "company.com",
      });

      await expect(
        processIncomingEmail(
          makeEmail({ agentId: agent.id, fromAddress: "anyone@company.com" }),
          makeProvider(agent.id),
        ),
      ).rejects.toThrow("could not be authenticated");
      expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
    });

    test("public mode: does not require sender authentication", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const agent = await createTestInternalAgent(org.id, {
        incomingEmailEnabled: true,
        incomingEmailSecurityMode: "public",
      });

      await processIncomingEmail(
        makeEmail({ agentId: agent.id, fromAddress: "anyone@example.com" }),
        makeProvider(agent.id),
      );

      expect(vi.mocked(executeA2AMessage)).toHaveBeenCalled();
    });
  });

  test("public mode: accepts email from any sender", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-public-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "random@anywhere.org", // Any sender
      subject: "Public Test",
      body: "Public mode test",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Public mode test",
      }),
    );
  });

  test("rejects email from a sender the identity provider deactivated, even in public mode", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser({ email: "deactivated@company.com" });
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email = (messageId: string): IncomingEmail => ({
      messageId,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "Deactivated@Company.com",
      subject: "Test",
      body: "Deactivated sender test",
      receivedAt: new Date(),
    });

    await UserModel.setSoftDeleted({
      userId: user.id,
      softDeleted: new Date(),
    });
    softDeletedUsers.invalidate(user.id);
    await expect(
      processIncomingEmail(email("test-deactivated-sender-1"), mockProvider),
    ).rejects.toThrow(
      "The sender's account was deactivated in the identity provider",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();

    await UserModel.setSoftDeleted({ userId: user.id, softDeleted: null });
    softDeletedUsers.invalidate(user.id);
    await processIncomingEmail(
      email("test-deactivated-sender-2"),
      mockProvider,
    );
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Deactivated sender test" }),
    );
  });

  test("rejects email when incoming email is disabled even with internal mode", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Agent has internal mode configured but email is disabled
    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: false,
      incomingEmailSecurityMode: "internal",
      incomingEmailAllowedDomain: "company.com",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-disabled-internal-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "user@company.com", // From allowed domain, but email disabled
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "Incoming email is not enabled for agent",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("rejects email when incoming email is disabled even with public mode", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    // Agent has public mode configured but email is disabled
    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: false,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    // Assign agent to team
    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-disabled-public-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "anyone@anywhere.com", // Public mode, but email disabled
      subject: "Test",
      body: "Test body",
      receivedAt: new Date(),
    };

    await expect(processIncomingEmail(email, mockProvider)).rejects.toThrow(
      "Incoming email is not enabled for agent",
    );
    expect(vi.mocked(executeA2AMessage)).not.toHaveBeenCalled();
  });

  test("passes image attachments to executeA2AMessage as A2AAttachments", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-attachments-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Photos",
      body: "What are these?",
      receivedAt: new Date(),
      attachments: [
        {
          id: "att-1",
          name: "cat.png",
          contentType: "image/png",
          size: 1024,
          isInline: false,
          contentBase64: "iVBORw0KGgo=",
        },
        {
          id: "att-2",
          name: "dog.jpeg",
          contentType: "image/jpeg",
          size: 2048,
          isInline: false,
          contentBase64: "/9j/4AAQ",
        },
      ],
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId,
        message: "What are these?",
        attachments: [
          {
            contentType: "image/png",
            contentBase64: "iVBORw0KGgo=",
            name: "cat.png",
          },
          {
            contentType: "image/jpeg",
            contentBase64: "/9j/4AAQ",
            name: "dog.jpeg",
          },
        ],
      }),
    );
  });

  test("excludes attachments without content from A2A params", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-no-content-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Photos",
      body: "What is this?",
      receivedAt: new Date(),
      attachments: [
        {
          id: "att-1",
          name: "cat.png",
          contentType: "image/png",
          size: 1024,
          isInline: false,
          // No contentBase64 — content fetch failed
        },
        {
          id: "att-2",
          name: "dog.jpeg",
          contentType: "image/jpeg",
          size: 2048,
          isInline: false,
          contentBase64: "/9j/4AAQ",
        },
      ],
    };

    await processIncomingEmail(email, mockProvider);

    // Only attachment with content should be passed
    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          {
            contentType: "image/jpeg",
            contentBase64: "/9j/4AAQ",
            name: "dog.jpeg",
          },
        ],
      }),
    );
  });

  test("does not pass attachments when email has none", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    const email: IncomingEmail = {
      messageId: `test-no-attachments-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Test",
      body: "No attachments here",
      receivedAt: new Date(),
    };

    await processIncomingEmail(email, mockProvider);

    const callArgs = vi.mocked(executeA2AMessage).mock.calls[0][0];
    expect(callArgs.attachments).toBeUndefined();
  });

  test("passes inline image attachments to executeA2AMessage", async ({
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const user = await makeUser();
    const org = await makeOrganization();
    const team = await makeTeam(org.id, user.id);

    const agent = await createTestInternalAgent(org.id, {
      incomingEmailEnabled: true,
      incomingEmailSecurityMode: "public",
    });
    const agentId = agent.id;

    await db
      .insert(schema.agentTeamsTable)
      .values({ agentId, teamId: team.id });

    const mockProvider = {
      providerId: "outlook",
      displayName: "Outlook",
      isConfigured: () => true,
      initialize: vi.fn(),
      generateEmailAddress: vi.fn(),
      getEmailDomain: () => "test.com",
      parseWebhookNotification: vi.fn(),
      validateWebhookRequest: vi.fn(),
      handleValidationChallenge: vi.fn(),
      cleanup: vi.fn(),
      extractPromptIdFromEmail: () => agentId,
    } as unknown as OutlookEmailProvider;

    // Inline images (isInline: true) should be included alongside regular attachments
    const email: IncomingEmail = {
      messageId: `test-inline-${Date.now()}`,
      toAddress: `agents+agent-${agentId}@test.com`,
      fromAddress: "sender@example.com",
      subject: "Inline images",
      body: "Check out this image I pasted",
      receivedAt: new Date(),
      attachments: [
        {
          id: "inline-1",
          name: "image001.png",
          contentType: "image/png",
          size: 5000,
          isInline: true,
          contentId: "image001",
          contentBase64: "aW5saW5laW1hZ2U=",
        },
      ],
    };

    await processIncomingEmail(email, mockProvider);

    expect(vi.mocked(executeA2AMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          {
            contentType: "image/png",
            contentBase64: "aW5saW5laW1hZ2U=",
            name: "image001.png",
          },
        ],
      }),
    );
  });
});

describe("buildEmailSessionId", () => {
  test("returns undefined for undefined input", () => {
    expect(buildEmailSessionId(undefined)).toBeUndefined();
  });

  test("returns undefined for empty string", () => {
    expect(buildEmailSessionId("")).toBeUndefined();
  });

  test("returns a short prefixed hash for a conversation ID", () => {
    const result = buildEmailSessionId("AAQkADJlZTk5ODQ4LThiNDEt");
    expect(result).toMatch(/^email-[0-9a-f]{16}$/);
  });

  test("is deterministic — same input produces same output", () => {
    const convId = "AAQkADJlZTk5ODQ4LThiNDEtNGE5YS05NDI3LWQzYjAwYjYyZDUyYg==";
    expect(buildEmailSessionId(convId)).toBe(buildEmailSessionId(convId));
  });

  test("produces different IDs for different conversation IDs", () => {
    const id1 = buildEmailSessionId("conversation-A");
    const id2 = buildEmailSessionId("conversation-B");
    expect(id1).not.toBe(id2);
  });

  test("stays well under 128 char label limit for long Outlook IDs", () => {
    const longOutlookId =
      "AAQkADJlZTk5ODQ4LThiNDEtNGE5YS05NDI3LWQzYjAwYjYyZDUyYgAQAMdzawBc66tMhK4pG5Cdn7w=";
    const result = buildEmailSessionId(longOutlookId);
    expect(result).toBeDefined();
    expect(result?.length).toBeLessThan(128);
    // email- (6) + 16 hex chars = 22 chars total
    expect(result?.length).toBe(22);
  });
});
