// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, mock, test } from "node:test";
import { ADMIN_ROLE_NAME, resourceNameKey } from "@archestra/shared";
import { sql } from "drizzle-orm";
import { auth as betterAuth } from "@/auth/better-auth";
import db, { initializeDatabase, schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import {
  createEnvironment,
  saveDefaultEnvironmentWithName,
} from "@/services/environments/environment";
import { ApiError, type User } from "@/types";
import {
  type Answer,
  type NamedResource,
  namedResourceRoutes,
  namedResources,
  type Stored,
} from "./name-claim-resources";

/**
 * Two saves of one name made at the same moment can both pass the name check
 * before either writes. The name claim index then refuses all but one, and
 * the others get the name check's own answer. PGlite has one connection and
 * cannot produce that, so this runs against real PostgreSQL through the real
 * routes.
 */

const SIMULTANEOUS_SAVES = 20;

let app: FastifyInstanceWithZod;
let user: User;
let organizationId: string;
let providerBaseUrl: string;
const provider = createServer((_request, response) => {
  // A model provider that accepts any key and lists one model.
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      object: "list",
      data: [{ id: "test-model", object: "model", owned_by: "test" }],
    }),
  );
});

const resources = namedResources(() => ({
  app,
  user,
  organizationId,
  providerKey: { provider: "vllm", baseUrl: providerBaseUrl },
}));

