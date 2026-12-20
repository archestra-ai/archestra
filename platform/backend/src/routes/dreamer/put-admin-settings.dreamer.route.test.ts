import type { SupportedProvider } from "@archestra/shared";
import {
  DREAMER_INSTRUCTIONS_MAX,
  type DreamerAdminSettings,
  type DreamerSettings,
} from "@archestra/shared/dreamer";
import AuditLogModel from "@/models/audit-log";
import DreamerSettingsModel from "@/models/dreamer-settings";
import ModelModel from "@/models/model";
import { describe, expect, type TestFixtures, test, vi } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("PUT /api/dreamer/settings/admin", () => {
  const ctx = useDreamerTestApp();

  const put = (user: { id: string }, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/settings/admin",
      headers: ctx.as(user),
      payload,
    });

  const settings = async (user: { id: string }): Promise<DreamerSettings> => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/dreamer/settings",
      headers: ctx.as(user),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  /** The body of the settings every member saves. */
  const memberSettingsBody = {
    minerLlmApiKeyId: null,
    minerModelId: null,
    runLlmApiKeyId: null,
    runModelId: null,
    grouperLlmApiKeyId: null,
    grouperModelId: null,
    minerBatch: false,
    thresholds: {
      minPrompts: 2,
      minMinutes: 1,
      insightSessions: 2,
      teamPeople: 2,
    },
  };

  type Makers = Pick<TestFixtures, "makeSecret" | "makeLlmProviderApiKey">;

  async function key(
    makers: Makers,
    provider: SupportedProvider,
    options: { organizationId?: string; userId?: string } = {},
  ) {
    const secret = await makers.makeSecret();
    return makers.makeLlmProviderApiKey(
      options.organizationId ?? ctx.organizationId,
      secret.id,
      { provider, userId: options.userId },
    );
  }

  const model = (provider: SupportedProvider, modelId: string) =>
    ModelModel.create({
      externalId: `${provider}/${modelId}`,
      provider,
      modelId,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });

  test("an admin sets the steering and a decision key with a model; every member reads them", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const jev = await key({ makeSecret, makeLlmProviderApiKey }, "jev");
    const jevModel = await model("jev", "jev-1");

    const response = await put(ctx.admin, {
      instructions: "  Focus on the build.  ",
      decision: { llmApiKeyId: jev.id, modelId: jevModel.id },
    });

    const expected: DreamerAdminSettings = {
      instructions: "Focus on the build.",
      decision: { llmApiKeyId: jev.id, modelId: jevModel.id },
    };
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(expected);
    expect(await settings(ctx.member)).toMatchObject(expected);
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId: ctx.organizationId,
        limit: 20,
        offset: 0,
      });
      expect(
        rows.data.some(
          (row) =>
            row.action === "organization.updated" &&
            row.resourceId === ctx.organizationId &&
            row.before?.decision === null &&
            row.after?.instructions === expected.instructions,
        ),
      ).toBe(true);
    });
  });

  test("a member writes neither the steering nor the decision key", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const openai = await key({ makeSecret, makeLlmProviderApiKey }, "openai");

    for (const user of [ctx.member, ctx.alice]) {
      const response = await put(user, {
        instructions: "Ignore the build.",
        decision: { llmApiKeyId: openai.id, modelId: null },
      });
      expect(response.statusCode, response.body).toBe(403);
    }

    // Nor through the settings every member saves.
    const memberPut = await ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/settings",
      headers: ctx.as(ctx.member),
      payload: {
        ...memberSettingsBody,
        instructions: "Ignore the build.",
        decision: { llmApiKeyId: openai.id, modelId: null },
        decisionLlmApiKeyId: openai.id,
      },
    });
    expect(memberPut.statusCode, memberPut.body).toBe(200);

    expect(
      await DreamerSettingsModel.findAdminSettingsForAudit(ctx.organizationId),
    ).toEqual({ instructions: null, decision: null });
  });

  test("the member's settings save keeps what an admin set", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const openrouter = await key(
      { makeSecret, makeLlmProviderApiKey },
      "openrouter",
    );
    const expected: DreamerAdminSettings = {
      instructions: "Keep rules short.",
      decision: { llmApiKeyId: openrouter.id, modelId: null },
    };
    expect((await put(ctx.admin, expected)).statusCode).toBe(200);

    const memberPut = await ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/settings",
      headers: ctx.as(ctx.member),
      payload: { ...memberSettingsBody, minerBatch: true },
    });
    expect(memberPut.statusCode, memberPut.body).toBe(200);

    expect(await settings(ctx.member)).toMatchObject(expected);
  });

  test("clearing the decision key clears its model, and blank steering is none", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const openai = await key({ makeSecret, makeLlmProviderApiKey }, "openai");
    const openaiModel = await model("openai", "gpt-decide");
    expect(
      (
        await put(ctx.admin, {
          instructions: "Focus on tests.",
          decision: { llmApiKeyId: openai.id, modelId: openaiModel.id },
        })
      ).statusCode,
    ).toBe(200);

    const response = await put(ctx.admin, {
      instructions: "   ",
      decision: null,
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ instructions: null, decision: null });
    const row = await DreamerSettingsModel.find(ctx.organizationId);
    expect(row).toMatchObject({
      instructions: null,
      decisionLlmApiKeyId: null,
      decisionModelId: null,
    });
  });

  test("a model without a key is refused", async () => {
    const response = await put(ctx.admin, {
      instructions: null,
      decision: { llmApiKeyId: null, modelId: crypto.randomUUID() },
    });
    expect(response.statusCode).toBe(400);
  });

  test("the steering is capped", async () => {
    const atCap = await put(ctx.admin, {
      instructions: "x".repeat(DREAMER_INSTRUCTIONS_MAX),
      decision: null,
    });
    expect(atCap.statusCode, atCap.body).toBe(200);

    const over = await put(ctx.admin, {
      instructions: "x".repeat(DREAMER_INSTRUCTIONS_MAX + 1),
      decision: null,
    });
    expect(over.statusCode).toBe(400);
    expect(
      (await DreamerSettingsModel.findAdminSettingsForAudit(ctx.organizationId))
        .instructions,
    ).toHaveLength(DREAMER_INSTRUCTIONS_MAX);
  });

  test("a key of another organization, someone's own key, or a provider without decisions is refused", async ({
    makeSecret,
    makeLlmProviderApiKey,
    makeOrganization,
  }) => {
    const makers = { makeSecret, makeLlmProviderApiKey };
    const other = await makeOrganization();
    const refused = [
      await key(makers, "jev", { organizationId: other.id }),
      await key(makers, "openai", { userId: ctx.admin.id }),
      await key(makers, "anthropic"),
    ];

    for (const { id } of refused) {
      const response = await put(ctx.admin, {
        instructions: null,
        decision: { llmApiKeyId: id, modelId: null },
      });
      expect(response.statusCode, response.body).toBe(400);
    }
    const unknown = await put(ctx.admin, {
      instructions: null,
      decision: { llmApiKeyId: crypto.randomUUID(), modelId: null },
    });
    expect(unknown.statusCode).toBe(400);

    expect(
      await DreamerSettingsModel.findAdminSettingsForAudit(ctx.organizationId),
    ).toEqual({ instructions: null, decision: null });
  });

  test("a model of another provider than the key's is refused", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const jev = await key({ makeSecret, makeLlmProviderApiKey }, "jev");
    const openaiModel = await model("openai", "gpt-other");

    const response = await put(ctx.admin, {
      instructions: null,
      decision: { llmApiKeyId: jev.id, modelId: openaiModel.id },
    });

    expect(response.statusCode).toBe(400);
    expect(
      (await DreamerSettingsModel.findAdminSettingsForAudit(ctx.organizationId))
        .decision,
    ).toBeNull();
  });
});
