import { providerDisplayNames } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import OrganizationModel from "@/models/organization";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import SecretModel from "@/models/secret";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { ApiError } from "@/types";

// Mock the Vertex AI check
vi.mock("@/clients/gemini-vertex-ai", () => ({
  isVertexAiEnabled: vi.fn(),
}));

vi.mock("@/clients/anthropic-workload-identity", () => ({
  anthropicWorkloadIdentity: {
    isEnabled: vi.fn(() => false),
  },
}));

vi.mock("@/clients/azure-openai-credentials", () => ({
  isAnthropicAzureFoundryEntraIdEnabled: vi.fn(() => false),
  isAzureOpenAiEntraIdEnabled: vi.fn(),
  getAzureAiFoundryBearerTokenProvider: vi.fn(),
  getAzureOpenAiBearerTokenProvider: vi.fn(),
}));

// Mock auth for permission checks
vi.mock("@/auth");

// Mock testProviderApiKey to avoid external calls
vi.mock("@/routes/chat/model-fetchers/registry", () => ({
  testProviderApiKey: vi.fn(async () => undefined),
}));

// Mock secrets-manager to use real DB-backed SecretModel for FK integrity
vi.mock("@/secrets-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/secrets-manager")>();
  const { default: SecretModel } = await import("@/models/secret");
  return {
    ...actual,

    // The real getSecretValueForLlmProviderApiKey runs on top of this mocked
    // manager, so getSecret must return the (plaintext) DB row for routes that
    // inspect the stored credential (PATCH scope checks, reconnect).
    secretManager: vi.fn().mockReturnValue({
      createSecret: vi
        .fn()
        .mockImplementation(
          async (secret: Record<string, unknown>, name: string) =>
            SecretModel.create({ name, secret }),
        ),
      getSecret: vi
        .fn()
        .mockImplementation(async (id: string) => SecretModel.findById(id)),
      updateSecret: vi.fn(),
      deleteSecret: vi.fn(),
    }),
  };
});

// Mock model sync service
vi.mock("@/services/model-sync", () => ({
  modelSyncService: {
    syncModelsForApiKey: vi.fn(),
  },
}));

import { hasPermission, userHasPermission } from "@/auth";
import { anthropicWorkloadIdentity } from "@/clients/anthropic-workload-identity";
import { isAzureOpenAiEntraIdEnabled } from "@/clients/azure-openai-credentials";
import { isVertexAiEnabled } from "@/clients/gemini-vertex-ai";
import { testProviderApiKey } from "@/routes/chat/model-fetchers/registry";
import { validateProviderAllowed } from "@/services/llm-provider-api-key";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { ResourcePermissions } from "@/services/resource-permissions";
import { encodeXaiSubscriptionCredential } from "@/services/xai-subscription-credentials";

const mockAnthropicWifIsEnabled = vi.mocked(
  anthropicWorkloadIdentity.isEnabled,
);
const mockIsAzureOpenAiEntraIdEnabled = vi.mocked(isAzureOpenAiEntraIdEnabled);
const mockIsVertexAiEnabled = vi.mocked(isVertexAiEnabled);
const mockHasPermission = vi.mocked(hasPermission);
const mockUserHasPermission = vi.mocked(userHasPermission);
const mockTestProviderApiKey = vi.mocked(testProviderApiKey);

describe("validateProviderAllowed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("throws error when creating Gemini API key with Vertex AI enabled", () => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    expect(() => validateProviderAllowed("gemini", true)).toThrow(ApiError);
    expect(() => validateProviderAllowed("gemini", true)).toThrow(
      "Cannot create Gemini API key: Vertex AI is configured",
    );
  });

  test("allows a keyless Gemini connection with Vertex AI enabled", () => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    expect(() => validateProviderAllowed("gemini", false)).not.toThrow();
  });

  test("allows Gemini API key creation when Vertex AI is disabled", () => {
    mockIsVertexAiEnabled.mockReturnValue(false);

    expect(() => validateProviderAllowed("gemini", true)).not.toThrow();
  });

  test("allows OpenAI API key creation regardless of Vertex AI status", () => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    expect(() => validateProviderAllowed("openai", true)).not.toThrow();
  });

  test("allows Anthropic API key creation regardless of Vertex AI status", () => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    expect(() => validateProviderAllowed("anthropic", true)).not.toThrow();
  });
});

// === Helper to create a Fastify app with admin auth for route tests ===

function setupAdminApp() {
  mockIsVertexAiEnabled.mockReturnValue(false);
  mockUserHasPermission.mockResolvedValue(true);
  mockHasPermission.mockResolvedValue({ success: true } as never);
}

function setupMemberApp() {
  mockIsVertexAiEnabled.mockReturnValue(false);
  mockUserHasPermission.mockResolvedValue(false);
  mockHasPermission.mockResolvedValue({ success: false } as never);
}

async function createApp(orgId: string, currentUser: User) {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    (
      request as typeof request & {
        organizationId: string;
        user: User;
      }
    ).organizationId = orgId;
    (request as typeof request & { user: User }).user = currentUser;
  });

  const { default: llmProviderApiKeyRoutes } =
    await import("./llm-provider-api-keys");
  const { default: organizationRoutes } = await import("./organization");
  await app.register(llmProviderApiKeyRoutes);
  await app.register(organizationRoutes);
  return app;
}

describe("GET /api/llm-provider-api-keys/available", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "member" });
    setupAdminApp();
    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("loads best models in a single batched call", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret();
    const apiKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: user.id,
    });
    const model = await ModelModel.create({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      description: "GPT-4o",
      contextLength: 128000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      promptPricePerToken: "0.000005",
      completionPricePerToken: "0.000015",
      lastSyncedAt: new Date(),
    });

    const getBestModelsForApiKeysSpy = vi
      .spyOn(LlmProviderApiKeyModelLinkModel, "getBestModelsForApiKeys")
      .mockResolvedValue(new Map([[apiKey.id, model]]));
    const getBestModelSpy = vi.spyOn(
      LlmProviderApiKeyModelLinkModel,
      "getBestModel",
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys/available",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject([
      {
        id: apiKey.id,
        bestModelId: model.id,
      },
    ]);
    expect(getBestModelsForApiKeysSpy).toHaveBeenCalledWith([apiKey.id]);
    expect(getBestModelSpy).not.toHaveBeenCalled();
  });

  test("includeKeyId stays within the current organization", async ({
    makeOrganization,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const other = await makeOrganization();
    await makeMember(user.id, other.id);
    const secret = await makeSecret();
    const key = await makeLlmProviderApiKey(other.id, secret.id, {
      userId: user.id,
    });
    const response = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/available?includeKeyId=${key.id}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  test("only keys the caller can edit include connection settings in lists and details", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const settings = {
      baseUrl: "https://discovery.example.test",
      inferenceBaseUrl: "https://inference.example.test",
      extraHeaders: { "x-example": "sample-value" },
      azureIdentity: { tenantId: crypto.randomUUID() },
    };
    const hidden = {
      secretId: null,
      baseUrl: null,
      inferenceBaseUrl: null,
      extraHeaders: null,
      azureIdentity: null,
    };
    const expected = [];
    for (const access of ["use", "edit", "own"] as const) {
      const secret = await makeSecret();
      const key = await makeLlmProviderApiKey(organizationId, secret.id, {
        provider: "azure",
        ...(access === "own"
          ? { userId: user.id }
          : { access: { users: [user.id], preset: access } }),
      });
      await LlmProviderApiKeyModel.update(key.id, settings);
      const row = {
        id: key.id,
        ...(access === "use" ? hidden : { ...settings, secretId: secret.id }),
      };
      expected.push(expect.objectContaining(row));
      const detail = await app.inject({
        method: "GET",
        url: `/api/llm-provider-api-keys/${key.id}`,
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject(row);
    }
    for (const url of [
      "/api/llm-provider-api-keys",
      "/api/llm-provider-api-keys/available",
    ]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(expect.arrayContaining(expected));
    }
  });

  test("includeKeyId carries subscription metadata for another user's SuperGrok key", async ({
    makeSecret,
    makeUser,
    makeLlmProviderApiKey,
  }) => {
    const owner = await makeUser();
    const secret = await makeSecret({
      secret: {
        apiKey: encodeXaiSubscriptionCredential({
          refreshToken: "owner-refresh-token",
          userId: "owner-x-user-id",
        }),
      },
    });
    const ownerKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "xai",
      userId: owner.id,
      name: "SuperGrok",
    });

    await LlmProviderApiKeyModel.setRequiresReauthentication({
      id: ownerKey.id,
      requiresReauthentication: true,
    });
    const response = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/available?includeKeyId=${ownerKey.id}`,
    });

    expect(response.statusCode).toBe(200);
    const includedKey = response
      .json()
      .find((key: { id: string }) => key.id === ownerKey.id);
    // The viewer can't list the owner's personal key, but the included agent
    // key must say it is a SuperGrok credential so the chat/agent preflight
    // gates sending behind "connect your own account".
    expect(includedKey).not.toHaveProperty("requiresReauthentication");
    expect(includedKey).toMatchObject({
      isAgentKey: true,
      subscriptionKind: "x-premium",
    });
  });

  test("includeKeyId reports no subscription kind for a plain xAI key", async ({
    makeSecret,
    makeUser,
    makeLlmProviderApiKey,
  }) => {
    const owner = await makeUser();
    const secret = await makeSecret({
      secret: { apiKey: "xai-plain-console-key" },
    });
    const ownerKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "xai",
      userId: owner.id,
      name: "Owner xAI Key",
      baseUrl: "https://example.test",
    });
    await LlmProviderApiKeyModel.update(ownerKey.id, {
      extraHeaders: { "x-example": "custom-setting" },
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/available?includeKeyId=${ownerKey.id}`,
    });

    expect(response.statusCode).toBe(200);
    const includedKey = response
      .json()
      .find((key: { id: string }) => key.id === ownerKey.id);
    expect(includedKey).toMatchObject({
      name: "Owner xAI Key",
      isAgentKey: true,
      secretId: null,
      baseUrl: null,
      extraHeaders: null,
    });
    expect(response.body).not.toContain("custom-setting");
    expect(includedKey.subscriptionKind ?? null).toBeNull();
  });
});

