import fs from "node:fs";
import path from "node:path";
import type { ResourcePermissionGrant } from "@archestra/shared";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";

const migration = fs.readFileSync(
  path.join(__dirname, "0679_remove-orphaned-user-grants.sql"),
  "utf8",
);

const policies = schema.resourcePermissionPoliciesTable;

async function writePolicy(params: {
  organizationId: string;
  grants: ResourcePermissionGrant[];
}) {
  const scope = crypto.randomUUID();
  await db.insert(policies).values({
    organizationId: params.organizationId,
    resource: "agent",
    scope,
    grants: params.grants,
    legacySharingMigrated: true,
  });
  return scope;
}

async function readPolicy(organizationId: string, scope: string) {
  const [policy] = await db
    .select()
    .from(policies)
    .where(
      and(
        eq(policies.organizationId, organizationId),
        eq(policies.resource, "agent"),
        eq(policies.scope, scope),
      ),
    );
  return policy;
}

const use = ["read", "use"] as ResourcePermissionGrant["actions"];

describe("0679 remove orphaned user grants", () => {
  test("removes grants to people who are no longer members of the policy's organization", async ({
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const member = await makeUser();
    const formerMember = await makeUser();
    const deletedUserId = crypto.randomUUID();
    await makeMember(member.id, organization.id);
    await makeMember(formerMember.id, otherOrganization.id);
    const team = await makeTeam(organization.id, member.id);
    const kept: ResourcePermissionGrant[] = [
      { subject: { type: "role", id: "admin" }, actions: use },
      { subject: { type: "team", id: team.id }, actions: use },
      { subject: { type: "organization", id: "*" }, actions: ["use"] },
    ];
    const orphaned = await writePolicy({
      organizationId: organization.id,
      grants: [
        { subject: { type: "user", id: deletedUserId }, actions: use },
        kept[0],
        { subject: { type: "user", id: member.id }, actions: use },
        { subject: { type: "user", id: formerMember.id }, actions: use },
        ...kept.slice(1),
      ],
    });
    const onlyOrphans = await writePolicy({
      organizationId: organization.id,
      grants: [{ subject: { type: "user", id: deletedUserId }, actions: use }],
    });
    const clean = await writePolicy({
      organizationId: organization.id,
      grants: [
        { subject: { type: "user", id: member.id }, actions: use },
        ...kept,
      ],
    });
    const elsewhere = await writePolicy({
      organizationId: otherOrganization.id,
      grants: [
        { subject: { type: "user", id: formerMember.id }, actions: use },
      ],
    });

    await db.execute(sql.raw(migration));

    const after = await readPolicy(organization.id, orphaned);
    expect(after.grants).toEqual([
      kept[0],
      { subject: { type: "user", id: member.id }, actions: use },
      ...kept.slice(1),
    ]);
    expect(after.revision).toBe(2);
    expect((await readPolicy(organization.id, onlyOrphans)).grants).toEqual([]);
    const untouched = await readPolicy(organization.id, clean);
    expect(untouched.revision).toBe(1);
    expect(untouched.grants).toHaveLength(4);
    expect((await readPolicy(otherOrganization.id, elsewhere)).grants).toEqual([
      { subject: { type: "user", id: formerMember.id }, actions: use },
    ]);
  });
});