before(async () => {
  assert.ok(
    new URL(process.env.ARCHESTRA_DATABASE_URL ?? "").pathname.endsWith(
      "_test",
    ),
    "A migrated disposable *_test database is required",
  );
  await initializeDatabase();
  assert.ok(db.$client.options.max >= 10, "Set ARCHESTRA_DATABASE_POOL_MAX=16");

  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  providerBaseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

  organizationId = randomUUID();
  await db.insert(schema.organizationsTable).values({
    id: organizationId,
    name: `Name claims ${organizationId.slice(0, 8)}`,
    slug: `name-claims-${organizationId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  await db.transaction((tx) =>
    ResourcePermissionPolicyModel.initializeOrganization({
      tx,
      organizationId,
    }),
  );
  const userId = randomUUID();
  [user] = await db
    .insert(schema.usersTable)
    .values({
      id: userId,
      name: "Name claims admin",
      email: `${userId}@test.com`,
      emailVerified: true,
    })
    .returning();
  await db.insert(schema.membersTable).values({
    id: randomUUID(),
    userId,
    organizationId,
    role: ADMIN_ROLE_NAME,
    createdAt: new Date(),
  });

  // Custom roles are an enterprise feature; a small team has them.
  enterpriseTier.setUserCountForTesting(0);
  mock.method(
    betterAuth.api,
    "getSession",
    async () => ({ user: { id: userId } }) as never,
  );
  app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { user, organizationId, authMethod: "session" });
  });
  for (const routes of await namedResourceRoutes()) {
    await app.register(routes);
  }
  await app.ready();
});

after(async () => {
  mock.restoreAll();
  await app?.close();
  await new Promise((resolve) => provider.close(resolve));
  // Everything this file wrote belongs to its own organization.
  if (organizationId) {
    await db
      .delete(schema.resourceNameClaimsTable)
      .where(
        sql`${schema.resourceNameClaimsTable.organizationId} = ${organizationId}`,
      );
    await db
      .delete(schema.organizationsTable)
      .where(sql`${schema.organizationsTable.id} = ${organizationId}`);
  }
  if (user)
    await db
      .delete(schema.usersTable)
      .where(sql`${schema.usersTable.id} = ${user.id}`);
  await db.$client.end();
});

for (const resource of resources) {
  test(
    `${resource.kind}: of ${SIMULTANEOUS_SAVES} simultaneous creates of one name, one is saved`,
    {
      timeout: 120_000,
    },
    async () => {
      const name = `Race ${resource.kind} Команда 团队 ＡＢＣ`;

      const answers = await Promise.all(
        spellings(name, SIMULTANEOUS_SAVES).map((spelling) =>
          resource.create(spelling),
        ),
      );

      await assertOneSaved({ resource, answers, name });
    },
  );

  test(
    `${resource.kind}: of ${SIMULTANEOUS_SAVES} simultaneous renames onto one name, one is saved`,
    {
      timeout: 120_000,
    },
    async () => {
      const rows: Stored[] = [];
      for (let index = 0; index < SIMULTANEOUS_SAVES; index++) {
        const created = await resource.create(
          `Rename ${resource.kind} ${index}`,
        );
        assert.equal(created.status, 200, created.message);
        rows.push(created.body);
      }
      const name = `Target ${resource.kind} Команда 团队 ＡＢＣ`;
      const targets = spellings(name, rows.length);

      const answers = await Promise.all(
        rows.map((row, index) => resource.rename(row, targets[index])),
      );

      await assertOneSaved({ resource, answers, name });
    },
  );
}

test("concurrent primary keys with the same name identify the name conflict", async () => {
  const resource = resources.find(({ kind }) => kind === "providerKey");
  assert.ok(resource);
  const name = "Primary setting";
  const answers = await Promise.all(
    spellings(name, SIMULTANEOUS_SAVES).map((spelling) =>
      resource.create(spelling, { isPrimary: true }),
    ),
  );
  await assertOneSaved({ resource, answers, name });
});

// The built-in Default environment's name is a column of the organization,
// so no index holds it apart from the other environments: the two writers
// take the organization's row lock instead.
test(
  "an environment created while the Default environment takes the same name: one is saved",
  {
    timeout: 60_000,
  },
  async () => {
    for (let round = 0; round < 5; round++) {
      const name = `Shared name ${round}`;

      const answers = await Promise.all([
        answered(() =>
          createEnvironment({
            organizationId,
            userId: user.id,
            data: { name },
          }),
        ),
        answered(() =>
          saveDefaultEnvironmentWithName({
            organizationId,
            name: name.toUpperCase(),
            data: { defaultEnvironmentName: name.toUpperCase() },
          }),
        ),
      ]);

      assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
      assert.equal(
        answers.find(({ status }) => status === 409)?.message,
        "An environment with this name already exists.",
      );
    }
  },
);

// === Internal helpers

/** `count` spellings of one name: case, spacing, full-width and ideographic space. */
function spellings(name: string, count: number): string[] {
  const forms = [
    name,
    name.toUpperCase(),
    name.toLowerCase(),
    name.replaceAll(" ", "  "),
    name.replaceAll(" ", "　"),
    name.replaceAll(" ", "\t"),
  ];
  assert.equal(new Set(forms.map(resourceNameKey)).size, 1);
  return Array.from(
    { length: count },
    (_, index) => forms[index % forms.length],
  );
}

async function assertOneSaved(params: {
  resource: NamedResource;
  answers: Answer[];
  name: string;
}) {
  const { resource, answers, name } = params;
  const answered = [
    ...new Set(answers.map(({ status, message }) => `${status} ${message}`)),
  ];
  // The database outlives a run, so only this run's organization counts.
  const ofThisRun =
    resource.table === "oauth_client"
      ? `metadata->>'organizationId' = '${organizationId}'`
      : `organization_id = '${organizationId}'`;
  const stored = await db.execute(
    sql.raw(`SELECT name FROM "${resource.table}" WHERE ${ofThisRun}`),
  );
  const holders = stored.rows
    .map((row) => String(row.name))
    .filter((held) => resourceNameKey(held) === resourceNameKey(name));
  assert.equal(
    holders.length,
    1,
    `rows holding the name: ${JSON.stringify(holders)}; answers: ${JSON.stringify(answered)}`,
  );

  const saved = answers.filter(({ status }) => status === 200);
  assert.equal(saved.length, 1, `saves that succeeded; answers: ${answered}`);
  // Every other save is told what the name check tells a save that came later.
  const requests = spellings(name, answers.length);
  for (const [index, answer] of answers.entries()) {
    if (answer.status === 200) continue;
    assert.equal(answer.status, resource.lost.status);
    assert.equal(
      answer.message,
      resource.lost.message(holders[0], requests[index]),
    );
  }
}

/** A service call, answered like a route would answer it. */
async function answered<T>(call: () => Promise<T>): Promise<Answer> {
  try {
    return { status: 200, message: undefined, body: await call() };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return {
      status: error.statusCode,
      message: error.message,
      body: undefined,
    };
  }
}
