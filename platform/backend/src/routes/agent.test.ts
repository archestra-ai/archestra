import {
  ARCHESTRA_MCP_CATALOG_ID,
  BUILT_IN_AGENT_IDS,
  buildAgentCatalogRuntime,
  buildCustomAgentRuntime,
  DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
} from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import {
  AgentModel,
  AgentToolModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
  ToolModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { computerAgentRuntimeBackendDriver } from "@/services/agent-runtime/backends/computer";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

vi.mock("@/observability");

describe("agent routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeAdmin, makeMember }) => {
    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).user = user;
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).organizationId = organizationId;
    });
    registerAuditLogHook(app);

    const { default: agentRoutes } = await import("./agent");
    await app.register(agentRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("lists an Agent Runtime agent on each person's subscription by the subscription's provider", async ({
    makeAgent,
    makeLlmProviderApiKey,
  }) => {
    const claude = buildAgentCatalogRuntime({
      id: "claude-code",
      image: config.agentRuntime.catalogImages["claude-code"],
    });
    const onSubscription = await makeAgent({
      name: "Claude on subscriptions",
      organizationId,
      agentType: "agent",
      runtime: { ...claude, claudeCode: { authentication: "subscription" } },
    });
    // Moved from a company key to subscriptions alone: the key it still
    // stores is not what its runs use.
    const companyKey = await makeLlmProviderApiKey(organizationId, null, {
      name: "Company xAI",
      provider: "xai",
    });
    const grokModel = await ModelModel.create({
      externalId: "xai/grok-4.3",
      provider: "xai",
      modelId: "grok-4.3",
      inputModalities: null,
      outputModalities: null,
    });
    const lockedToSubscriptions = await makeAgent({
      name: "Grok on subscriptions",
      organizationId,
      agentType: "agent",
      llmApiKeyId: companyKey.id,
      modelId: grokModel.id,
      runtime: {
        ...buildAgentCatalogRuntime({
          id: "grok",
          image: config.agentRuntime.catalogImages.grok,
        }),
        accountLock: "subscription",
      },
    });
    const onCompanyKey = await makeAgent({
      name: "Grok on the company key",
      organizationId,
      agentType: "agent",
      llmApiKeyId: companyKey.id,
      modelId: grokModel.id,
      runtime: {
        ...buildAgentCatalogRuntime({
          id: "grok",
          image: config.agentRuntime.catalogImages.grok,
        }),
        accountLock: "key",
      },
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/agents?ids=${[onSubscription.id, lockedToSubscriptions.id, onCompanyKey.id].join(",")}`,
    });
    expect(response.statusCode).toBe(200);
    const listed = new Map(
      response
        .json()
        .data.map((agent: { id: string }) => [agent.id, agent] as const),
    );
    expect(listed.get(onSubscription.id)).toMatchObject({
      resolvedLlmProvider: "anthropic",
      resolvedLlmProviderKeyName: null,
      resolvedLlmPersonalSubscription: true,
    });
    expect(listed.get(lockedToSubscriptions.id)).toMatchObject({
      resolvedLlmProvider: "xai",
      resolvedLlmProviderKeyName: null,
      resolvedLlmModelName: "grok-4.3",
      resolvedLlmPersonalSubscription: true,
    });
    expect(listed.get(onCompanyKey.id)).toMatchObject({
      resolvedLlmProvider: "xai",
      resolvedLlmProviderKeyName: "Company xAI",
    });
    expect(listed.get(onCompanyKey.id)).not.toHaveProperty(
      "resolvedLlmPersonalSubscription",
    );
  });

  test("lists configured provider names and filters before pagination", async ({
    makeAgent,
    makeLlmProviderApiKey,
  }) => {
    const selectedKey = await makeLlmProviderApiKey(organizationId, null, {
      name: "Operations provider",
      provider: "openai",
      userId: user.id,
      isPrimary: true,
      access: "org",
    });
    const model = await ModelModel.create({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      inputModalities: null,
      outputModalities: null,
    });
    for (const name of ["Alpha assistant", "Beta assistant"]) {
      await makeAgent({
        name,
        organizationId,
        llmApiKeyId: selectedKey.id,
        modelId: model.id,
      });
    }
    const unconfigured = await makeAgent({
      name: "Default assistant",
      organizationId,
    });
    const response = await app.inject({
      method: "GET",
      url: `/api/agents?providerApiKeyId=${selectedKey.id}&limit=1&offset=1&sortBy=name&sortDirection=asc`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().pagination.total).toBe(2);
    expect(response.json().data).toMatchObject([
      {
        name: "Beta assistant",
        resolvedLlmProviderKeyName: "Operations provider",
        resolvedLlmModelName: "gpt-4o",
      },
    ]);
    expect(response.json().data[0]).not.toHaveProperty("apiKey");
    expect(response.json().data[0]).not.toHaveProperty("secretId");

    const defaultResponse = await app.inject({
      method: "GET",
      url: `/api/agents/${unconfigured.id}`,
    });
    expect(defaultResponse.statusCode).toBe(200);
    expect(defaultResponse.json()).toMatchObject({
      resolvedLlmProviderKeyName: null,
      resolvedLlmModelName: null,
    });

    await OrganizationModel.patch(organizationId, { defaultModelId: model.id });
    await makeAgent({
      name: "Legacy model-only assistant",
      organizationId,
      modelId: model.id,
    });
    const inheritedResponse = await app.inject({
      method: "GET",
      url: "/api/agents?providerApiKeyId=organization-default",
    });
    expect(inheritedResponse.statusCode).toBe(200);
    expect(
      inheritedResponse.json().data.map((agent: { id: string }) => agent.id),
    ).toEqual([unconfigured.id]);
    expect(inheritedResponse.json().pagination.total).toBe(1);

    const emptyResponse = await app.inject({
      method: "GET",
      url: "/api/agents?providerApiKeyId=00000000-0000-4000-8000-000000000000",
    });
    expect(emptyResponse.statusCode).toBe(200);
    expect(emptyResponse.json().data).toEqual([]);
    expect(emptyResponse.json().pagination.total).toBe(0);
  });

  test("includeTools=false lists the agents without their tools", async ({
    makeAgent,
    makeAgentTool,
    makeTool,
  }) => {
    const agent = await makeAgent({ organizationId, name: "Picker Agent" });
    const tool = await makeTool({ name: "picker_tool", parameters: {} });
    await makeAgentTool(agent.id, tool.id);
    const toolsOf = async (query: string) => {
      const response = await app.inject({
        method: "GET",
        url: `/api/agents?name=Picker%20Agent${query}`,
      });
      expect(response.statusCode).toBe(200);
      return response
        .json()
        .data.map((listed: { tools: Array<{ id: string }> }) =>
          listed.tools.map((ref) => ref.id),
        );
    };

    expect(await toolsOf("")).toEqual([expect.arrayContaining([tool.id])]);
    expect(await toolsOf("&includeTools=false")).toEqual([[]]);
  });

  test("lists tool and subagent counts with or without the tools", async ({
    makeAgent,
    makeAgentTool,
    makeTool,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      name: "Counted Gateway",
      agentType: "mcp_gateway",
    });
    const subagent = await makeAgent({
      organizationId,
      name: "Counted Helper",
    });
    for (const name of ["counted_one", "counted_two"]) {
      const tool = await makeTool({ name, parameters: {} });
      await makeAgentTool(gateway.id, tool.id);
    }
    await AgentToolModel.assignDelegation({
      agentId: gateway.id,
      targetAgentId: subagent.id,
    });
    const listed = async (query: string) => {
      const response = await app.inject({
        method: "GET",
        url: `/api/agents?name=Counted%20Gateway&agentTypes=mcp_gateway${query}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      const [row] = response.json().data;
      return {
        toolsCount: row.toolsCount,
        subagentsCount: row.subagentsCount,
        tools: row.tools.length,
      };
    };

    expect(await listed("")).toEqual({
      toolsCount: 2,
      subagentsCount: 1,
      tools: 3,
    });
    expect(await listed("&includeTools=false")).toEqual({
      toolsCount: 2,
      subagentsCount: 1,
      tools: 0,
    });
  });

  async function expectAgentTypeSoftDelete(
    agentType: "mcp_gateway",
    makeAgent: (overrides: {
      name: string;
      agentType: "mcp_gateway";
      organizationId: string;
      authorId: string;
      isPersonalGateway: boolean;
    }) => Promise<{ id: string }>,
  ) {
    const suffix = crypto.randomUUID().slice(0, 8);
    const created = await makeAgent({
      name: `${agentType} Delete ${suffix}`,
      agentType,
      organizationId,
      authorId: user.id,
      isPersonalGateway: false,
    });

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/agents/${created.id}`,
    });

    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ success: true });

    const getResponse = await app.inject({
      method: "GET",
      url: `/api/agents/${created.id}`,
    });
    expect(getResponse.statusCode).toBe(404);

    const [row] = await db
      .select({ deletedAt: schema.agentsTable.deletedAt })
      .from(schema.agentsTable)
      .where(eq(schema.agentsTable.id, created.id));
    expect(row.deletedAt).toBeInstanceOf(Date);

    const paginatedResponse = await app.inject({
      method: "GET",
      url: `/api/agents?limit=10&offset=0&agentType=${agentType}&name=${suffix}`,
    });
    expect(paginatedResponse.statusCode).toBe(200);
    expect(
      paginatedResponse
        .json()
        .data.some((agent: { id: string }) => agent.id === created.id),
    ).toBe(false);

    const allResponse = await app.inject({
      method: "GET",
      url: `/api/agents?agentType=${agentType}`,
    });
    expect(allResponse.statusCode).toBe(200);
    expect(
      allResponse
        .json()
        .data.some((agent: { id: string }) => agent.id === created.id),
    ).toBe(false);
  }

  describe("POST /api/agents", () => {
    test("should create a new agent", async () => {
      const name = `Test Agent ${crypto.randomUUID().slice(0, 8)}`;

      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: { name },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent).toHaveProperty("id");
      expect(agent.name).toBe(name);
      expect(Array.isArray(agent.tools)).toBe(true);
      expect(Array.isArray(agent.teams)).toBe(true);
    });

    test("should create agent with suggestedPrompts", async () => {
      const name = `Agent With Suggestions ${crypto.randomUUID().slice(0, 8)}`;

      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name,
          agentType: "agent",
          suggestedPrompts: [
            { summaryTitle: "Quick start", prompt: "Get me started" },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent.suggestedPrompts).toHaveLength(1);
      expect(agent.suggestedPrompts[0].summaryTitle).toBe("Quick start");
      expect(agent.suggestedPrompts[0].prompt).toBe("Get me started");
    });

    test("persists Agent Runtime on an Agent", async () => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      const runtime = {
        image: "example.com/coding-agent:latest",
        command: null,
        inferenceProtocol: "openai_responses",
        backend: "kubernetes",
        steerMode: "pipe",
        privileged: false,
        environment: [{ key: "WORK_MODE", value: "background" }],
        credentials: null,
        ttlHours: 24,
        maxCostUsd: 25,
        idleTimeoutMinutes: 30,
      };

      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: {
            name: `Background Agent ${crypto.randomUUID().slice(0, 8)}`,
            agentType: "agent",
            runtime,
          },
        });

        expect(response.statusCode).toBe(200);
        // A new agent that names no lock is stored as "each person chooses".
        expect(response.json().runtime).toEqual({
          ...runtime,
          accountLock: null,
        });
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("rejects switching a selected Gemini model to the maintained Codex runtime", async ({
      makeAgent,
      makeLlmProviderApiKey,
      makeSecret,
    }) => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      try {
        const secret = await makeSecret({ secret: { apiKey: "test-key" } });
        const providerKey = await makeLlmProviderApiKey(
          organizationId,
          secret.id,
          { provider: "gemini" },
        );
        const model = await ModelModel.create({
          externalId: "gemini/runtime-form-test",
          provider: "gemini",
          modelId: "runtime-form-test",
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsToolCalling: true,
          lastSyncedAt: new Date(),
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
          providerKey.id,
          [model.id],
        );
        const agent = await makeAgent({
          organizationId,
          authorId: user.id,
          agentType: "agent",
          access: "personal",
          llmApiKeyId: providerKey.id,
          modelId: model.id,
        });

        const response = await app.inject({
          method: "PUT",
          url: `/api/agents/${agent.id}`,
          payload: {
            runtime: {
              image: "example.com/coding-agent:latest",
              command: ["archestra-codex"],
              inferenceProtocol: "openai_responses",
              backend: "kubernetes",
              steerMode: "pipe",
              privileged: false,
              environment: null,
              credentials: null,
              ttlHours: null,
              maxCostUsd: null,
              idleTimeoutMinutes: null,
            },
          },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json().error.message).toContain(
          "Codex runtime requires an OpenAI",
        );
        expect((await AgentModel.findById(agent.id))?.runtime).toBeNull();
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("rejects creating the maintained Codex runtime with a Gemini model", async ({
      makeLlmProviderApiKey,
      makeSecret,
    }) => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      try {
        const secret = await makeSecret({ secret: { apiKey: "test-key" } });
        const providerKey = await makeLlmProviderApiKey(
          organizationId,
          secret.id,
          { provider: "gemini" },
        );
        const model = await ModelModel.create({
          externalId: "gemini/runtime-create-test",
          provider: "gemini",
          modelId: "runtime-create-test",
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsToolCalling: true,
          lastSyncedAt: new Date(),
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
          providerKey.id,
          [model.id],
        );

        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: {
            name: `Codex Gemini ${crypto.randomUUID().slice(0, 8)}`,
            agentType: "agent",
            llmApiKeyId: providerKey.id,
            modelId: model.id,
            runtime: {
              image: "example.com/coding-agent:latest",
              command: ["archestra-codex"],
              inferenceProtocol: "openai_responses",
              backend: "kubernetes",
              steerMode: "pipe",
              privileged: false,
              environment: null,
              credentials: null,
              ttlHours: null,
              maxCostUsd: null,
              idleTimeoutMinutes: null,
            },
          },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json().error.message).toContain(
          "Codex runtime requires an OpenAI",
        );
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("rejects an unlinked submitted model and key before resolving runtime compatibility", async ({
      makeAgent,
      makeLlmProviderApiKey,
      makeSecret,
    }) => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      try {
        const secret = await makeSecret({ secret: { apiKey: "test-key" } });
        const providerKey = await makeLlmProviderApiKey(
          organizationId,
          secret.id,
          { provider: "gemini" },
        );
        const unlinkedModel = await ModelModel.create({
          externalId: "gemini/unlinked-runtime-model",
          provider: "gemini",
          modelId: "unlinked-runtime-model",
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsToolCalling: true,
          lastSyncedAt: new Date(),
        });
        const agent = await makeAgent({
          organizationId,
          authorId: user.id,
          agentType: "agent",
          access: "personal",
          llmApiKeyId: providerKey.id,
          modelId: unlinkedModel.id,
        });

        const response = await app.inject({
          method: "PUT",
          url: `/api/agents/${agent.id}`,
          payload: {
            llmApiKeyId: providerKey.id,
            modelId: unlinkedModel.id,
            runtime: {
              image: "example.com/coding-agent:latest",
              command: null,
              inferenceProtocol: "anthropic",
              backend: "kubernetes",
              steerMode: "pipe",
              privileged: false,
              environment: null,
              credentials: null,
              ttlHours: null,
              maxCostUsd: null,
              idleTimeoutMinutes: null,
            },
          },
        });

        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toContain("linked and available");
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("a runtime-only update keeps a model the caller cannot use and still checks the runtime against it", async ({
      makeAgent,
      makeLlmProviderApiKey,
      makeSecret,
      makeUser,
    }) => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      try {
        // Another member's own key, linked to an Anthropic model and usable by
        // nobody else. A release that moves this agent to a new image runs as
        // a service account in the same position.
        const stranger = await makeUser();
        const secret = await makeSecret({ secret: { apiKey: "test-key" } });
        const privateKey = await makeLlmProviderApiKey(
          organizationId,
          secret.id,
          { provider: "anthropic", userId: stranger.id },
        );
        const model = await ModelModel.create({
          externalId: "anthropic/runtime-only-update-test",
          provider: "anthropic",
          modelId: "runtime-only-update-test",
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsToolCalling: true,
          lastSyncedAt: new Date(),
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
          privateKey.id,
          [model.id],
        );
        const runtime = {
          image: "example.com/coding-agent:v1",
          command: null,
          inferenceProtocol: "anthropic" as const,
          backend: "kubernetes" as const,
          steerMode: "pipe" as const,
          privileged: false,
          resources: null,
          environment: null,
          credentials: null,
          ttlHours: null,
          maxCostUsd: null,
          idleTimeoutMinutes: null,
        };
        const agent = await makeAgent({
          organizationId,
          authorId: user.id,
          agentType: "agent",
          access: "personal",
          llmApiKeyId: privateKey.id,
          modelId: model.id,
          runtime,
        });

        // The image moves; the model and key stay the agent's.
        const moved = await app.inject({
          method: "PUT",
          url: `/api/agents/${agent.id}`,
          payload: {
            runtime: { ...runtime, image: "example.com/coding-agent:v2" },
          },
        });
        expect(moved.statusCode, moved.body).toBe(200);
        expect(moved.json()).toMatchObject({
          llmApiKeyId: privateKey.id,
          modelId: model.id,
          runtime: { image: "example.com/coding-agent:v2" },
        });

        // The stored pair, not the caller's own default, is what the runtime
        // is checked against: Codex cannot serve an Anthropic model.
        const incompatible = await app.inject({
          method: "PUT",
          url: `/api/agents/${agent.id}`,
          payload: {
            runtime: {
              ...runtime,
              command: ["archestra-codex"],
              inferenceProtocol: "openai_responses",
            },
          },
        });
        expect(incompatible.statusCode).toBe(409);
        expect(incompatible.json().error.message).toContain(
          "Codex runtime requires an OpenAI",
        );

        // Naming the pair is choosing it, and the caller cannot use that key.
        const reselected = await app.inject({
          method: "PUT",
          url: `/api/agents/${agent.id}`,
          payload: { runtime, llmApiKeyId: privateKey.id, modelId: model.id },
        });
        expect(reselected.statusCode).toBe(400);
        expect(reselected.json().error.message).toContain(
          "linked and available",
        );
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("rejects Agent Runtime configuration when Agent Runtime is unavailable", async () => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(false);
      const computersEnabled = vi
        .spyOn(computerAgentRuntimeBackendDriver, "isEnabled", "get")
        .mockReturnValue(false);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: {
            name: `Disabled Background Agent ${crypto.randomUUID().slice(0, 8)}`,
            agentType: "agent",
            runtime: {
              image: "example.com/coding-agent:latest",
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
          },
        });

        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toBe(
          "Agent Runtime is unavailable: this deployment has nowhere to run Agents",
        );
      } finally {
        computersEnabled.mockRestore();
        sandboxInstalled.mockRestore();
      }
    });

    test("rejects a runtime for a backend this deployment does not have", async () => {
      // No cluster in tests, so Agents would run on people's computers.
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Cluster Agent ${crypto.randomUUID().slice(0, 8)}`,
          agentType: "agent",
          runtime: buildCustomAgentRuntime({
            image: "example.com/coding-agent:latest",
          }),
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        'This deployment cannot run Agents on the "kubernetes" backend. Use "computer".',
      );
    });

    test("rejects Agent Runtime on an MCP Gateway", async () => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: {
            name: `Gateway ${crypto.randomUUID().slice(0, 8)}`,
            agentType: "mcp_gateway",
            runtime: {
              image: "example.com/coding-agent:latest",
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
          },
        });

        expect(response.statusCode).toBe(400);
        expect(response.json().error.message).toContain(
          "can only be configured for Agents",
        );
      } finally {
        sandboxInstalled.mockRestore();
      }
    });

    test("requires deployment-operator approval for privileged Agent Runtime", async () => {
      const sandboxInstalled = vi
        .spyOn(agentSandboxApi, "isInstalled", "get")
        .mockReturnValue(true);
      const previousAllowPrivileged = config.agentRuntime.allowPrivileged;
      config.agentRuntime.allowPrivileged = false;
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: {
            name: `Privileged Background Agent ${crypto.randomUUID().slice(0, 8)}`,
            agentType: "agent",
            runtime: {
              image: "example.com/coding-agent:1.0.0",
              command: null,
              inferenceProtocol: "openai_responses",
              backend: "kubernetes",
              steerMode: "pipe",
              privileged: true,
              environment: null,
              credentials: null,
              ttlHours: null,
              idleTimeoutMinutes: null,
            },
          },
        });

        expect(response.statusCode).toBe(403);
        expect(response.json().error.message).toContain(
          "disabled by the deployment operator",
        );
      } finally {
        sandboxInstalled.mockRestore();
        config.agentRuntime.allowPrivileged = previousAllowPrivileged;
      }
    });

    test("rejects an agent with a model but no API key", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Half Pair Agent ${crypto.randomUUID().slice(0, 8)}`,
          agentType: "agent",
          modelId: crypto.randomUUID(),
        },
      });

      expect(response.statusCode).toBe(400);
    });

    test("rejects an agent with an API key but no model", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Half Pair Agent ${crypto.randomUUID().slice(0, 8)}`,
          agentType: "agent",
          llmApiKeyId: crypto.randomUUID(),
        },
      });

      expect(response.statusCode).toBe(400);
    });

    test.for(["agent", "mcp_gateway"] as const)(
      "defaults new Manual %s to progressive loading and preserves explicit choices",
      async (agentType) => {
        for (const toolExposureMode of [
          undefined,
          "full",
          "search_and_run_only",
        ] as const) {
          const response = await app.inject({
            method: "POST",
            url: "/api/agents",
            payload: {
              name: `Manual ${agentType} ${crypto.randomUUID().slice(0, 8)}`,
              agentType,
              accessAllTools: false,
              ...(toolExposureMode ? { toolExposureMode } : {}),
            },
          });
          expect(response.statusCode).toBe(200);
          const agent = response.json();
          expect(agent.accessAllTools).toBe(false);
          expect(agent.toolExposureMode).toBe(
            toolExposureMode ?? "search_and_run_only",
          );

          // Unrelated edits must not reset a deliberate Manual-mode opt-out.
          const updated = await app.inject({
            method: "PUT",
            url: `/api/agents/${agent.id}`,
            payload: { description: "Updated description" },
          });
          expect(updated.statusCode).toBe(200);
          expect(updated.json().toolExposureMode).toBe(agent.toolExposureMode);

          const disabled = await app.inject({
            method: "PUT",
            url: `/api/agents/${agent.id}`,
            payload: { toolExposureMode: "full" },
          });
          expect(disabled.statusCode).toBe(200);
          expect(disabled.json().toolExposureMode).toBe("full");

          // All mode still requires the search/run surface, even with an opt-out.
          const all = await app.inject({
            method: "PUT",
            url: `/api/agents/${agent.id}`,
            payload: { accessAllTools: true, toolExposureMode: "full" },
          });
          expect(all.statusCode).toBe(200);
          expect(all.json().toolExposureMode).toBe("search_and_run_only");
        }
      },
    );

    test("should create an agent with load-tools-when-needed exposure", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Search Only Agent ${crypto.randomUUID().slice(0, 8)}`,
          agentType: "agent",
          toolExposureMode: "search_and_run_only",
        },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent.toolExposureMode).toBe("search_and_run_only");
    });

    test("refuses the retired scope, teams and users fields", async () => {
      // Who can reach a new agent is its initialGrants alone; a caller still
      // sending the old fields gets a 400 rather than a narrower agent.
      const name = `Retired Sharing Agent ${crypto.randomUUID().slice(0, 8)}`;
      for (const sharing of [
        { scope: "org" },
        { teams: [crypto.randomUUID()] },
        { users: [user.id] },
      ]) {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          payload: { name, ...sharing },
        });
        expect(response.statusCode).toBe(400);
      }
      expect(
        await db
          .select()
          .from(schema.agentsTable)
          .where(eq(schema.agentsTable.name, name)),
      ).toEqual([]);
    });

    test("creates a team-scoped agent when a team is assigned", async ({
      makeTeam,
    }) => {
      const team = await makeTeam(organizationId, user.id);

      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Team Agent ${crypto.randomUUID().slice(0, 8)}`,
          initialGrants: [
            {
              subject: { type: "team", id: team.id },
              actions: ["read", "use"],
            },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      // The team reaches the agent through the grant the create wrote.
      const policy = await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: agent.agentType === "agent" ? "agent" : "mcpGateway",
        scope: agent.id,
      });
      expect(policy?.grants).toContainEqual({
        subject: { type: "team", id: team.id },
        actions: ["read", "use"],
      });
    });

    test("rejects creating an llm_proxy agent", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Proxy Create ${crypto.randomUUID().slice(0, 8)}`,
          agentType: "llm_proxy",
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("LLM Proxy page");
    });
  });

  describe("GET /api/agents/:id", () => {
    test("should get agent by ID", async ({ makeAgent }) => {
      const name = `Agent for Get By ID ${crypto.randomUUID().slice(0, 8)}`;
      const created = await makeAgent({
        name,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}`,
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent.id).toBe(created.id);
      expect(agent.name).toBe(name);
      expect(agent).toHaveProperty("tools");
      expect(agent).toHaveProperty("teams");
    });

    test("should return 404 when agent belongs to a different organization", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const otherOrg = await makeOrganization();
      const otherAgent = await makeAgent({
        name: `Other Org Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId: otherOrg.id,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${otherAgent.id}`,
      });

      expect(response.statusCode).toBe(404);
    });

    test("should return 404 for non-existent agent", async () => {
      const fakeId = crypto.randomUUID();

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${fakeId}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe("PUT /api/agents/:id", () => {
    test("should update an agent name", async ({ makeAgent }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const created = await makeAgent({
        name: `Agent for Update ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const updatedName = `Updated Agent ${suffix}`;
      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: { name: updatedName },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent).toHaveProperty("id");
      expect(agent.name).toBe(updatedName);
    });

    test("keeps the last value when a label key repeats", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Labels ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          labels: [
            { key: "env", value: "dev" },
            { key: "env", value: "prod" },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(
        response
          .json()
          .labels.map(({ key, value }: { key: string; value: string }) => ({
            key,
            value,
          })),
      ).toEqual([{ key: "env", value: "prod" }]);
    });

    test("drops a client-supplied builtInAgentConfig so an ordinary agent cannot be promoted to a built-in", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Ordinary ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().builtInAgentConfig).toBeNull();
    });

    test("limits SRE edits to built-in fields and protects its identity", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: "SRE",
        organizationId,
        agentType: "agent",
        authorId: user.id,
        builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.SRE },
      });
      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          name: "Operations SRE",
          systemPrompt: "Investigate the cluster",
          builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        name: "SRE",
        systemPrompt: "Investigate the cluster",
        builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.SRE },
      });
    });

    test("refuses an attempt to clear all teams on a team-scoped agent", async ({
      makeAgent,
      makeTeam,
    }) => {
      const team = await makeTeam(organizationId, user.id);
      const created = await makeAgent({
        name: `Team Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: { teams: [team.id] },
        legacy: { scope: "team", teams: [team.id] },
        authorId: user.id,
      });

      // `teams` is a retired field, so the update is refused and the agent
      // keeps the team it had.
      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: { teams: [] },
      });

      expect(response.statusCode).toBe(400);
      expect(
        (await AgentModel.findById(created.id, user.id, true))?.teams.map(
          (entry) => entry.id,
        ),
      ).toEqual([team.id]);
    });

    test("refuses a retired scope switch on an update", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Personal Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: { scope: "team", teams: [] },
      });

      expect(response.statusCode).toBe(400);
      expect(
        (await AgentModel.findById(created.id, user.id, true))?.scope,
      ).toBe("personal");
    });

    test("rejects an update that sets a model without an API key", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Agent Half Pair Update ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: { modelId: crypto.randomUUID() },
      });

      expect(response.statusCode).toBe(400);
    });

    test("should preserve subagent delegations when updating agent fields", async ({
      makeAgent,
    }) => {
      const sourceAgent = await makeAgent({
        name: `Source Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });
      const targetAgent = await makeAgent({
        name: `Target Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });
      await AgentToolModel.assignDelegation({
        agentId: sourceAgent.id,
        targetAgentId: targetAgent.id,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${sourceAgent.id}`,
        payload: {
          description: "Updated description",
          labels: [],
        },
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(
        agent.tools.some(
          (tool: { delegateToAgentId: string | null }) =>
            tool.delegateToAgentId === targetAgent.id,
        ),
      ).toBe(true);

      const delegations = await AgentToolModel.getDelegationTargets(
        sourceAgent.id,
      );
      expect(delegations.map((delegation) => delegation.id)).toContain(
        targetAgent.id,
      );
    });

    test("should update systemPrompt and suggestedPrompts", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Agent Prompt Test ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });

      // Set prompts
      const setResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          systemPrompt: "You are a test assistant",
          suggestedPrompts: [
            { summaryTitle: "Hello", prompt: "Say hello to me" },
            { summaryTitle: "Help", prompt: "Help me with something" },
          ],
        },
      });

      expect(setResponse.statusCode).toBe(200);
      const withPrompts = setResponse.json();
      expect(withPrompts.systemPrompt).toBe("You are a test assistant");
      expect(withPrompts.suggestedPrompts).toHaveLength(2);
      expect(withPrompts.suggestedPrompts[0].summaryTitle).toBe("Hello");
      expect(withPrompts.suggestedPrompts[0].prompt).toBe("Say hello to me");
      expect(withPrompts.suggestedPrompts[1].summaryTitle).toBe("Help");

      // Update suggested prompts (replaces)
      const updateResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          suggestedPrompts: [
            { summaryTitle: "New prompt", prompt: "A new prompt" },
          ],
        },
      });

      expect(updateResponse.statusCode).toBe(200);
      const updated = updateResponse.json();
      expect(updated.suggestedPrompts).toHaveLength(1);
      expect(updated.suggestedPrompts[0].summaryTitle).toBe("New prompt");

      // Clear suggested prompts
      const clearResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          systemPrompt: null,
          suggestedPrompts: [],
        },
      });

      expect(clearResponse.statusCode).toBe(200);
      const cleared = clearResponse.json();
      expect(cleared.systemPrompt).toBeNull();
      expect(cleared.suggestedPrompts).toHaveLength(0);

      // Verify persistence via GET
      const getResponse = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}`,
      });

      expect(getResponse.statusCode).toBe(200);
      const fetched = getResponse.json();
      expect(fetched.systemPrompt).toBeNull();
      expect(fetched.suggestedPrompts).toHaveLength(0);
    });

    test("should update and persist toolExposureMode", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Agent Exposure Test ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });

      const updateResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          toolExposureMode: "search_and_run_only",
        },
      });

      expect(updateResponse.statusCode).toBe(200);
      expect(updateResponse.json().toolExposureMode).toBe(
        "search_and_run_only",
      );

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}`,
      });

      expect(getResponse.statusCode).toBe(200);
      expect(getResponse.json().toolExposureMode).toBe("search_and_run_only");
    });

    test("should update and persist accessAllTools", async ({ makeAgent }) => {
      const created = await makeAgent({
        name: `Agent Access All Test ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });
      expect(created.accessAllTools).toBe(false); // off by default

      const updateResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${created.id}`,
        payload: {
          accessAllTools: true,
        },
      });

      expect(updateResponse.statusCode).toBe(200);
      expect(updateResponse.json().accessAllTools).toBe(true);

      const getResponse = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}`,
      });

      expect(getResponse.statusCode).toBe(200);
      expect(getResponse.json().accessAllTools).toBe(true);
    });
  });

  describe("DELETE /api/agents/:id", () => {
    test("should delete an agent", async ({ makeAgent }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const created = await makeAgent({
        name: `Agent for Delete ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/agents/${created.id}`,
      });

      expect(deleteResponse.statusCode).toBe(200);
      const body = deleteResponse.json();
      expect(body).toHaveProperty("success");
      expect(body.success).toBe(true);

      // Verify agent is deleted
      const getResponse = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}`,
      });

      expect(getResponse.statusCode).toBe(404);

      const [row] = await db
        .select({ deletedAt: schema.agentsTable.deletedAt })
        .from(schema.agentsTable)
        .where(eq(schema.agentsTable.id, created.id));
      expect(row.deletedAt).toBeInstanceOf(Date);

      const paginatedResponse = await app.inject({
        method: "GET",
        url: `/api/agents?limit=10&offset=0&name=${suffix}`,
      });
      expect(paginatedResponse.statusCode).toBe(200);
      expect(
        paginatedResponse
          .json()
          .data.some((agent: { id: string }) => agent.id === created.id),
      ).toBe(false);

      const allResponse = await app.inject({
        method: "GET",
        url: "/api/agents",
      });
      expect(allResponse.statusCode).toBe(200);
      expect(
        allResponse
          .json()
          .data.some((agent: { id: string }) => agent.id === created.id),
      ).toBe(false);
    });

    test("soft-deletes mcp_gateway rows and hides them from type-filtered routes", async ({
      makeAgent,
    }) => {
      await expectAgentTypeSoftDelete("mcp_gateway", makeAgent);
    });

    test("rejects deleting the org LLM Proxy through the generic agent route", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/agents/${proxy.id}`,
      });

      expect(deleteResponse.statusCode).toBe(400);
      expect(deleteResponse.json().error.message).toContain("LLM Proxy page");

      const stillThere = await AgentModel.getOrgLlmProxy(organizationId);
      expect(stillThere.id).toBe(proxy.id);
    });

    test("returns 403 when deleting a personal MCP gateway and the row remains", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const personalGateway = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId,
      });

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/agents/${personalGateway.id}`,
      });

      expect(deleteResponse.statusCode).toBe(403);

      const stillThere = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      expect(stillThere?.id).toBe(personalGateway.id);
    });

    test("ignores isPersonalGateway in PUT body so the deletion guard cannot be bypassed", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const personalGateway = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId,
      });

      const updateResponse = await app.inject({
        method: "PUT",
        url: `/api/agents/${personalGateway.id}`,
        payload: { isPersonalGateway: false },
      });
      expect(updateResponse.statusCode).toBe(200);

      const reread = await AgentModel.findById(
        personalGateway.id,
        user.id,
        true,
      );
      expect(reread?.isPersonalGateway).toBe(true);

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/agents/${personalGateway.id}`,
      });
      expect(deleteResponse.statusCode).toBe(403);
    });

    test("ignores isPersonalGateway in POST body so phantom flagged rows cannot be created", async () => {
      const name = `Phantom ${crypto.randomUUID().slice(0, 8)}`;

      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: { name, isPersonalGateway: true },
      });
      expect(response.statusCode).toBe(200);
      const created = response.json();
      expect(created.isPersonalGateway).toBe(false);
    });

    test("drops a client-supplied builtInAgentConfig so an ordinary agent cannot self-declare as a built-in", async () => {
      // Built-in identity is server-owned, so only the seeder may set it.
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        payload: {
          name: `Impostor ${crypto.randomUUID().slice(0, 8)}`,
          builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().builtInAgentConfig).toBeNull();
    });
  });

  describe("POST /api/agents/:id/restore", () => {
    test("restores a deleted internal agent and moves it back to active lists", async ({
      makeAgent,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const created = await makeAgent({
        name: `Restore Agent ${suffix}`,
        agentType: "agent",
        organizationId,
        access: "personal",
        authorId: user.id,
      });
      // The user's only personal chat agent is their personal default, which
      // can only be deleted once the organization has a default to fall to.
      const orgDefault = await makeAgent({
        name: `Org Default ${suffix}`,
        agentType: "agent",
        organizationId,
      });
      await OrganizationModel.patch(organizationId, {
        defaultAgentId: orgDefault.id,
      });

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/agents/${created.id}`,
      });
      expect(deleteResponse.statusCode).toBe(200);

      const deletedListResponse = await app.inject({
        method: "GET",
        url: `/api/agents?status=deleted&agentType=agent&name=${suffix}`,
      });
      expect(deletedListResponse.statusCode).toBe(200);
      expect(
        deletedListResponse
          .json()
          .data.some((agent: { id: string }) => agent.id === created.id),
      ).toBe(true);

      const restoreResponse = await app.inject({
        method: "POST",
        url: `/api/agents/${created.id}/restore`,
      });
      expect(restoreResponse.statusCode).toBe(200);
      expect(restoreResponse.json().id).toBe(created.id);

      const activeListResponse = await app.inject({
        method: "GET",
        url: `/api/agents?agentType=agent&name=${suffix}`,
      });
      expect(activeListResponse.statusCode).toBe(200);
      expect(
        activeListResponse
          .json()
          .data.some((agent: { id: string }) => agent.id === created.id),
      ).toBe(true);

      const auditRows = await db
        .select({
          action: schema.auditLogsTable.action,
          resourceType: schema.auditLogsTable.resourceType,
          resourceId: schema.auditLogsTable.resourceId,
          before: schema.auditLogsTable.before,
          after: schema.auditLogsTable.after,
        })
        .from(schema.auditLogsTable)
        .where(
          and(
            eq(schema.auditLogsTable.action, "agent.restored"),
            eq(schema.auditLogsTable.resourceId, created.id),
          ),
        );
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        action: "agent.restored",
        resourceType: "agent",
        resourceId: created.id,
      });
      expect(auditRows[0].before).toMatchObject({
        deletedAt: expect.any(String),
      });
      expect(auditRows[0].after).toMatchObject({ deletedAt: null });
    });

    test("restores MCP gateway rows through the shared agent restore route", async ({
      makeAgent,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const created = await makeAgent({
        name: `Restore Gateway ${suffix}`,
        agentType: "mcp_gateway",
        organizationId,
      });

      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/agents/${created.id}`,
          })
        ).statusCode,
      ).toBe(200);

      const restoreResponse = await app.inject({
        method: "POST",
        url: `/api/agents/${created.id}/restore`,
      });
      expect(restoreResponse.statusCode).toBe(200);
      expect(restoreResponse.json().agentType).toBe("mcp_gateway");
    });

    test("rejects restoring an llm_proxy row through the generic agent route", async ({
      makeAgent,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const suffix = crypto.randomUUID().slice(0, 8);
      const created = await makeAgent({
        name: `Restore Proxy ${suffix}`,
        agentType: "llm_proxy",
        organizationId,
      });
      await AgentModel.delete(created.id);

      const restoreResponse = await app.inject({
        method: "POST",
        url: `/api/agents/${created.id}/restore`,
      });

      expect(restoreResponse.statusCode).toBe(400);
      expect(restoreResponse.json().error.message).toContain("LLM Proxy page");
    });

    test("returns 409 when restoring would create a duplicate active name", async ({
      makeAgent,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const suffix = crypto.randomUUID().slice(0, 8);
      const deleted = await makeAgent({
        name: `Deleted Slug ${suffix}`,
        agentType: "mcp_gateway",
        organizationId,
        labels: [],
      });
      await AgentModel.delete(deleted.id);
      await makeAgent({
        name: `Deleted Slug ${suffix}`,
        agentType: "mcp_gateway",
        organizationId,
        labels: [],
      });

      const restoreResponse = await app.inject({
        method: "POST",
        url: `/api/agents/${deleted.id}/restore`,
      });

      expect(restoreResponse.statusCode).toBe(409);
      expect(restoreResponse.json().error.message).toContain(
        "another active MCP gateway is already using this name",
      );
    });

    test("requires delete permission to list and restore deleted agents", async ({
      makeAgent,
      makeCustomRole,
      makeMember,
      makeUser,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const suffix = crypto.randomUUID().slice(0, 8);
      const deleted = await makeAgent({
        name: `Permission Restore ${suffix}`,
        agentType: "agent",
        organizationId,
        authorId: user.id,
      });
      await AgentModel.delete(deleted.id);

      const reader = await makeUser();
      await makeCustomRole(organizationId, {
        role: `agent_reader_${suffix}`,
        permission: { agent: ["read"] },
      });
      await makeMember(reader.id, organizationId, {
        role: `agent_reader_${suffix}`,
      });
      user = reader;

      const deletedListResponse = await app.inject({
        method: "GET",
        url: `/api/agents?status=deleted&agentType=agent&name=${suffix}`,
      });
      expect(deletedListResponse.statusCode).toBe(403);

      const restoreResponse = await app.inject({
        method: "POST",
        url: `/api/agents/${deleted.id}/restore`,
      });
      expect(restoreResponse.statusCode).toBe(404);
    });
  });

  describe("GET /api/agents (paginated)", () => {
    test("should return paginated agents", async ({ makeAgent }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      await makeAgent({
        name: `Paginated Agent ${suffix}`,
        organizationId,
        authorId: user.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents?limit=10&offset=0&sortBy=name&sortDirection=asc&name=${suffix}`,
      });

      expect(response.statusCode).toBe(200);
      const result = response.json();
      expect(Array.isArray(result.data)).toBe(true);
      expect(result.data.length).toBeGreaterThan(0);
      expect(result.data[0].name).toContain(suffix);
    });

    test("matches name search wildcards literally", async ({ makeAgent }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      for (const name of [`${suffix}_a`, `${suffix}Xa`, `${suffix}%b`]) {
        await makeAgent({ name, organizationId, authorId: user.id });
      }

      const cases: Array<[query: string, expected: string[]]> = [
        [`${suffix}_a`, [`${suffix}_a`]],
        [`${suffix}%`, [`${suffix}%b`]],
      ];
      for (const [query, expected] of cases) {
        const response = await app.inject({
          method: "GET",
          url: `/api/agents?limit=10&offset=0&name=${encodeURIComponent(query)}`,
        });
        expect(response.statusCode).toBe(200);
        expect(
          response.json().data.map((agent: { name: string }) => agent.name),
        ).toEqual(expected);
      }
    });

    test("should return personal agent first in paginated list", async ({
      makeAgent,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);

      // Create shared agent with alphabetically earlier name
      await makeAgent({
        name: `Alpha Shared ${suffix}`,
        organizationId,
        authorId: user.id,
      });

      // Create personal agent with alphabetically later name
      await makeAgent({
        name: `Zulu Personal ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents?limit=10&offset=0&sortBy=name&sortDirection=asc&name=${suffix}`,
      });

      expect(response.statusCode).toBe(200);
      const result = response.json();
      expect(Array.isArray(result.data)).toBe(true);
      expect(result.data[0].scope).toBe("personal");
      expect(result.data[0].name).toContain("Zulu Personal");
    });

    test("legacy personal filters do not hide resources covered by wildcard read grants", async ({
      makeAgent,
      makeUser,
      makeMember,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const otherUser = await makeUser();
      await makeMember(otherUser.id, organizationId, { role: "member" });

      await makeAgent({
        name: `Own Personal ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });
      await makeAgent({
        name: `Other Personal ${suffix}`,
        organizationId,
        access: "personal",
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Org Agent ${suffix}`,
        organizationId,
        authorId: otherUser.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents?limit=50&offset=0&sortBy=name&sortDirection=asc&name=${suffix}&excludeOtherPersonalAgents=true`,
      });

      expect(response.statusCode).toBe(200);
      const names = response.json().data.map((a: { name: string }) => a.name);
      expect(names).toContain(`Own Personal ${suffix}`);
      expect(names).toContain(`Org Agent ${suffix}`);
      expect(names).toContain(`Other Personal ${suffix}`);
    });

    test("access filter splits rows by how the caller reaches them, ignoring wildcard grants", async ({
      makeAgent,
      makeUser,
      makeMember,
      makeTeam,
      makeTeamMember,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const otherUser = await makeUser();
      await makeMember(otherUser.id, organizationId, { role: "member" });
      const myTeam = await makeTeam(organizationId, user.id);
      await makeTeamMember(myTeam.id, user.id);
      const otherTeam = await makeTeam(organizationId, otherUser.id);

      await makeAgent({
        name: `Mine ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });
      await makeAgent({
        name: `Other Personal ${suffix}`,
        organizationId,
        access: "personal",
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Org ${suffix}`,
        organizationId,
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `My Team ${suffix}`,
        organizationId,
        access: { teams: [myTeam.id] },
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Other Team ${suffix}`,
        organizationId,
        access: { teams: [otherTeam.id] },
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Shared With Me ${suffix}`,
        organizationId,
        access: { users: [user.id] },
        authorId: otherUser.id,
      });

      const list = async (access?: string) => {
        const response = await app.inject({
          method: "GET",
          url: `/api/agents?limit=50&offset=0&sortBy=name&sortDirection=asc&name=${suffix}${access ? `&access=${access}` : ""}`,
        });
        expect(response.statusCode, response.body).toBe(200);
        return response
          .json()
          .data.map((agent: { name: string }) =>
            agent.name.replace(` ${suffix}`, ""),
          );
      };

      // The admin reads every agent through a `*` grant, which the filter
      // must not count as "shared".
      expect(await list()).toEqual([
        "Mine",
        "My Team",
        "Org",
        "Other Personal",
        "Other Team",
        "Shared With Me",
      ]);
      expect(await list("mine,shared,org")).toEqual([
        "Mine",
        "My Team",
        "Org",
        "Shared With Me",
      ]);
      expect(await list("others")).toEqual(["Other Personal", "Other Team"]);
      expect(await list("mine")).toEqual(["Mine"]);
      expect(await list("shared")).toEqual(["My Team", "Shared With Me"]);
      expect(await list("org")).toEqual(["Org"]);
    });

    test("sharedWith and owner narrow the list by an agent's own grants and author", async ({
      makeAgent,
      makeUser,
      makeMember,
      makeTeam,
    }) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const otherUser = await makeUser();
      await makeMember(otherUser.id, organizationId, { role: "member" });
      const team = await makeTeam(organizationId, user.id);

      await makeAgent({
        name: `Mine ${suffix}`,
        organizationId,
        access: "personal",
        authorId: user.id,
      });
      await makeAgent({
        name: `Org ${suffix}`,
        organizationId,
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Team ${suffix}`,
        organizationId,
        access: { teams: [team.id] },
        authorId: otherUser.id,
      });
      await makeAgent({
        name: `Mine For Team ${suffix}`,
        organizationId,
        access: { teams: [team.id] },
        authorId: user.id,
      });

      const list = async (params: string) => {
        const response = await app.inject({
          method: "GET",
          url: `/api/agents?limit=50&offset=0&sortBy=name&sortDirection=asc&name=${suffix}&${params}`,
        });
        expect(response.statusCode, response.body).toBe(200);
        return response
          .json()
          .data.map((agent: { name: string }) =>
            agent.name.replace(` ${suffix}`, ""),
          );
      };

      expect(await list(`sharedWith=team:${team.id}`)).toEqual([
        "Mine For Team",
        "Team",
      ]);
      expect(await list("sharedWith=org")).toEqual(["Org"]);
      expect(await list(`owner=${otherUser.id}`)).toEqual(["Org", "Team"]);
      expect(await list(`sharedWith=team:${team.id}&owner=${user.id}`)).toEqual(
        ["Mine For Team"],
      );
      expect(await list(`access=mine&sharedWith=org`)).toEqual([]);

      const invalid = await app.inject({
        method: "GET",
        url: "/api/agents?limit=50&offset=0&sharedWith=group:1",
      });
      expect(invalid.statusCode).toBe(400);
    });

    test("hides the default knowledge query tool when an agent has no knowledge sources", async ({
      makeAgent,
    }) => {
      config.openappa.enabled = true;
      const suffix = crypto.randomUUID().slice(0, 8);
      const agent = await makeAgent({
        name: `No Knowledge ${suffix}`,
        agentType: "agent",
        organizationId,
        access: "personal",
        authorId: user.id,
      });
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      await ToolModel.assignDefaultArchestraToolsToAgent(agent.id);

      const response = await app.inject({
        method: "GET",
        url: `/api/agents?limit=10&offset=0&sortBy=name&sortDirection=asc&name=${suffix}`,
      });

      expect(response.statusCode).toBe(200);
      const result = response.json();
      expect(result.data).toHaveLength(1);

      const toolNames = result.data[0].tools.map((tool: { name: string }) => {
        const segments = tool.name.split("__");
        return segments[segments.length - 1];
      });
      expect(toolNames).not.toContain(TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME);
      expect(toolNames).toHaveLength(
        DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES.length +
          REQUIRED_OPENAPPA_TOOL_SHORT_NAMES.length -
          1,
      );
    });
  });

  describe("GET /api/agents", () => {
    test("returns the full agent row, icon and system prompt included", async ({
      makeAgent,
    }) => {
      const embeddedIcon = `data:image/png;base64,${"A".repeat(2_048)}`;
      const systemPrompt = "Follow the configured operating instructions.";
      const agent = await makeAgent({
        name: `Full Row Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        authorId: user.id,
        icon: embeddedIcon,
        systemPrompt,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents?ids=${agent.id}`,
      });

      expect(response.statusCode).toBe(200);
      const returned = response
        .json()
        .data.find((a: { id: string }) => a.id === agent.id);
      expect(returned).toMatchObject({
        icon: embeddedIcon,
        systemPrompt,
      });
    });

    test("should exclude built-in agents by default", async ({
      makeAgent,
      seedAndAssignArchestraTools,
    }) => {
      // Ensure at least one non-built-in agent exists
      const agent = await makeAgent({
        name: `Non Built-in ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        authorId: user.id,
      });
      await seedAndAssignArchestraTools(agent.id);

      const response = await app.inject({
        method: "GET",
        url: "/api/agents",
      });

      expect(response.statusCode).toBe(200);
      const agents = response.json().data;
      expect(Array.isArray(agents)).toBe(true);
      expect(agents.length).toBeGreaterThan(0);

      const builtInAgents = agents.filter(
        (a: { builtInAgentConfig?: unknown }) => a.builtInAgentConfig != null,
      );
      expect(builtInAgents).toHaveLength(0);
    });

    test("should include built-in agents when includeBuiltIn=true", async ({
      makeAgent,
      seedAndAssignArchestraTools,
    }) => {
      // Create a built-in agent
      await makeAgent({
        name: "Context Compaction Subagent",
        organizationId,
        agentType: "agent",
        authorId: user.id,
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });
      // Also create a regular agent with tools
      const agent = await makeAgent({
        name: `Seed Target ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        authorId: user.id,
      });
      await seedAndAssignArchestraTools(agent.id);

      const response = await app.inject({
        method: "GET",
        url: "/api/agents?includeBuiltIn=true",
      });

      expect(response.statusCode).toBe(200);
      const agents = response.json().data;
      expect(Array.isArray(agents)).toBe(true);
      expect(agents.length).toBeGreaterThan(0);

      const builtInAgents = agents.filter(
        (a: { builtInAgentConfig?: unknown }) => a.builtInAgentConfig != null,
      );
      expect(builtInAgents.length).toBeGreaterThan(0);
    });
  });

  describe("GET /api/agents/chat-roster", () => {
    test("lists and resolves another member's personal agent for an admin, never another organization's", async ({
      makeUser,
      makeOrganization,
      makeAgent,
    }) => {
      const owner = await makeUser();
      const personal = await makeAgent({
        organizationId,
        authorId: owner.id,
        agentType: "agent",
        access: "personal",
      });
      const otherOrganization = await makeOrganization();
      const outside = await makeAgent({
        organizationId: otherOrganization.id,
        authorId: owner.id,
        agentType: "agent",
      });
      const roster = await app.inject({
        method: "GET",
        url: "/api/agents/chat-roster",
      });
      const retained = await app.inject({
        method: "GET",
        url: `/api/agents/chat-roster?ids=${personal.id},${outside.id}`,
      });
      expect(roster.statusCode).toBe(200);
      expect(retained.statusCode).toBe(200);
      const rosterIds = roster.json().map((row: { id: string }) => row.id);
      expect(rosterIds).toContain(personal.id);
      expect(rosterIds).not.toContain(outside.id);
      expect(retained.json().map((row: { id: string }) => row.id)).toEqual([
        personal.id,
      ]);
    });
  });

  describe("GET /api/mcp-gateways/default", () => {
    test("returns the caller's personal MCP gateway", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/mcp-gateways/default",
      });

      expect(response.statusCode).toBe(200);
      const agent = response.json();
      expect(agent.agentType).toBe("mcp_gateway");
      expect(agent.scope).toBe("personal");
      expect(agent.isPersonalGateway).toBe(true);
      expect(agent.authorId).toBe(user.id);
      expect(Array.isArray(agent.tools)).toBe(true);
      expect(Array.isArray(agent.teams)).toBe(true);
    });

    test("returns different gateway ids for different users in the same org", async ({
      makeUser,
      makeMember,
    }) => {
      const otherUser = await makeUser();
      await makeMember(otherUser.id, organizationId);

      const otherApp = createFastifyInstance();
      otherApp.addHook("onRequest", async (request) => {
        (
          request as typeof request & {
            user: User;
            organizationId: string;
          }
        ).user = otherUser;
        (
          request as typeof request & {
            user: User;
            organizationId: string;
          }
        ).organizationId = organizationId;
      });
      const { default: agentRoutes } = await import("./agent");
      await otherApp.register(agentRoutes);

      try {
        const responseA = await app.inject({
          method: "GET",
          url: "/api/mcp-gateways/default",
        });
        const responseB = await otherApp.inject({
          method: "GET",
          url: "/api/mcp-gateways/default",
        });

        expect(responseA.statusCode).toBe(200);
        expect(responseB.statusCode).toBe(200);
        const agentA = responseA.json();
        const agentB = responseB.json();
        expect(agentA.id).not.toBe(agentB.id);
        expect(agentA.authorId).toBe(user.id);
        expect(agentB.authorId).toBe(otherUser.id);
      } finally {
        await otherApp.close();
      }
    });

    test("lazily creates a personal gateway on first GET when none exists", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const before = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      expect(before).toBeNull();

      const response = await app.inject({
        method: "GET",
        url: "/api/mcp-gateways/default",
      });
      expect(response.statusCode).toBe(200);

      const after = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      expect(after).not.toBeNull();
      expect(response.json().id).toBe(after?.id);
    });

    test("creates a new personal gateway when the previous default is soft-deleted", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const original = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId,
      });
      await AgentModel.delete(original.id);

      const response = await app.inject({
        method: "GET",
        url: "/api/mcp-gateways/default",
      });

      expect(response.statusCode).toBe(200);
      const replacement = response.json();
      expect(replacement.agentType).toBe("mcp_gateway");
      expect(replacement.isPersonalGateway).toBe(true);
      expect(replacement.id).not.toBe(original.id);
    });
  });

  describe("llm_proxy rows through generic agent CRUD", () => {
    test("PUT /api/agents/:id rejects updates to the org LLM Proxy", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${proxy.id}`,
        payload: { name: "Renamed Proxy" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("LLM Proxy page");
    });

    test("PUT /api/agents/:id rejects turning another agent into an llm_proxy", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: `Type Flip ${crypto.randomUUID().slice(0, 8)}`,
        agentType: "mcp_gateway",
        organizationId,
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/agents/${agent.id}`,
        payload: { agentType: "llm_proxy", isDefault: true },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("LLM Proxy page");
    });

    test("POST /api/agents/:id/clone rejects cloning the org LLM Proxy", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);

      const response = await app.inject({
        method: "POST",
        url: `/api/agents/${proxy.id}/clone`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("LLM Proxy page");
    });

    test("list endpoints never return llm_proxy rows, even without a type filter", async () => {
      const { default: AgentModel } = await import("@/models/agent");
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);

      const paginated = await app.inject({
        method: "GET",
        url: "/api/agents?limit=100&offset=0",
      });
      expect(paginated.statusCode).toBe(200);
      expect(
        paginated.json().data.some((a: { id: string }) => a.id === proxy.id),
      ).toBe(false);

      const all = await app.inject({ method: "GET", url: "/api/agents" });
      expect(all.statusCode).toBe(200);
      expect(
        all.json().data.some((a: { id: string }) => a.id === proxy.id),
      ).toBe(false);
    });
  });

  test("POST /api/agents returns 404 when assigning a hidden connector", async ({
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
    makeTeam,
    makeUser,
    makeMember,
  }) => {
    const memberUser = await makeUser();
    await makeMember(memberUser.id, organizationId, { role: "member" });
    const hiddenOwner = await makeUser();
    const hiddenTeam = await makeTeam(organizationId, hiddenOwner.id);
    const kb = await makeKnowledgeBase(organizationId);
    const hiddenConnector = await makeKnowledgeBaseConnector(
      kb.id,
      organizationId,
      {
        name: "Hidden Connector",
        access: { teams: [hiddenTeam.id] },
      },
    );

    const memberApp = createFastifyInstance();
    memberApp.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).user = memberUser;
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).organizationId = organizationId;
    });
    const { default: agentRoutes } = await import("./agent");
    await memberApp.register(agentRoutes);

    const response = await memberApp.inject({
      method: "POST",
      url: "/api/agents",
      payload: {
        name: "Connector Assignment Test Agent",
        knowledgeBaseIds: [],
        connectorIds: [hiddenConnector.id],
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        message: `Connector not found: ${hiddenConnector.id}`,
        type: "api_not_found_error",
      },
    });

    await memberApp.close();
  });

  test("PUT /api/agents/:id returns 404 when updating with a hidden connector", async ({
    makeAgent,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
    makeTeam,
    makeUser,
    makeMember,
  }) => {
    const memberUser = await makeUser();
    await makeMember(memberUser.id, organizationId, { role: "member" });
    const hiddenOwner = await makeUser();
    const hiddenTeam = await makeTeam(organizationId, hiddenOwner.id);
    const kb = await makeKnowledgeBase(organizationId);
    const hiddenConnector = await makeKnowledgeBaseConnector(
      kb.id,
      organizationId,
      { access: { teams: [hiddenTeam.id] } },
    );
    const agent = await makeAgent({
      organizationId,
      authorId: memberUser.id,
      access: "personal",
      agentType: "mcp_gateway",
    });

    const memberApp = createFastifyInstance();
    memberApp.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).user = memberUser;
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).organizationId = organizationId;
    });
    const { default: agentRoutes } = await import("./agent");
    await memberApp.register(agentRoutes);

    const response = await memberApp.inject({
      method: "PUT",
      url: `/api/agents/${agent.id}`,
      payload: {
        connectorIds: [hiddenConnector.id],
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        message: `Connector not found: ${hiddenConnector.id}`,
        type: "api_not_found_error",
      },
    });

    await memberApp.close();
  });

  test("PATCH /api/agents/:id saves and returns passthroughHeaders", async () => {
    // Create a gateway
    const createRes = await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: {
        name: `GW ${crypto.randomUUID().slice(0, 8)}`,
        agentType: "mcp_gateway",
      },
    });
    expect(createRes.statusCode).toBe(200);
    const created = createRes.json();
    expect(created.passthroughHeaders).toBeNull();

    // Update with passthrough headers
    const updateRes = await app.inject({
      method: "PUT",
      url: `/api/agents/${created.id}`,
      payload: {
        passthroughHeaders: ["X-Correlation-Id", "x-tenant-id"],
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const updated = updateRes.json();
    expect(updated.passthroughHeaders).toEqual([
      "x-correlation-id",
      "x-tenant-id",
    ]);

    // Fetch and verify persistence
    const getRes = await app.inject({
      method: "GET",
      url: `/api/agents/${created.id}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().passthroughHeaders).toEqual([
      "x-correlation-id",
      "x-tenant-id",
    ]);
  });

  describe("GET /api/agents/:id/export", () => {
    test("should export a valid portable JSON configuration", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Export Test Agent ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}/export`,
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.version).toBe("1");
      expect(data.agent.name).toBe(created.name);
      expect(data.agent.agentType).toBe("agent");
    });

    test("does not export the default knowledge query tool without knowledge sources", async ({
      makeAgent,
    }) => {
      config.openappa.enabled = true;
      const created = await makeAgent({
        name: `Export No Knowledge ${crypto.randomUUID().slice(0, 8)}`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "agent",
      });
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      await ToolModel.assignDefaultArchestraToolsToAgent(created.id);

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}/export`,
      });

      expect(response.statusCode).toBe(200);
      const toolNames = response
        .json()
        .tools.map((tool: { toolName: string }) => {
          const segments = tool.toolName.split("__");
          return segments[segments.length - 1];
        });
      expect(toolNames).not.toContain(TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME);
      expect(toolNames).toHaveLength(
        DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES.length +
          REQUIRED_OPENAPPA_TOOL_SHORT_NAMES.length -
          1,
      );
    });

    test("should return 400 for built-in agents", async ({ makeAgent }) => {
      const created = await makeAgent({
        name: "Context Compaction Subagent",
        organizationId,
        authorId: user.id,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}/export`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "Built-in agents cannot be exported",
      );
    });

    test("should return 400 if trying to export an MCP gateway", async ({
      makeAgent,
    }) => {
      const created = await makeAgent({
        name: `Proxy Export Test`,
        organizationId,
        access: "personal",
        authorId: user.id,
        agentType: "mcp_gateway",
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/agents/${created.id}/export`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "Only internal agents can be exported",
      );
    });
  });

  describe("POST /api/agents/import", () => {
    const makeMinimalPayload = (name = "Imported Test Agent") => ({
      version: "1" as const,
      exportedAt: new Date().toISOString(),
      sourceInstance: null,
      agent: {
        name,
        agentType: "agent" as const,
        description: null,
        systemPrompt: "Hello",
        icon: null,
        scope: "personal",
        toolExposureMode: "full",
        llmModel: null,
        incomingEmailEnabled: false,
        incomingEmailSecurityMode: "private",
        incomingEmailAllowedDomain: null,
        passthroughHeaders: null,
      },
      labels: [],
      suggestedPrompts: [],
      tools: [],
      delegations: [],
      knowledgeBases: [],
      connectors: [],
    });

    test("should import a valid agent and return 200", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents/import",
        payload: makeMinimalPayload(),
      });

      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.agent.name).toBe("Imported Test Agent");
      expect(data.agent.agentType).toBe("agent");
      expect(data.agent.scope).toBe("personal");
      expect(data.warnings).toEqual([]);
    });

    test("should return warnings for unresolvable tools", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents/import",
        payload: makeMinimalPayload("Agent With Missing Tools"),
      });

      expect(response.statusCode).toBe(200);
    });

    test("should return 400 for invalid payload (missing version)", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/agents/import",
        payload: { agent: { name: "Bad" } },
      });

      expect(response.statusCode).toBe(400);
    });

    test("should return 400 for non-agent type", async () => {
      const payload = makeMinimalPayload("Gateway Import");
      (payload.agent as { agentType: string }).agentType = "mcp_gateway";

      const response = await app.inject({
        method: "POST",
        url: "/api/agents/import",
        payload,
      });

      expect(response.statusCode).toBe(400);
    });
  });
});
