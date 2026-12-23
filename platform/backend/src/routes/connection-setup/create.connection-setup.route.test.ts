import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  ConnectionSetupModel,
  LlmProviderApiKeyModel,
  OrganizationModel,
  VirtualApiKeyModel,
} from "@/models";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import { encodeGithubAppReference } from "@/services/github-app-copilot-token";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { CONNECTION_SETUP_MAX_SKILLS, type User } from "@/types";

vi.mock("@/auth");

// cacheManager needs a live PostgreSQL connection that PGlite tests don't
// have; back it with the canonical Map-backed fake from
// src/__mocks__/cache-manager.ts (reset before every test).
vi.mock("@/cache-manager");

import { userHasPermission } from "@/auth";

const mockUserHasPermission = vi.mocked(userHasPermission);

describe("POST /api/connection-setups", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  test("a member's entire skill selection must be readable on both marketplace paths", async ({
    makeSkill,
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    const author = await makeUser();
    await makeMember(author.id, organizationId);
    const team = await makeTeam(organizationId, user.id);
    await makeTeamMember(team.id, user.id);
    const own = await makeSkill(organizationId, { authorId: user.id });
    const shared = await makeSkill(organizationId, {
      authorId: author.id,
      access: { teams: [team.id] },
    });
    const personal = await makeSkill(organizationId, { authorId: author.id });
    for (const clientId of ["chatgpt", "claude-code"]) {
      const create = (skillIds: string[]) =>
        app.inject({
          method: "POST",
          url: "/api/connection-setups",
          payload: {
            clientId,
            baseUrl: "http://localhost:9000/v1",
            skills: { skillIds, ttlDays: null },
          },
        });
      const allowed = await create([own.id, shared.id]);
      expect(allowed.statusCode, allowed.body).toBe(200);
      const mixed = await create([own.id, personal.id]);
      expect(mixed.statusCode, mixed.body).toBe(404);
      const missing = await create([randomUUID()]);
      expect(mixed.json()).toEqual(missing.json());
    }
  });

  test("Grok delivers authorized shared skills without native plugin registration", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, {
      authorId: user.id,
      access: "org",
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "grok-build",
        baseUrl: "http://localhost:9000/v1",
        skills: { skillIds: [skill.id], ttlDays: null },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const token = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(token);
    expect(setup?.clientId).toBe("grok-build");
    expect(setup?.includeSkills).toBe(true);
    const script = await app.inject({
      method: "GET",
      url: `/api/connection-setups/script/${token}`,
    });
    expect(script.statusCode, script.body).toBe(200);
    expect(script.body).toContain("/skills/marketplace.git");
    expect(script.body).toContain("syncGrokSkills");
  });

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organizationId);
    mockUserHasPermission.mockReset();
    mockUserHasPermission.mockResolvedValue(true);

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organizationId;
      (request as typeof request & { user: User }).user = user;
    });

    const { default: connectionSetupRoutes } =
      await import("./connection-setup.routes");
    await app.register(connectionSetupRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("rejects a setup with no sections selected", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: { clientId: "claude-code", baseUrl: "http://localhost:9000/v1" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("at least one");
  });

  test("stores whether the skill and plugin lists were left on their defaults", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, {
      authorId: user.id,
      access: "org",
    });
    const create = async (payload: Record<string, unknown>) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "claude-code",
          baseUrl: "http://localhost:9000/v1",
          skills: { skillIds: [skill.id], ttlDays: null },
          ...payload,
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      return ConnectionSetupModel.findById(response.json().id);
    };
    expect(await create({ skillsDefault: true })).toMatchObject({
      skillsDefault: true,
      pluginsDefault: false,
    });
    expect(await create({})).toMatchObject({
      skillsDefault: false,
      pluginsDefault: false,
    });
  });

  test("Grok defaults to native subscription without an organization provider key and requires platform attribution", async () => {
    const selection = {
      clientId: "grok-build",
      platform: "windows",
      baseUrl: "http://localhost:9000/v1",
      provider: "xai",
    };
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: selection,
    });
    expect(response.statusCode, response.body).toBe(200);
    const token = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(token);
    expect(setup?.proxyAuth).toBe("native-session");
    expect(setup?.virtualApiKeyId).toBeTruthy();
    const script = await app.inject({
      method: "GET",
      url: `/api/connection-setups/script/${token}`,
    });
    expect(script.statusCode, script.body).toBe(200);
    expect(script.body).toContain("archNodeScript");
    const optedOut = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: { ...selection, attributePassthrough: false },
    });
    expect(optedOut.statusCode).toBe(400);
    mockUserHasPermission.mockImplementation(
      async (_user, _org, resource) => resource !== "llmVirtualKey",
    );
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: selection,
    });
    expect(forbidden.statusCode, forbidden.body).toBe(403);
  });

  test("refuses Grok native-session setup when SuperGrok is turned off, while still allowing API-key passthrough", async () => {
    await OrganizationModel.patch(organizationId, {
      modelProviderOverrides: {
        xai: { plans: { personal: { hidden: true } } },
      },
    });

    const nativeSetup = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "grok-build",
        platform: "macos",
        baseUrl: "http://localhost:9000/v1",
        provider: "xai",
        proxyAuth: "native-session",
      },
    });
    expect(nativeSetup.statusCode, nativeSetup.body).toBe(400);
    expect(nativeSetup.json().error.message).toContain(
      "SuperGrok is turned off",
    );

    const passthroughSetup = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "grok-build",
        platform: "macos",
        baseUrl: "http://localhost:9000/v1",
        provider: "xai",
        proxyAuth: "provider-key",
      },
    });
    expect(passthroughSetup.statusCode, passthroughSetup.body).toBe(200);
  });

  test("refuses Claude Desktop subscription passthrough when Claude Code is turned off, while still allowing virtual-key setup", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await OrganizationModel.patch(organizationId, {
      modelProviderOverrides: {
        anthropic: { plans: { personal: { hidden: true } } },
      },
    });

    const passthrough = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-desktop",
        platform: "macos",
        baseUrl: "http://localhost:9000/v1",
        provider: "anthropic",
        proxyAuth: "provider-key",
        model: "claude-haiku-4-5-20251001",
      },
    });
    expect(passthrough.statusCode, passthrough.body).toBe(400);
    expect(passthrough.json().error.message).toContain(
      "Claude Code is turned off",
    );

    const secret = await makeSecret({
      secret: { apiKey: "sk-ant-api03-company-key" },
    });
    await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "anthropic",
      name: "Company Anthropic Key",
    });

    const virtualKey = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-desktop",
        platform: "macos",
        baseUrl: "http://localhost:9000/v1",
        provider: "anthropic",
        proxyAuth: "virtual-key",
        model: "claude-haiku-4-5-20251001",
      },
    });
    expect(virtualKey.statusCode, virtualKey.body).toBe(200);
  });

  test.each([
    { clientId: "codex", provider: "xai" },
    { clientId: "grok-build", provider: "openai" },
  ])(
    "native subscription rejects mismatched client/provider %j",
    async (selection) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          ...selection,
          baseUrl: "http://localhost:9000/v1",
          proxyAuth: "native-session",
        },
      });
      expect(response.statusCode, response.body).toBe(400);
    },
  );

  test.each([
    { provider: "openai" },
    { mcpGatewayId: "00000000-0000-4000-8000-000000000001" },
    {
      provider: "anthropic",
      mcpGatewayId: "00000000-0000-4000-8000-000000000001",
    },
    {
      provider: "openai",
      mcpGatewayId: "00000000-0000-4000-8000-000000000001",
      pluginIds: ["00000000-0000-4000-8000-000000000002"],
    },
  ])(
    "rejects incomplete or unsupported Pi configuration: %j",
    async (selection) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "pi",
          baseUrl: "http://localhost:9000/v1",
          ...selection,
        },
      });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.message).toContain("Pi requires");
    },
  );

  test("Pi refuses unattributed passthrough instead of silently omitting its platform key", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const payload = {
      clientId: "pi",
      baseUrl: "http://localhost:9000/v1",
      mcpGatewayId: gateway.id,
      provider: "openai",
      proxyAuth: "provider-key",
    };
    const optedOut = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: { ...payload, attributePassthrough: false },
    });
    expect(optedOut.statusCode).toBe(400);
    mockUserHasPermission.mockImplementation(
      async (_user, _org, resource) => resource !== "llmVirtualKey",
    );
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload,
    });
    expect(forbidden.statusCode, forbidden.body).toBe(403);
  });

  test.for(["linux", "windows"] as const)(
    "Pi %s passthrough creates a platform key and renders the guarded setup",
    async (platform, { makeAgent }) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "pi",
          platform,
          baseUrl: "http://localhost:9000/v1",
          mcpGatewayId: gateway.id,
          provider: "openai",
          proxyAuth: "provider-key",
          model: "test-model",
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const token = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(token);
      expect(setup?.virtualApiKeyId).toBeTruthy();
      const script = await app.inject({
        method: "GET",
        url: `/api/connection-setups/script/${token}`,
      });
      expect(script.statusCode, script.body).toBe(200);
      const payload =
        platform === "windows"
          ? Buffer.from(
              script.body.match(
                /^\$archNodeScript = '([A-Za-z0-9+/=]+)'/m,
              )?.[1] ?? "",
              "base64",
            ).toString("utf8")
          : script.body;
      expect(payload).toContain("attributionKey");
      expect(payload).toContain("--extension");
      if (platform === "windows") {
        expect(script.body).toContain("& node $archNodePath");
        expect(script.body).not.toContain("node -e");
      } else {
        expect(script.body).toContain("arcpi");
      }
    },
  );

  test.for([undefined, "gpt-5.5"])(
    "Pi resolves an omitted model from its bound key catalog and preserves explicit %s",
    async (selectedModel, { makeAgent, makeLlmProviderApiKey, makeSecret }) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      const secret = await makeSecret();
      const key = await makeLlmProviderApiKey(organizationId, secret.id, {
        provider: "openai",
        isPrimary: true,
      });
      for (const modelId of [
        "gpt-5.5",
        "openai:gpt-6-sol",
        "openai:gpt-6.1-sol",
      ]) {
        const model = await ModelModel.create({
          provider: "openai",
          modelId,
          externalId: modelId,
          inputModalities: ["text"],
          outputModalities: ["text"],
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
          model.id,
        ]);
      }
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "pi",
          baseUrl: "http://localhost:9000/v1",
          mcpGatewayId: gateway.id,
          provider: "openai",
          proxyAuth: "virtual-key",
          model: selectedModel,
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const token = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(token);
      expect(setup?.model).toBe(selectedModel ?? "openai:gpt-6.1-sol");
      const script = await app.inject({
        method: "GET",
        url: `/api/connection-setups/script/${token}`,
      });
      expect(script.statusCode, script.body).toBe(200);
      expect(script.body).toContain("arcpi");
      expect(script.body).toContain(selectedModel ?? "openai:gpt-6.1-sol");
    },
  );

  test.for([
    { provider: undefined, model: undefined, expected: "openai" },
    { provider: undefined, model: "openai-test-model", expected: "openai" },
    {
      provider: "anthropic",
      model: "anthropic-test-model",
      expected: "anthropic",
    },
    {
      provider: undefined,
      model: "anthropic-test-model",
      expected: "anthropic",
    },
    { provider: "anthropic", model: undefined, expected: "anthropic" },
    { provider: "anthropic", model: "openai-test-model", expected: null },
  ] as const)(
    "Pi primary setup preserves its authorized selection: %j",
    async (selection, { makeAgent, makeSecret, makeLlmProviderApiKey }) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      for (const provider of ["openai", "anthropic"] as const) {
        const secret = await makeSecret();
        const key = await makeLlmProviderApiKey(organizationId, secret.id, {
          provider,
          isPrimary: true,
        });
        const model = await ModelModel.create({
          provider,
          modelId: `${provider}-test-model`,
          externalId: `${provider}-test-model`,
          inputModalities: ["text"],
          outputModalities: ["text"],
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
          model.id,
        ]);
      }
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "pi",
          baseUrl: "http://localhost:9000/v1",
          mcpGatewayId: gateway.id,
          proxyAuth: "primary-providers",
          provider: selection.provider,
          model: selection.model,
        },
      });
      if (!selection.expected) {
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().error.message).toContain(
          "Choose a model served by Pi",
        );
        return;
      }
      expect(response.statusCode, response.body).toBe(200);
      const token = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(token);
      expect(setup?.proxyAuth).toBe("primary-providers");
      expect(setup?.provider).toBe(selection.expected);
      expect(setup?.model).toBe(`${selection.expected}-test-model`);
      const script = await app.inject({
        method: "GET",
        url: `/api/connection-setups/script/${token}`,
      });
      expect(script.statusCode, script.body).toBe(200);
      expect(script.body).toContain("/unified-model");
      expect(script.body).toContain("anthropic-test-model");
      expect(script.body).toContain("openai-test-model");
      expect(script.body).toContain("arcpi");
    },
  );

  test("Pi rejects a model served only by another visible key", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    for (const [isPrimary, modelId] of [
      [true, "gpt-4o"],
      [false, "gpt-6.1-sol"],
    ] as const) {
      const secret = await makeSecret();
      const key = await makeLlmProviderApiKey(organizationId, secret.id, {
        provider: "openai",
        isPrimary,
      });
      const model = await ModelModel.create({
        provider: "openai",
        modelId,
        externalId: modelId,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        model.id,
      ]);
    }
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "pi",
        baseUrl: "http://localhost:9000/v1",
        mcpGatewayId: gateway.id,
        provider: "openai",
        proxyAuth: "primary-providers",
        model: "gpt-6.1-sol",
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.message).toContain("configured provider key");
  });

  test("OpenCode primary routing provisions all accessible primaries without a selected provider", async ({
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const secret = await makeSecret();
    for (const [provider, extra] of [
      ["anthropic", {}],
      ["vllm", { baseUrl: "https://models.example/v1" }],
      ["ollama", {}],
    ] as const) {
      const key = await makeLlmProviderApiKey(organizationId, secret.id, {
        provider,
        isPrimary: true,
        ...extra,
      });
      const model = await ModelModel.create({
        provider,
        modelId: `${provider}-model`,
        externalId: `${provider}-model`,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        model.id,
      ]);
    }
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "opencode",
        baseUrl: "http://localhost:9000/v1",
        proxyAuth: "primary-providers",
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.proxyAuth).toBe("primary-providers");
    expect(setup?.virtualApiKeyId).toBeTruthy();
    const mappings = await VirtualApiKeyModel.getProviderApiKeys(
      setup?.virtualApiKeyId as string,
    );
    expect(mappings.map((key) => key.provider).sort()).toEqual([
      "anthropic",
      "ollama",
      "vllm",
    ]);
    const script = await app.inject({
      method: "GET",
      url: `/api/connection-setups/script/${rawToken}`,
    });
    expect(script.statusCode).toBe(200);
    // Anthropic maps onto OpenCode's own provider and vLLM onto a managed
    // Unified Model API provider. Ollama has neither, so the installer names
    // it instead of adding a provider.
    expect(script.body).toContain('"anthropic":["anthropic-model"]');
    expect(script.body).toContain('"archestra-anthropic":"anthropic"');
    expect(script.body).toContain('"archestra-vllm":["vllm-model"]');
    expect(script.body).not.toContain("archestra-ollama");
    expect(script.body).toMatch(/"unsupported":\["Test API Key [0-9a-f]{8}"\]/);
    expect(script.body).toContain("opencode-primary.key");
  });

  test("re-running OpenCode primary setup drops a Microsoft 365 Copilot mapping left by an older key", async ({
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const secret = await makeSecret();
    const anthropic = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "anthropic",
      isPrimary: true,
    });
    const copilot = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "microsoft-365-copilot",
      isPrimary: true,
    });
    const model = await ModelModel.create({
      provider: "anthropic",
      modelId: "claude-test",
      externalId: "claude-test",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(anthropic.id, [
      model.id,
    ]);
    // The key an earlier release created, still mapped to both providers.
    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      authorId: user.id,
      scope: "personal",
      name: "OpenCode primary providers",
      providerApiKeys: [
        { provider: "anthropic", providerApiKeyId: anthropic.id },
        { provider: "microsoft-365-copilot", providerApiKeyId: copilot.id },
      ],
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "opencode",
        baseUrl: "http://localhost:9000/v1",
        proxyAuth: "primary-providers",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.virtualApiKeyId).toBe(virtualKey.id);
    expect(
      (await VirtualApiKeyModel.getProviderApiKeys(virtualKey.id)).map(
        (key) => key.provider,
      ),
    ).toEqual(["anthropic"]);
    const script = await app.inject({
      method: "GET",
      url: `/api/connection-setups/script/${rawToken}`,
    });
    expect(script.statusCode, script.body).toBe(200);
    expect(script.body).toContain('"anthropic":["claude-test"]');
    expect(script.body).not.toContain("microsoft-365-copilot");
  });

  test("OpenCode setup creation fails when no primary provider has a tool-capable model", async ({
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const key = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "anthropic", isPrimary: true },
    );
    const model = await ModelModel.create({
      provider: "anthropic",
      modelId: "claude-no-tools",
      externalId: "claude-no-tools",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: false,
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    for (const payload of [
      { proxyAuth: "primary-providers" },
      { proxyAuth: "virtual-key", provider: "anthropic" },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "opencode",
          baseUrl: "http://localhost:9000/v1",
          ...payload,
        },
      });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.message).toContain(
        "No model from the selected providers can run in OpenCode",
      );
    }
    expect(
      await db
        .select()
        .from(schema.connectionSetupsTable)
        .where(eq(schema.connectionSetupsTable.organizationId, organizationId)),
    ).toEqual([]);
  });

  test("primary routing is limited to supported clients and requires virtual-key creation permission", async () => {
    const request = {
      baseUrl: "http://localhost:9000/v1",
      proxyAuth: "primary-providers",
    };
    for (const clientId of [
      "claude-code",
      "claude-desktop",
      "codex",
      "copilot-cli",
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: { ...request, clientId },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "only supported for OpenCode, Kilo Code, Cursor and Pi",
      );
    }
    mockUserHasPermission.mockImplementation(
      async (_user, _org, resource) => resource !== "llmVirtualKey",
    );
    for (const clientId of ["opencode", "kilo"]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/connection-setups",
            payload: { ...request, clientId },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  test("provider alone opts the LLM Proxy in; llmProxyId alone selects nothing", async () => {
    // `provider` opts the proxy in — the org's single LLM Proxy is resolved
    // server-side, so no llmProxyId is needed in the payload.
    const providerOnly = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        provider: "anthropic",
      },
    });
    expect(providerOnly.statusCode).toBe(200);
    const rawToken = providerOnly
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    const { AgentModel } = await import("@/models");
    const singleton = await AgentModel.getOrgLlmProxy(organizationId);
    expect(setup?.llmProxyId).toBe(singleton.id);

    // llmProxyId is ignored: alone it selects nothing, so the request 400s.
    const proxyOnly = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: singleton.id,
      },
    });
    expect(proxyOnly.statusCode).toBe(400);
    expect(proxyOnly.json().error.message).toContain("at least one");
  });

  test("a caller-supplied llmProxyId is ignored in favor of the org's single proxy", async ({
    makeAgent,
  }) => {
    const impostor = await makeAgent({
      organizationId,
      agentType: "llm_proxy",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: impostor.id,
        provider: "anthropic",
        attributePassthrough: false,
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    const { AgentModel } = await import("@/models");
    const singleton = await AgentModel.getOrgLlmProxy(organizationId);
    expect(setup?.llmProxyId).toBe(singleton.id);
    expect(setup?.llmProxyId).not.toBe(impostor.id);
  });

  test("403s a proxy setup without llmProxy read access", async () => {
    mockUserHasPermission.mockImplementation(
      async (_userId, _orgId, resource) => resource !== "llmProxy",
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        provider: "anthropic",
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("llmProxy:read");
  });

  test("Antigravity takes skills but no provider, and has no setup script", async ({
    makeSkill,
    makeAgent,
  }) => {
    const skill = await makeSkill(organizationId, {
      authorId: user.id,
      access: "org",
    });
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    const create = (sections: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "antigravity",
          baseUrl: "http://localhost:9000/v1",
          skills: { skillIds: [skill.id], ttlDays: null },
          ...sections,
        },
      });

    // It can send only a key of Archestra's to its gateway.
    const routed = await create({ llmProxyId: proxy.id, provider: "gemini" });
    expect(routed.statusCode, routed.body).toBe(400);
    expect(routed.json().error.message).toContain("virtual key only");

    const created = await create({});
    expect(created.statusCode, created.body).toBe(200);
    const token = created
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const script = await app.inject({
      method: "GET",
      url: `/api/connection-setups/script/${token}`,
    });
    expect(script.statusCode).toBe(400);
    expect(script.body).toContain("archestra connect antigravity");
  });

  test("rejects a provider the client cannot speak to", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "openai",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("not supported");
  });

  test("rejects a baseUrl outside the deployment's allowed endpoints", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "https://attacker.example.com/v1",
        mcpGatewayId: gateway.id,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("not an allowed");
  });

  test("allowlist: normalizes and matches exact URLs, not just hosts", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const post = (baseUrl: string) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: { clientId: "claude-code", baseUrl, mcpGatewayId: gateway.id },
      });

    // localhost: only "" or "/v1" paths, trailing slashes tolerated
    expect((await post("http://localhost:9000/v1/")).statusCode).toBe(200);
    expect((await post("http://localhost:9000")).statusCode).toBe(200);
    expect(
      (await post("http://localhost:9000/v1$(touch /tmp/pwned)")).statusCode,
    ).toBe(400);
    expect((await post("http://localhost:9000/v1/extra")).statusCode).toBe(400);
    // query strings and fragments never pass
    expect((await post("http://localhost:9000/v1?x=1")).statusCode).toBe(400);
    // same host as an allowed source but with a smuggled path is rejected
    expect(
      (await post("https://allowed.example.com/v1/../evil")).statusCode,
    ).toBe(400);
  });

  test("allowlist: accepts the origin the browser reached the app on (Origin header)", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const post = (baseUrl: string, origin?: string) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        headers: origin ? { origin } : {},
        payload: { clientId: "claude-code", baseUrl, mcpGatewayId: gateway.id },
      });

    // the zero-config path: the page derives its endpoint from
    // window.location.origin, which only the request itself can vouch for
    const origin = "https://selfhosted.example.com";
    expect((await post(`${origin}/v1`, origin)).statusCode).toBe(200);
    expect((await post(origin, origin)).statusCode).toBe(200);
    const created = await post(`${origin}/v1`, origin);
    expect(created.json().command).toContain(
      `${origin}/api/connection-setups/script/`,
    );

    // only the exact ""/"/v1" paths are trusted at origin level
    expect((await post(`${origin}/v1/evil`, origin)).statusCode).toBe(400);
    // a different origin than the one the browser used never passes
    expect(
      (await post("https://other.example.com/v1", origin)).statusCode,
    ).toBe(400);
    // port counts as part of the origin
    expect((await post(`${origin}:8443/v1`, origin)).statusCode).toBe(400);
    // a forged Origin header carrying a path is not origin-shaped — rejected
    expect((await post(`${origin}/app/v1`, `${origin}/app`)).statusCode).toBe(
      400,
    );
    // no Origin header, no origin-level trust
    expect((await post(`${origin}/v1`)).statusCode).toBe(400);
  });

  test("allowlist: accepts the in-cluster internal API base URL", async ({
    makeAgent,
  }) => {
    vi.stubEnv(
      "ARCHESTRA_INTERNAL_API_BASE_URL",
      "http://archestra.default.svc:9000",
    );
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://archestra.default.svc:9000/v1",
        mcpGatewayId: gateway.id,
      },
    });
    expect(response.statusCode).toBe(200);
  });

  test("allowlist: accepts admin-curated org connection URLs incl. /v1 suffix", async ({
    makeAgent,
  }) => {
    const { OrganizationModel } = await import("@/models");
    await OrganizationModel.patch(organizationId, {
      connectionBaseUrls: [
        {
          url: "https://api.acme-corp.example.com",
          description: "",
          isDefault: false,
          visible: true,
        },
      ],
    });
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "https://api.acme-corp.example.com/v1",
        mcpGatewayId: gateway.id,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().command).toContain(
      "https://api.acme-corp.example.com/api/connection-setups/script/",
    );
  });

  test("404s a gateway from another organization without leaking it", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const otherOrg = await makeOrganization();
    const foreignGateway = await makeAgent({
      organizationId: otherOrg.id,
      agentType: "mcp_gateway",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        mcpGatewayId: foreignGateway.id,
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("MCP gateway not found");
  });

  test("403s skills inclusion without skill admin", async () => {
    mockUserHasPermission.mockImplementation(
      async (_userId, _orgId, resource) => resource !== "skill",
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        skills: {
          skillIds: ["3e0c8d4e-7a8b-4f43-9e1d-2f56a1b6c7d8"],
          ttlDays: 30,
        },
      },
    });

    expect(response.statusCode).toBe(403);
  });

  test("creates the setup, the one-liner command, and the personal virtual key", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
      name: "Prod Gateway",
    });
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    await makeLlmProviderApiKey(organizationId, (await makeSecret()).id, {
      provider: "anthropic",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        mcpGatewayId: gateway.id,
        llmProxyId: proxy.id,
        provider: "anthropic",
        proxyAuth: "virtual-key",
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.command).toMatch(
      /^curl -fsSL 'http:\/\/localhost:9000\/api\/connection-setups\/script\/archestra_con_[A-Za-z0-9_-]+' \| bash$/,
    );
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    // command contains the raw token, which is never persisted
    const rawToken = body.command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.id).toBe(body.id);
    expect(setup?.tokenHash).not.toContain(rawToken);

    // a personal virtual key was silently provisioned for the user
    expect(setup?.virtualApiKeyId).toBeTruthy();
    const virtualKey = await VirtualApiKeyModel.findById(
      setup?.virtualApiKeyId as string,
    );
    expect(virtualKey?.scope).toBe("personal");
    expect(virtualKey?.authorId).toBe(user.id);
  });

  test("virtual-key mode 400s when no provider API key is configured; passthrough doesn't need one", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const virtualKeyMode = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "anthropic",
        proxyAuth: "virtual-key",
      },
    });
    expect(virtualKeyMode.statusCode).toBe(400);
    expect(virtualKeyMode.json().error.message).toContain(
      "No anthropic API key",
    );

    // provider-key passthrough with attribution off: nothing to provision
    const passthrough = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "anthropic",
        attributePassthrough: false,
      },
    });
    expect(passthrough.statusCode).toBe(200);
    const rawToken = passthrough
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.proxyAuth).toBe("provider-key");
    expect(setup?.virtualApiKeyId).toBeNull();
  });

  for (const [clientId, platform] of [
    ["claude-code", "macos"],
    ["claude-desktop", "macos"],
    ["claude-desktop", "windows"],
    ["claude-desktop", "linux"],
    ["opencode", "macos"],
    ["opencode", "windows"],
  ] as const) {
    test(`${clientId} ${platform} anthropic passthrough provisions an attribution key by default`, async ({
      makeAgent,
    }) => {
      const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId,
          platform,
          baseUrl: "http://localhost:9000/v1",
          llmProxyId: proxy.id,
          provider: "anthropic",
        },
      });
      expect(response.statusCode).toBe(200);
      const rawToken = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(rawToken);
      expect(setup?.proxyAuth).toBe("provider-key");
      expect(setup?.virtualApiKeyId).not.toBeNull();
      const attributionKey = await VirtualApiKeyModel.findById(
        setup?.virtualApiKeyId as string,
      );
      expect(attributionKey?.keyType).toBe("passthrough");
      expect(attributionKey?.authorId).toBe(user.id);
    });
  }

  test("codex openai passthrough provisions an attribution key by default (mirrors Claude Code)", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "codex",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "openai",
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    // Codex keeps its own OpenAI key (provider-key mode); the passthrough key
    // rides in the otherwise-null virtualApiKeyId column, just like Claude Code.
    expect(setup?.proxyAuth).toBe("provider-key");
    expect(setup?.virtualApiKeyId).not.toBeNull();
    const attributionKey = await VirtualApiKeyModel.findById(
      setup?.virtualApiKeyId as string,
    );
    expect(attributionKey?.keyType).toBe("passthrough");
    expect(attributionKey?.authorId).toBe(user.id);
  });

  test("kimi-code passthrough provisions an attribution key and the provider's default model", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    const create = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "kimi-code",
          baseUrl: "http://localhost:9000/v1",
          llmProxyId: proxy.id,
          ...payload,
        },
      });

    const response = await create({ provider: "kimi-code" });
    expect(response.statusCode, response.body).toBe(200);
    const setup = await ConnectionSetupModel.findByToken(
      response.json().command.match(/script\/([^']+)'/)?.[1] as string,
    );
    // Kimi Code keeps the person's own Kimi Code key; the passthrough key
    // only attributes requests, as for Claude Code.
    expect(setup?.proxyAuth).toBe("provider-key");
    expect(setup?.model).toBe("k3.1-pro");
    const attributionKey = await VirtualApiKeyModel.findById(
      setup?.virtualApiKeyId as string,
    );
    expect(attributionKey?.keyType).toBe("passthrough");

    const chosen = await create({ provider: "kimi", model: "kimi-k3" });
    expect(chosen.statusCode, chosen.body).toBe(200);
    expect(
      (
        await ConnectionSetupModel.findByToken(
          chosen.json().command.match(/script\/([^']+)'/)?.[1] as string,
        )
      )?.model,
    ).toBe("kimi-k3");

    const unsupported = await create({ provider: "anthropic" });
    expect(unsupported.statusCode).toBe(400);
  });

  test("copilot-cli github-copilot passthrough provisions an attribution key by default (mirrors Claude Code)", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "copilot-cli",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "github-copilot",
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    // The Copilot CLI keeps the user's GitHub token (provider-key mode); the
    // passthrough key rides in the otherwise-null virtualApiKeyId column and
    // reaches the proxy via COPILOT_PROVIDER_HEADERS.
    expect(setup?.proxyAuth).toBe("provider-key");
    expect(setup?.virtualApiKeyId).not.toBeNull();
    const attributionKey = await VirtualApiKeyModel.findById(
      setup?.virtualApiKeyId as string,
    );
    expect(attributionKey?.keyType).toBe("passthrough");
    expect(attributionKey?.authorId).toBe(user.id);
  });

  test("model persists for copilot-cli setups and 400s for other clients", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const ok = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "copilot-cli",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "github-copilot",
        model: "claude-sonnet-4",
      },
    });
    expect(ok.statusCode).toBe(200);
    const rawToken = ok.json().command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.model).toBe("claude-sonnet-4");

    const wrongClient = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "anthropic",
        model: "gpt-4o",
      },
    });
    expect(wrongClient.statusCode).toBe(400);
    expect(wrongClient.json().error.message).toContain("copilot-cli");
  });

  test.for(["bedrock", "vllm", "azure", "github-copilot"] as const)(
    "OpenCode virtual key installs %s models without leaking other mappings",
    async (provider, { makeSecret, makeLlmProviderApiKey }) => {
      const secret = await makeSecret();
      await makeLlmProviderApiKey(organizationId, secret.id, {
        provider: "openai",
      });
      // Another client's setup gets its own key, so its mapping can't leak in.
      const previous = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "codex",
          baseUrl: "http://localhost:9000/v1",
          provider: "openai",
          proxyAuth: "virtual-key",
        },
      });
      expect(previous.statusCode).toBe(200);
      const key = await makeLlmProviderApiKey(organizationId, secret.id, {
        provider,
        userId: user.id,
        isPrimary: false,
        baseUrl: "https://models.example/v1",
      });
      const model = await ModelModel.create({
        provider,
        modelId: "example/coder",
        externalId: `${provider}-coder`,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        model.id,
      ]);
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "opencode",
          baseUrl: "http://localhost:9000/v1",
          provider,
          proxyAuth: "virtual-key",
        },
      });
      expect(response.statusCode).toBe(200);
      const rawToken = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(rawToken);
      expect(
        await VirtualApiKeyModel.findById(setup?.virtualApiKeyId as string),
      ).toMatchObject({
        authorId: user.id,
        scope: "personal",
        keyType: "standard",
      });
      expect(
        await VirtualApiKeyModel.getProviderApiKeys(
          setup?.virtualApiKeyId as string,
        ),
      ).toEqual([expect.objectContaining({ provider })]);
      const script = await app.inject({
        method: "GET",
        url: `/api/connection-setups/script/${rawToken}`,
      });
      expect(script.statusCode).toBe(200);
      if (
        provider === "azure" ||
        provider === "github-copilot" ||
        provider === "vllm"
      ) {
        expect(script.body).toContain(`"archestra-${provider}"`);
        expect(script.body).toContain("example/coder");
        expect(script.body).toContain('"modelRouter":{');
        expect(script.body).toContain('"unsupported":[]');
      } else {
        expect(script.body).not.toContain(`"archestra-${provider}"`);
        expect(script.body).not.toContain("example/coder");
        expect(script.body).toContain('"routes":{}');
        expect(script.body).toMatch(
          /"unsupported":\["Test API Key [0-9a-f]{8}"\]/,
        );
      }
      expect(script.body).not.toContain('"archestra-openai"');
      expect(script.body).toContain("opencode-primary-state.json");
    },
  );

  test("Copilot CLI refuses a model its provider serves only through Chat Completions", async () => {
    await ModelModel.create({
      provider: "github-copilot",
      modelId: "claude-sonnet-5.5",
      externalId: "github-copilot/claude-sonnet-5.5",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportedEndpoints: ["/chat/completions"],
    });
    await ModelModel.create({
      provider: "github-copilot",
      modelId: "gpt-5.6-sol",
      externalId: "github-copilot/gpt-5.6-sol",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportedEndpoints: ["/responses"],
    });
    const connect = (model: string) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "copilot-cli",
          baseUrl: "http://localhost:9000/v1",
          provider: "github-copilot",
          model,
        },
      });

    const refused = await connect("claude-sonnet-5.5");
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toBe(
      "claude-sonnet-5.5 is served only through Chat Completions on GitHub Copilot, and Copilot CLI connects through the Responses API. Choose another model.",
    );
    expect((await connect("gpt-5.6-sol")).statusCode).toBe(200);
    // A model the catalog doesn't know is the user's to vouch for.
    expect((await connect("my-custom-model")).statusCode).toBe(200);
  });

  test("Copilot CLI binds the GitHub Copilot account the user picks", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const ownSignIn = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "github-copilot", userId: user.id },
    );
    const planValue = encodeGithubAppReference({
      ref: { organizationId, credentialId: randomUUID() },
      installationId: "2",
      organization: "acme",
      githubUrl: "https://github.com",
    });
    const plan = await LlmProviderApiKeyModel.create(
      {
        organizationId,
        name: "GitHub Copilot (acme)",
        provider: "github-copilot",
        secretId: (await makeSecret({ secret: { apiKey: planValue } })).id,
        scope: "org",
        userId: null,
      },
      {
        apiKeyValue: planValue,
        initialPermissionGrants: [
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
          },
        ],
      },
    );
    const connect = (providerApiKeyId?: string) =>
      app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "copilot-cli",
          baseUrl: "http://localhost:9000/v1",
          provider: "github-copilot",
          proxyAuth: "virtual-key",
          model: "gpt-5.5",
          ...(providerApiKeyId ? { providerApiKeyId } : {}),
        },
      });
    const boundKey = async (response: Awaited<ReturnType<typeof connect>>) => {
      expect(response.statusCode, response.body).toBe(200);
      const rawToken = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(rawToken);
      return (
        await VirtualApiKeyModel.getProviderApiKeys(
          setup?.virtualApiKeyId as string,
        )
      ).map((mapping) => mapping.providerApiKeyId);
    };

    expect(await boundKey(await connect(plan.id))).toEqual([plan.id]);
    expect(await boundKey(await connect())).toEqual([ownSignIn.id]);
    const unknown = await connect(randomUUID());
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.message).toContain("not available to you");
  });

  test("rejects OpenCode providers without a verified passthrough wire", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "opencode",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "azure",
        proxyAuth: "provider-key",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "azure is not supported for opencode setups",
    );
  });

  test.for(["zhipuai", "gemini", "minimax", "kimi"] as const)(
    "accepts OpenCode passthrough provider %s",
    async (provider, { makeAgent }) => {
      const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId: "opencode",
          baseUrl: "http://localhost:9000/v1",
          llmProxyId: proxy.id,
          provider,
          proxyAuth: "provider-key",
        },
      });

      expect(response.statusCode).toBe(200);
    },
  );

  test("codex openai virtual-key provisions only a personal standard key (no passthrough key)", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    await makeLlmProviderApiKey(organizationId, (await makeSecret()).id, {
      provider: "openai",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "codex",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "openai",
        proxyAuth: "virtual-key",
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.proxyAuth).toBe("virtual-key");

    // The personal standard key carries the user's identity on its own — the
    // proxy attributes the request to its owner, so no passthrough key is minted.
    expect(setup?.virtualApiKeyId).not.toBeNull();
    const standardKey = await VirtualApiKeyModel.findById(
      setup?.virtualApiKeyId as string,
    );
    expect(standardKey?.keyType).not.toBe("passthrough");
    expect(standardKey?.scope).toBe("personal");
    expect(standardKey?.authorId).toBe(user.id);
  });

  test("passthrough attribution is best-effort: still 200 without llmVirtualKey:create, no key provisioned", async ({
    makeAgent,
  }) => {
    mockUserHasPermission.mockImplementation(
      async (_userId, _orgId, resource, action) =>
        !(resource === "llmVirtualKey" && action === "create"),
    );
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "anthropic",
      },
    });
    expect(response.statusCode).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(setup?.virtualApiKeyId).toBeNull();
  });

  test("virtual-key mode 403s without llmVirtualKey:create permission", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    mockUserHasPermission.mockImplementation(
      async (_userId, _orgId, resource, action) =>
        !(resource === "llmVirtualKey" && action === "create"),
    );
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    await makeLlmProviderApiKey(organizationId, (await makeSecret()).id, {
      provider: "anthropic",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        llmProxyId: proxy.id,
        provider: "anthropic",
        proxyAuth: "virtual-key",
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("llmVirtualKey:create");
  });

  test("uses the provider key the admin mapped for the client", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    // a personal key that would win the precedence guess...
    const personalKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "anthropic", userId: user.id },
    );
    // ...an org key the admin mapped for Claude Code...
    const mappedKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "anthropic" },
    );
    // ...and one mapped for another client, which must not apply here.
    const otherClientKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "anthropic" },
    );
    const { OrganizationModel } = await import("@/models");
    await OrganizationModel.patch(organizationId, {
      connectionClientProviderKeys: {
        "claude-code": [
          { provider: "anthropic", providerApiKeyId: mappedKey.id },
        ],
        "claude-desktop": [
          { provider: "anthropic", providerApiKeyId: otherClientKey.id },
        ],
      },
    });

    const mappingsFor = async (clientId: "claude-code" | "codex") => {
      const response = await app.inject({
        method: "POST",
        url: "/api/connection-setups",
        payload: {
          clientId,
          baseUrl: "http://localhost:9000/v1",
          llmProxyId: proxy.id,
          provider: "anthropic",
          proxyAuth: "virtual-key",
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const rawToken = response
        .json()
        .command.match(/script\/([^']+)'/)?.[1] as string;
      const setup = await ConnectionSetupModel.findByToken(rawToken);
      return VirtualApiKeyModel.getProviderApiKeys(
        setup?.virtualApiKeyId as string,
      );
    };

    expect(await mappingsFor("claude-code")).toEqual([
      expect.objectContaining({ providerApiKeyId: mappedKey.id }),
    ]);
    expect(personalKey.id).not.toBe(mappedKey.id);
  });

  test("Cursor reuses its existing personal key with the admin-mapped keys", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // A primary key the user could use, which an admin mapping replaces.
    await makeLlmProviderApiKey(organizationId, (await makeSecret()).id, {
      provider: "openai",
      isPrimary: true,
      userId: user.id,
    });
    const anthropicKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "anthropic" },
    );
    const geminiKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "gemini" },
    );
    const { OrganizationModel } = await import("@/models");
    await OrganizationModel.patch(organizationId, {
      connectionClientProviderKeys: {
        cursor: [
          { provider: "anthropic", providerApiKeyId: anthropicKey.id },
          { provider: "gemini", providerApiKeyId: geminiKey.id },
        ],
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "cursor",
        baseUrl: "http://localhost:9000/v1",
        proxyAuth: "primary-providers",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    const mappings = await VirtualApiKeyModel.getProviderApiKeys(
      setup?.virtualApiKeyId as string,
    );
    expect(mappings.map((mapping) => mapping.providerApiKeyId).sort()).toEqual(
      [anthropicKey.id, geminiKey.id].sort(),
    );

    const reconnect = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "cursor",
        baseUrl: "http://localhost:9000/v1",
        proxyAuth: "primary-providers",
      },
    });
    expect(reconnect.statusCode, reconnect.body).toBe(200);
    const reconnectToken = reconnect
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const reconnectSetup =
      await ConnectionSetupModel.findByToken(reconnectToken);
    expect(reconnectSetup?.virtualApiKeyId).toBe(setup?.virtualApiKeyId);
  });

  test("Cursor falls back to the user's primary keys without a mapping", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const primaryKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret()).id,
      { provider: "openai", isPrimary: true, userId: user.id },
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "cursor",
        baseUrl: "http://localhost:9000/v1",
        proxyAuth: "primary-providers",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const rawToken = response
      .json()
      .command.match(/script\/([^']+)'/)?.[1] as string;
    const setup = await ConnectionSetupModel.findByToken(rawToken);
    expect(
      await VirtualApiKeyModel.getProviderApiKeys(
        setup?.virtualApiKeyId as string,
      ),
    ).toEqual([expect.objectContaining({ providerApiKeyId: primaryKey.id })]);
  });

  test("Cursor refuses a single-provider proxy setup", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "cursor",
        baseUrl: "http://localhost:9000/v1",
        provider: "openai",
        proxyAuth: "virtual-key",
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("Unified Model API");
  });

  test("403s a proxy setup when the org has disabled connecting the LLM Proxy", async () => {
    const { OrganizationModel } = await import("@/models");
    await OrganizationModel.patch(organizationId, {
      connectionLlmProxyEnabled: false,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        provider: "anthropic",
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("LLM Proxy");
  });

  test("403s a skills setup when the org has disabled connecting skills", async () => {
    const { OrganizationModel } = await import("@/models");
    await OrganizationModel.patch(organizationId, {
      connectionSkillsEnabled: false,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        skills: {
          skillIds: ["3e0c8d4e-7a8b-4f43-9e1d-2f56a1b6c7d8"],
          ttlDays: 30,
        },
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("skills");
  });

  test("accepts 240 skill ids, past the old 200-id create cap", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        skills: {
          skillIds: Array.from({ length: 240 }, () => crypto.randomUUID()),
          ttlDays: null,
        },
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Skill not found");
  });

  test("rejects more skills than the share-link and marketplace cap", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/connection-setups",
      payload: {
        clientId: "claude-code",
        baseUrl: "http://localhost:9000/v1",
        skills: {
          skillIds: Array.from(
            { length: CONNECTION_SETUP_MAX_SKILLS + 1 },
            () => crypto.randomUUID(),
          ),
          ttlDays: null,
        },
      },
    });

    expect(response.statusCode).toBe(400);
  });
});
