import { eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test, vi } from "@/test";
import { CreateLimitSchema } from "@/types";
import AgentModel from "./agent";
import EnvironmentDefaultUserLimitModel from "./environment-default-user-limit";
import LimitModel, { LimitValidationService } from "./limit";
import ModelModel from "./model";

describe("Selected model budget applicability", () => {
  const cases: {
    name: string;
    scope: string[] | null;
    model?: string;
    modelAliases?: string[];
    deferModelScopedLimits?: boolean;
    allowed: boolean;
  }[] = [
    {
      name: "selected scoped model",
      scope: ["model-a"],
      model: "model-a",
      allowed: false,
    },
    {
      name: "verified alias blocks an explicit zero cap",
      scope: ["glm-5p3-flash"],
      model: "accounts/fireworks/models/glm-5p3-flash",
      modelAliases: ["glm-5p3-flash"],
      allowed: false,
    },
    {
      name: "unverified similar model does not match alias cap",
      scope: ["glm-5p3-flash"],
      model: "accounts/fireworks/models/glm-5p3-flash",
      allowed: true,
    },
    {
      name: "unrelated selected model",
      scope: ["model-a"],
      model: "model-b",
      allowed: true,
    },
    {
      name: "shared scope",
      scope: ["model-a", "model-b"],
      model: "model-b",
      allowed: false,
    },
    { name: "null scope", scope: null, model: "model-b", allowed: false },
    { name: "empty scope", scope: [], model: "model-b", allowed: false },
    { name: "unknown model", scope: ["model-a"], allowed: false },
    {
      name: "pending selection",
      scope: ["model-a"],
      deferModelScopedLimits: true,
      allowed: true,
    },
    {
      name: "aggregate before selection",
      scope: null,
      deferModelScopedLimits: true,
      allowed: false,
    },
  ];

  for (const {
    name,
    scope,
    model,
    modelAliases,
    deferModelScopedLimits,
    allowed,
  } of cases) {
    test(name, async ({ makeAgent }) => {
      const agent = await makeAgent();
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 0,
        model: scope,
        lastCleanup: new Date(),
      });
      if (scope?.length === 0) {
        await db
          .update(schema.limitsTable)
          .set({ model: [] })
          .where(eq(schema.limitsTable.id, limit.id));
      }

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        model,
        modelAliases,
        deferModelScopedLimits,
      });

      expect(result === null).toBe(allowed);
    });
  }

  test("a shared cap compares combined spend rather than only the selected model", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent();
    for (const modelId of ["model-a", "model-b"]) {
      await ModelModel.create({
        externalId: `openai/${modelId}`,
        provider: "openai",
        modelId,
        inputModalities: ["text"],
        outputModalities: ["text"],
        customPricePerMillionInput: "1",
        customPricePerMillionOutput: "1",
      });
    }
    await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1,
      model: ["model-a", "model-b"],
      lastCleanup: new Date(),
    });
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "model-a",
      600_000,
      0,
    );
    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        model: "model-b",
      }),
    ).toBeNull();
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "model-b",
      600_000,
      0,
    );
    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        model: "model-b",
      }),
    ).not.toBeNull();
  });

  test("an unrelated custom user cap still suppresses the default", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: org.id });
    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 1,
      model: null,
      cleanupInterval: "1w",
    });
    await makeInteraction(agent.id, {
      userId: user.id,
      model: "model-b",
      cost: "2",
    });
    await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 0,
      model: ["model-a"],
      lastCleanup: new Date(),
    });

    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
        model: "model-b",
      }),
    ).toBeNull();
    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
        model: "model-a",
      }),
    ).not.toBeNull();
  });

  test("a default user cap applies only to its models without dropping combined spend", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: org.id });
    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 1,
      model: ["model-a", "model-b"],
      cleanupInterval: "1w",
    });
    for (const model of ["model-a", "model-b"]) {
      await makeInteraction(agent.id, {
        userId: user.id,
        model,
        cost: "0.6",
      });
    }

    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
        model: "model-c",
      }),
    ).toBeNull();
    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
      model: "model-b",
    });
    expect(result?.[2]).toMatchObject({ source: "default_user" });
  });

  test("the billing team replaces personal caps and scopes only that team's models", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeTeam,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({ organizationId: org.id });
    await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 0,
      model: null,
      lastCleanup: new Date(),
    });
    await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 0,
      model: ["model-a"],
      lastCleanup: new Date(),
    });
    const context = {
      agentId: agent.id,
      userId: user.id,
      billingTeamId: team.id,
    };

    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        ...context,
        model: "model-b",
      }),
    ).toBeNull();
    const result = await LimitValidationService.checkLimitsBeforeRequest({
      ...context,
      model: "model-a",
    });
    expect(result?.[2]).toMatchObject({ entityType: "team" });
  });

  test("applicable scoped caps retain entity priority over aggregate caps", async ({
    makeAgent,
    makeUser,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: org.id });
    await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 0,
      model: ["model-a"],
      lastCleanup: new Date(),
    });
    await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 0,
      model: null,
      lastCleanup: new Date(),
    });

    for (const model of ["model-a", "model-b"]) {
      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
        model,
      });
      expect(result?.[2]).toMatchObject({
        entityType: model === "model-a" ? "user" : "organization",
      });
    }
  });

  test.for(["organization", "agent", "user", "team", "virtual_key"] as const)(
    "unpriced token models respect %s budget scope",
    async (
      entityType,
      { makeAgent, makeUser, makeTeam, makeVirtualApiKey },
    ) => {
      const agent = await makeAgent();
      const user = await makeUser();
      const team = await makeTeam(agent.organizationId, user.id);
      const key = await makeVirtualApiKey(agent.organizationId);
      const ids = {
        organization: agent.organizationId,
        agent: agent.id,
        user: user.id,
        team: team.id,
        virtual_key: key.id,
      };
      await LimitModel.create({
        entityType,
        entityId: ids[entityType],
        limitType: "token_cost",
        limitValue: 100,
        model: ["unpriced-vllm"],
        lastCleanup: new Date(),
      });
      const context = {
        agentId: agent.id,
        userId: user.id,
        virtualKeyId: key.id,
        ...(entityType === "team" ? { billingTeamId: team.id } : {}),
      };
      await expect(
        LimitValidationService.checkLimitsBeforeRequest({
          ...context,
          unpricedModel: "unpriced-vllm",
        }),
      ).rejects.toMatchObject({ statusCode: 422 });
      expect(
        await LimitValidationService.checkLimitsBeforeRequest({
          ...context,
          unpricedModel: "other-model",
        }),
      ).toBeNull();
    },
  );

  test("unpriced media remains fail-closed for an applicable budget during routing", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent();
    await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 100,
      model: ["model-a"],
      lastCleanup: new Date(),
    });
    await expect(
      LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        unpricedMediaModel: "model-a",
        deferModelScopedLimits: true,
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  test("an unmetered operation is refused by every hard budget, whatever models it lists", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({ organizationId: org.id });
    const refusal = {
      statusCode: 422,
      message:
        "This pass-through operation reports no cost the gateway can count, so it cannot run while a budget applies.",
    };
    const budget = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 100,
      model: ["model-a"],
      behavior: "soft",
      lastCleanup: new Date(),
    });
    const context = { agentId: agent.id, unmeteredOperation: true };

    // A soft budget only reports, so the operation runs.
    expect(
      await LimitValidationService.checkLimitsBeforeRequest(context),
    ).toBeNull();
    await LimitModel.patch(budget.id, { behavior: "hard" });
    await expect(
      LimitValidationService.checkLimitsBeforeRequest(context),
    ).rejects.toMatchObject(refusal);
    // Unpriced media still answers only to budgets that list its model.
    expect(
      await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        unpricedMediaModel: "model-b",
      }),
    ).toBeNull();

    // The default user limit applies too.
    await LimitModel.delete(budget.id);
    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 100,
      model: ["model-a"],
      cleanupInterval: "1w",
    });
    await expect(
      LimitValidationService.checkLimitsBeforeRequest({
        ...context,
        userId: user.id,
      }),
    ).rejects.toMatchObject(refusal);
  });
});

