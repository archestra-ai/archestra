import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { sql } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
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
 * Make the key write fail the way a concurrent writer would make it fail. The
 * test database has one connection, so the real race cannot happen here.
 *
 * - "conflict": every update of a key row raises the unique violation Postgres
 *   reports when another writer took the primary slot.
 * - "gone": storing the new secret deletes the key row, so the key is gone by
 *   the time the route writes it.
 *
 * The functions are created once per file, and each test adds one trigger.
 * PGlite's WASM build crashes ("table index is out of bounds", "memory access
 * out of bounds") when a file recreates a PL/pgSQL trigger function or skips a
 * row by returning NULL from one.
 */
async function createKeyWriteInterceptors() {
  await db.execute(sql`
    CREATE FUNCTION raise_key_row_conflict() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'duplicate key value violates unique constraint' USING ERRCODE = '23505';
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.execute(sql`
    CREATE FUNCTION delete_key_row() RETURNS trigger AS $$
    BEGIN
      DELETE FROM chat_api_keys WHERE id = TG_ARGV[0]::uuid;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
}

async function interceptKeyWrite(
  keyId: string,
  effect: "conflict" | "gone",
): Promise<void> {
  if (effect === "conflict") {
    await db.execute(sql`
      CREATE TRIGGER intercept_key_write BEFORE UPDATE ON chat_api_keys
        FOR EACH ROW EXECUTE FUNCTION raise_key_row_conflict()
    `);
    return;
  }
  // The trigger argument is a literal; the key id is a UUID from the database.
  await db.execute(
    sql.raw(`
      CREATE TRIGGER intercept_key_write AFTER INSERT ON secret
        FOR EACH ROW EXECUTE FUNCTION delete_key_row('${keyId}')
    `),
  );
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

  beforeAll(createKeyWriteInterceptors);

  afterEach(async () => {
    await db.execute(
      sql`DROP TRIGGER IF EXISTS intercept_key_write ON chat_api_keys`,
    );
    await db.execute(sql`DROP TRIGGER IF EXISTS intercept_key_write ON secret`);
    await app.close();
  });

  afterAll(async () => {
    await db.execute(sql`DROP FUNCTION raise_key_row_conflict()`);
    await db.execute(sql`DROP FUNCTION delete_key_row()`);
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
      await interceptKeyWrite(apiKey.id, effect);
      const secretsBefore = await db.$count(schema.secretsTable);

      const response = await app.inject({
        method: "PATCH",
        url: `/api/llm-provider-api-keys/${apiKey.id}`,
        payload: { apiKey: "sk-new-key", isPrimary: true },
      });

      expect(response.statusCode, response.body).toBe(
        effect === "conflict" ? 409 : 404,
      );
      expect(await db.$count(schema.secretsTable)).toBe(secretsBefore);
      const key = await LlmProviderApiKeyModel.findById(apiKey.id);
      if (effect === "conflict") expect(key?.secretId).toBeNull();
      else expect(key).toBeNull();
    },
  );

  test("reconnect deletes the secret it stored when the key is gone", async ({
    makeLlmProviderApiKey,
  }) => {
    const apiKey = await makeLlmProviderApiKey(organizationId, null, {
      provider: "github-copilot",
      userId: user.id,
    });
    await interceptKeyWrite(apiKey.id, "gone");
    const secretsBefore = await db.$count(schema.secretsTable);

    await app.inject({
      method: "POST",
      url: `/api/llm-provider-api-keys/${apiKey.id}/reconnect`,
      payload: { apiKey: "gho_new_token" },
    });

    expect(await db.$count(schema.secretsTable)).toBe(secretsBefore);
  });
});
