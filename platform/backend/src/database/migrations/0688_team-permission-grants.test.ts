import fs from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";

const migration = fs.readFileSync(
  path.join(__dirname, "0688_team-permission-grants.sql"),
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

const policies = schema.resourcePermissionPoliciesTable;

async function teamPolicy(organizationId: string, scope: string) {
  const [policy] = await db
    .select()
    .from(policies)
    .where(
      and(
        eq(policies.organizationId, organizationId),
        eq(policies.resource, "team"),
        eq(policies.scope, scope),
      ),
    );
  return policy ?? null;
}

/** Puts the organization back to how it was before teams had policies. */
async function dropTeamPolicies(organizationId: string) {
  await db
    .delete(policies)
    .where(
      and(
        eq(policies.organizationId, organizationId),
        eq(policies.resource, "team"),
      ),
    );
}

/** The team role a member had before this migration. */
async function setLegacyRole(teamId: string, userId: string, role: string) {
  await db
    .update(schema.teamMembersTable)
    .set({ deprecatedRole: role })
    .where(
      and(
        eq(schema.teamMembersTable.teamId, teamId),
        eq(schema.teamMembersTable.userId, userId),
      ),
    );
}

const FULL_ACCESS = ["read", "update", "delete", "manage-permissions"];

describe("moving team admin roles to permission grants", () => {
  test("team admins get Can edit on their team, and members get nothing", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const adminA = await makeUser();
    const adminB = await makeUser();
    const member = await makeUser();
    const led = await makeTeam(org.id, owner.id, { name: "Led" });
    const other = await makeTeam(org.id, owner.id, { name: "Other" });
    const leaderless = await makeTeam(org.id, owner.id, { name: "Leaderless" });
    for (const user of [adminA, adminB, member]) {
      await makeTeamMember(led.id, user.id);
    }
    // An admin of one team, and a plain member of another.
    await makeTeamMember(other.id, adminA.id);
    await makeTeamMember(leaderless.id, member.id);
    await setLegacyRole(led.id, adminA.id, "admin");
    await setLegacyRole(led.id, adminB.id, "admin");
    await dropTeamPolicies(org.id);

    await runMigration();

    const ledPolicy = await teamPolicy(org.id, led.id);
    expect(ledPolicy?.legacySharingMigrated).toBe(true);
    expect(ledPolicy?.grants).toHaveLength(2);
    expect(ledPolicy?.grants).toEqual(
      expect.arrayContaining(
        [adminA, adminB].map((user) => ({
          subject: { type: "user", id: user.id },
          actions: ["read", "update"],
        })),
      ),
    );
    // Every team gets a policy, with no grants when it had no admin.
    expect((await teamPolicy(org.id, other.id))?.grants).toEqual([]);
    expect((await teamPolicy(org.id, leaderless.id))?.grants).toEqual([]);
  });

  test("the admin roles get Full access to every team of each organization", async ({
    makeOrganization,
  }) => {
    const first = await makeOrganization();
    const second = await makeOrganization();
    await dropTeamPolicies(first.id);
    await dropTeamPolicies(second.id);

    await runMigration();

    for (const org of [first, second]) {
      expect((await teamPolicy(org.id, "*"))?.grants).toEqual([
        { subject: { type: "role", id: "admin" }, actions: FULL_ACCESS },
        {
          subject: { type: "role", id: "platform_admin" },
          actions: FULL_ACCESS,
        },
      ]);
    }
  });

  test("keeps a team's grants within its own organization", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
  }) => {
    const org = await makeOrganization();
    const elsewhere = await makeOrganization();
    const owner = await makeUser();
    const admin = await makeUser();
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, admin.id);
    await setLegacyRole(team.id, admin.id, "admin");
    await dropTeamPolicies(org.id);
    await dropTeamPolicies(elsewhere.id);

    await runMigration();

    expect(await teamPolicy(elsewhere.id, team.id)).toBeNull();
    expect((await teamPolicy(org.id, team.id))?.organizationId).toBe(org.id);
  });

  test("leaves existing policies alone, so running it again changes nothing", async ({
    makeOrganization,
    makeUser,
    makeTeam,
    makeTeamMember,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const admin = await makeUser();
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, admin.id);
    await setLegacyRole(team.id, admin.id, "admin");
    await dropTeamPolicies(org.id);

    await runMigration();
    // Someone changes access after the upgrade.
    const edited = [
      {
        subject: { type: "user" as const, id: owner.id },
        actions: ["read" as const],
      },
    ];
    await db
      .update(policies)
      .set({ grants: edited })
      .where(and(eq(policies.resource, "team"), eq(policies.scope, team.id)));
    const everyTeam = await teamPolicy(org.id, "*");

    await runMigration();

    expect((await teamPolicy(org.id, team.id))?.grants).toEqual(edited);
    expect(await teamPolicy(org.id, "*")).toEqual(everyTeam);
  });
});