describe("LLM Provider API Keys CRUD", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);
    mockAnthropicWifIsEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("should list LLM provider API keys (initially empty)", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys",
    });

    expect(response.statusCode).toBe(200);
    expect(Array.isArray(response.json())).toBe(true);
  });

  test("should create a personal LLM provider API key", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Test Anthropic Key",
        provider: "anthropic",
        apiKey: "sk-ant-test-key-12345",
      },
    });

    expect(response.json()).toMatchObject({ name: "Test Anthropic Key" });
    expect(response.statusCode).toBe(200);
    const apiKey = response.json();

    expect(apiKey).toHaveProperty("id");
    expect(apiKey.name).toBe("Test Anthropic Key");
    expect(apiKey.provider).toBe("anthropic");
    expect(apiKey.scope).toBe("personal");
    expect(apiKey.secretId).toBeDefined();
  });

  test("tests API key creation against inference URL when provided", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Inference URL Create Test",
        provider: "openai",
        apiKey: "sk-openai-inference-url-create-test",
        baseUrl: "https://discovery.example.com/v1",
        inferenceBaseUrl: "https://runtime.example.com/v1",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-openai-inference-url-create-test",
        baseUrl: "https://runtime.example.com/v1",
        extraHeaders: undefined,
      }),
    );
  });

  test("should create an org-wide LLM provider API key", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Org Wide Test Key",
        provider: "anthropic",
        apiKey: "sk-ant-org-wide-test-key",
        shared: true,
      },
    });

    expect(response.statusCode).toBe(200);
    const apiKey = response.json();
    // A shared key has no owner; the retired column mirrors that as "org".
    expect(apiKey.userId).toBeNull();
    expect(apiKey.scope).toBe("org");
  });

  test("rejects a shared key for per-user providers (github-copilot)", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Shared Copilot",
        provider: "github-copilot",
        apiKey: "gho_shared_token",
        shared: true,
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("per-user");
  });

  test("refuses the retired scope and teamId fields", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Legacy Key",
        provider: "anthropic",
        apiKey: "sk-ant-legacy",
        scope: "team",
        teamId: "00000000-0000-0000-0000-000000000000",
      },
    });
    expect(response.statusCode).toBe(400);
  });

  test("refuses grants on a key just for its creator", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Own Key",
        provider: "anthropic",
        apiKey: "sk-ant-own",
        initialGrants: [
          { subject: { type: "organization", id: "*" }, actions: ["use"] },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("just for you");
  });

  test("should get a specific LLM provider API key by ID", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Get By ID Test Key",
        provider: "anthropic",
        apiKey: "sk-ant-get-by-id-test",
      },
    });
    const createdKey = createResponse.json();

    const response = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
    });

    expect(response.statusCode).toBe(200);
    const apiKey = response.json();
    expect(apiKey.id).toBe(createdKey.id);
    expect(apiKey.name).toBe("Get By ID Test Key");
  });

  test("returns subscription metadata for a single key fetched by ID", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // The edit dialog's URL-param path (?edit=<id>) resolves through this
    // route; without the derived kind an F5 mid-edit would reopen an
    // SuperGrok key on the API-key tab with no connected card.
    const secret = await makeSecret({
      secret: {
        apiKey: encodeXaiSubscriptionCredential({
          refreshToken: "rt-get-by-id",
          userId: "x-user-id",
        }),
      },
    });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "xai",
      userId: user.id,
      name: "SuperGrok",
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${key.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: key.id,
      subscriptionKind: "x-premium",
    });
  });

  test("should update an LLM provider API key name", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Original Name",
        provider: "anthropic",
        apiKey: "sk-ant-update-test",
      },
    });
    const createdKey = createResponse.json();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        name: "Updated Name",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    const updatedKey = updateResponse.json();
    expect(updatedKey.name).toBe("Updated Name");
  });

  test("should delete an LLM provider API key", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Delete Test Key",
        provider: "anthropic",
        apiKey: "sk-ant-delete-test",
      },
    });
    const createdKey = createResponse.json();

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
    });

    expect(deleteResponse.statusCode).toBe(200);
    const result = deleteResponse.json();
    expect(result.success).toBe(true);

    // Verify it's deleted
    const getResponse = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
    });
    expect(getResponse.statusCode).toBe(404);
  });

  test("refuses to delete a system API key", async () => {
    const systemKey = await LlmProviderApiKeyModel.createSystemKey({
      organizationId,
      name: "System Gemini",
      provider: "gemini",
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${systemKey.id}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "System API keys cannot be deleted",
    );
    expect(await LlmProviderApiKeyModel.findById(systemKey.id)).not.toBeNull();
  });

  test.for([
    ["an API key value", { apiKey: "sk-override" }],
    ["a base URL", { baseUrl: "https://example.com/v1" }],
    ["extra headers", { extraHeaders: { "x-test": "1" } }],
  ] as const)(
    "refuses to give a system API key %s",
    async ([_label, payload]) => {
      const systemKey = await LlmProviderApiKeyModel.createSystemKey({
        organizationId,
        name: "System Gemini",
        provider: "gemini",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${systemKey.id}`,
        payload,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "System API keys are configured through environment variables; their credentials and connection settings cannot be changed",
      );
      const stored = await LlmProviderApiKeyModel.findById(systemKey.id);
      expect(stored?.secretId).toBeNull();
      expect(stored?.baseUrl).toBeNull();
      expect(stored?.extraHeaders).toBeNull();
    },
  );

  test("renames a system API key", async () => {
    const systemKey = await LlmProviderApiKeyModel.createSystemKey({
      organizationId,
      name: "System Gemini",
      provider: "gemini",
    });

    const response = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${systemKey.id}`,
      payload: { name: "Vertex AI" },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect((await LlmProviderApiKeyModel.findById(systemKey.id))?.name).toBe(
      "Vertex AI",
    );
  });

  test("deleting a key backing the organization's OCR configuration clears that setting", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "OCR Key",
        provider: "anthropic",
        apiKey: "sk-ant-ocr-test",
      },
    });
    const createdKey = createResponse.json();
    await OrganizationModel.patch(organizationId, {
      ocrChatApiKeyId: createdKey.id,
      ocrModel: "claude-sonnet-5",
    });

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
    });

    expect(deleteResponse.statusCode, deleteResponse.body).toBe(200);
    expect(
      (await OrganizationModel.getById(organizationId))?.ocrChatApiKeyId,
    ).toBeNull();
  });

  test("should return 404 for non-existent LLM provider API key", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys/00000000-0000-0000-0000-000000000000",
    });

    expect(response.statusCode).toBe(404);
  });

  test("should allow multiple personal keys per user per provider", async () => {
    const key1Response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Personal Anthropic Key 1",
        provider: "anthropic",
        apiKey: "sk-ant-personal-test-1",
      },
    });
    expect(key1Response.statusCode).toBe(200);

    const key2Response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Personal Anthropic Key 2",
        provider: "anthropic",
        apiKey: "sk-ant-personal-test-2",
      },
    });
    expect(key2Response.statusCode).toBe(200);
  });

  test("should allow personal keys for different providers", async () => {
    const anthropicResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Personal Anthropic Key",
        provider: "anthropic",
        apiKey: "sk-ant-multi-provider-test",
      },
    });
    expect(anthropicResponse.statusCode).toBe(200);

    const openaiResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Personal OpenAI Key",
        provider: "openai",
        apiKey: "sk-openai-multi-provider-test",
      },
    });
    expect(openaiResponse.statusCode).toBe(200);
  });

  test("creates a Bedrock key without a custom endpoint", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Original Name",
        provider: "bedrock",
        apiKey: "sk-bedrock-create-empty-base-url-test",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "bedrock",
        baseUrl: undefined,
      }),
    );
  });

  test("clears a Bedrock custom endpoint to restore the regional default", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Original Name",
        provider: "bedrock",
        apiKey: "sk-bedrock-update-empty-base-url-test",
        baseUrl: "https://bedrock.us-east-1.amazonaws.com",
      },
    });
    const createdKey = createResponse.json();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: null,
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "bedrock",
        baseUrl: null,
      }),
    );
  });

  test("re-tests existing API key when inference URL changes", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Inference URL Update Test",
        provider: "openai",
        apiKey: "sk-openai-inference-url-update-test",
        baseUrl: "https://discovery.example.com/v1",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        inferenceBaseUrl: "https://runtime.example.com/v1",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-openai-inference-url-update-test",
        baseUrl: "https://runtime.example.com/v1",
        extraHeaders: null,
      }),
    );
  });

  test("re-tests existing API key against stored inference URL when only base URL changes", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Base URL Update With Stored Inference URL Test",
        provider: "openai",
        apiKey: "sk-openai-base-url-update-test",
        baseUrl: "https://discovery.example.com/v1",
        inferenceBaseUrl: "https://runtime.example.com/v1",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: "https://new-discovery.example.com/v1",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-openai-base-url-update-test",
        baseUrl: "https://runtime.example.com/v1",
        extraHeaders: null,
      }),
    );
  });

  test("re-tests existing API key against updated base URL when inference URL is cleared", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Inference URL Clear Test",
        provider: "openai",
        apiKey: "sk-openai-inference-url-clear-test",
        baseUrl: "https://discovery.example.com/v1",
        inferenceBaseUrl: "https://runtime.example.com/v1",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: "https://new-runtime.example.com/v1",
        inferenceBaseUrl: null,
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-openai-inference-url-clear-test",
        baseUrl: "https://new-runtime.example.com/v1",
        extraHeaders: null,
      }),
    );
  });

  test("tests new API key value against inference URL when both change", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Inference URL Update With Key Test",
        provider: "openai",
        apiKey: "sk-openai-original-key",
        baseUrl: "https://discovery.example.com/v1",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        apiKey: "sk-openai-updated-key",
        inferenceBaseUrl: "https://runtime.example.com/v1",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-openai-updated-key",
        baseUrl: "https://runtime.example.com/v1",
        extraHeaders: null,
      }),
    );
  });

  test("should allow to set base URL for providers with optional API key", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Original Name",
        provider: "ollama",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: null,
      },
    });
    expect(updateResponse.statusCode).toBe(200);

    const updateResponse2 = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: "http://localhost:11434/v1",
      },
    });
    expect(updateResponse2.statusCode).toBe(200);
  });

  test("surfaces a Docker localhost hint when keyless Ollama creation can't connect", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(new Error("fetch failed"));

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Ollama Local",
        provider: "ollama",
        baseUrl: "http://localhost:11434/v1",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "http://host.docker.internal:11434/v1",
    );
    // Connectivity was tested without an API key.
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "ollama",
        apiKey: "",
        baseUrl: "http://localhost:11434/v1",
        extraHeaders: undefined,
      }),
    );
  });

  test("uses the provider display name in keyless connection errors", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(new Error("fetch failed"));

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "vLLM Local",
        provider: "vllm",
        baseUrl: "http://192.168.1.50:8000/v1",
      },
    });

    expect(response.statusCode).toBe(400);
    // Derived, not hardcoded: the label is the entry's display name, which
    // names the OpenAI-compatible path rather than any one engine.
    expect(response.json().error.message).toContain(
      `Failed to connect to ${providerDisplayNames.vllm}: fetch failed`,
    );
  });

  test("reports a network problem (not an invalid key) when the provider is unreachable", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(new Error("fetch failed"));

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Unreachable Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-unreachable-test",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    // The configured default URL is env-dependent, so assert its presence in
    // the label without pinning the value.
    expect(message).toMatch(
      /^Could not reach Anthropic \(\S+\) to validate the API key: fetch failed/,
    );
    expect(message).not.toContain("Invalid API key");
  });

  test("reports an invalid key (not a connection failure) when the provider rejects it", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Failed to fetch Anthropic models: 401"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Rejected Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-rejected-test",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    expect(message).toBe("Invalid API key: HTTP 401");
    expect(message).not.toContain("Could not reach");
  });

  test("keeps the Docker localhost hint on keyed-provider connection failures", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(new Error("fetch failed"));

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Local OpenAI-compatible",
        provider: "openai",
        apiKey: "sk-local-test",
        baseUrl: "http://localhost:8080/v1",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    expect(message).toContain(
      "Could not reach OpenAI (http://localhost:8080/v1)",
    );
    expect(message).toContain("http://host.docker.internal:8080/v1");
  });

  test("falls back to the invalid-key error when the validation message has no HTTP status", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Models list is empty"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Empty Models Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-empty-models-test",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "Invalid API key: Models list is empty",
    );
  });

  test("points at the base URL (not the key or a temporary issue) on a 404 validation response", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Failed to fetch Anthropic models: 404"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Wrong Path Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-wrong-path-test",
        baseUrl: "https://anthropic.example.com/extra",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    expect(message).toContain(
      "Anthropic (https://anthropic.example.com/extra) returned an error while validating the API key: HTTP 404",
    );
    expect(message).toContain("verify it");
    expect(message).not.toContain("temporary provider issue");
    expect(message).not.toContain("Invalid API key");
  });

  test("treats a non-JSON response body as a wrong endpoint, not an invalid key", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Unexpected token '<', \"<html>\" is not valid JSON"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "HTML Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-html-test",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    expect(message).toContain("returned an error while validating the API key");
    expect(message).toContain("does not look like the provider's API");
    expect(message).not.toContain("Invalid API key");
  });

  test("reports a provider-side error (not an invalid key) on a 429/5xx validation response", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Failed to fetch Anthropic models: 429"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Throttled Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-throttled-test",
        baseUrl: "https://anthropic.example.com",
      },
    });

    expect(response.statusCode).toBe(400);
    const message = response.json().error.message;
    expect(message).toContain(
      "Anthropic (https://anthropic.example.com) returned an error while validating the API key: HTTP 429",
    );
    expect(message).toContain("temporary provider issue");
    expect(message).not.toContain("Invalid API key");
    expect(message).not.toContain("Could not reach");
  });

  test("treats an empty Ollama model list as a reachable server (keyless create succeeds)", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Models list is empty"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Ollama No Models",
        provider: "ollama",
        baseUrl: "http://localhost:11434/v1",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ name: "Ollama No Models" });
  });

  test("allows Azure provider keys without API key when Entra ID is enabled", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Resource",
        provider: "azure",
        baseUrl: "https://my-resource.openai.azure.com/openai",
      },
    });

    expect(createResponse.statusCode).toBe(200);
    expect(createResponse.json()).toMatchObject({
      name: "Azure Resource",
      provider: "azure",
      secretId: null,
      baseUrl: "https://my-resource.openai.azure.com/openai",
    });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        apiKey: "",
        baseUrl: "https://my-resource.openai.azure.com/openai",
        extraHeaders: undefined,
      }),
    );
  });

  test("re-tests keyless Azure Entra provider key when inference URL changes", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Split Endpoint",
        provider: "azure",
        baseUrl: "https://discovery.example.com/openai",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        inferenceBaseUrl: "https://runtime.example.com/openai/v1",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        apiKey: "",
        baseUrl: "https://runtime.example.com/openai/v1",
        extraHeaders: null,
      }),
    );
  });

  test("stores a keyless Azure connection's identity and validates with it", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);
    const azureIdentity = {
      tenantId: "11111111-1111-1111-1111-111111111111",
      clientId: "22222222-2222-2222-2222-222222222222",
      subscriptionId: "33333333-3333-3333-3333-333333333333",
    };

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Third Party Tenant",
        provider: "azure",
        baseUrl: "https://third-party.openai.azure.com/openai",
        azureIdentity,
      },
    });

    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    expect(createdKey).toMatchObject({ secretId: null, azureIdentity });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "azure", apiKey: "", azureIdentity }),
    );
    mockTestProviderApiKey.mockClear();

    // Changing the identity alone validates the connection again, with it.
    const nextIdentity = {
      clientId: "44444444-4444-4444-4444-444444444444",
    };
    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: { azureIdentity: nextIdentity },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({
      azureIdentity: nextIdentity,
    });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        apiKey: "",
        baseUrl: "https://third-party.openai.azure.com/openai",
        azureIdentity: nextIdentity,
      }),
    );

    const clearResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: { azureIdentity: null },
    });
    expect(clearResponse.statusCode).toBe(200);
    expect(clearResponse.json()).toMatchObject({ azureIdentity: null });
  });

  test.each([
    {
      name: "a connection with an API key",
      payload: { provider: "azure", apiKey: "azure-api-key" },
      message: "cannot be combined with an API key",
    },
    {
      name: "another provider",
      payload: { provider: "openai", apiKey: "sk-test" },
      message: "only be set on an Azure AI Foundry connection",
    },
  ])("refuses an Azure identity on $name", async ({ payload, message }) => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Identity Refused",
        baseUrl: "https://my-resource.openai.azure.com/openai",
        azureIdentity: { clientId: "22222222-2222-2222-2222-222222222222" },
        ...payload,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(message);
    expect(mockTestProviderApiKey).not.toHaveBeenCalled();
  });

  test("stores a keyless Gemini connection's Vertex AI settings and validates with them", async () => {
    mockIsVertexAiEnabled.mockReturnValue(true);
    const vertexAiSettings = {
      project: "second-project-123",
      location: "europe-west4",
      workloadIdentityProvider:
        "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/aks-pool/providers/aks-provider",
      serviceAccount: "vertex@second-project-123.iam.gserviceaccount.com",
    };

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Vertex AI Second Project",
        provider: "gemini",
        vertexAiSettings,
      },
    });

    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    expect(createdKey).toMatchObject({ secretId: null, vertexAiSettings });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "gemini",
        apiKey: "",
        vertexAiSettings,
      }),
    );
    mockTestProviderApiKey.mockClear();

    // Changing the settings alone validates the connection again, with them.
    const nextSettings = { project: "third-project-456" };
    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: { vertexAiSettings: nextSettings },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({
      vertexAiSettings: nextSettings,
    });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "gemini",
        apiKey: "",
        vertexAiSettings: nextSettings,
      }),
    );

    // Emptied settings clear the column: the connection uses the deployment's.
    const clearResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: { vertexAiSettings: {} },
    });
    expect(clearResponse.statusCode).toBe(200);
    expect(clearResponse.json()).toMatchObject({ vertexAiSettings: null });
  });

  test("creates a keyless Gemini connection on the deployment's own Vertex AI settings", async () => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: { name: "Vertex AI Default", provider: "gemini" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      secretId: null,
      vertexAiSettings: null,
    });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "gemini", apiKey: "" }),
    );
  });

  test("refuses a Gemini connection that fails Vertex AI validation", async () => {
    mockIsVertexAiEnabled.mockReturnValue(true);
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Permission 'aiplatform.endpoints.predict' denied"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Vertex AI Wrong Project",
        provider: "gemini",
        vertexAiSettings: { project: "no-access-project" },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "Vertex AI validation failed",
    );
    expect(response.json().error.message).toContain(
      "aiplatform.endpoints.predict",
    );
  });

  test.each([
    {
      name: "a Gemini API key",
      vertexEnabled: true,
      payload: { provider: "gemini", apiKey: "AIza-test" },
      message: "Cannot create Gemini API key",
    },
    {
      name: "another provider",
      vertexEnabled: true,
      payload: { provider: "openai", apiKey: "sk-test" },
      message: "can only be set on a Gemini connection",
    },
    {
      name: "a deployment without Vertex AI",
      vertexEnabled: false,
      payload: { provider: "gemini", apiKey: "AIza-test" },
      message: "does not run on Vertex AI",
    },
  ])(
    "refuses Vertex AI settings on $name",
    async ({ vertexEnabled, payload, message }) => {
      mockIsVertexAiEnabled.mockReturnValue(vertexEnabled);

      const response = await app.inject({
        method: "POST",
        url: "/api/llm-provider-api-keys",
        payload: {
          name: "Vertex Settings Refused",
          vertexAiSettings: { project: "second-project-123" },
          ...payload,
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(message);
      expect(mockTestProviderApiKey).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      name: "a malformed project",
      vertexAiSettings: { project: "Not A Project" },
    },
    {
      name: "a provider that is not a workload identity pool provider",
      vertexAiSettings: {
        workloadIdentityProvider: "https://attacker.example.com/token",
      },
    },
    {
      name: "a service account outside Google Cloud",
      vertexAiSettings: {
        workloadIdentityProvider:
          "projects/123456789/locations/global/workloadIdentityPools/aks-pool/providers/aks-provider",
        serviceAccount: "someone@example.com",
      },
    },
    {
      name: "a service account without a workload identity provider",
      vertexAiSettings: {
        serviceAccount: "vertex@second-project-123.iam.gserviceaccount.com",
      },
    },
  ])("rejects $name", async ({ vertexAiSettings }) => {
    mockIsVertexAiEnabled.mockReturnValue(true);

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Vertex Settings Invalid",
        provider: "gemini",
        vertexAiSettings,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(mockTestProviderApiKey).not.toHaveBeenCalled();
  });

  test("creates a keyless Anthropic key when Workload Identity Federation is configured", async () => {
    mockAnthropicWifIsEnabled.mockReturnValue(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Anthropic WIF",
        provider: "anthropic",
      },
    });

    expect(createResponse.statusCode).toBe(200);
    expect(createResponse.json()).toMatchObject({
      name: "Anthropic WIF",
      provider: "anthropic",
      secretId: null,
    });
    // Keyless create must still exercise the WIF token exchange + model listing.
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "anthropic",
        apiKey: "",
        baseUrl: undefined,
        extraHeaders: undefined,
      }),
    );
  });

  test("rejects keyless Anthropic keys when Workload Identity Federation is not configured", async () => {
    config.llm.anthropic.vertexAi.enabled = false;
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Anthropic Keyless",
        provider: "anthropic",
      },
    });

    expect(createResponse.statusCode).toBe(400);
  });

  test("re-tests keyless Anthropic WIF key when runtime settings change", async () => {
    mockAnthropicWifIsEnabled.mockReturnValue(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Anthropic WIF",
        provider: "anthropic",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    mockTestProviderApiKey.mockClear();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        baseUrl: "https://api.anthropic.com",
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "anthropic",
        apiKey: "",
        baseUrl: "https://api.anthropic.com",
        extraHeaders: null,
      }),
    );
  });

  test("tests keyless Azure Entra creation against discovery and inference URLs", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Split Endpoint Create",
        provider: "azure",
        baseUrl: "https://discovery.example.com/openai",
        inferenceBaseUrl: "https://runtime.example.com/openai/v1",
      },
    });

    expect(createResponse.statusCode).toBe(200);
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        apiKey: "",
        baseUrl: "https://discovery.example.com/openai",
        extraHeaders: undefined,
      }),
    );
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        apiKey: "",
        baseUrl: "https://runtime.example.com/openai/v1",
        extraHeaders: undefined,
      }),
    );
  });

  test("rejects keyless Azure provider keys when Entra ID validation cannot discover models", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(true);
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Models list is empty"),
    );

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Resource",
        provider: "azure",
        baseUrl: "https://my-resource.openai.azure.com/openai",
      },
    });

    expect(createResponse.statusCode).toBe(400);
    expect(createResponse.json().error.message).toContain(
      "Azure Entra ID validation failed: Archestra could not discover any Azure model deployments.",
    );
    expect(createResponse.json().error.message).toContain(
      "Provider error: Models list is empty",
    );

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys",
    });
    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toEqual([]);
  });

  test("rejects Azure provider keys without API key when Entra ID is disabled", async () => {
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Azure Resource",
        provider: "azure",
        baseUrl: "https://my-resource.openai.azure.com/openai",
      },
    });

    expect(createResponse.statusCode).toBe(400);
    expect(createResponse.json().error.message).toContain(
      "Either apiKey or AWS SigV4 credentials (Bedrock only) must be provided",
    );
  });
});

