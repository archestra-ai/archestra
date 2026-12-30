import {
  buildCustomAgentRuntime,
  type SupportedProvider,
} from "@archestra/shared";
import { vi } from "vitest";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import {
  AgentModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
} from "@/models";
import { beforeEach, describe, expect, type TestFixtures, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import routes from "./agent";

vi.mock("@/observability");

const image = "example.test/worker:v1";
/** A custom image whose client speaks the Responses API. */
const responsesRuntime = buildCustomAgentRuntime({ image });
/** A custom image whose client speaks Anthropic's API. */
const anthropicRuntime = {
  ...responsesRuntime,
  inferenceProtocol: "anthropic" as const,
};
/** Claude Code, which reaches a Bedrock model through InvokeModel. */
const claudeCodeRuntime = {
  ...anthropicRuntime,
  command: ["archestra-claude-code"],
  claudeCode: { authentication: "provider" as const },
};

/**
 * An Agent Runtime agent can be put on a model pool when its runtime can run
 * every member: the run starts on one and the proxy moves it to the others.
 */
describe("agent routes - an Agent Runtime agent on a model pool", () => {
  const ctx = useRouteTestApp(routes);

  beforeEach(async ({ makeMember }) => {
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  });

  const create = (payload: object) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/agents",
      payload: { agentType: "agent", name: "Agent", ...payload },
    });
  const update = (id: string, payload: object) =>
    ctx.app.inject({ method: "PUT", url: `/api/agents/${id}`, payload });

  /**
   * A pool of one member per `[provider, model]`, each on its own key, which
   * lists the model unless the member says `"unlisted"`.
   */
  const makePool = async (
    fixtures: Pick<TestFixtures, "makeSecret" | "makeLlmProviderApiKey">,
    members: Array<[SupportedProvider, string, "unlisted"?]>,
  ) => {
    const rows = [];
    for (const [provider, modelId, unlisted] of members) {
      const key = await fixtures.makeLlmProviderApiKey(
        ctx.organizationId,
        (await fixtures.makeSecret({ secret: { apiKey: "synthetic" } })).id,
        { provider, access: "org" },
      );
      const model = await ModelModel.upsert({
        externalId: `${provider}/${modelId}`,
        provider,
        modelId,
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsToolCalling: true,
        lastSyncedAt: new Date(),
      });
      if (!unlisted) {
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
          model.id,
        ]);
      }
      rows.push({ key, model });
    }
    const pool = await ModelPoolModel.create({
      organizationId: ctx.organizationId,
      input: {
        name: `pool-${crypto.randomUUID()}`,
        members: rows.map(({ key, model }, index) => ({
          providerApiKeyId: key.id,
          modelId: model.modelId,
          priority: index + 1,
          weight: 1,
          enabled: true,
        })),
      },
    });
    return { pool, rows };
  };

  test("stores the pool with the member the runs start on", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { pool, rows } = await makePool(
      { makeSecret, makeLlmProviderApiKey },
      [
        ["openai", "gpt-5.2"],
        ["openai", "gpt-5.2"],
      ],
    );

    const created = await create({
      runtime: responsesRuntime,
      modelPoolId: pool.id,
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      modelPoolId: pool.id,
      llmApiKeyId: rows[0].key.id,
      modelId: rows[0].model.id,
    });
  });

  test("starts the runs on the first member whose key lists its model", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { pool, rows } = await makePool(
      { makeSecret, makeLlmProviderApiKey },
      [
        ["openai", "gpt-5.2-retired", "unlisted"],
        ["openai", "gpt-5.2"],
      ],
    );

    const created = await create({
      runtime: responsesRuntime,
      modelPoolId: pool.id,
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      modelPoolId: pool.id,
      llmApiKeyId: rows[1].key.id,
      modelId: rows[1].model.id,
    });
  });

  test("refuses a pool with a member the runtime's client cannot be answered by, naming it", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { pool } = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["anthropic", "claude-sonnet-4-6"],
      ["openai", "gpt-5.2"],
    ]);

    const refused = await create({
      runtime: anthropicRuntime,
      modelPoolId: pool.id,
    });

    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.message).toBe(
      `This agent's runtime cannot run every model in the pool "${pool.name}": gpt-5.2 (OpenAI). Choose a pool whose members the runtime can all run, or a single model.`,
    );
  });

  test("Claude Code runs on a pool of Claude models on Bedrock, and on no pool with another Bedrock model", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const claude = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["bedrock", "us.anthropic.claude-sonnet-4-6-v1:0"],
      ["bedrock", "eu.anthropic.claude-sonnet-4-6-v1:0"],
    ]);
    const mixed = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["bedrock", "us.anthropic.claude-sonnet-4-6-v1:0"],
      ["bedrock", "amazon.nova-pro-v1:0"],
    ]);

    const created = await create({
      runtime: claudeCodeRuntime,
      modelPoolId: claude.pool.id,
    });
    const refused = await create({
      runtime: claudeCodeRuntime,
      modelPoolId: mixed.pool.id,
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ modelPoolId: claude.pool.id });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.message).toContain(
      "amazon.nova-pro-v1:0 (AWS Bedrock)",
    );
  });

  test("Claude Code on Bedrock is refused a pool with an Anthropic member, which InvokeModel cannot reach", async ({
    makeSecret,
    makeLlmProviderApiKey,
    makeUser,
    makeMember,
  }) => {
    const { pool } = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["bedrock", "us.anthropic.claude-sonnet-4-6-v1:0"],
      ["bedrock", "eu.anthropic.claude-sonnet-4-6-v1:0"],
    ]);
    // Another person's own Anthropic key: no run of the editor's starts on it.
    const other = await makeUser();
    await makeMember(other.id, ctx.organizationId, { role: "member" });
    const anthropicKey = await makeLlmProviderApiKey(
      ctx.organizationId,
      (await makeSecret({ secret: { apiKey: "synthetic" } })).id,
      { provider: "anthropic", userId: other.id },
    );
    await ModelPoolModel.update({
      organizationId: ctx.organizationId,
      id: pool.id,
      input: {
        name: pool.name,
        members: [
          ...pool.members.map((member) => ({
            providerApiKeyId: member.providerApiKeyId,
            modelId: member.modelId,
            priority: member.priority,
            weight: member.weight,
            enabled: true,
          })),
          {
            providerApiKeyId: anthropicKey.id,
            modelId: "claude-sonnet-4-6",
            priority: 3,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });

    const refused = await create({
      runtime: claudeCodeRuntime,
      modelPoolId: pool.id,
    });

    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.message).toContain(
      "claude-sonnet-4-6 (Anthropic)",
    );
  });

  test("an agent the platform runs keeps any pool, and is refused a runtime that cannot run it", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { pool } = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["anthropic", "claude-sonnet-4-6"],
      ["openai", "gpt-5.2"],
    ]);
    const created = await create({ modelPoolId: pool.id });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ modelPoolId: pool.id });

    const refused = await update(created.json().id, {
      runtime: anthropicRuntime,
    });

    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.message).toContain("gpt-5.2 (OpenAI)");
    expect(await AgentModel.findById(created.json().id)).toMatchObject({
      runtime: null,
      modelPoolId: pool.id,
    });
  });

  test("an edit that touches neither the pool nor the runtime is not held back by a pool that changed since", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { pool } = await makePool({ makeSecret, makeLlmProviderApiKey }, [
      ["anthropic", "claude-sonnet-4-6"],
    ]);
    const created = await create({
      runtime: anthropicRuntime,
      modelPoolId: pool.id,
    });
    expect(created.statusCode, created.body).toBe(200);
    const openAiKey = await makeLlmProviderApiKey(
      ctx.organizationId,
      (await makeSecret({ secret: { apiKey: "synthetic" } })).id,
      { provider: "openai", access: "org" },
    );
    await ModelPoolModel.update({
      organizationId: ctx.organizationId,
      id: pool.id,
      input: {
        name: pool.name,
        members: [
          {
            providerApiKeyId: pool.members[0].providerApiKeyId,
            modelId: "claude-sonnet-4-6",
            priority: 1,
            weight: 1,
            enabled: true,
          },
          {
            providerApiKeyId: openAiKey.id,
            modelId: "gpt-5.2",
            priority: 2,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });

    const renamed = await update(created.json().id, { name: "Renamed" });

    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      name: "Renamed",
      modelPoolId: pool.id,
    });
  });
});
