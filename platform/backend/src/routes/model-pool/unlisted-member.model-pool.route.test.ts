/**
 * A pool says which members name a model their key's synced list does not
 * have, and saves them all the same: a provider's list can leave out a model
 * the key serves. A save first syncs a key that does not list a member being
 * added. The real routes, service and model sync run; only the providers'
 * model listings are stubbed.
 */
import type { SupportedProvider } from "@archestra/shared";
import { HttpResponse, http } from "msw";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { LlmProviderApiKeyModelLinkModel, ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import type { User } from "@/types";

const server = useMswServer();
setupTestCacheManager();

const AZURE = "https://lab-resource.openai.azure.com/openai";

type Key = { id: string; provider: SupportedProvider };

describe("a pool member whose key does not list its model", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  /** A key whose last sync found `gpt-main`. */
  let openai: Key;
  /** A key on another provider whose last sync found `my-deployment`. */
  let azure: Key;
  /** A key that has synced no models. */
  let unsynced: Key;

  /** What each provider answers its model listing with, and how often. */
  let provider: {
    openai: string[] | "down";
    azure: string[];
    calls: { openai: number; azure: number };
  };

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
      provider = {
        openai: ["gpt-main"],
        azure: ["my-deployment"],
        calls: { openai: 0, azure: 0 },
      };
      server.use(
        http.get("https://api.openai.com/v1/models", () => {
          provider.calls.openai += 1;
          if (provider.openai === "down") {
            return HttpResponse.json({ error: "down" }, { status: 500 });
          }
          return HttpResponse.json({
            object: "list",
            data: provider.openai.map((id) => ({
              id,
              object: "model",
              created: 0,
              owned_by: "openai",
            })),
          });
        }),
        http.get(`${AZURE}/deployments`, () => {
          provider.calls.azure += 1;
          return HttpResponse.json({
            data: provider.azure.map((id) => ({ id, model: "gpt-4.1-mini" })),
          });
        }),
      );

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { organizationId, user: user as User });
      });
      const { default: modelPoolRoutes } = await import("./model-pool.routes");
      await app.register(modelPoolRoutes);

      const secret = async () =>
        (await makeSecret({ secret: { apiKey: "test-key" } })).id;
      openai = await makeLlmProviderApiKey(organizationId, await secret(), {
        provider: "openai",
      });
      await list(openai, ["gpt-main"]);
      azure = await makeLlmProviderApiKey(organizationId, await secret(), {
        provider: "azure",
        baseUrl: AZURE,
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
      "gpt-main": false,
      "gpt-typo": true,
      "my-deployment": false,
      "gone-deployment": true,
    };
    const members = [
      { providerApiKeyId: openai.id, modelId: "gpt-main" },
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
    await list(openai, ["gpt-main", "my-deployment"]);

    expect(marks(await read())).toEqual({ "my-deployment": false });
  });

  test("is not marked when the provider got the model after the key's last sync: the save syncs the key", async () => {
    provider.azure = ["my-deployment", "new-deployment"];

    const created = await save([
      { providerApiKeyId: azure.id, modelId: "new-deployment" },
    ]);

    expect(created.statusCode, created.body).toBe(200);
    expect(marks(created.json())).toEqual({ "new-deployment": false });
    expect(provider.calls).toEqual({ openai: 0, azure: 1 });
  });

  test("still saves, marked, when the sync of its key fails", async () => {
    provider.openai = "down";

    const created = await save([
      { providerApiKeyId: openai.id, modelId: "gpt-new" },
    ]);

    expect(created.statusCode, created.body).toBe(200);
    expect(marks(created.json())).toEqual({ "gpt-new": true });
    expect(provider.calls.openai).toBeGreaterThan(0);
    expect(marks(await read())).toEqual({ "gpt-new": true });
  });

  test("syncs a key once per save, not again within the cooldown, and never for a member the pool already had", async () => {
    const members = [
      { providerApiKeyId: azure.id, modelId: "gone-a" },
      { providerApiKeyId: azure.id, modelId: "gone-b" },
      { providerApiKeyId: openai.id, modelId: "gpt-main" },
    ];
    const created = await save(members);
    // Two unlisted members of one key: one sync. A listed member: none.
    expect(provider.calls).toEqual({ openai: 0, azure: 1 });

    // The same members again: nothing was added.
    await save(members, created.json().id);
    expect(provider.calls).toEqual({ openai: 0, azure: 1 });

    // A third unlisted member on the key, inside its cooldown.
    provider.azure = ["my-deployment", "gone-c"];
    const updated = await save(
      [...members, { providerApiKeyId: azure.id, modelId: "gone-c" }],
      created.json().id,
    );
    expect(updated.statusCode, updated.body).toBe(200);
    expect(provider.calls).toEqual({ openai: 0, azure: 1 });
    expect(marks(updated.json())["gone-c"]).toBe(true);

    await read();
    expect(provider.calls).toEqual({ openai: 0, azure: 1 });
  });
});