describe("LLM Provider API Keys — personal scope is self-service", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  // A "basic user": no llmProviderApiKey:create / :admin, no team:create.
  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupMemberApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "member" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("a basic user can create a personal key (e.g. connect GitHub Copilot)", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "GitHub Copilot",
        provider: "github-copilot",
        apiKey: "gho_my_token",
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().scope).toBe("personal");
  });

  test("a basic user can create a personal key for any provider", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "My OpenAI",
        provider: "openai",
        apiKey: "sk-my-openai-key",
      },
    });

    expect(response.statusCode, response.body).toBe(200);
  });

  test("a basic user cannot create a shared key", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Org Key",
        provider: "anthropic",
        apiKey: "sk-ant-org-key",
        shared: true,
      },
    });

    expect(response.statusCode).toBe(403);
  });

  // A shared key has no owner, but its creator gets full access, like the
  // author of every other resource. Before, a non-admin creator had to add
  // themselves to reach the key they had just made.
  test("a non-admin creator of a shared key gets full access to it", async ({
    makeUser,
    makeMember,
  }) => {
    const creator = await makeUser();
    await makeMember(creator.id, organizationId, { role: "editor" });
    // An editor holds llmProviderApiKey:create.
    mockUserHasPermission.mockResolvedValue(true);
    mockHasPermission.mockResolvedValue({ success: true } as never);
    const creatorApp = await createApp(organizationId, creator);
    try {
      const created = await creatorApp.inject({
        method: "POST",
        url: "/api/llm-provider-api-keys",
        payload: {
          name: "Shared by editor",
          provider: "anthropic",
          apiKey: "sk-ant-editor-shared",
          shared: true,
        },
      });
      expect(created.statusCode, created.body).toBe(200);
      const key = created.json();
      expect(key.userId).toBeNull();

      const policy = await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "llmProviderApiKey",
        scope: key.id,
      });
      expect(policy?.grants).toEqual([
        expect.objectContaining({
          subject: { type: "user", id: creator.id },
          actions: expect.arrayContaining(["manage-permissions", "delete"]),
        }),
      ]);
      const read = await creatorApp.inject({
        method: "GET",
        url: `/api/llm-provider-api-keys/${key.id}`,
      });
      expect(read.statusCode, read.body).toBe(200);
      // Someone else the grants do not name still cannot reach it.
      const other = await app.inject({
        method: "GET",
        url: `/api/llm-provider-api-keys/${key.id}`,
      });
      expect(other.statusCode).toBe(404);
    } finally {
      await creatorApp.close();
    }
  });

  test("a basic team member cannot share a key with their team without create permission", async ({
    makeTeam,
    makeTeamMember,
  }) => {
    const team = await makeTeam(organizationId, user.id);
    await makeTeamMember(team.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Team Key",
        provider: "anthropic",
        apiKey: "sk-ant-team-key",
        shared: true,
        initialGrants: [
          { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.message).toContain("create");
  });
});

