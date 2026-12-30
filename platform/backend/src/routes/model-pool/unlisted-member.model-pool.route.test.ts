/**
 * A pool refuses a member being added when its key can tell the model does not
 * exist: an Azure resource lists its deployments, and any other name is a 404
 * on every request. The real routes, service and model sync run; only Azure's
 * deployment listing is stubbed.
 */
import type { SupportedProvider } from "@archestra/shared";
import { HttpResponse, http } from "msw";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
} from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import type { User } from "@/types";

const server = useMswServer();
setupTestCacheManager();

const RESOURCE = "https://lab-resource.openai.azure.com/openai";

describe("a pool member whose key does not list its model", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  /** What the Azure resource answers its deployment listing with. */
  let deployed: string[];
  /** A key of that resource, whose last sync found `gpt-live`. */
  let key: { id: string; provider: SupportedProvider };

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      organizationId = (await makeOrganization()).id;
      const user = await makeUser();
      await makeMember(user.id, organizationId);
      deployed = ["gpt-live"];
      server.use(
        http.get(`${RESOURCE}/deployments`, () =>
          HttpResponse.json({
            data: deployed.map((id) => ({ id, model: "gpt-4.1-mini" })),
          }),
        ),
      );

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { organizationId, user: user as User });
      });
      const { default: modelPoolRoutes } = await import("./model-pool.routes");
      await app.register(modelPoolRoutes);

      key = await makeLlmProviderApiKey(
        organizationId,
        (await makeSecret({ secret: { apiKey: "azure-key" } })).id,
        { provider: "azure", baseUrl: RESOURCE, name: "azure-lab" },
      );
      await list(key, ["gpt-live"]);
    },
  );

  afterEach(async () => {
    await app.close();
  });

  /** Records what a key's last model sync found. */
  const list = async (
    key: { id: string; provider: SupportedProvider },
    modelIds: string[],
  ) => {
    const models = await Promise.all(
      modelIds.map((modelId) =>
        ModelModel.upsert({
          externalId: `${key.provider}/${modelId}`,
          provider: key.provider,
          modelId,
          inputModalities: ["text"],
          outputModalities: ["text"],
          lastSyncedAt: new Date(),
        }),
      ),
    );
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
      key.id,
      models.map((model) => model.id),
    );
  };

  const save = (
    members: Array<{ providerApiKeyId: string; modelId: string }>,
    poolId?: string,
  ) =>
    app.inject({
      method: poolId ? "PUT" : "POST",
      url: poolId ? `/api/model-pools/${poolId}` : "/api/model-pools",
      payload: { name: "gpt-ha", members },
    });

  test("is refused when a pool is created, naming the key and the model", async () => {
    const response = await save([
      { providerApiKeyId: key.id, modelId: "gpt-live" },
      { providerApiKeyId: key.id, modelId: "gpt-retired" },
    ]);

    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.message).toMatch(
      /^Provider key "azure-lab" has no model named "gpt-retired"\..*Refresh models.*POST \/api\/llm-models\/sync/,
    );
    expect(await ModelPoolModel.list(organizationId)).toEqual([]);
  });

  test("is refused when it is added to a pool, and the pool keeps its members", async () => {
    const created = await save([
      { providerApiKeyId: key.id, modelId: "gpt-live" },
    ]);
    expect(created.statusCode, created.body).toBe(200);

    const response = await save(
      [
        { providerApiKeyId: key.id, modelId: "gpt-live" },
        { providerApiKeyId: key.id, modelId: "gpt-retired" },
      ],
      created.json().id,
    );

    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.message).toContain(
      'has no model named "gpt-retired"',
    );
    const [pool] = await ModelPoolModel.list(organizationId);
    expect(pool.members.map((member) => member.modelId)).toEqual(["gpt-live"]);
  });

  test("still saves when the pool already had it", async () => {
    const pool = await ModelPoolModel.create({
      organizationId,
      input: {
        name: "gpt-ha",
        members: [
          {
            providerApiKeyId: key.id,
            modelId: "gpt-retired",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });

    const response = await save(
      [
        { providerApiKeyId: key.id, modelId: "gpt-retired" },
        { providerApiKeyId: key.id, modelId: "gpt-live" },
      ],
      pool.id,
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(
      response
        .json()
        .members.map((member: { modelId: string }) => member.modelId),
    ).toEqual(["gpt-retired", "gpt-live"]);
  });

  test("is marked on every provider when the pool is read or saved, and a key with no list marks nothing", async ({
    makeLlmProviderApiKey,
  }) => {
    const openai = await makeLlmProviderApiKey(organizationId, null, {
      provider: "openai",
    });
    await list(openai, ["gpt-5.2"]);
    const unsynced = await makeLlmProviderApiKey(organizationId, null, {
      provider: "anthropic",
    });
    const marks = (pool: {
      members: Array<{ modelId: string; notListed: boolean }>;
    }) => pool.members.map((member) => [member.modelId, member.notListed]);
    const expected = [
      ["gpt-5.2", false],
      ["gpt-typo", true],
      ["claude-anything", false],
    ];

    const created = await save([
      { providerApiKeyId: openai.id, modelId: "gpt-5.2" },
      { providerApiKeyId: openai.id, modelId: "gpt-typo" },
      { providerApiKeyId: unsynced.id, modelId: "claude-anything" },
    ]);
    expect(created.statusCode, created.body).toBe(200);
    expect(marks(created.json())).toEqual(expected);

    const read = await app.inject({ method: "GET", url: "/api/model-pools" });
    expect(marks(read.json()[0])).toEqual(expected);

    // The key lists the model after its next sync: the mark goes.
    await list(openai, ["gpt-5.2", "gpt-typo"]);
    const again = await app.inject({ method: "GET", url: "/api/model-pools" });
    expect(marks(again.json()[0])).toEqual([
      ["gpt-5.2", false],
      ["gpt-typo", false],
      ["claude-anything", false],
    ]);
  });

  test("is accepted once the resource has the deployment, without a manual refresh", async () => {
    // Deployed after the key's last sync.
    deployed = ["gpt-live", "gpt-new"];

    const response = await save([
      { providerApiKeyId: key.id, modelId: "gpt-new" },
    ]);

    expect(response.statusCode, response.body).toBe(200);
  });

  test("is accepted where the key's list cannot say what the key serves", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // A provider catalog leaves models out.
    const openai = await makeLlmProviderApiKey(organizationId, null, {
      provider: "openai",
    });
    await list(openai, ["gpt-5.2"]);
    // A v1 URL may list the regional catalog instead of the deployments.
    const v1 = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret({ secret: { apiKey: "azure-key" } })).id,
      {
        provider: "azure",
        baseUrl: "https://lab-resource.openai.azure.com/openai/v1",
      },
    );
    await list(v1, ["gpt-live"]);
    // Requests go to another endpoint than the one that was listed.
    const split = await makeLlmProviderApiKey(organizationId, null, {
      provider: "azure",
      baseUrl: "https://listing-resource.openai.azure.com/openai",
      inferenceBaseUrl: "https://serving-resource.openai.azure.com/openai",
    });
    await list(split, ["gpt-live"]);
    // A key whose listing never succeeded.
    const unsynced = await makeLlmProviderApiKey(organizationId, null, {
      provider: "azure",
      baseUrl: "https://other-resource.openai.azure.com/openai",
    });

    const response = await save([
      { providerApiKeyId: openai.id, modelId: "gpt-3.5-turbo-instruct" },
      { providerApiKeyId: v1.id, modelId: "my-deployment" },
      { providerApiKeyId: split.id, modelId: "my-deployment" },
      { providerApiKeyId: unsynced.id, modelId: "my-deployment" },
    ]);

    expect(response.statusCode, response.body).toBe(200);
  });
});
