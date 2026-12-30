/**
 * A pool says which members name a model their key's synced list does not
 * have, and saves them all the same: a provider's list can leave out a model
 * the key serves. The real routes and service run against the database.
 */
import type { SupportedProvider } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { LlmProviderApiKeyModelLinkModel, ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

type Key = { id: string; provider: SupportedProvider };

describe("a pool member whose key does not list its model", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  /** A key whose last sync found `gpt-live`. */
  let openai: Key;
  /** A key on another provider whose last sync found `my-deployment`. */
  let azure: Key;
  /** A key that has synced no models. */
  let unsynced: Key;

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeLlmProviderApiKey,
    }) => {
      organizationId = (await makeOrganization()).id;
      const user = await makeUser();
      await makeMember(user.id, organizationId);

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { organizationId, user: user as User });
      });
      const { default: modelPoolRoutes } = await import("./model-pool.routes");
      await app.register(modelPoolRoutes);

      openai = await makeLlmProviderApiKey(organizationId, null, {
        provider: "openai",
      });
      await list(openai, ["gpt-live"]);
      azure = await makeLlmProviderApiKey(organizationId, null, {
        provider: "azure",
        baseUrl: "https://lab-resource.openai.azure.com/openai",
      });
      await list(azure, ["my-deployment"]);
      unsynced = await makeLlmProviderApiKey(organizationId, null, {
        provider: "anthropic",
      });
    },
  );

  afterEach(async () => {
    await app.close();
  });

  /** Records what a key's last model sync found. */
  const list = async (key: Key, modelIds: string[]) => {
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

  const read = async () =>
    (await app.inject({ method: "GET", url: "/api/model-pools" })).json()[0];

  const marks = (pool: {
    members: Array<{ modelId: string; notListed: boolean }>;
  }) =>
    Object.fromEntries(
      pool.members.map((member) => [member.modelId, member.notListed]),
    );

  test("saves, and is marked when the pool is created, updated and read", async () => {
    const expected = {
      "gpt-live": false,
      "gpt-typo": true,
      "my-deployment": false,
      "gone-deployment": true,
    };
    const members = [
      { providerApiKeyId: openai.id, modelId: "gpt-live" },
      { providerApiKeyId: openai.id, modelId: "gpt-typo" },
      { providerApiKeyId: azure.id, modelId: "my-deployment" },
      { providerApiKeyId: azure.id, modelId: "gone-deployment" },
    ];

    const created = await save(members);
    expect(created.statusCode, created.body).toBe(200);
    expect(marks(created.json())).toEqual(expected);

    const updated = await save(members, created.json().id);
    expect(updated.statusCode, updated.body).toBe(200);
    expect(marks(updated.json())).toEqual(expected);

    expect(marks(await read())).toEqual(expected);
  });

  test("is not marked when its key has synced no models", async () => {
    const created = await save([
      { providerApiKeyId: unsynced.id, modelId: "claude-anything" },
    ]);

    expect(created.statusCode, created.body).toBe(200);
    expect(marks(created.json())).toEqual({ "claude-anything": false });
    expect(marks(await read())).toEqual({ "claude-anything": false });
  });

  test("is marked by its own key's list, whatever another key lists, until a sync finds the model", async () => {
    await save([{ providerApiKeyId: openai.id, modelId: "my-deployment" }]);
    expect(marks(await read())).toEqual({ "my-deployment": true });

    // The key's next sync finds the model.
    await list(openai, ["gpt-live", "my-deployment"]);

    expect(marks(await read())).toEqual({ "my-deployment": false });
  });
});