describe("LLM Provider API Keys Available Endpoint", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("should get available API keys for current user", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret();
    const createdKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: user.id,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys/available",
    });

    expect(response.statusCode).toBe(200);
    const availableKeys = response.json();
    expect(Array.isArray(availableKeys)).toBe(true);
    expect(
      availableKeys.some((k: { id: string }) => k.id === createdKey.id),
    ).toBe(true);
  });

  test("should filter available API keys by provider", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret();
    await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: user.id,
    });

    // Filter by anthropic - should not include the openai key
    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys/available?provider=anthropic",
    });

    expect(response.statusCode).toBe(200);
    const availableKeys = response.json();
    expect(
      availableKeys.every(
        (k: { provider: string }) => k.provider === "anthropic",
      ),
    ).toBe(true);
  });
});

describe("LLM Provider API Keys Team Scope", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("should create a shared key granted to a team", async ({
    makeTeam,
    makeTeamMember,
  }) => {
    const team = await makeTeam(organizationId, user.id);
    await makeTeamMember(team.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Team Test Key",
        provider: "openai",
        apiKey: "sk-openai-team-test-key",
        shared: true,
        initialGrants: [
          { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    const apiKey = response.json();
    expect(apiKey.userId).toBeNull();
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "llmProviderApiKey",
      scope: apiKey.id,
    });
    expect(policy?.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: { type: "team", id: team.id } }),
      ]),
    );
  });
});

