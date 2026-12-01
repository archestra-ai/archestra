import fs from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";

const migration = fs.readFileSync(
  path.join(__dirname, "0668_usage-permission.sql"),
  "utf8",
);

async function rolePermission(id: string) {
  const [role] = await db
    .select({ permission: schema.organizationRolesTable.permission })
    .from(schema.organizationRolesTable)
    .where(eq(schema.organizationRolesTable.id, id));
  const permission = JSON.parse(role.permission) as Record<string, string[]>;
  return Object.fromEntries(
    Object.entries(permission).map(([key, actions]) => [
      key,
      actions.toSorted(),
    ]),
  );
}

describe("moving llmCost and clientConnection to usage and log", () => {
  test("custom roles keep what they could see under the new names", async ({
    makeOrganization,
    makeCustomRole,
  }) => {
    const org = await makeOrganization();
    // Roles saved before this migration still name the old resources.
    const legacy = (permission: Record<string, string[]>) =>
      makeCustomRole(org.id, { permission });
    const costs = await legacy({ llmCost: ["read"], llmLimit: ["read"] });
    const noCosts = await legacy({ agent: ["read"], llmCost: [] });
    const connectionReader = await legacy({ clientConnection: ["read"] });
    const connectionAdmin = await legacy({
      log: ["read", "admin"],
      clientConnection: ["read", "admin"],
    });
    const connectionAdminOnly = await legacy({
      clientConnection: ["read", "admin"],
    });
    const both = await legacy({
      llmCost: ["read"],
      clientConnection: ["admin"],
    });
    const noConnections = await legacy({
      agent: ["read"],
      clientConnection: [],
    });
    const untouched = await legacy({ agent: ["read"], log: ["read"] });

    await db.execute(sql.raw(migration));

    expect(await rolePermission(costs.id)).toEqual({
      usage: ["read"],
      llmLimit: ["read"],
    });
    expect(await rolePermission(noCosts.id)).toEqual({
      agent: ["read"],
      usage: [],
    });
    expect(await rolePermission(connectionReader.id)).toEqual({
      log: ["read"],
    });
    expect(await rolePermission(connectionAdmin.id)).toEqual({
      log: ["admin", "read"],
      usage: ["read"],
    });
    // Seeing everyone's connections does not open everyone's logs.
    expect(await rolePermission(connectionAdminOnly.id)).toEqual({
      log: ["read"],
      usage: ["read"],
    });
    expect(await rolePermission(both.id)).toEqual({ usage: ["read"] });
    expect(await rolePermission(noConnections.id)).toEqual({
      agent: ["read"],
    });
    expect(await rolePermission(untouched.id)).toEqual({
      agent: ["read"],
      log: ["read"],
    });
  });
});