describe("Legacy vLLM budget usage", () => {
  test.for([
    { rate: null, estimated: true, legacyCost: 0 },
    { rate: "0", estimated: false, legacyCost: 0 },
    { rate: "2", estimated: false, legacyCost: 0.003 },
  ])(
    "keeps shared budgets readable with legacy rate $rate",
    async (
      { rate, estimated, legacyCost },
      { makeAgent, makeUser, makeInteraction },
    ) => {
      const agent = await makeAgent();
      const user = await makeUser();
      for (const [modelId, price] of [
        ["legacy-vllm", rate],
        ["priced-vllm", "1"],
      ] as const) {
        await ModelModel.create({
          externalId: `vllm/${modelId}`,
          provider: "vllm",
          modelId,
          inputModalities: ["text"],
          outputModalities: ["text"],
          customPricePerMillionInput: price,
          customPricePerMillionOutput: price,
        });
      }
      const models = ["legacy-vllm", "priced-vllm"];
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 3,
        model: models,
        cleanupInterval: "1w",
        lastCleanup: new Date(),
      });
      // No billing receipt: these tokens came from an older release.
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "legacy-vllm",
        1000,
        500,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "priced-vllm",
        2_000_000,
        0,
      );
      const context = {
        agentId: agent.id,
        userId: user.id,
        model: "priced-vllm",
      };
      expect(
        await LimitValidationService.checkLimitsBeforeRequest(context),
      ).toBeNull();
      expect(
        (await LimitModel.getTokenCostTotals([limit.id])).get(limit.id),
      ).toEqual({
        cost: 2 + legacyCost,
        estimated,
      });
      expect(
        (await LimitModel.getSpendUsage([limit.id])).get(limit.id),
      ).toMatchObject({
        estimatedUsage: estimated,
        modelUsage: expect.arrayContaining([
          {
            model: "legacy-vllm",
            tokensIn: 1000,
            tokensOut: 500,
            cost: legacyCost,
          },
        ]),
      });
      await LimitModel.patch(limit.id, { limitValue: 1 });
      expect(
        await LimitValidationService.checkLimitsBeforeRequest(context),
      ).not.toBeNull();
      await LimitModel.delete(limit.id);

      const inherited = await EnvironmentDefaultUserLimitModel.create({
        organizationId: agent.organizationId,
        environmentId: null,
        limitValue: 3,
        model: models,
        cleanupInterval: "1w",
      });
      const legacy = await makeInteraction(agent.id, {
        userId: user.id,
        model: "legacy-vllm",
        inputTokens: 1000,
        outputTokens: 500,
      });
      await db
        .update(schema.interactionsTable)
        .set({ cost: null })
        .where(eq(schema.interactionsTable.id, legacy.id));
      await makeInteraction(agent.id, {
        userId: user.id,
        model: "priced-vllm",
        cost: "2",
      });
      expect(
        await LimitValidationService.checkLimitsBeforeRequest(context),
      ).toBeNull();
      expect(
        (
          await LimitModel.getDefaultUserLimitUsageByUser({
            organizationId: agent.organizationId,
            models,
            cleanupInterval: "1w",
          })
        ).get(user.id),
      ).toEqual({ cost: 2 + legacyCost, estimated });
      await EnvironmentDefaultUserLimitModel.patch(inherited.id, {
        limitValue: 1,
      });
      expect(
        await LimitValidationService.checkLimitsBeforeRequest(context),
      ).not.toBeNull();
    },
  );
});

describe("CreateLimitSchema", () => {
  test("normalizes empty array to null for token_cost", () => {
    const result = CreateLimitSchema.parse({
      entityType: "agent",
      entityId: "agent-123",
      limitType: "token_cost",
      limitValue: 1000,
      model: [],
    });
    expect(result.model).toBeNull();
  });

  test("normalizes undefined model to null for token_cost", () => {
    const result = CreateLimitSchema.parse({
      entityType: "agent",
      entityId: "agent-123",
      limitType: "token_cost",
      limitValue: 1000,
    });
    expect(result.model).toBeNull();
  });

  test("preserves null model for token_cost", () => {
    const result = CreateLimitSchema.parse({
      entityType: "agent",
      entityId: "agent-123",
      limitType: "token_cost",
      limitValue: 1000,
      model: null,
    });
    expect(result.model).toBeNull();
  });

  test("rejects model for mcp_server_calls", () => {
    const result = CreateLimitSchema.safeParse({
      entityType: "agent",
      entityId: "agent-123",
      limitType: "mcp_server_calls",
      limitValue: 100,
      mcpServerName: "test-server",
      model: ["gpt-4o"],
    });
    expect(result.success).toBe(false);
  });
});