describe("LLM Provider API Keys Scope Update", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("ignores legacy scope updates after permissions become authoritative", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Scope Update Test Key",
        provider: "anthropic",
        apiKey: "sk-ant-scope-update-test",
      },
    });
    const createdKey = createResponse.json();

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        scope: "org",
      },
    });

    // `scope` left the update body, so a caller still sending it neither
    // rescopes the key nor fails: the stored visibility stands.
    expect(updateResponse.statusCode).toBe(200);
    const stored = await LlmProviderApiKeyModel.findById(createdKey.id);
    expect(stored?.scope).toBe("personal");
    expect(stored?.userId).toBe(user.id);
  });

  test("trims key names and rejects a blank rename", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "  Padded Key  ",
        provider: "anthropic",
        apiKey: "sk-ant-padded-name-test",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();
    expect(createdKey.name).toBe("Padded Key");

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: { name: "   " },
    });

    expect(updateResponse.statusCode).toBe(400);
    const stored = await LlmProviderApiKeyModel.findById(createdKey.id);
    expect(stored?.name).toBe("Padded Key");
  });

  test("rejects a ChatGPT-subscription credential pasted into a shared key", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Org OpenAI Key",
        provider: "openai",
        apiKey: "sk-openai-org-key",
        shared: true,
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const createdKey = createResponse.json();

    // Only the secret value changes — the key stays shared — so this must be
    // classified by the new value, or one person's subscription becomes the
    // shared credential.
    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${createdKey.id}`,
      payload: {
        apiKey: encodeOpenAiCodexCredential({
          refreshToken: "refresh-token",
          accountId: "account-id",
        }),
      },
    });

    expect(updateResponse.statusCode).toBe(400);
    expect(updateResponse.json().error.message).toContain("per-user");
  });

  test("records the credential kind on create and keeps it current when the value is replaced", async () => {
    const storedKind = async (id: string) =>
      (
        await db
          .select({ kind: schema.llmProviderApiKeysTable.credentialKind })
          .from(schema.llmProviderApiKeysTable)
          .where(eq(schema.llmProviderApiKeysTable.id, id))
      )[0]?.kind;
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "My OpenAI",
        provider: "openai",
        apiKey: "sk-openai-personal-key",
      },
    });
    expect(createResponse.statusCode).toBe(200);
    const { id } = createResponse.json();
    expect(await storedKind(id)).toBe("api_key");

    const toSubscription = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${id}`,
      payload: {
        apiKey: encodeOpenAiCodexCredential({
          refreshToken: "refresh-token",
          accountId: "account-id",
        }),
      },
    });
    expect(toSubscription.statusCode).toBe(200);
    expect(await storedKind(id)).toBe("chatgpt");

    const backToKey = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${id}`,
      payload: { apiKey: "sk-openai-personal-key-2" },
    });
    expect(backToKey.statusCode).toBe(200);
    expect(await storedKind(id)).toBe("api_key");
  });
});

describe("LLM Provider API Keys Access Control", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let memberUser: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupMemberApp();

    const organization = await makeOrganization();
    organizationId = organization.id;
    memberUser = await makeUser();
    await makeMember(memberUser.id, organizationId, { role: "member" });

    app = await createApp(organizationId, memberUser);
  });

  afterEach(async () => {
    await app.close();
  });

  test("member should be able to read LLM provider API keys", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys",
    });

    expect(response.statusCode).toBe(200);
  });

  test("member should not be able to create shared LLM provider API keys", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Unauthorized Key",
        provider: "anthropic",
        apiKey: "sk-ant-unauthorized",
        shared: true,
      },
    });

    expect(response.statusCode).toBe(403);
  });
});

describe("POST /api/llm-provider-api-keys/:id/reconnect", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let memberUser: User;

  const storedCredential = encodeOpenAiCodexCredential({
    refreshToken: "rt-stored-dead",
    accountId: "acc-1",
  });
  const freshCredential = encodeOpenAiCodexCredential({
    refreshToken: "rt-fresh",
    accountId: "acc-1",
  });

  // Deliberately a plain member with NO llmProviderApiKey permissions: the
  // whole point of the route is that reconnecting your own personal
  // subscription key is self-service, like connecting it was.
  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupMemberApp();

    const organization = await makeOrganization();
    organizationId = organization.id;
    memberUser = await makeUser();
    await makeMember(memberUser.id, organizationId, { role: "member" });

    app = await createApp(organizationId, memberUser);
    registerAuditLogHook(app);
  });

  afterEach(async () => {
    await app.close();
  });

  test("disconnects an expired personal subscription without delete permission and audits it", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: memberUser.id,
    });
    await LlmProviderApiKeyModel.setRequiresReauthentication({
      id: key.id,
      requiresReauthentication: true,
    });
    const response = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${key.id}`,
    });
    expect(response.statusCode).toBe(200);
    expect(await LlmProviderApiKeyModel.findById(key.id)).toBeNull();
    await vi.waitFor(async () => {
      const { data: rows } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "llmProviderApiKey",
        limit: 50,
        offset: 0,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].action).toBe("llmProviderApiKey.deleted");
      expect(rows[0].before).toMatchObject({ id: key.id });
      expect(JSON.stringify(rows[0])).not.toContain(storedCredential);
    });
  });

  test("refuses disconnecting another user's personal subscription even with admin permissions", async ({
    makeSecret,
    makeLlmProviderApiKey,
    makeUser,
  }) => {
    setupAdminApp();
    const owner = await makeUser();
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: owner.id,
    });
    const response = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${key.id}`,
    });
    expect(response.statusCode).toBe(403);
    expect(await LlmProviderApiKeyModel.findById(key.id)).not.toBeNull();
  });

  // An upgraded role's old `llmProviderApiKey:admin` became Full access at
  // `*`. That grant must not reach another person's own key.
  test("a full organization-wide grant does not reach another user's own key", async ({
    makeSecret,
    makeLlmProviderApiKey,
    makeUser,
  }) => {
    const owner = await makeUser();
    const secret = await makeSecret({ secret: { apiKey: "sk-owner-only" } });
    const ownKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: owner.id,
    });
    const wildcard = {
      organizationId,
      resource: "llmProviderApiKey" as const,
      scope: "*",
    };
    const initial = await ResourcePermissionPolicyModel.find(wildcard);
    await ResourcePermissionPolicyModel.replace({
      ...wildcard,
      revision: initial?.revision ?? 0,
      grants: [
        ...(initial?.grants ?? []),
        {
          subject: { type: "user", id: memberUser.id },
          actions: ["read", "use", "update", "delete", "manage-permissions"],
        },
      ],
    });

    const available = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/available?includeKeyId=${ownKey.id}`,
    });
    expect(available.json()).toContainEqual(
      expect.objectContaining({ id: ownKey.id, secretId: null }),
    );
    const read = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${ownKey.id}`,
    });
    expect(read.statusCode, read.body).toBe(404);
    const list = await app.inject({
      method: "GET",
      url: "/api/llm-provider-api-keys",
    });
    expect(list.json().map((key: { id: string }) => key.id)).not.toContain(
      ownKey.id,
    );
    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${ownKey.id}`,
      payload: { name: "Taken over" },
    });
    expect(update.statusCode, update.body).toBe(403);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${ownKey.id}`,
    });
    expect(removed.statusCode, removed.body).toBe(403);
    expect((await LlmProviderApiKeyModel.findById(ownKey.id))?.name).toBe(
      ownKey.name,
    );
  });

  test("rotates the caller's own personal subscription key in place", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: memberUser.id,
    });

    await LlmProviderApiKeyModel.setRequiresReauthentication({
      id: key.id,
      requiresReauthentication: true,
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: freshCredential },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().requiresReauthentication).toBe(false);
    expect(
      (await LlmProviderApiKeyModel.findById(key.id))?.requiresReauthentication,
    ).toBe(false);
    await vi.waitFor(async () => {
      const { data: rows } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "llmProviderApiKey",
        limit: 50,
        offset: 0,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].action).toBe("llmProviderApiKey.updated");
      expect(rows[0].before).toMatchObject({ requiresReauthentication: true });
      expect(rows[0].after).toMatchObject({ requiresReauthentication: false });
      expect(JSON.stringify(rows[0])).not.toContain(freshCredential);
    });
    expect(mockTestProviderApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", apiKey: freshCredential }),
    );
    const { secretManager } = await import("@/secrets-manager");
    expect(secretManager().updateSecret).toHaveBeenCalledWith(secret.id, {
      apiKey: freshCredential,
    });
  });

  test("also reconnects provider-level subscription keys (GitHub Copilot)", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: "gho_old" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "github-copilot",
      userId: memberUser.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: "gho_fresh" },
    });

    expect(response.statusCode).toBe(200);
    const { secretManager } = await import("@/secrets-manager");
    expect(secretManager().updateSecret).toHaveBeenCalledWith(secret.id, {
      apiKey: "gho_fresh",
    });
  });

  test("refuses to reconnect a GitHub Copilot sign-in once personal subscriptions are off", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: "gho_old" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "github-copilot",
      userId: memberUser.id,
    });
    await OrganizationModel.patch(organizationId, {
      modelProviderOverrides: {
        "github-copilot": { plans: { personal: { hidden: true } } },
      },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: "gho_fresh" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("turned off");
    const { secretManager } = await import("@/secrets-manager");
    expect(secretManager().updateSecret).not.toHaveBeenCalled();
  });

  test("refuses to reconnect a ChatGPT sign-in once ChatGPT is off", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: memberUser.id,
    });
    await OrganizationModel.patch(organizationId, {
      modelProviderOverrides: {
        openai: { plans: { personal: { hidden: true } } },
      },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: freshCredential },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "ChatGPT is turned off for this organization",
    );
    const { secretManager } = await import("@/secrets-manager");
    expect(secretManager().updateSecret).not.toHaveBeenCalled();
  });

  test("404s for another user's personal key", async ({
    makeSecret,
    makeLlmProviderApiKey,
    makeUser,
  }) => {
    const otherUser = await makeUser();
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: otherUser.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: freshCredential },
    });

    expect(response.statusCode).toBe(404);
  });

  test("rejects shared keys", async ({ makeSecret, makeLlmProviderApiKey }) => {
    const secret = await makeSecret({ secret: { apiKey: "sk-org" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: freshCredential },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("personal");
  });

  test("rejects a plain API key value — reconnect is not an edit bypass", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: storedCredential } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: memberUser.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: "sk-plain-api-key" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("subscription sign-in");
  });

  test("rejects when the stored secret is a plain API key", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: "sk-plain-stored" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: memberUser.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${key.id}/reconnect`,
      payload: { apiKey: freshCredential },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("plain API key");
  });
});

