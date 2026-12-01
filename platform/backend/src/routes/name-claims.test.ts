import { ADMIN_ROLE_NAME, RESOURCE_NAME_RULES } from "@archestra/shared";
import { sql } from "drizzle-orm";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import logger from "@/logging";
import { nameClaimKey } from "@/models/_shared/name-claim";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import TeamModel from "@/models/team";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { spyOnLogger } from "@/test/logging";
import {
  type Answer,
  namedResourceRoutes,
  namedResources,
  storedRow,
} from "@/test/name-claim-resources";
import type { User } from "@/types";
import { RESOURCE_NAME_CLAIMS_UNIQUE_INDEX } from "@/utils/name-conflict";

// A provider is a process boundary: validating a key would call it.
vi.mock("@/routes/chat/model-fetchers/registry", () => ({
  testProviderApiKey: vi.fn(async () => undefined),
}));
vi.mock("@/services/model-sync", () => ({
  modelSyncService: {
    syncModelsForApiKey: vi.fn(),
    maybeAutoSetOrgDefaultModel: vi.fn(),
  },
}));

spyOnLogger();

/**
 * Every resource whose name people type is checked for a name another row
 * holds, and then saved. Two saves made at the same moment can both pass the
 * check, so each save also takes a name claim in `resource_name_claims`, which
 * `resource_name_claims_name_key_uidx` holds. These tests drive the real create
 * and update of each resource.
 */

let app: FastifyInstanceWithZod;
let user: User;
let organizationId: string;

const PROVIDER_KEY_BASE_URL = "https://llm.example.test/v1";
const RESOURCES = namedResources(() => ({
  app,
  user,
  organizationId,
  providerKey: { provider: "openai", baseUrl: PROVIDER_KEY_BASE_URL },
}));

beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
  // Custom roles are an enterprise feature; a small team has them.
  enterpriseTier.setUserCountForTesting(0);
  organizationId = (await makeOrganization()).id;
  user = await makeAdmin();
  await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
  vi.spyOn(betterAuth.api, "getSession").mockImplementation(
    async () => ({ user: { id: user.id } }) as never,
  );

  app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { user, organizationId, authMethod: "session" });
  });
  for (const routes of await namedResourceRoutes()) {
    await app.register(routes);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

async function namesStored(table: string): Promise<string[]> {
  const result = await db.execute(
    sql.raw(`SELECT name FROM "${table}" ORDER BY name`),
  );
  return result.rows.map((row) => String(row.name));
}

/**
 * Let `other` save completely just before the next `method` of `model`
 * writes: by then the save under test has passed its name check, which is how
 * two saves made at the same moment meet. The test database has one
 * connection, so the real race cannot happen here.
 */
function saveJustBeforeTheNextWrite(
  // oxlint-disable-next-line typescript/no-explicit-any -- models of eight resources
  model: any,
  method: "create" | "update",
  other: () => Promise<Answer>,
) {
  const write = model[method];
  vi.spyOn(model, method).mockImplementationOnce(async (...args: unknown[]) => {
    const saved = await other();
    expect(saved.status, saved.message).toBe(200);
    return write.apply(model, args);
  });
}

test("every resource with a name rule takes a name claim", () => {
  expect(RESOURCES.map(({ kind }) => kind).sort()).toEqual(
    [...Object.keys(RESOURCE_NAME_RULES), "providerKey"].sort(),
  );
});

describe.for(RESOURCES)("$kind names", (resource) => {
  const { table, lost } = resource;
  const claimOf = (name: string) => nameClaimKey(name, resource.hashedScope());

  // The stored key is what the index compares, so it must be the key of the
  // stored name in every script, not only the ones SQL folds the same way.
  test.for([
    "Ops Team",
    "Команда Альфа",
    "团队 一",
    "فريق العمل",
    "🚀 Launch Crew",
    "İstanbul ΟΔΟΣ",
  ])("a create holds %j", async (name) => {
    const created = await resource.create(name);

    expect(created.status, created.message).toBe(200);
    const row = await storedRow(resource, created.body.id);
    expect(row).toEqual({
      name,
      nameKey: claimOf(name),
    });
  });

  test.skipIf(resource.viaService)(
    "the claim is the server's: a response does not show it and a request cannot set it",
    async () => {
      const created = await resource.create("Ops Team", {
        nameKey: "v1:forged",
      });

      // A request schema that refuses unknown fields is as good an answer.
      if (created.status === 400) return;
      expect(created.status, created.message).toBe(200);
      expect(JSON.stringify(created.body)).not.toContain("nameKey");
      expect(await storedRow(resource, created.body.id)).toEqual({
        name: "Ops Team",
        nameKey: claimOf("Ops Team"),
      });
    },
  );

  test("a rename holds the new name and lets the old one go", async () => {
    const created = await resource.create("Ops Team");

    const renamed = await resource.rename(created.body, "Platform");

    expect(renamed.status, renamed.message).toBe(200);
    expect(await storedRow(resource, created.body.id)).toEqual({
      name: "Platform",
      nameKey: claimOf("Platform"),
    });
    const reused = await resource.create("ops team");
    expect(reused.status, reused.message).toBe(200);
  });

  test("a change of case or spacing keeps the claim under the new spelling", async () => {
    const created = await resource.create("Ops Team");

    const respelled = await resource.rename(created.body, "OPS  TEAM");

    expect(respelled.status, respelled.message).toBe(200);
    expect(await storedRow(resource, created.body.id)).toEqual({
      name: "OPS  TEAM",
      nameKey: claimOf("Ops Team"),
    });
    const taken = await resource.create("ops team");
    expect(taken.status).toBe(lost.status);
  });

  test.skipIf(resource.kind === "environment")(
    "a late spelling edit cannot restore a name another row now holds",
    async () => {
      const first = await resource.create("Ops Team");
      const second = await resource.create("Other");
      saveJustBeforeTheNextWrite(resource.model, "update", async () => {
        expect((await resource.rename(first.body, "Platform")).status).toBe(
          200,
        );
        return resource.rename(second.body, "Ops Team");
      });
      const late = await resource.rename(first.body, "OPS TEAM");
      expect(late.status, late.message).toBe(lost.status);
      expect(await namesStored(table)).toEqual(["Ops Team", "Platform"]);
    },
  );

  // Environments are left out of the next two: their saves run one at a
  // time under the organization's row lock (services/environments), so a
  // second save cannot be placed between a save's check and its write.
  test.skipIf(resource.kind === "environment")(
    "a create that loses a race for the name gets the name check's answer",
    async () => {
      saveJustBeforeTheNextWrite(resource.model, "create", () =>
        resource.create("ops TEAM"),
      );

      const late = await resource.create("Ops Team");

      expect(late.status, late.message).toBe(lost.status);
      expect(late.message).toBe(lost.message("ops TEAM", "Ops Team"));
      expect(await namesStored(table)).toEqual(["ops TEAM"]);
    },
  );

  test.skipIf(resource.kind === "environment")(
    "a rename that loses a race for the name gets the name check's answer",
    async () => {
      const alpha = await resource.create("Alpha");
      const beta = await resource.create("Beta");
      saveJustBeforeTheNextWrite(resource.model, "update", () =>
        resource.rename(alpha.body, "Gamma"),
      );

      const late = await resource.rename(beta.body, "gamma");

      expect(late.status, late.message).toBe(lost.status);
      expect(late.message).toBe(lost.message("Gamma", "gamma"));
      expect(await namesStored(table)).toEqual(["Beta", "Gamma"]);
    },
  );

  // An installation holds names from before the rule: repeats that differ in
  // case only, here. They hold no claim, and must keep working.
  test("names saved before the rule keep working until they are renamed", async () => {
    const first = await resource.insertWithoutClaim("Legacy");
    const second = await resource.insertWithoutClaim("legacy");

    const otherField = await resource.saveOtherField(first);
    expect(otherField.status, otherField.message).toBe(200);
    const sameName = await resource.saveOtherField(first, "Legacy");
    expect(sameName.status, sameName.message).toBe(200);
    const respelled = await resource.rename(second, "LEGACY");
    expect(respelled.status, respelled.message).toBe(200);
    expect(await storedRow(resource, first.id)).toEqual({
      name: "Legacy",
      nameKey: null,
    });
    expect(await storedRow(resource, second.id)).toEqual({
      name: "LEGACY",
      nameKey: null,
    });

    // A rename onto a held name is refused, as for any other row,
    const ontoTheOther = await resource.rename(first, "Fresh");
    expect(ontoTheOther.status, ontoTheOther.message).toBe(200);
    const refused = await resource.rename(second, "fresh");
    expect(refused.status).toBe(lost.status);
    expect(refused.message).toBe(lost.message("Fresh", "fresh"));
    // and a rename to a free name is a save like any other: it holds the name.
    expect(await storedRow(resource, first.id)).toEqual({
      name: "Fresh",
      nameKey: claimOf("Fresh"),
    });
  });

  // An earlier release serves during an upgrade and after a rollback. It
  // writes names and knows no claim.
  test("a rename by a writer that knows no claim frees the old name", async () => {
    const created = await resource.create("Ops Team");
    await db.execute(
      sql.raw(
        `UPDATE "${table}" SET name = 'Renamed elsewhere' WHERE id::text = '${created.body.id}'`,
      ),
    );

    const reused = await resource.create("ops team");

    expect(reused.status, reused.message).toBe(200);
  });

  // Setup flows, the Helm bootstrap and an earlier release do not run the
  // name check, and may repeat a name. The index must never refuse them.
  test("a row written without a claim is never refused by the index", async () => {
    const claimed = await resource.create("Ops Team");
    expect(claimed.status, claimed.message).toBe(200);

    const unchecked = await resource.insertWithoutClaim("OPS TEAM");

    expect(await storedRow(resource, unchecked.id)).toEqual({
      name: "OPS TEAM",
      nameKey: null,
    });
  });

  // An operator may drop an index, and a database migrated by hand may lack
  // one. Saves then work on the name check alone, as before the claims.
  test.skipIf(resource.kind === "environment")(
    "without the index a save still works, on the name check alone",
    async () => {
      const defResult = await db.execute(
        sql.raw(
          `SELECT pg_get_indexdef('"${RESOURCE_NAME_CLAIMS_UNIQUE_INDEX}"'::regclass) AS def`,
        ),
      );
      const indexDef = String(defResult.rows[0].def);
      await db.execute(
        sql.raw(`DROP INDEX "${RESOURCE_NAME_CLAIMS_UNIQUE_INDEX}"`),
      );
      try {
        const created = await resource.create("Ops Team");
        expect(created.status, created.message).toBe(200);
        const refused = await resource.create("ops team");
        expect(refused.status).toBe(lost.status);
        expect(refused.message).toBe(lost.message("Ops Team", "ops team"));

        // Nothing but an older index (a role's identifier, a credential's
        // storage key) stops the two saves of a race any more. Whichever
        // way it ends, it is an answer and not a failure.
        saveJustBeforeTheNextWrite(resource.model, "create", () =>
          resource.create("Raced"),
        );
        const late = await resource.create("raced");
        expect([200, lost.status], late.message).toContain(late.status);
      } finally {
        await db.execute(sql.raw(`DELETE FROM "${table}"`));
        await db.execute(sql.raw(`DELETE FROM "resource_name_claims"`));
        await db.execute(sql.raw(indexDef));
      }
    },
  );
});

describe("provider key names", () => {
  const key = RESOURCES.find(({ kind }) => kind === "providerKey");
  if (!key) throw new Error("no provider key resource");

  async function patchKey(
    id: string,
    payload: Record<string, unknown>,
  ): Promise<Answer> {
    const response = await app.inject({
      method: "PATCH",
      url: `/api/llm-provider-api-keys/${id}`,
      payload,
    });
    return {
      status: response.statusCode,
      message: response.json().error?.message,
      body: response.json(),
    };
  }

  test("a partial update uses the name and URL that will be stored together", async () => {
    const otherUrl = "https://other.example.test/v1";
    const first = await key.create("Start");
    await key.create("Taken", { baseUrl: otherUrl });
    saveJustBeforeTheNextWrite(key.model, "update", () =>
      patchKey(first.body.id, { baseUrl: otherUrl }),
    );
    const late = await patchKey(first.body.id, { name: "Taken" });
    expect(late.status, late.message).toBe(409);
    expect(await namesStored(key.table)).toEqual(["Start", "Taken"]);
  });

  test("a casing-only PATCH rename keeps the claim against a racing create", async () => {
    const first = await key.create("Lab server");
    expect(first.status, first.message).toBe(200);
    const respelled = await patchKey(first.body.id, { name: "LAB SERVER" });
    expect(respelled.status, respelled.message).toBe(200);

    // Even if a racing create already passed the application check before
    // `first` existed, the preserved claim in `resource_name_claims` blocks it.
    await expect(
      LlmProviderApiKeyModel.create(
        {
          organizationId,
          name: "lab server",
          provider: "openai",
          baseUrl: PROVIDER_KEY_BASE_URL,
          scope: "org",
          userId: null,
        },
        { publishToOrganization: true, nameClaim: "take" },
      ),
    ).rejects.toThrow();
  });

  test("one name may be used again with another Base URL, and not with the same one written differently", async () => {
    const first = await key.create("Lab server");
    const otherUrl = await key.create("Lab server", {
      baseUrl: "https://other.example.test/v1",
    });
    const sameUrl = await key.create("lab SERVER", {
      baseUrl: `${PROVIDER_KEY_BASE_URL}//`,
    });

    expect(first.status, first.message).toBe(200);
    expect(otherUrl.status, otherUrl.message).toBe(200);
    expect(sameUrl.status).toBe(409);
    expect(sameUrl.message).toBe(key.lost.message("Lab server"));
  });

  test("a key of one's own and a shared key may have one name", async () => {
    const shared = await key.create("Lab server");
    const own = await key.create("Lab server", { shared: false });

    expect(shared.status, shared.message).toBe(200);
    expect(own.status, own.message).toBe(200);
  });

  test("a Base URL change that loses a race for the name and Base URL is refused", async () => {
    const lab = await key.create("Lab server");
    const moved = await key.create("Lab server", {
      baseUrl: "https://other.example.test/v1",
    });
    const third = await key.create("Third", {
      baseUrl: "https://third.example.test/v1",
    });
    expect([lab.status, moved.status, third.status]).toEqual([200, 200, 200]);
    // While `moved` returns to the first Base URL, `lab` leaves for another
    // and `third` takes the name there.
    await key.rename(lab.body, "Lab server old");
    saveJustBeforeTheNextWrite(LlmProviderApiKeyModel, "update", () =>
      patchKey(third.body.id, {
        name: "lab server",
        baseUrl: PROVIDER_KEY_BASE_URL,
      }),
    );

    const late = await patchKey(moved.body.id, {
      baseUrl: `${PROVIDER_KEY_BASE_URL}/`,
    });

    expect(late.status, late.message).toBe(409);
    expect(late.message).toBe(key.lost.message("lab server"));
  });

  test("a create that loses a race leaves no secret behind", async () => {
    saveJustBeforeTheNextWrite(LlmProviderApiKeyModel, "create", () =>
      key.create("Lab server"),
    );

    const late = await key.create("lab server");

    expect(late.status).toBe(409);
    expect(await db.$count(schema.secretsTable)).toBe(1);
  });
});

describe("credential names", () => {
  const credential = RESOURCES.find(({ kind }) => kind === "credential");
  if (!credential) throw new Error("no credential resource");

  // The form sends no key: the server derives it from the name, and two names
  // can reduce to one key (`Deploy key` and `Deploy key!`).
  test("three distinct names can acquire successive derived keys", async () => {
    saveJustBeforeTheNextWrite(
      RuntimeCredentialDefinitionModel,
      "create",
      async () => {
        const first = await credential.create("Deploy Key!");
        saveJustBeforeTheNextWrite(
          RuntimeCredentialDefinitionModel,
          "create",
          () => credential.create("Deploy Key?"),
        );
        return first;
      },
    );
    const last = await credential.create("Deploy Key");
    expect(last.status, last.message).toBe(200);
    expect(last.body.key).toBe("credential-deploy-key-3");
  });

  test("two names that reduce to one storage key, saved at the same moment, are both saved", async () => {
    saveJustBeforeTheNextWrite(RuntimeCredentialDefinitionModel, "create", () =>
      credential.create("Deploy key!"),
    );

    const late = await credential.create("Deploy key");

    expect(late.status, late.message).toBe(200);
    const keys = await db
      .select({ key: schema.runtimeCredentialDefinitionsTable.key })
      .from(schema.runtimeCredentialDefinitionsTable);
    expect(keys.map(({ key }) => key).sort()).toEqual([
      "credential-deploy-key",
      "credential-deploy-key-2",
    ]);
  });

  test("a typed storage key that another save took at the same moment is refused by its own sentence", async () => {
    saveJustBeforeTheNextWrite(RuntimeCredentialDefinitionModel, "create", () =>
      credential.create("First", { key: "deploy-key" }),
    );

    const late = await credential.create("Second", { key: "deploy-key" });

    expect(late.status).toBe(409);
    expect(late.message).toBe(
      'A credential with the key "deploy-key" already exists',
    );
  });
});

// A route that takes a claim and has no answer for a lost race must still
// not answer 500 for what is a taken name.
test("a name claim violation no route answered is a 409, with a warning that names the index", async () => {
  app.post("/unmapped-save", async () => {
    await TeamModel.create({
      name: "Ops Team",
      organizationId,
      createdBy: user.id,
      nameClaim: "take",
    });
    await TeamModel.create({
      name: "ops team",
      organizationId,
      createdBy: user.id,
      nameClaim: "take",
    });
  });

  const response = await app.inject({ method: "POST", url: "/unmapped-save" });

  expect(response.statusCode, response.body).toBe(409);
  expect(response.json().error.message).toBe("That name is already in use");
  expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
    expect.objectContaining({ constraint: RESOURCE_NAME_CLAIMS_UNIQUE_INDEX }),
    expect.any(String),
  );
});