describe("LimitModel", () => {
  describe("create", () => {
    test("can create a token_cost limit for an agent", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      expect(limit.id).toBeDefined();
      expect(limit.entityType).toBe("agent");
      expect(limit.entityId).toBe(agent.id);
      expect(limit.limitType).toBe("token_cost");
      expect(limit.limitValue).toBe(1000000);
      expect(limit.model).toEqual(["claude-3-5-sonnet-20241022"]);
    });

    test("can create a token_cost limit for a team", async ({
      makeTeam,
      makeOrganization,
      makeUser,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      const team = await makeTeam(org.id, user.id);

      const limit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: ["gpt-4"],
      });

      expect(limit.entityType).toBe("team");
      expect(limit.entityId).toBe(team.id);
      expect(limit.limitValue).toBe(5000000);
    });

    test("can create a token_cost limit for an organization", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      const limit = await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 10000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      expect(limit.entityType).toBe("organization");
      expect(limit.entityId).toBe(org.id);
      expect(limit.limitValue).toBe(10000000);
    });

    test("can create a token_cost limit for a user", async ({ makeUser }) => {
      const user = await makeUser();

      const limit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 500000,
        model: ["gpt-4o"],
      });

      expect(limit.entityType).toBe("user");
      expect(limit.entityId).toBe(user.id);
      expect(limit.limitValue).toBe(500000);
    });

    test("can create a token_cost limit for a virtual_key", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      const limit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 250000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      expect(limit.entityType).toBe("virtual_key");
      expect(limit.entityId).toBe(apiKey.id);
      expect(limit.limitValue).toBe(250000);
    });

    test("can create a token_cost limit with multiple models", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o", "claude-3-5-sonnet-20241022", "gemini-pro"],
      });

      expect(limit.id).toBeDefined();
      expect(limit.model).toEqual([
        "gpt-4o",
        "claude-3-5-sonnet-20241022",
        "gemini-pro",
      ]);

      // Verify model usage records were initialized for all 3 models
      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage).toHaveLength(3);
      expect(modelUsage.map((u) => u.model).sort()).toEqual([
        "claude-3-5-sonnet-20241022",
        "gemini-pro",
        "gpt-4o",
      ]);
      // All should start at 0
      for (const usage of modelUsage) {
        expect(usage.currentUsageTokensIn).toBe(0);
        expect(usage.currentUsageTokensOut).toBe(0);
      }
    });

    test("can create a token_cost limit with null model (all models)", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      expect(limit.id).toBeDefined();
      expect(limit.model).toBeNull();

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(0);
    });
  });

  describe("findAll", () => {
    test("can retrieve all limits", async ({ makeAgent }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent1.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent2.id,
        limitType: "token_cost",
        limitValue: 2000000,
        model: ["gpt-4"],
      });

      const limits = await LimitModel.findAll();
      expect(limits).toHaveLength(2);
    });

    test("can filter limits by entity type", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const org = await makeOrganization();

      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 10000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const agentLimits = await LimitModel.findAll("agent");
      expect(agentLimits).toHaveLength(1);
      expect(agentLimits[0].entityType).toBe("agent");

      const orgLimits = await LimitModel.findAll("organization");
      expect(orgLimits).toHaveLength(1);
      expect(orgLimits[0].entityType).toBe("organization");
    });

    test("can filter limits by entity ID", async ({ makeAgent }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent1.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent2.id,
        limitType: "token_cost",
        limitValue: 2000000,
        model: ["gpt-4"],
      });

      const agent1Limits = await LimitModel.findAll(undefined, agent1.id);
      expect(agent1Limits).toHaveLength(1);
      expect(agent1Limits[0].entityId).toBe(agent1.id);
    });

    test("can filter limits by both entity type and ID", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const org = await makeOrganization();

      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 10000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const agentLimits = await LimitModel.findAll("agent", agent.id);
      expect(agentLimits).toHaveLength(1);
      expect(agentLimits[0].entityType).toBe("agent");
      expect(agentLimits[0].entityId).toBe(agent.id);
    });

    test("organization-scoped lookup excludes limits for soft-deleted agents", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const activeAgent = await makeAgent({ organizationId: org.id });
      const deletedAgent = await makeAgent({ organizationId: org.id });
      const activeLimit = await LimitModel.create({
        entityType: "agent",
        entityId: activeAgent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });
      await LimitModel.create({
        entityType: "agent",
        entityId: deletedAgent.id,
        limitType: "token_cost",
        limitValue: 2000000,
        model: ["gpt-4o"],
      });

      await AgentModel.delete(deletedAgent.id);

      const limits = await LimitModel.findAll(
        undefined,
        undefined,
        undefined,
        org.id,
      );

      expect(limits.map((limit) => limit.id)).toEqual([activeLimit.id]);
    });
  });

  describe("findById", () => {
    test("can find a limit by ID", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const created = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const found = await LimitModel.findById(created.id);
      expect(found).toBeDefined();
      expect(found?.id).toBe(created.id);
      expect(found?.limitValue).toBe(1000000);
    });

    test("returns null for non-existent limit", async () => {
      const found = await LimitModel.findById(
        "00000000-0000-0000-0000-000000000000",
      );
      expect(found).toBeNull();
    });
  });

  describe("findByIdForAudit", () => {
    test("returns null for a limit owned by a soft-deleted agent", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      await AgentModel.delete(agent.id);

      const result = await LimitModel.findByIdForAudit(limit.id, org.id);

      expect(result).toBeNull();
    });
  });

  describe("patch", () => {
    test("can update a limit value", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const updated = await LimitModel.patch(limit.id, {
        limitValue: 2000000,
      });

      expect(updated).toBeDefined();
      expect(updated?.limitValue).toBe(2000000);
      expect(updated?.model).toEqual(["claude-3-5-sonnet-20241022"]); // Other fields unchanged
    });

    test("returns null for non-existent limit", async () => {
      const updated = await LimitModel.patch(
        "00000000-0000-0000-0000-000000000000",
        {
          limitValue: 2000000,
        },
      );
      expect(updated).toBeNull();
    });

    test("normalizes empty model array to null on patch", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const updated = await LimitModel.patch(limit.id, { model: [] });

      expect(updated).toBeDefined();
      expect(updated?.model).toBeNull();
    });

    test("can update from all-models to specific model", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      const updated = await LimitModel.patch(limit.id, {
        model: ["gpt-4o"],
      });

      expect(updated).toBeDefined();
      expect(updated?.model).toEqual(["gpt-4o"]);
    });

    test("resets token usage when cleanup interval changes", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Interval Reset Agent" });
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
        cleanupInterval: "1w",
      });
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        500,
        700,
      );

      const updated = await LimitModel.patch(limit.id, {
        cleanupInterval: "calendar_month",
      });

      const usage = await LimitModel.getRawModelUsage(limit.id);
      expect(updated?.cleanupInterval).toBe("calendar_month");
      expect(updated?.lastCleanup).toBeInstanceOf(Date);
      expect(usage[0].currentUsageTokensIn).toBe(0);
      expect(usage[0].currentUsageTokensOut).toBe(0);
    });

    test("does not reset token usage when cleanup interval is unchanged", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Value Update Agent" });
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
        cleanupInterval: "1w",
      });
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        500,
        700,
      );

      const updated = await LimitModel.patch(limit.id, {
        limitValue: 2000000,
        cleanupInterval: "1w",
      });

      const usage = await LimitModel.getRawModelUsage(limit.id);
      expect(updated?.limitValue).toBe(2000000);
      expect(usage[0].currentUsageTokensIn).toBe(500);
      expect(usage[0].currentUsageTokensOut).toBe(700);
    });
  });

  describe("delete", () => {
    test("can delete a limit", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const deleted = await LimitModel.delete(limit.id);
      expect(deleted).toBe(true);

      const found = await LimitModel.findById(limit.id);
      expect(found).toBeNull();
    });

    test("returns false for non-existent limit", async () => {
      const deleted = await LimitModel.delete(
        "00000000-0000-0000-0000-000000000000",
      );
      expect(deleted).toBe(false);
    });
  });

  describe("getAgentTokenUsage", () => {
    test("can get token usage for an agent with no interactions", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const usage = await LimitModel.getAgentTokenUsage(agent.id);

      expect(usage.agentId).toBe(agent.id);
      expect(usage.totalInputTokens).toBe(0);
      expect(usage.totalOutputTokens).toBe(0);
      expect(usage.totalTokens).toBe(0);
    });

    test("can get token usage for an agent with interactions", async ({
      makeAgent,
      makeInteraction,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      await makeInteraction(agent.id, {
        inputTokens: 100,
        outputTokens: 200,
      });

      await makeInteraction(agent.id, {
        inputTokens: 150,
        outputTokens: 250,
      });

      const usage = await LimitModel.getAgentTokenUsage(agent.id);

      expect(usage.agentId).toBe(agent.id);
      expect(usage.totalInputTokens).toBe(250);
      expect(usage.totalOutputTokens).toBe(450);
      expect(usage.totalTokens).toBe(700);
    });

    test("returns zero usage for non-existent agent", async () => {
      const usage = await LimitModel.getAgentTokenUsage(
        "00000000-0000-0000-0000-000000000000",
      );

      expect(usage.totalInputTokens).toBe(0);
      expect(usage.totalOutputTokens).toBe(0);
      expect(usage.totalTokens).toBe(0);
    });
  });

  describe("updateTokenLimitUsage", () => {
    test("should update token usage for a limit", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        100,
        200,
      );

      // Check model usage table instead
      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage.length).toBe(1);
      expect(modelUsage[0].currentUsageTokensIn).toBe(100);
      expect(modelUsage[0].currentUsageTokensOut).toBe(200);
    });

    test("should increment token usage on multiple updates", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        100,
        200,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        50,
        75,
      );

      // Check model usage table
      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage.length).toBe(1);
      expect(modelUsage[0].currentUsageTokensIn).toBe(150);
      expect(modelUsage[0].currentUsageTokensOut).toBe(275);
    });

    test("should update only the specified model in a multi-model limit", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      // Create limit with multiple models
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o", "claude-3-5-sonnet-20241022"],
      });

      // Update usage for gpt-4o only
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100,
        200,
      );

      // Check that only gpt-4o was updated
      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage).toHaveLength(2);

      const claudeUsage = modelUsage.find(
        (u) => u.model === "claude-3-5-sonnet-20241022",
      );
      const gptUsage = modelUsage.find((u) => u.model === "gpt-4o");

      expect(claudeUsage?.currentUsageTokensIn).toBe(0);
      expect(claudeUsage?.currentUsageTokensOut).toBe(0);
      expect(gptUsage?.currentUsageTokensIn).toBe(100);
      expect(gptUsage?.currentUsageTokensOut).toBe(200);
    });

    test("should update multiple limits that contain the same model", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      // Create two limits, both containing gpt-4o
      const limit1 = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o", "claude-3-5-sonnet-20241022"],
      });

      const limit2 = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 500000,
        model: ["gpt-4o", "gemini-pro"],
      });

      // Update usage for gpt-4o
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100,
        200,
      );

      // Check that gpt-4o was updated in BOTH limits
      const limit1UsageAll = await LimitModel.getRawModelUsage(limit1.id);
      const limit1Usage = limit1UsageAll.filter((u) => u.model === "gpt-4o");

      const limit2UsageAll = await LimitModel.getRawModelUsage(limit2.id);
      const limit2Usage = limit2UsageAll.filter((u) => u.model === "gpt-4o");

      expect(limit1Usage[0].currentUsageTokensIn).toBe(100);
      expect(limit1Usage[0].currentUsageTokensOut).toBe(200);
      expect(limit2Usage[0].currentUsageTokensIn).toBe(100);
      expect(limit2Usage[0].currentUsageTokensOut).toBe(200);
    });

    test("should update token usage for a user limit", async ({ makeUser }) => {
      const user = await makeUser();

      const limit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      await LimitModel.updateTokenLimitUsage(
        "user",
        user.id,
        "claude-3-5-sonnet-20241022",
        100,
        200,
      );

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage.length).toBe(1);
      expect(modelUsage[0].currentUsageTokensIn).toBe(100);
      expect(modelUsage[0].currentUsageTokensOut).toBe(200);
    });

    test("should update token usage for a virtual_key limit", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      const limit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "virtual_key",
        apiKey.id,
        "gpt-4o",
        50,
        100,
      );

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);

      expect(modelUsage.length).toBe(1);
      expect(modelUsage[0].currentUsageTokensIn).toBe(50);
      expect(modelUsage[0].currentUsageTokensOut).toBe(100);
    });
  });

  describe("updateTokenLimitUsage with all-models limit", () => {
    test("should match all-models limit when model is null", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100,
        200,
      );

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(1);
      expect(modelUsage[0].model).toBe("gpt-4o");
      expect(modelUsage[0].currentUsageTokensIn).toBe(100);
      expect(modelUsage[0].currentUsageTokensOut).toBe(200);
    });

    test("should match both specific-model and all-models limits", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const specificLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const allModelsLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 2000000,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100,
        200,
      );

      const specificUsage = await LimitModel.getRawModelUsage(specificLimit.id);
      expect(specificUsage).toHaveLength(1);
      expect(specificUsage[0].currentUsageTokensIn).toBe(100);

      const allModelsUsage = await LimitModel.getRawModelUsage(
        allModelsLimit.id,
      );
      expect(allModelsUsage).toHaveLength(1);
      expect(allModelsUsage[0].model).toBe("gpt-4o");
      expect(allModelsUsage[0].currentUsageTokensIn).toBe(100);
    });

    test("should accumulate usage across different models for all-models limit", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100,
        200,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        50,
        75,
      );

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(2);

      const gptUsage = modelUsage.find((u) => u.model === "gpt-4o");
      const claudeUsage = modelUsage.find(
        (u) => u.model === "claude-3-5-sonnet-20241022",
      );

      expect(gptUsage?.currentUsageTokensIn).toBe(100);
      expect(gptUsage?.currentUsageTokensOut).toBe(200);
      expect(claudeUsage?.currentUsageTokensIn).toBe(50);
      expect(claudeUsage?.currentUsageTokensOut).toBe(75);
    });
  });

  describe("updateTokenLimitUsage with all-models limit for team", () => {
    test("should update team all-models limit usage", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeTeam,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      const team = await makeTeam(org.id, user.id);
      await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      await makeMember(user.id, org.id, { role: "admin" });

      const limit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "team",
        team.id,
        "gpt-4o",
        100,
        200,
      );

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(1);
      expect(modelUsage[0].model).toBe("gpt-4o");
      expect(modelUsage[0].currentUsageTokensIn).toBe(100);
      expect(modelUsage[0].currentUsageTokensOut).toBe(200);
    });
  });

  describe("getModelUsageBreakdowns", () => {
    test("should return empty array for limit with no usage", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const breakdown =
        (await LimitModel.getModelUsageBreakdowns([limit.id])).get(limit.id) ??
        [];

      expect(breakdown).toHaveLength(1);
      expect(breakdown[0].model).toBe("gpt-4o");
      expect(breakdown[0].tokensIn).toBe(0);
      expect(breakdown[0].tokensOut).toBe(0);
      expect(breakdown[0].cost).toBe(0);
    });

    test("should calculate cost correctly for multiple models", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o", "claude-3-5-sonnet-20241022"],
      });

      // Add usage for both models
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        100000,
        50000,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        200000,
        100000,
      );

      const breakdown =
        (await LimitModel.getModelUsageBreakdowns([limit.id])).get(limit.id) ??
        [];

      expect(breakdown).toHaveLength(2);

      // Each model should have its own usage tracked
      const gptBreakdown = breakdown.find((b) => b.model === "gpt-4o");
      const claudeBreakdown = breakdown.find(
        (b) => b.model === "claude-3-5-sonnet-20241022",
      );

      expect(gptBreakdown?.tokensIn).toBe(100000);
      expect(gptBreakdown?.tokensOut).toBe(50000);
      // Cost depends on pricing data, just verify it's calculated
      expect(gptBreakdown?.cost).toBeGreaterThanOrEqual(0);

      expect(claudeBreakdown?.tokensIn).toBe(200000);
      expect(claudeBreakdown?.tokensOut).toBe(100000);
      expect(claudeBreakdown?.cost).toBeGreaterThanOrEqual(0);

      // Total cost should be sum of both
      const totalCost = breakdown.reduce((sum, b) => sum + b.cost, 0);
      expect(totalCost).toBeGreaterThanOrEqual(0);
    });

    test("loads pricing records in one batch", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["batch-model-a", "batch-model-b", "batch-model-c"],
      });
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "batch-model-a",
        100,
        50,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "batch-model-b",
        200,
        100,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "batch-model-c",
        300,
        150,
      );
      const findByModelIdsOnlySpy = vi.spyOn(ModelModel, "findByModelIdsOnly");
      const findByModelIdOnlySpy = vi.spyOn(ModelModel, "findByModelIdOnly");

      await LimitModel.getModelUsageBreakdowns([limit.id]);

      expect(findByModelIdsOnlySpy).toHaveBeenCalledTimes(1);
      expect(findByModelIdOnlySpy).not.toHaveBeenCalled();
    });

    test("keys each limit's usage by its id, with one pricing lookup for all", async ({
      makeAgent,
    }) => {
      const first = await makeAgent({ name: "First" });
      const second = await makeAgent({ name: "Second" });
      const tokenCostLimit = (entityId: string, model: string) =>
        LimitModel.create({
          entityType: "agent",
          entityId,
          limitType: "token_cost",
          limitValue: 1000000,
          model: [model],
        });
      const firstLimit = await tokenCostLimit(first.id, "gpt-4o");
      const secondLimit = await tokenCostLimit(
        second.id,
        "claude-3-5-sonnet-20241022",
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        first.id,
        "gpt-4o",
        100,
        50,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        second.id,
        "claude-3-5-sonnet-20241022",
        300,
        150,
      );
      const unknownLimitId = crypto.randomUUID();
      const pricingSpy = vi.spyOn(ModelModel, "findByModelIdsOnly");

      const breakdowns = await LimitModel.getModelUsageBreakdowns([
        firstLimit.id,
        secondLimit.id,
        unknownLimitId,
      ]);

      expect(pricingSpy).toHaveBeenCalledTimes(1);
      const tokens = (limitId: string) =>
        breakdowns.get(limitId)?.map(({ model, tokensIn, tokensOut }) => ({
          model,
          tokensIn,
          tokensOut,
        }));
      expect(tokens(firstLimit.id)).toEqual([
        { model: "gpt-4o", tokensIn: 100, tokensOut: 50 },
      ]);
      expect(tokens(secondLimit.id)).toEqual([
        { model: "claude-3-5-sonnet-20241022", tokensIn: 300, tokensOut: 150 },
      ]);
      expect(breakdowns.get(unknownLimitId)).toEqual([]);
    });
  });

  describe("resetLimitsUsage", () => {
    test("should reset usage counters and set lastCleanup", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit1 = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      // Add some usage
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        100,
        200,
      );

      const limit2 = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      // Add some usage
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        300,
        400,
      );

      // Pre-test
      const modelUsage1BeforeReset = await LimitModel.getRawModelUsage(
        limit1.id,
      );
      expect(modelUsage1BeforeReset.length).toBe(1);
      expect(modelUsage1BeforeReset[0].currentUsageTokensIn).toBe(100);
      expect(modelUsage1BeforeReset[0].currentUsageTokensOut).toBe(200);

      const modelUsage2BeforeReset = await LimitModel.getRawModelUsage(
        limit2.id,
      );
      expect(modelUsage2BeforeReset.length).toBe(1);
      expect(modelUsage2BeforeReset[0].currentUsageTokensIn).toBe(300);
      expect(modelUsage2BeforeReset[0].currentUsageTokensOut).toBe(400);

      // Reset
      await LimitModel.resetLimitsUsage([limit1.id, limit2.id]);

      const limit1AfterReset = await LimitModel.findById(limit1.id);
      const modelUsage1AfterReset = await LimitModel.getRawModelUsage(
        limit1.id,
      );

      expect(limit1AfterReset).toBeDefined();
      expect(modelUsage1AfterReset.length).toBe(1);
      expect(modelUsage1AfterReset[0].currentUsageTokensIn).toBe(0);
      expect(modelUsage1AfterReset[0].currentUsageTokensOut).toBe(0);
      expect(limit1AfterReset?.lastCleanup).toBeDefined();
      expect(limit1AfterReset?.lastCleanup).not.toBeNull();

      const limit2AfterReset = await LimitModel.findById(limit2.id);
      const modelUsage2AfterReset = await LimitModel.getRawModelUsage(
        limit2.id,
      );

      expect(limit2AfterReset).toBeDefined();
      expect(modelUsage2AfterReset.length).toBe(1);
      expect(modelUsage2AfterReset[0].currentUsageTokensIn).toBe(0);
      expect(modelUsage2AfterReset[0].currentUsageTokensOut).toBe(0);
      expect(limit2AfterReset?.lastCleanup).toBeDefined();
      expect(limit2AfterReset?.lastCleanup).not.toBeNull();
    });
  });

  describe("findLimitsForValidation", () => {
    test("should find limits for validation", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const limits = await LimitModel.findLimitsForValidation(
        "agent",
        agent.id,
        "token_cost",
      );

      expect(limits).toHaveLength(1);
      expect(limits[0].limitType).toBe("token_cost");
    });

    test("should not find limits for other entity types", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const org = await makeOrganization();

      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["claude-3-5-sonnet-20241022"],
      });

      const limits = await LimitModel.findLimitsForValidation(
        "organization",
        org.id,
        "token_cost",
      );

      expect(limits).toHaveLength(0);
    });

    test("should find user limits for validation", async ({ makeUser }) => {
      const user = await makeUser();

      await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const limits = await LimitModel.findLimitsForValidation(
        "user",
        user.id,
        "token_cost",
      );

      expect(limits).toHaveLength(1);
      expect(limits[0].limitType).toBe("token_cost");
    });

    test("should find virtual_key limits for validation", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const limits = await LimitModel.findLimitsForValidation(
        "virtual_key",
        apiKey.id,
        "token_cost",
      );

      expect(limits).toHaveLength(1);
      expect(limits[0].limitType).toBe("token_cost");
    });
  });
});