describe("LLM Provider API Keys — providers the organization turned off", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);
    mockAnthropicWifIsEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  const turnOffAnthropic = async (displayName?: string) => {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/integration-settings",
      payload: {
        modelProviderOverrides: {
          anthropic: { hidden: true, ...(displayName ? { displayName } : {}) },
        },
      },
    });
    expect(response.statusCode).toBe(200);
  };

  test("refuses to create a key for a turned-off provider", async () => {
    await turnOffAnthropic();

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Blocked Key",
        provider: "anthropic",
        apiKey: "sk-ant-blocked",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("turned off");
  });

  test("names the turned-off provider the way the admin renamed it", async () => {
    await turnOffAnthropic("Anthropic (retired)");

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Blocked Key",
        provider: "anthropic",
        apiKey: "sk-ant-blocked",
      },
    });

    expect(response.json().error.message).toContain("Anthropic (retired)");
  });

  test("still allows providers left switched on", async () => {
    await turnOffAnthropic();

    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Allowed Key",
        provider: "openai",
        apiKey: "sk-openai-allowed",
      },
    });

    expect(response.statusCode).toBe(200);
  });

  test("freezes an existing key once its provider is turned off, but keeps it deletable", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Existing Key",
        provider: "anthropic",
        apiKey: "sk-ant-existing",
      },
    });
    expect(created.statusCode).toBe(200);
    const keyId = created.json().id;

    await turnOffAnthropic();

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode).toBe(400);

    const removal = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${keyId}`,
    });
    expect(removal.statusCode).toBe(200);
  });
});

describe("LLM Provider API Keys — GitHub Copilot plans the organization turned off", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);
    mockAnthropicWifIsEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  const turnOffPlan = async (plan: "personal" | "enterprise") => {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/integration-settings",
      payload: {
        modelProviderOverrides: {
          "github-copilot": { plans: { [plan]: { hidden: true } } },
        },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
  };

  const createCopilotKey = () =>
    app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "My Copilot",
        provider: "github-copilot",
        apiKey: "gho_personal_token",
      },
    });

  test("refuses a personal Copilot sign-in once personal subscriptions are off", async () => {
    await turnOffPlan("personal");

    const response = await createCopilotKey();

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "GitHub Copilot personal subscriptions are turned off",
    );
  });

  test("still takes a personal Copilot sign-in when only enterprise plans are off", async () => {
    await turnOffPlan("enterprise");

    const response = await createCopilotKey();

    expect(response.statusCode, response.body).toBe(200);
  });

  test("freezes an existing personal Copilot key once personal subscriptions are off, but keeps it deletable", async () => {
    const created = await createCopilotKey();
    expect(created.statusCode, created.body).toBe(200);
    const keyId = created.json().id;

    await turnOffPlan("personal");

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode).toBe(400);

    const removal = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${keyId}`,
    });
    expect(removal.statusCode).toBe(200);
  });

  test("leaves a personal Copilot key editable when only enterprise plans are off", async () => {
    const created = await createCopilotKey();
    const keyId = created.json().id;

    await turnOffPlan("enterprise");

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode, update.body).toBe(200);
  });
});

