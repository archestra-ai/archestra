import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { sql } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

// The provider is a process boundary: validating a key would call it.
vi.mock("@/routes/chat/model-fetchers/registry", () => ({
  testProviderApiKey: vi.fn(async () => undefined),
}));
vi.mock("@/services/model-sync", () => ({
  modelSyncService: {
    syncModelsForApiKey: vi.fn(),
    maybeAutoSetOrgDefaultModel: vi.fn(),
  },
}));

/**
 * Make every update of a provider key row do what a concurrent writer would
 * cause: "conflict" raises the unique violation Postgres reports when another
 * writer took the primary slot, "gone" skips the row as if it was deleted.
 * The test database has one connection, so the real race cannot happen here.
 */
async function interceptKeyRowUpdates(effect: "conflict" | "gone") {
  const body =
    effect === "conflict"
      ? "RAISE EXCEPTION 'duplicate key value violates unique constraint' USING ERRCODE = '23505';"
      : "RETURN NULL;";
  await db.execute(
    sql.raw(`
      CREATE FUNCTION intercept_key_row_update() RETURNS trigger AS $$
      BEGIN
        ${body}
      END;
      $$ LANGUAGE plpgsql;
    `),
  );
  await db.execute(sql`
    CREATE TRIGGER intercept_key_row_update
      BEFORE UPDATE ON chat_api_keys
      FOR EACH ROW EXECUTE FUNCTION intercept_key_row_update();
  `);
}

describe("provider key writes that fail after the secret is stored", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    const { default: llmProviderApiKeyRoutes } =
      await import("./llm-provider-api-keys");
    await app.register(llmProviderApiKeyRoutes);
  });

  afterEach(async () => {
    await db.execute(
      sql`DROP FUNCTION IF EXISTS intercept_key_row_update() CASCADE`,
    );
    await app.close();
  });

  test.for([
    ["the update conflicts", "conflict"],
    ["the key is gone", "gone"],
  ] as const)(
    "PATCH deletes the secret it stored for a key that had none when %s",
    async ([_label, effect], { makeLlmProviderApiKey }) => {
      const apiKey = await makeLlmProviderApiKey(organizationId, null, {
        provider: "openai",
      });
      await interceptKeyRowUpdates(effect);
      const secretsBefore = await db.$count(schema.secretsTable);

      const response = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${apiKey.id}`,
        payload: { apiKey: "sk-new-key", isPrimary: true },
      });

      // Only the conflict has a fixed status. The "gone" trigger skips the
      // update but keeps the row, so the route answers with it; a key that is
      // really deleted answers 404. The secret count is what both cases pin.
      if (effect === "conflict") {
        expect(response.statusCode, response.body).toBe(409);
      }
      expect(await db.$count(schema.secretsTable)).toBe(secretsBefore);
      expect((await LlmProviderApiKeyModel.findById(apiKey.id))?.secretId).toBe(
        null,
      );
    },
  );

  test("reconnect deletes the secret it stored when the key is gone", async ({
    makeLlmProviderApiKey,
  }) => {
    const apiKey = await makeLlmProviderApiKey(organizationId, null, {
      provider: "github-copilot",
      userId: user.id,
    });
    await interceptKeyRowUpdates("gone");
    const secretsBefore = await db.$count(schema.secretsTable);

    await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${apiKey.id}/reconnect`,
      payload: { apiKey: "gho_new_token" },
    });

    expect(await db.$count(schema.secretsTable)).toBe(secretsBefore);
  });
});

describe("provider key names", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    const { default: llmProviderApiKeyRoutes } =
      await import("./llm-provider-api-keys");
    await app.register(llmProviderApiKeyRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  const SERVER = "http://127.0.0.1:18466/v1";
  const create = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/llm-provider-api-keys",
      payload: {
        provider: "vllm",
        apiKey: "sk-test",
        baseUrl: SERVER,
        shared: true,
        ...payload,
      },
    });
  const update = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${id}`,
      payload,
    });

  test("a second shared key with the same name and Base URL is refused, whatever the case or a trailing slash", async () => {
    expect((await create({ name: "Lab server" })).statusCode).toBe(200);

    for (const payload of [
      { name: "Lab server" },
      { name: " lab  SERVER " },
      { name: "Lab server", baseUrl: `${SERVER}/` },
    ]) {
      const duplicate = await create(payload);

      expect(duplicate.statusCode, duplicate.body).toBe(409);
      expect(duplicate.json().error.message).toBe(
        'A key named "Lab server" already exists for this provider and Base URL. Give this key a different name.',
      );
    }
    expect(
      await LlmProviderApiKeyModel.listNamesForProvider({
        organizationId,
        provider: "vllm",
      }),
    ).toHaveLength(1);
  });

  test("the same name is free on another server, for another provider and for a key of one's own", async () => {
    expect((await create({ name: "Lab server" })).statusCode).toBe(200);

    const otherServer = await create({
      name: "Lab server",
      baseUrl: "http://10.0.0.5:8000/v1",
    });
    const otherProvider = await create({
      name: "Lab server",
      provider: "ollama",
    });
    const personal = await create({ name: "Lab server", shared: false });

    expect(otherServer.statusCode, otherServer.body).toBe(200);
    expect(otherProvider.statusCode, otherProvider.body).toBe(200);
    expect(personal.statusCode, personal.body).toBe(200);
  });

  test("an update refuses a blank name and a rename or move onto another key, and keeps a stored duplicate editable", async () => {
    const first = (await create({ name: "Lab server" })).json();
    const second = (await create({ name: "Spare server" })).json();

    const blank = await update(second.id, { name: "   " });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.message).toBe("Name is required");

    const renamed = await update(second.id, { name: "LAB server" });
    expect(renamed.statusCode).toBe(409);

    // Two keys saved before the rule, with one name and one Base URL.
    await db
      .update(schema.llmProviderApiKeysTable)
      .set({ name: "Lab server" })
      .where(sql`${schema.llmProviderApiKeysTable.id} = ${second.id}`);
    const unrelated = await update(second.id, {
      name: "Lab server",
      isPrimary: false,
    });
    expect(unrelated.statusCode, unrelated.body).toBe(200);

    const recased = await update(first.id, { name: "lab server" });
    expect(recased.statusCode, recased.body).toBe(200);
    expect(recased.json().name).toBe("lab server");
  });
});
