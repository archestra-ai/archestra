import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { GithubAppConfigModel } from "@/models";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { resolveNocturneModel } from "@/services/nocturne-settings";
import { describe, expect, type TestFixtures, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("PUT /api/nocturne/settings", () => {
  const ctx = useNocturneTestApp();

  const put = (user: { id: string }, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/settings",
      headers: ctx.as(user),
      payload,
    });

  const settings = async (user: { id: string }) => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/nocturne/settings",
      headers: ctx.as(user),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  const body = (overrides: Record<string, unknown> = {}) => ({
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
    ...overrides,
  });

  /** An organization key with the given models. */
  async function keyWith(
    makers: Pick<TestFixtures, "makeSecret" | "makeLlmProviderApiKey">,
    name: string,
    modelIds: string[],
  ) {
    const secret = await makers.makeSecret();
    const key = await makers.makeLlmProviderApiKey(
      ctx.organizationId,
      secret.id,
      { provider: "openai", name },
    );
    const models = [];
    for (const modelId of modelIds) {
      models.push(
        await ModelModel.create({
          externalId: `openai/${modelId}`,
          provider: "openai",
          modelId,
          inputModalities: ["text"],
          outputModalities: ["text"],
        }),
      );
    }
    await link(key.id, models);
    return { keyId: key.id, models };
  }

  const link = (keyId: string, models: { id: string; modelId: string }[]) =>
    LlmProviderApiKeyModelLinkModel.syncModelsForApiKey(
      keyId,
      models.map(({ id, modelId }) => ({ id, modelId })),
      "openai",
    );

  test("a member saves the Grouper's model of the run's key and the Miner's batch", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { keyId, models } = await keyWith(
      { makeSecret, makeLlmProviderApiKey },
      "Run key",
      ["run-model", "grouper-model"],
    );
    const [runModel, grouperModel] = models;

    const response = await put(
      ctx.member,
      body({
        runLlmApiKeyId: keyId,
        runModelId: runModel.id,
        grouperModelId: grouperModel.id,
        minerBatch: true,
      }),
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(await settings(ctx.alice)).toMatchObject({
      runLlmApiKeyId: keyId,
      runModelId: runModel.id,
      grouperModelId: grouperModel.id,
      minerBatch: true,
    });
    expect(
      (await resolveNocturneModel(ctx.organizationId, "grouper"))?.model.id,
    ).toBe(grouperModel.id);
    expect(
      (await resolveNocturneModel(ctx.organizationId, "run"))?.model.id,
    ).toBe(runModel.id);
  });

  test("the Grouper runs the run's model when none is chosen, or once its key no longer has it", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { keyId, models } = await keyWith(
      { makeSecret, makeLlmProviderApiKey },
      "Run key",
      ["run-model", "grouper-model"],
    );
    const [runModel, grouperModel] = models;
    expect(
      (
        await put(
          ctx.alice,
          body({ runLlmApiKeyId: keyId, runModelId: runModel.id }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (await resolveNocturneModel(ctx.organizationId, "grouper"))?.model.id,
    ).toBe(runModel.id);

    expect(
      (
        await put(
          ctx.alice,
          body({
            runLlmApiKeyId: keyId,
            runModelId: runModel.id,
            grouperModelId: grouperModel.id,
          }),
        )
      ).statusCode,
    ).toBe(200);
    await link(keyId, [runModel]);

    expect(await resolveNocturneModel(ctx.organizationId, "grouper")).toEqual({
      keyId,
      model: expect.objectContaining({ id: runModel.id }),
    });
  });

  test("the Grouper runs on its own key, and on the run's once that key no longer has its model", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const makers = { makeSecret, makeLlmProviderApiKey };
    const run = await keyWith(makers, "Run key", ["run-model"]);
    const own = await keyWith(makers, "Grouper key", ["grouper-model"]);

    const response = await put(
      ctx.member,
      body({
        runLlmApiKeyId: run.keyId,
        runModelId: run.models[0].id,
        grouperLlmApiKeyId: own.keyId,
        grouperModelId: own.models[0].id,
      }),
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(await settings(ctx.alice)).toMatchObject({
      grouperLlmApiKeyId: own.keyId,
      grouperModelId: own.models[0].id,
    });
    expect(await resolveNocturneModel(ctx.organizationId, "grouper")).toEqual({
      keyId: own.keyId,
      model: expect.objectContaining({ id: own.models[0].id }),
    });
    expect(await resolveNocturneModel(ctx.organizationId, "run")).toEqual({
      keyId: run.keyId,
      model: expect.objectContaining({ id: run.models[0].id }),
    });

    await link(own.keyId, []);
    expect(await resolveNocturneModel(ctx.organizationId, "grouper")).toEqual({
      keyId: run.keyId,
      model: expect.objectContaining({ id: run.models[0].id }),
    });
  });

  test("refuses a Grouper key without a model, or with a model of another key", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const makers = { makeSecret, makeLlmProviderApiKey };
    const run = await keyWith(makers, "Run key", ["run-model"]);
    const own = await keyWith(makers, "Grouper key", ["grouper-model"]);
    const payload = {
      runLlmApiKeyId: run.keyId,
      runModelId: run.models[0].id,
      grouperLlmApiKeyId: own.keyId,
    };

    const modelless = await put(ctx.alice, body(payload));
    const foreign = await put(
      ctx.alice,
      body({ ...payload, grouperModelId: run.models[0].id }),
    );

    expect(modelless.statusCode, modelless.body).toBe(400);
    expect(foreign.statusCode, foreign.body).toBe(400);
    expect(await NocturneSettingsModel.find(ctx.organizationId)).toBeNull();
  });

  test("refuses a Grouper model the run's key does not have, or with no key at all", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const run = await keyWith(
      { makeSecret, makeLlmProviderApiKey },
      "Run key",
      ["run-model"],
    );
    const other = await keyWith(
      { makeSecret, makeLlmProviderApiKey },
      "Other key",
      ["other-model"],
    );

    const foreign = await put(
      ctx.alice,
      body({
        runLlmApiKeyId: run.keyId,
        runModelId: run.models[0].id,
        grouperModelId: other.models[0].id,
      }),
    );
    // No run key and no organization default key: the Grouper has no key.
    const keyless = await put(
      ctx.alice,
      body({ grouperModelId: other.models[0].id }),
    );

    expect(foreign.statusCode, foreign.body).toBe(400);
    expect(keyless.statusCode, keyless.body).toBe(400);
    expect(await NocturneSettingsModel.find(ctx.organizationId)).toBeNull();
  });

  test("thresholds an older version stored read as today's, a team of one as two", async () => {
    expect((await put(ctx.member, body())).statusCode).toBe(200);
    await db
      .update(schema.nocturneSettingsTable)
      .set({
        thresholds: {
          minPrompts: 5,
          minMinutes: 1,
          insightSessions: 2,
          ruleSessions: 3,
          skillDays: 3,
          teamPeople: 1,
        } as never,
      })
      .where(
        eq(schema.nocturneSettingsTable.organizationId, ctx.organizationId),
      );

    expect((await settings(ctx.member)).thresholds).toEqual({
      minPrompts: 5,
      minMinutes: 1,
      insightSessions: 2,
      teamPeople: 2,
    });
  });

  test("refuses a team of one person", async () => {
    const payload = body();
    payload.thresholds.teamPeople = 1;

    const response = await put(ctx.member, payload);

    expect(response.statusCode).toBe(400);
  });

  test("neither sets nor clears the repository access", async () => {
    const app = await GithubAppConfigModel.create({
      organizationId: ctx.organizationId,
      name: "Reader",
      appId: "1",
      installationId: "2",
    });
    await NocturneSettingsModel.putRepoAccess({
      organizationId: ctx.organizationId,
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });

    const cleared = await put(
      ctx.admin,
      body({ githubAppConfigId: null, repoAllowlist: [] }),
    );
    const other = await GithubAppConfigModel.create({
      organizationId: ctx.organizationId,
      name: "Other",
      appId: "3",
      installationId: "4",
    });
    const set = await put(
      ctx.member,
      body({
        githubAppConfigId: other.id,
        repoAllowlist: ["github.com/acme/secret"],
      }),
    );

    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(set.statusCode, set.body).toBe(200);
    expect(await NocturneSettingsModel.find(ctx.organizationId)).toMatchObject({
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });
  });
});