describe("LLM Provider API Keys — API keys and personal subscriptions the organization turned off", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  const chatgptCredential = encodeOpenAiCodexCredential({
    refreshToken: "rt-chatgpt",
    accountId: "acc-chatgpt",
  });
  const superGrokCredential = encodeXaiSubscriptionCredential({
    refreshToken: "rt-supergrok",
    userId: "x-user-id",
  });

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);
    mockAnthropicWifIsEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  const turnOff = async (
    provider: "openai" | "xai" | "anthropic",
    plan: "apiKey" | "personal",
  ) => {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/integration-settings",
      payload: {
        modelProviderOverrides: {
          [provider]: { plans: { [plan]: { hidden: true } } },
        },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
  };

  const createKey = (
    provider: "openai" | "xai" | "anthropic",
    apiKey: string,
  ) =>
    app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: { name: `${provider} key`, provider, apiKey },
    });

  test("refuses a ChatGPT sign-in once ChatGPT is off, and still takes OpenAI API keys", async () => {
    await turnOff("openai", "personal");

    const signIn = await createKey("openai", chatgptCredential);
    expect(signIn.statusCode).toBe(400);
    expect(signIn.json().error.message).toBe(
      "ChatGPT is turned off for this organization. Ask an administrator to turn it on under Settings → LLM → Model providers.",
    );

    const apiKey = await createKey("openai", "sk-openai-allowed");
    expect(apiKey.statusCode, apiKey.body).toBe(200);
  });

  test("refuses new OpenAI API keys once API keys are off, and still takes a ChatGPT sign-in", async () => {
    await turnOff("openai", "apiKey");

    const apiKey = await createKey("openai", "sk-openai-blocked");
    expect(apiKey.statusCode).toBe(400);
    expect(apiKey.json().error.message).toContain(
      "OpenAI API keys are turned off for this organization",
    );

    const signIn = await createKey("openai", chatgptCredential);
    expect(signIn.statusCode, signIn.body).toBe(200);
  });

  test("refuses a SuperGrok sign-in once SuperGrok is off, and still takes xAI API keys", async () => {
    await turnOff("xai", "personal");

    const signIn = await createKey("xai", superGrokCredential);
    expect(signIn.statusCode).toBe(400);
    expect(signIn.json().error.message).toContain("SuperGrok is turned off");

    const apiKey = await createKey("xai", "xai-allowed");
    expect(apiKey.statusCode, apiKey.body).toBe(200);
  });

  test("refuses new Anthropic API keys once API keys are off", async () => {
    await turnOff("anthropic", "apiKey");

    const response = await createKey("anthropic", "sk-ant-blocked");

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "Anthropic API keys are turned off",
    );
  });

  test("refuses Anthropic OAuth tokens (sk-ant-oat) once Claude Code is off, and still takes Anthropic API keys", async () => {
    await turnOff("anthropic", "personal");

    const oauth = await createKey("anthropic", "sk-ant-oat01-personal-token");
    expect(oauth.statusCode).toBe(400);
    expect(oauth.json().error.message).toContain("Claude Code is turned off");

    const apiKey = await createKey("anthropic", "sk-ant-api03-company-key");
    expect(apiKey.statusCode, apiKey.body).toBe(200);

    const replaceWithOauth = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${apiKey.json().id}`,
      payload: { apiKey: "sk-ant-oat01-sneaked-in" },
    });
    expect(replaceWithOauth.statusCode).toBe(400);
    expect(replaceWithOauth.json().error.message).toContain(
      "Claude Code is turned off",
    );
  });

  test("freezes an existing Anthropic OAuth token once Claude Code is off, allows rotating it to an enabled API key, and keeps it deletable", async () => {
    const created = await createKey("anthropic", "sk-ant-oat01-existing");
    expect(created.statusCode, created.body).toBe(200);
    const keyId = created.json().id;

    await turnOff("anthropic", "personal");

    const metadataUpdate = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(metadataUpdate.statusCode).toBe(400);
    expect(metadataUpdate.json().error.message).toContain(
      "Claude Code is turned off",
    );

    const rotateToApiKey = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { apiKey: "sk-ant-api03-rotated-company-key" },
    });
    expect(rotateToApiKey.statusCode, rotateToApiKey.body).toBe(200);

    const removal = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${keyId}`,
    });
    expect(removal.statusCode).toBe(200);
  });

  test("freezes an existing API key once API keys are off, but keeps it deletable", async () => {
    const created = await createKey("openai", "sk-openai-existing");
    expect(created.statusCode, created.body).toBe(200);
    const keyId = created.json().id;

    await turnOff("openai", "apiKey");

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode).toBe(400);

    const removal = await app.inject({
      method: "DELETE",
      url: `/api/llm-provider-api-keys/${keyId}`,
    });
    expect(removal.statusCode).toBe(200);
  });

  test("leaves an API key editable when only the personal subscription is off", async () => {
    const created = await createKey("xai", "xai-existing");
    const keyId = created.json().id;

    await turnOff("xai", "personal");

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode, update.body).toBe(200);
  });

  test("freezes an existing ChatGPT sign-in once ChatGPT is off", async () => {
    const created = await createKey("openai", chatgptCredential);
    expect(created.statusCode, created.body).toBe(200);
    const keyId = created.json().id;

    await turnOff("openai", "personal");

    const update = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${keyId}`,
      payload: { name: "Renamed" },
    });
    expect(update.statusCode).toBe(400);
    expect(update.json().error.message).toContain("ChatGPT is turned off");
  });

  test("reports plan='personal' for Anthropic OAuth keys and plan='apiKey' for Anthropic API keys across list, available, and get-by-id", async () => {
    const oauthCreated = await createKey("anthropic", "sk-ant-oat01-listed");
    expect(oauthCreated.statusCode, oauthCreated.body).toBe(200);
    const oauthId = oauthCreated.json().id;

    const apiKeyCreated = await createKey("anthropic", "sk-ant-api03-listed");
    expect(apiKeyCreated.statusCode, apiKeyCreated.body).toBe(200);
    const apiKeyId = apiKeyCreated.json().id;

    for (const url of [
      "/api/llm-provider-api-keys",
      "/api/llm-provider-api-keys/available",
    ]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, response.body).toBe(200);
      const keys = response.json() as Array<{ id: string; plan?: string }>;
      expect(keys.find((k) => k.id === oauthId)?.plan).toBe("personal");
      expect(keys.find((k) => k.id === apiKeyId)?.plan).toBe("apiKey");
    }

    const singleOauth = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${oauthId}`,
    });
    expect(singleOauth.statusCode, singleOauth.body).toBe(200);
    expect(singleOauth.json().plan).toBe("personal");

    const singleApiKey = await app.inject({
      method: "GET",
      url: `/api/llm-provider-api-keys/${apiKeyId}`,
    });
    expect(singleApiKey.statusCode, singleApiKey.body).toBe(200);
    expect(singleApiKey.json().plan).toBe("apiKey");
  });

  test("findPlan falls back to the stored plan when reading an Anthropic secret fails", async () => {
    const created = await createKey("anthropic", "sk-ant-oat01-vault-fallback");
    expect(created.statusCode, created.body).toBe(200);
    const key = created.json();

    vi.spyOn(SecretModel, "findById").mockRejectedValueOnce(
      new Error("secret store unavailable"),
    );

    const plan = await LlmProviderApiKeyModel.findPlan({
      id: key.id,
      provider: "anthropic",
      secretId: key.secretId,
    });
    expect(plan).toBe("apiKey");
  });
});