describe("LimitValidationService", () => {
  describe("checkLimitsBeforeRequest", () => {
    test("should return null when no limits are set", async ({ makeAgent }) => {
      const agent = await makeAgent();
      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });
      expect(result).toBeNull();
    });

    test("should check virtual-key limits before agent limits", async ({
      makeAgent,
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      // Create a virtual key limit with very low threshold
      const vkLimit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "virtual_key",
        apiKey.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(vkLimit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        virtualKeyId: apiKey.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("virtual key-level");
    });

    test("should check user limits before agent limits", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const user = await makeUser();

      // Create a user limit with very low threshold
      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "user",
        user.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(userLimit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("user-level");
    });

    test("should check agent limits before team limits", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeTeam,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      const team = await makeTeam(org.id, user.id);
      const agent = await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      await makeMember(user.id, org.id, { role: "admin" });

      const agentLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      const teamLimit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "team",
        team.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(agentLimit.id, { lastCleanup: new Date() });
      await LimitModel.patch(teamLimit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("agent-level");
    });

    test("names the exact rule (Archestra, model scope, reset window) in the violation message", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Rule Naming Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
        cleanupInterval: "24h",
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      const [refusalMessage, contentMessage] = result as unknown as [
        string,
        string,
      ];

      // The user-facing message must attribute the block to Archestra (not the
      // provider) and name which rule fired: scope, model coverage, reset cadence.
      expect(contentMessage).toContain("blocked by Archestra");
      expect(contentMessage).toContain("agent-level cost limit");
      expect(contentMessage).toContain("model gpt-4o");
      expect(contentMessage).toContain("every 24 hours");

      // The same details are mirrored in the metadata block the LLM can parse.
      expect(refusalMessage).toContain(
        "<archestra-limit-model-scope>model gpt-4o</archestra-limit-model-scope>",
      );
      expect(refusalMessage).toContain(
        "<archestra-limit-reset-window>every 24 hours</archestra-limit-reset-window>",
      );
    });

    test("should check team limits before organization limits", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeTeam,
      makeMember,
      makeTeamMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      const team = await makeTeam(org.id, user.id);
      const agent = await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      await makeMember(user.id, org.id, { role: "admin" });
      await makeTeamMember(team.id, user.id);

      const teamLimit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "team",
        team.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      const orgLimit = await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "organization",
        org.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(teamLimit.id, { lastCleanup: new Date() });
      await LimitModel.patch(orgLimit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("team-level");
    });

    test("another team's exhausted limit on a shared agent does not block a caller outside it", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeTeam,
      makeMember,
      makeTeamMember,
    }) => {
      const org = await makeOrganization();
      const owner = await makeUser();
      const teamA = await makeTeam(org.id, owner.id);
      const teamB = await makeTeam(org.id, owner.id);
      const agent = await makeAgent({
        organizationId: org.id,
        access: { teams: [teamA.id, teamB.id] },
      });
      const memberOfA = await makeUser();
      const memberOfB = await makeUser();
      for (const [user, team] of [
        [memberOfA, teamA],
        [memberOfB, teamB],
      ] as const) {
        await makeMember(user.id, org.id);
        await makeTeamMember(team.id, user.id);
      }
      const teamALimit = await LimitModel.create({
        entityType: "team",
        entityId: teamA.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });
      await LimitModel.updateTokenLimitUsage(
        "team",
        teamA.id,
        "gpt-4o",
        1000000,
        1000000,
      );
      await LimitModel.patch(teamALimit.id, { lastCleanup: new Date() });

      expect(
        await LimitValidationService.checkLimitsBeforeRequest({
          agentId: agent.id,
          userId: memberOfB.id,
        }),
      ).toBeNull();
      expect(
        await LimitValidationService.checkLimitsBeforeRequest({
          agentId: agent.id,
          userId: memberOfA.id,
        }),
      ).not.toBeNull();
    });

    test("should return refusal message when limit is exceeded", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: ["gpt-4o"],
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      const [refusalMessage, contentMessage] = result as unknown as [
        string,
        string,
      ];

      expect(refusalMessage).toContain(
        "<archestra-limit-type>token_cost</archestra-limit-type>",
      );
      expect(refusalMessage).toContain("<archestra-limit-current-usage>");
      expect(refusalMessage).toContain("<archestra-limit-value>");

      expect(contentMessage).toContain("blocked by Archestra");
      expect(contentMessage).toContain("cost limit");
      expect(contentMessage).toContain("Current usage:");
      expect(contentMessage).toContain("Limit:");
    });

    test("reports a spend limit with no recorded usage in dollars, not tokens", async ({
      makeAgent,
    }) => {
      // An all-models limit has no usage rows until its first charge, so a $0
      // budget blocks before any usage exists.
      const agent = await makeAgent();
      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 0,
      });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      const [refusalMessage, contentMessage] = result as unknown as [
        string,
        string,
      ];
      expect(contentMessage).toContain("Current usage: $0.00");
      expect(contentMessage).toContain("Limit: $0.00");
      expect(contentMessage).not.toContain("tokens");
      expect(refusalMessage).toContain(
        "<archestra-limit-unit>usd</archestra-limit-unit>",
      );
    });

    test("fails closed when the budgets cannot be read", async () => {
      // A request whose budgets cannot be read could spend past them unseen.
      await expect(
        LimitValidationService.checkLimitsBeforeRequest({
          agentId: "not-a-uuid",
        }),
      ).rejects.toThrow();
    });

    test("should handle agents with no team assignments", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent();
      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });
      expect(result).toBeNull();
    });

    test("should block request when all-models limit is exceeded", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        1000000,
        1000000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("agent-level");
    });

    test("allows request when agent all-models limit is not exceeded", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1_000_000_000,
        model: null,
      });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).toBeNull();
    });

    test("accumulates usage across multiple models for all-models limit check", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const limit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "gpt-4o",
        1_000_000,
        0,
      );
      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        1_000_000,
        0,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
    });

    test("blocks on all-models limit when agent has both specific and all-models limits", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });

      const specificLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1_000_000_000,
        model: ["gpt-4o"],
      });

      const allModelsLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "agent",
        agent.id,
        "claude-3-5-sonnet-20241022",
        1_000_000,
        1_000_000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(specificLimit.id, { lastCleanup: new Date() });
      await LimitModel.patch(allModelsLimit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("agent-level");
    });

    test("creates user all-models limit with null model", async ({
      makeUser,
    }) => {
      const user = await makeUser();

      const limit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: null,
      });

      expect(limit.model).toBeNull();

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(0);
    });

    test("blocks request when user all-models limit is exceeded", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const user = await makeUser();

      const limit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "user",
        user.id,
        "gpt-4o",
        1_000_000,
        1_000_000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("user-level");
    });

    test("allows request when user all-models limit is not exceeded", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const user = await makeUser();

      await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1_000_000_000,
        model: null,
      });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: user.id,
      });

      expect(result).toBeNull();
    });

    test("creates virtual_key all-models limit with null model", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      const limit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 250000,
        model: null,
      });

      expect(limit.model).toBeNull();

      const modelUsage = await LimitModel.getRawModelUsage(limit.id);
      expect(modelUsage).toHaveLength(0);
    });

    test("blocks request when virtual_key all-models limit is exceeded", async ({
      makeAgent,
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const agent = await makeAgent({ name: "Test Agent" });
      const org = await makeOrganization();
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      const limit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: apiKey.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      await LimitModel.updateTokenLimitUsage(
        "virtual_key",
        apiKey.id,
        "gpt-4o",
        1_000_000,
        1_000_000,
      );

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        virtualKeyId: apiKey.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("virtual key-level");
    });

    test("blocks request when org all-models limit is exceeded", async ({
      makeOrganization,
      makeAdmin,
      makeTeam,
      makeMember,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      const team = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      await makeMember(admin.id, org.id, { role: "admin" });

      const limit = await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 1,
        model: null,
      });

      // Prevent cleanup from resetting test data
      await LimitModel.patch(limit.id, { lastCleanup: new Date() });

      await LimitModel.updateTokenLimitUsage(
        "organization",
        org.id,
        "gpt-4o",
        1_000_000,
        1_000_000,
      );

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
      });

      expect(result).not.toBeNull();
      expect(result?.[1]).toContain("organization-level");
    });

    test("evaluates limits across all entity levels without an N+1", async ({
      makeOrganization,
      makeAdmin,
      makeTeam,
      makeMember,
      makeAgent,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      const team = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      await makeMember(admin.id, org.id, { role: "admin" });
      const secret = await makeSecret();
      const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

      // A token_cost limit (with usage) at every level the pre-request check
      // inspects. Before batching, each level issued its own limit_model_usage
      // and models lookups, so model pricing was fetched once per level.
      const levels: {
        entityType: "agent" | "user" | "team" | "organization" | "virtual_key";
        entityId: string;
      }[] = [
        { entityType: "virtual_key", entityId: apiKey.id },
        { entityType: "user", entityId: admin.id },
        { entityType: "agent", entityId: agent.id },
        { entityType: "team", entityId: team.id },
        { entityType: "organization", entityId: org.id },
      ];
      for (const { entityType, entityId } of levels) {
        const limit = await LimitModel.create({
          entityType,
          entityId,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: ["gpt-4o"],
        });
        // Keep usage well under the limit so the request is allowed and every
        // level is evaluated (no early-exit on a violation).
        await LimitModel.updateTokenLimitUsage(
          entityType,
          entityId,
          "gpt-4o",
          1,
          1,
        );
        await LimitModel.patch(limit.id, { lastCleanup: new Date() });
      }

      const findByModelIdsOnlySpy = vi.spyOn(ModelModel, "findByModelIdsOnly");

      const result = await LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: admin.id,
        virtualKeyId: apiKey.id,
      });

      expect(result).toBeNull();
      // One batched pricing lookup for the whole request, not one per level.
      expect(findByModelIdsOnlySpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe("cleanupLimitsIfNeeded", () => {
  test("cleans up organization limits", async ({ makeOrganization }) => {
    const org = await makeOrganization();

    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { organization: org.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleans up agent limits", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleans up team limits", async ({
    makeOrganization,
    makeUser,
    makeTeam,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);

    const limit = await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 500, 500);

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { team: [team.id] },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleans up user limits", async ({ makeUser }) => {
    const user = await makeUser();

    const limit = await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage("user", user.id, "gpt-4o", 500, 500);

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { user: user.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleans up virtual_key limits", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const secret = await makeSecret();
    const apiKey = await makeLlmProviderApiKey(org.id, secret.id);

    const limit = await LimitModel.create({
      entityType: "virtual_key",
      entityId: apiKey.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "virtual_key",
      apiKey.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { virtual_key: apiKey.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleans up multiple entity types in single call", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const teamLimit = await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 300, 300);

    await LimitModel.cleanupLimitsIfNeeded({
      entities: {
        agent: agent.id,
        team: [team.id],
      },
    });

    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    const teamUsage = await LimitModel.getRawModelUsage(teamLimit.id);
    expect(teamUsage[0].currentUsageTokensIn).toBe(0);
    expect(teamUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("does not clean limits with recent lastCleanup", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(500);
    expect(modelUsage[0].currentUsageTokensOut).toBe(500);
  });

  test("uses each limit cleanup interval", async ({ makeOrganization }) => {
    const org = await makeOrganization();

    const hourlyLimit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
      cleanupInterval: "1h",
    });
    const monthlyLimit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
      cleanupInterval: "1m",
    });

    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    const twoDaysAgo = new Date();
    twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);
    await LimitModel.patch(hourlyLimit.id, { lastCleanup: twoDaysAgo });
    await LimitModel.patch(monthlyLimit.id, { lastCleanup: twoDaysAgo });

    await LimitModel.cleanupLimitsIfNeeded({
      allForOrganizationId: org.id,
    });

    const hourlyUsage = await LimitModel.getRawModelUsage(hourlyLimit.id);
    const monthlyUsage = await LimitModel.getRawModelUsage(monthlyLimit.id);
    expect(hourlyUsage[0].currentUsageTokensIn).toBe(0);
    expect(monthlyUsage[0].currentUsageTokensIn).toBe(500);
  });

  test("resets calendar monthly limits only after the month boundary", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();

    const dueLimit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
      cleanupInterval: "calendar_month",
    });
    const currentMonthLimit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
      cleanupInterval: "calendar_month",
    });

    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    // Straddle the month boundary the cleanup query itself computes. That
    // boundary is `date_trunc('month', now())` evaluated in the database's
    // timezone, so timestamps derived from the JS local calendar disagree with
    // it whenever the runner's timezone and the database's sit on opposite
    // sides of a month boundary — the two are hours apart around midnight on
    // the 1st, which used to flip both assertions.
    const monthStart = sql`date_trunc('month', now())`;
    await db
      .update(schema.limitsTable)
      .set({ lastCleanup: sql`${monthStart} - interval '1 second'` })
      .where(eq(schema.limitsTable.id, dueLimit.id));
    await db
      .update(schema.limitsTable)
      .set({ lastCleanup: monthStart })
      .where(eq(schema.limitsTable.id, currentMonthLimit.id));

    await LimitModel.cleanupLimitsIfNeeded({
      allForOrganizationId: org.id,
    });

    const dueUsage = await LimitModel.getRawModelUsage(dueLimit.id);
    const currentMonthUsage = await LimitModel.getRawModelUsage(
      currentMonthLimit.id,
    );
    expect(dueUsage[0].currentUsageTokensIn).toBe(0);
    expect(currentMonthUsage[0].currentUsageTokensIn).toBe(500);
  });

  test("calendar Sunday week starts on the current Sunday", async () => {
    const sunday = "2026-06-07 15:30:00";
    const tuesday = "2026-06-09 15:30:00";

    const result = await db.execute<{
      sunday_period_start: string;
      tuesday_period_start: string;
    }>(sql`
      select
        to_char(
          date_trunc('day', ${sunday}::timestamp)
            - (extract(dow from ${sunday}::timestamp) * interval '1 day'),
          'YYYY-MM-DD HH24:MI:SS'
        ) as sunday_period_start,
        to_char(
          date_trunc('day', ${tuesday}::timestamp)
            - (extract(dow from ${tuesday}::timestamp) * interval '1 day'),
          'YYYY-MM-DD HH24:MI:SS'
        ) as tuesday_period_start
    `);

    expect(result.rows[0].sunday_period_start).toBe("2026-06-07 00:00:00");
    expect(result.rows[0].tuesday_period_start).toBe("2026-06-07 00:00:00");
  });

  test("default user limits do not create per-user limit rows", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const firstUser = await makeUser();
    const secondUser = await makeUser();
    await makeMember(firstUser.id, org.id);
    await makeMember(secondUser.id, org.id);

    const manualLimit = await LimitModel.create({
      entityType: "user",
      entityId: firstUser.id,
      limitType: "token_cost",
      limitValue: 25,
      model: ["manual-model"],
      cleanupInterval: "1m",
    });

    // The org-wide default lives in the unified default_user_limits store
    // (NULL environment), never as a concrete per-user `limits` row.
    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 100,
      model: ["gpt-4o"],
      cleanupInterval: "12h",
    });

    const firstUserLimits = await LimitModel.findAll("user", firstUser.id);
    const secondUserLimits = await LimitModel.findAll("user", secondUser.id);
    expect(firstUserLimits).toHaveLength(1);
    expect(secondUserLimits).toHaveLength(0);
    expect(
      firstUserLimits.find((limit) => limit.id === manualLimit.id),
    ).toBeDefined();
  });

  test("enforces default user limits as inherited limits", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({ organizationId: org.id });

    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 1,
      model: ["gpt-4o"],
      cleanupInterval: "1w",
    });
    const interaction = await makeInteraction(agent.id, {
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 100,
    });
    await db
      .update(schema.interactionsTable)
      .set({
        userId: user.id,
        cost: "2",
      })
      .where(eq(schema.interactionsTable.id, interaction.id));

    const limits = await LimitModel.findAll("user", user.id);
    expect(limits).toHaveLength(0);

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
    });
    expect(result).not.toBeNull();
    expect(result?.[1]).toContain("default user cost limit");
    expect(result?.[2]).toMatchObject({
      entityType: "user",
      limitType: "token_cost",
      source: "default_user",
      entityName: user.email,
    });
  });

  test("subscription-billed interactions do not count toward default user limits", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({ organizationId: org.id });

    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 1,
      model: ["gpt-4o"],
      cleanupInterval: "1w",
    });

    // Subscription usage costs the org $0 and must not burn the default limit,
    // even when its list-price estimate is far over the cap.
    const subscriptionInteraction = await makeInteraction(agent.id, {
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 100,
      cost: "5",
      billingMode: "subscription",
    });
    await db
      .update(schema.interactionsTable)
      .set({ userId: user.id })
      .where(eq(schema.interactionsTable.id, subscriptionInteraction.id));

    const allowed = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
    });
    expect(allowed).toBeNull();

    // A metered interaction over the cap still trips the limit.
    const meteredInteraction = await makeInteraction(agent.id, {
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 100,
      cost: "2",
      billingMode: "metered",
    });
    await db
      .update(schema.interactionsTable)
      .set({ userId: user.id })
      .where(eq(schema.interactionsTable.id, meteredInteraction.id));

    const blocked = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
    });
    expect(blocked).not.toBeNull();
    expect(blocked?.[1]).toContain("default user cost limit");
    expect(blocked?.[2]).toMatchObject({
      entityType: "user",
      limitType: "token_cost",
      source: "default_user",
      entityName: user.email,
    });
  });

  test("custom user limits override the inherited default user limit", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({ organizationId: org.id });

    await EnvironmentDefaultUserLimitModel.create({
      organizationId: org.id,
      environmentId: null,
      limitValue: 1,
      model: null,
      cleanupInterval: "1w",
    });
    await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 100,
      model: null,
      cleanupInterval: "1w",
    });
    const interaction = await makeInteraction(agent.id, {
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 100,
    });
    await db
      .update(schema.interactionsTable)
      .set({
        userId: user.id,
        cost: "2",
      })
      .where(eq(schema.interactionsTable.id, interaction.id));

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
    });
    expect(result).toBeNull();
  });

  test("cleans limits with null lastCleanup", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const limit = await LimitModel.create({
      lastCleanup: null,
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id },
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("filters by entityType and entityId options", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const teamLimit = await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 300, 300);

    await LimitModel.cleanupLimitsIfNeeded({
      entityType: "agent",
      entityId: agent.id,
    });

    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    const teamUsage = await LimitModel.getRawModelUsage(teamLimit.id);
    expect(teamUsage[0].currentUsageTokensIn).toBe(300);
    expect(teamUsage[0].currentUsageTokensOut).toBe(300);
  });

  test("filters by limitType option", async ({ makeAgent }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const tokenLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entityType: "agent",
      entityId: agent.id,
      limitType: "mcp_server_calls",
    });

    const modelUsage = await LimitModel.getRawModelUsage(tokenLimit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(500);
    expect(modelUsage[0].currentUsageTokensOut).toBe(500);
  });

  test("handles empty entities gracefully", async ({ makeOrganization }) => {
    const org = await makeOrganization();

    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: {},
    });

    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(500);
    expect(modelUsage[0].currentUsageTokensOut).toBe(500);
  });

  test("handles unknown organization gracefully", async () => {
    await expect(
      LimitModel.cleanupLimitsIfNeeded({
        entities: { organization: "non-existent-org-id" },
      }),
    ).resolves.toBeUndefined();
  });

  test("with entities and entityType filter", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const teamLimit = await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 300, 300);

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id, team: [team.id] },
      entityType: "agent",
    });

    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    const teamUsage = await LimitModel.getRawModelUsage(teamLimit.id);
    expect(teamUsage[0].currentUsageTokensIn).toBe(0);
    expect(teamUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("with entities and entityId filter", async ({ makeAgent }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const limit1 = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const limit2 = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 500000,
      model: ["claude-3-5-sonnet-20241022"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "claude-3-5-sonnet-20241022",
      300,
      300,
    );

    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id },
      entityId: agent.id,
    });

    const usage1 = await LimitModel.getRawModelUsage(limit1.id);
    expect(usage1[0].currentUsageTokensIn).toBe(0);
    expect(usage1[0].currentUsageTokensOut).toBe(0);

    const usage2 = await LimitModel.getRawModelUsage(limit2.id);
    expect(usage2[0].currentUsageTokensIn).toBe(0);
    expect(usage2[0].currentUsageTokensOut).toBe(0);
  });
});

