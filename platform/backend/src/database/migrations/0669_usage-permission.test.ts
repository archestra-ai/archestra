import fs from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";

const migration = fs.readFileSync(
  path.join(__dirname, "0669_usage-permission.sql"),
  "utf8",
);

// The test database runs each query as a prepared statement, which takes one
// command at a time, so the migration runs statement by statement as the
// migrator does.
async function runMigration() {
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) await db.execute(sql.raw(statement));
  }
}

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

describe("moving llmCost and clientConnection to usage", () => {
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

    await runMigration();

    expect(await rolePermission(costs.id)).toEqual({
      usage: ["read"],
      llmLimit: ["read"],
    });
    expect(await rolePermission(noCosts.id)).toEqual({
      agent: ["read"],
      usage: [],
    });
    // Its own connection events are no longer listed anywhere.
    expect(await rolePermission(connectionReader.id)).toEqual({});
    expect(await rolePermission(connectionAdmin.id)).toEqual({
      log: ["admin", "read"],
      usage: ["read"],
    });
    // Seeing everyone's connections does not open anyone's logs.
    expect(await rolePermission(connectionAdminOnly.id)).toEqual({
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

  test("built-in Client connections roles become Usage Reader or go", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInvitation,
    makeServiceAccount,
  }) => {
    const org = await makeOrganization();
    const member = async (role: string) => {
      const user = await makeUser();
      return makeMember(user.id, org.id, { role });
    };
    const admin = await member("member,fixed:client-connections:admin");
    const reader = await member("member,fixed:client-connections:reader");
    const both = await member(
      "fixed:client-connections:reader,fixed:llm-costs:reader,fixed:client-connections:admin",
    );
    const only = await member("fixed:client-connections:reader");
    const other = await member("editor,fixed:logs:reader");
    const inviter = await makeUser();
    const invitation = await makeInvitation(org.id, inviter.id, {
      role: "member,fixed:client-connections:admin",
    });
    const account = await makeServiceAccount(org.id, {
      role: "member,fixed:client-connections:reader",
    });

    await runMigration();

    const roleOf = async (id: string) =>
      (
        await db
          .select({ role: schema.membersTable.role })
          .from(schema.membersTable)
          .where(eq(schema.membersTable.id, id))
      )[0].role;
    expect(await roleOf(admin.id)).toBe("member,fixed:llm-costs:reader");
    expect(await roleOf(reader.id)).toBe("member");
    expect(await roleOf(both.id)).toBe("fixed:llm-costs:reader");
    expect(await roleOf(only.id)).toBe("member");
    expect(await roleOf(other.id)).toBe("editor,fixed:logs:reader");
    const [invited] = await db
      .select({ role: schema.invitationsTable.role })
      .from(schema.invitationsTable)
      .where(eq(schema.invitationsTable.id, invitation.id));
    expect(invited.role).toBe("member,fixed:llm-costs:reader");
    const [serviceAccount] = await db
      .select({ role: schema.serviceAccountsTable.role })
      .from(schema.serviceAccountsTable)
      .where(eq(schema.serviceAccountsTable.id, account.id));
    expect(serviceAccount.role).toBe("member");
  });
});