describe("validation errors name the provider the way the organization does", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    setupAdminApp();
    mockIsAzureOpenAiEntraIdEnabled.mockReturnValue(false);
    mockAnthropicWifIsEnabled.mockReturnValue(false);

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  const createOpenAiKey = () =>
    app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Key",
        provider: "openai",
        apiKey: "sk-rejected",
      },
    });

  test("uses the renamed provider and never its shipped name", async () => {
    await app.inject({
      method: "PATCH",
      url: "/api/organization/integration-settings",
      payload: {
        modelProviderOverrides: { openai: { displayName: "Northwind Models" } },
      },
    });
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Failed to fetch OpenAI models: 429"),
    );

    const response = await createOpenAiKey();

    const message = response.json().error.message;
    expect(message).toContain("Northwind Models");
    // The fetchers' own noun would be a second, contradicting name.
    expect(message).not.toContain("OpenAI");
    // Classification still keys off the raw message, so the 429 guidance survives.
    expect(message).toContain("temporary provider issue");
  });

  test("falls back to the shipped name when nothing is renamed", async () => {
    mockTestProviderApiKey.mockRejectedValueOnce(
      new Error("Failed to fetch OpenAI models: 429"),
    );

    const response = await createOpenAiKey();

    expect(response.json().error.message).toContain("OpenAI");
  });
});

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
describe("scoped provider key grants", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    organizationId = (await makeOrganization()).id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    setupAdminApp();
    app = await createApp(organizationId, user);
  });

  afterEach(async () => {
    await app.close();
  });

  test("shares a provider key with a named user at creation", async ({
    makeMember,
    makeUser,
  }) => {
    const recipient = await makeUser();
    await makeMember(recipient.id, organizationId);
    const outsider = await makeUser();
    await makeMember(outsider.id, organizationId);

    const grants = [
      {
        subject: { type: "user" as const, id: recipient.id },
        actions: ["read" as const, "use" as const],
      },
    ];
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Shared at creation",
        provider: "openai",
        apiKey: "sk-test",
        shared: true,
        initialGrants: grants,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const id = response.json().id;

    // A shared key has no owner, but its creator gets full access beside
    // the audience they named.
    expect(
      (
        await ResourcePermissionPolicyModel.find({
          organizationId,
          resource: "llmProviderApiKey",
          scope: id,
        })
      )?.grants,
    ).toEqual([
      ...grants,
      {
        subject: { type: "user", id: user.id },
        actions: ["read", "use", "update", "delete", "manage-permissions"],
      },
    ]);

    const scoped = {
      organizationId,
      resource: "llmProviderApiKey" as const,
      scope: id,
    };
    expect(
      (
        await ResourcePermissions.getEffective({
          ...scoped,
          userId: recipient.id,
        })
      ).grants.map((grant) => grant.action),
    ).toEqual(["read", "use"]);
    expect(
      (
        await ResourcePermissions.getEffective({
          ...scoped,
          userId: outsider.id,
        })
      ).grants,
    ).toEqual([]);
  });
  test("rejects sharing a personal subscription at creation before creating its secret", async ({
    makeUser,
    makeMember,
  }) => {
    const recipient = await makeUser();
    await makeMember(recipient.id, organizationId);
    const response = await app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Personal subscription",
        provider: "github-copilot",
        apiKey: "gho_test",
        initialGrants: [
          {
            subject: { type: "user", id: recipient.id },
            actions: ["read", "use"],
          },
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.message).toContain("cannot be shared");
    expect(
      await LlmProviderApiKeyModel.getVisibleKeys(
        organizationId,
        user.id,
        [],
        true,
      ),
    ).toEqual([]);
  });
});
// SPDX-SnippetEnd

describe("LLM provider key label responses", () => {
  test("returns persisted labels after create, unrelated update, replacement and clearing", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    vi.clearAllMocks();
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    setupAdminApp();
    const app = await createApp(organization.id, user);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/llm-provider-api-keys",
        payload: {
          name: "Label fixture",
          provider: "ollama",
          apiKey: "synthetic-label-test-key",
          labels: [{ key: "stage", value: "initial" }],
        },
      });
      expect(created.statusCode, created.body).toBe(200);
      const id = created.json().id;
      expect(created.json().labels).toEqual([
        expect.objectContaining({ key: "stage", value: "initial" }),
      ]);
      const read = await app.inject({
        method: "GET",
        url: `/api/llm-provider-api-keys/${id}`,
      });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().labels).toEqual(created.json().labels);
      const preserved = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${id}`,
        payload: { name: "Renamed fixture" },
      });
      expect(preserved.statusCode, preserved.body).toBe(200);
      expect(preserved.json().labels).toEqual(created.json().labels);
      const changed = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${id}`,
        payload: { labels: [{ key: "stage", value: "changed" }] },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(changed.json().labels).toEqual([
        expect.objectContaining({ key: "stage", value: "changed" }),
      ]);
      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${id}`,
        payload: { labels: [] },
      });
      expect(cleared.statusCode, cleared.body).toBe(200);
      expect(cleared.json().labels).toEqual([]);
      const refreshed = await app.inject({
        method: "GET",
        url: `/api/llm-provider-api-keys/${id}`,
      });
      expect(refreshed.json().labels).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