describe("checkLimitsBeforeRequest cleanup integration", () => {
  test("cleans up all 5 entity types in a single checkLimitsBeforeRequest call", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
    makeTeamMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    const secret = await makeSecret();
    const apiKey = await makeLlmProviderApiKey(org.id, secret.id);
    await makeMember(user.id, org.id, { role: "admin" });
    await makeTeamMember(team.id, user.id);

    // Create limits for all 5 entity types
    const vkLimit = await LimitModel.create({
      entityType: "virtual_key",
      entityId: apiKey.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const userLimit = await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const teamLimit = await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const orgLimit = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add usage to all limits
    await LimitModel.updateTokenLimitUsage(
      "virtual_key",
      apiKey.id,
      "gpt-4o",
      100,
      100,
    );
    await LimitModel.updateTokenLimitUsage("user", user.id, "gpt-4o", 200, 200);
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      300,
      300,
    );
    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 400, 400);
    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    // Call checkLimitsBeforeRequest which triggers cleanup for all entity types
    await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
      virtualKeyId: apiKey.id,
    });

    // Verify all limits were cleaned up
    const vkUsage = await LimitModel.getRawModelUsage(vkLimit.id);
    expect(vkUsage[0].currentUsageTokensIn).toBe(0);
    expect(vkUsage[0].currentUsageTokensOut).toBe(0);

    const userUsage = await LimitModel.getRawModelUsage(userLimit.id);
    expect(userUsage[0].currentUsageTokensIn).toBe(0);
    expect(userUsage[0].currentUsageTokensOut).toBe(0);

    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    const teamUsage = await LimitModel.getRawModelUsage(teamLimit.id);
    expect(teamUsage[0].currentUsageTokensIn).toBe(0);
    expect(teamUsage[0].currentUsageTokensOut).toBe(0);

    const orgUsage = await LimitModel.getRawModelUsage(orgLimit.id);
    expect(orgUsage[0].currentUsageTokensIn).toBe(0);
    expect(orgUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleanup resets usage before limit check, allowing previously blocked request", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    // Create a limit with low threshold
    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1,
      model: ["gpt-4o"],
    });

    // Add usage that exceeds the limit
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      1000000,
      1000000,
    );

    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    // Verify limit is exceeded before cleanup
    const beforeCheck = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });
    expect(beforeCheck).not.toBeNull();

    // Now set lastCleanup to null so cleanup will reset usage
    await LimitModel.patch(limit.id, { lastCleanup: null });

    // Call checkLimitsBeforeRequest - cleanup should reset usage first
    const afterCheck = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Request should now be allowed because cleanup reset the usage
    expect(afterCheck).toBeNull();

    // Verify usage was actually reset
    const modelUsage = await LimitModel.getRawModelUsage(limit.id);
    expect(modelUsage[0].currentUsageTokensIn).toBe(0);
    expect(modelUsage[0].currentUsageTokensOut).toBe(0);
  });

  test("mixed lastCleanup states - old gets reset, recent stays intact in same call", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    await makeMember(user.id, org.id, { role: "admin" });

    // Create two agent limits - one with old lastCleanup, one with recent
    const oldLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const recentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["claude-3-5-sonnet-20241022"],
    });

    // Add usage to both
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "claude-3-5-sonnet-20241022",
      300,
      300,
    );

    // First day of the previous calendar month, so the default calendar_month
    // cleanup fires regardless of today's day-of-month.
    const oldDate = new Date();
    oldDate.setDate(1);
    oldDate.setMonth(oldDate.getMonth() - 1);
    await LimitModel.patch(oldLimit.id, { lastCleanup: oldDate });

    // Set recent lastCleanup (just now)
    await LimitModel.patch(recentLimit.id, { lastCleanup: new Date() });

    // Call checkLimitsBeforeRequest which triggers cleanup
    await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Old limit should have been reset
    const oldUsage = await LimitModel.getRawModelUsage(oldLimit.id);
    expect(oldUsage[0].currentUsageTokensIn).toBe(0);
    expect(oldUsage[0].currentUsageTokensOut).toBe(0);

    // Recent limit should NOT have been reset
    const recentUsage = await LimitModel.getRawModelUsage(recentLimit.id);
    expect(recentUsage[0].currentUsageTokensIn).toBe(300);
    expect(recentUsage[0].currentUsageTokensOut).toBe(300);
  });

  test("all 5 entity types present with virtual_key + user + agent + team + organization", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeTeam,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    const secret = await makeSecret();
    const apiKey = await makeLlmProviderApiKey(org.id, secret.id);
    await makeMember(user.id, org.id, { role: "admin" });

    // Create limits for all entity types with high thresholds so they don't block
    await LimitModel.create({
      entityType: "virtual_key",
      entityId: apiKey.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.create({
      entityType: "team",
      entityId: team.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add some usage to all
    await LimitModel.updateTokenLimitUsage(
      "virtual_key",
      apiKey.id,
      "gpt-4o",
      100,
      100,
    );
    await LimitModel.updateTokenLimitUsage("user", user.id, "gpt-4o", 200, 200);
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      300,
      300,
    );
    await LimitModel.updateTokenLimitUsage("team", team.id, "gpt-4o", 400, 400);
    await LimitModel.updateTokenLimitUsage(
      "organization",
      org.id,
      "gpt-4o",
      500,
      500,
    );

    // Call checkLimitsBeforeRequest with all entity types
    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
      virtualKeyId: apiKey.id,
    });

    // Should be allowed since all limits have high thresholds
    expect(result).toBeNull();
  });

  test("cleanup only affects limits for entities passed in options, not unrelated limits", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeTeam,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
      access: { teams: [team.id] },
    });
    const otherAgent = await makeAgent({ name: "Other Agent" });
    await makeMember(user.id, org.id, { role: "admin" });

    // Create limit for agent
    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Create limit for unrelated agent
    const otherLimit = await LimitModel.create({
      entityType: "agent",
      entityId: otherAgent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add usage to both
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage(
      "agent",
      otherAgent.id,
      "gpt-4o",
      300,
      300,
    );

    // Call checkLimitsBeforeRequest for agent only
    await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Agent limit should be cleaned
    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    // Other agent limit should NOT be cleaned
    const otherUsage = await LimitModel.getRawModelUsage(otherLimit.id);
    expect(otherUsage[0].currentUsageTokensIn).toBe(300);
    expect(otherUsage[0].currentUsageTokensOut).toBe(300);
  });

  test("checkEntityLimits with multiple limits on same entity (different models)", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    // Create 2 agent limits: one for gpt-4o (low) and one for claude (high)
    const gpt4Limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1,
      model: ["gpt-4o"],
    });

    await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["claude-3-5-sonnet-20241022"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      1_000_000_000,
      1_000_000_000,
    );

    await LimitModel.patch(gpt4Limit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    expect(result).not.toBeNull();
    const [refusalMessage] = result as unknown as [string, string];
    expect(refusalMessage).toContain(
      "<archestra-limit-type>token_cost</archestra-limit-type>",
    );
  });

  test("checkEntityLimits with all-models and specific-model limits on same entity", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const allModelsLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1,
      model: null,
    });

    const specificLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      1_000_000_000,
      1_000_000_000,
    );

    await LimitModel.patch(allModelsLimit.id, { lastCleanup: new Date() });
    await LimitModel.patch(specificLimit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    expect(result).not.toBeNull();
  });

  test("checkEntityLimits allows request when usage is under limit value", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000,
      model: ["gpt-4o"],
    });

    // Add usage under limit
    await LimitModel.updateTokenLimitUsage("agent", agent.id, "gpt-4o", 500, 0);

    // Prevent cleanup from resetting test data
    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Allowed - usage under limit
    expect(result).toBeNull();
  });

  test("checkEntityLimits blocks request when usage exactly equals limit value", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 0,
      model: ["gpt-4o"],
    });

    // Add any usage
    await LimitModel.updateTokenLimitUsage("agent", agent.id, "gpt-4o", 100, 0);

    // Prevent cleanup from resetting test data
    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Blocked - >= comparison
    expect(result).not.toBeNull();
  });

  test("checkEntityLimits with entity that has limits but zero usage", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Prevent cleanup from resetting test data
    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    // Allowed - no usage
    expect(result).toBeNull();
  });

  test("checkEntityLimits returns correct metadata in refusal message", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    const limit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1,
      model: ["gpt-4o"],
    });

    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      1_000_000_000,
      1_000_000_000,
    );

    await LimitModel.patch(limit.id, { lastCleanup: new Date() });

    const result = await LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
    });

    expect(result).not.toBeNull();
    const [refusalMessage] = result as unknown as [string, string];
    expect(refusalMessage).toContain(
      "<archestra-limit-type>token_cost</archestra-limit-type>",
    );
    expect(refusalMessage).toContain(
      `<archestra-limit-entity-type>agent</archestra-limit-entity-type>`,
    );
    expect(refusalMessage).toContain(
      `<archestra-limit-entity-id>${agent.id}</archestra-limit-entity-id>`,
    );
    expect(result?.[1]).toContain('Affected agent: "Test Agent".');
    expect(result?.[1]).not.toContain(agent.id);
    expect(result?.[2]).toMatchObject({
      entityType: "agent",
      limitType: "token_cost",
      entityName: agent.name,
      source: "explicit",
    });
  });

  test("does not reset limits for entity types not included in entities", async ({
    makeAgent,
    makeUser,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });
    const user = await makeUser();

    const agentLimit = await LimitModel.create({
      entityType: "agent",
      entityId: agent.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const userLimit = await LimitModel.create({
      entityType: "user",
      entityId: user.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add usage to both
    await LimitModel.updateTokenLimitUsage(
      "agent",
      agent.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage("user", user.id, "gpt-4o", 300, 300);

    // Call cleanup with only agent
    await LimitModel.cleanupLimitsIfNeeded({
      entities: { agent: agent.id },
    });

    // Agent reset to 0
    const agentUsage = await LimitModel.getRawModelUsage(agentLimit.id);
    expect(agentUsage[0].currentUsageTokensIn).toBe(0);
    expect(agentUsage[0].currentUsageTokensOut).toBe(0);

    // User NOT reset
    const userUsage = await LimitModel.getRawModelUsage(userLimit.id);
    expect(userUsage[0].currentUsageTokensIn).toBe(300);
    expect(userUsage[0].currentUsageTokensOut).toBe(300);
  });

  test("does not reset limits for different entity ID of same type", async ({
    makeUser,
  }) => {
    const user1 = await makeUser();
    const user2 = await makeUser();

    const user1Limit = await LimitModel.create({
      entityType: "user",
      entityId: user1.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const user2Limit = await LimitModel.create({
      entityType: "user",
      entityId: user2.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add usage to both
    await LimitModel.updateTokenLimitUsage(
      "user",
      user1.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage(
      "user",
      user2.id,
      "gpt-4o",
      300,
      300,
    );

    // Call cleanup with only user1
    await LimitModel.cleanupLimitsIfNeeded({
      entities: { user: user1.id },
    });

    // user1 reset to 0
    const user1Usage = await LimitModel.getRawModelUsage(user1Limit.id);
    expect(user1Usage[0].currentUsageTokensIn).toBe(0);
    expect(user1Usage[0].currentUsageTokensOut).toBe(0);

    // user2 NOT reset
    const user2Usage = await LimitModel.getRawModelUsage(user2Limit.id);
    expect(user2Usage[0].currentUsageTokensIn).toBe(300);
    expect(user2Usage[0].currentUsageTokensOut).toBe(300);
  });

  test("multiple teams in entities array all get cleaned", async ({
    makeOrganization,
    makeUser,
    makeTeam,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const team1 = await makeTeam(org.id, user.id);
    const team2 = await makeTeam(org.id, user.id);

    const team1Limit = await LimitModel.create({
      entityType: "team",
      entityId: team1.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    const team2Limit = await LimitModel.create({
      entityType: "team",
      entityId: team2.id,
      limitType: "token_cost",
      limitValue: 1000000,
      model: ["gpt-4o"],
    });

    // Add usage to both
    await LimitModel.updateTokenLimitUsage(
      "team",
      team1.id,
      "gpt-4o",
      500,
      500,
    );
    await LimitModel.updateTokenLimitUsage(
      "team",
      team2.id,
      "gpt-4o",
      300,
      300,
    );

    // Call cleanup with both teams
    await LimitModel.cleanupLimitsIfNeeded({
      entities: { team: [team1.id, team2.id] },
    });

    // Both reset to 0
    const team1Usage = await LimitModel.getRawModelUsage(team1Limit.id);
    expect(team1Usage[0].currentUsageTokensIn).toBe(0);
    expect(team1Usage[0].currentUsageTokensOut).toBe(0);

    const team2Usage = await LimitModel.getRawModelUsage(team2Limit.id);
    expect(team2Usage[0].currentUsageTokensIn).toBe(0);
    expect(team2Usage[0].currentUsageTokensOut).toBe(0);
  });

  test("cleanup with no options at all resolves without error", async () => {
    await expect(LimitModel.cleanupLimitsIfNeeded({})).resolves.toBeUndefined();
  });

  test("batch loads and deletes only limits in the requested organization", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const foreignOrganization = await makeOrganization();
    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: organization.id,
      limitType: "token_cost",
      limitValue: 100,
      model: ["gpt-4o"],
    });
    const foreignLimit = await LimitModel.create({
      entityType: "organization",
      entityId: foreignOrganization.id,
      limitType: "token_cost",
      limitValue: 100,
      model: ["gpt-4o"],
    });

    const visible = await LimitModel.findByIdsInOrganization(
      [limit.id, foreignLimit.id],
      organization.id,
    );
    expect(visible.map((row) => row.id)).toEqual([limit.id]);

    await LimitModel.deleteMany(visible.map((row) => row.id));
    expect(await LimitModel.findById(limit.id)).toBeNull();
    expect(await LimitModel.findById(foreignLimit.id)).not.toBeNull();
  });
});
