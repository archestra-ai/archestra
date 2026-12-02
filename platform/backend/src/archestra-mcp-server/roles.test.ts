import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { enterpriseTier } from "@/enterprise-tier";
import OrganizationRoleModel from "@/models/organization-role";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

type Role = { id: string; role: string; name: string; predefined: boolean };

describe("role tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    // A small team has the enterprise core, custom roles included.
    enterpriseTier.setUserCountForTesting(0);
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  const createRole = (
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName("create_role"), args, context);

  test("an admin creates, reads, changes and deletes a custom role", async () => {
    const created = await createRole({
      name: "Docs Reader",
      description: "Reads agents",
      permission: { agent: ["read"] },
    });
    expect(created.isError, text(created)).toBe(false);
    const role = created.structuredContent as Role;
    expect(role).toMatchObject({ name: "Docs Reader", predefined: false });

    const listed = await executeArchestraTool(
      toolName("list_roles"),
      { kind: "custom", with_usage: true },
      adminContext,
    );
    expect(listed.structuredContent).toMatchObject({
      total: 1,
      roles: [
        {
          id: role.id,
          usage: { users: 0, invitations: 0, teams: 0, serviceAccounts: 0 },
        },
      ],
    });

    const updated = await executeArchestraTool(
      toolName("update_role"),
      { id: role.id, permission: { agent: ["read"], ac: ["read", "update"] } },
      adminContext,
    );
    expect(updated.structuredContent).toMatchObject({
      permission: { agent: ["read"], ac: ["read", "update"] },
    });

    const read = await executeArchestraTool(
      toolName("get_role"),
      { id: role.id },
      adminContext,
    );
    expect(read.structuredContent).toMatchObject({
      id: role.id,
      permission: { agent: ["read"], ac: ["read", "update"] },
    });

    const deleted = await executeArchestraTool(
      toolName("delete_role"),
      { id: role.id },
      adminContext,
    );
    expect(deleted.isError).toBe(false);
    expect(
      await OrganizationRoleModel.getById(role.id, organizationId),
    ).toBeNull();
  });

  test("a caller cannot create a role that grants what they lack", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const limited = await makeUser();
    const roleMaker = await makeCustomRole(organizationId, {
      permission: { ac: ["read", "create", "update"] },
    });
    await makeMember(limited.id, organizationId, { role: roleMaker.role });
    const limitedContext = { ...adminContext, userId: limited.id };

    const created = await createRole(
      { name: "Escalated", permission: { agent: ["delete"] } },
      limitedContext,
    );
    expect(created.isError).toBe(true);
    expect(text(created)).toContain(
      "You cannot grant permissions you don't have",
    );

    const target = (
      await createRole({ name: "Target", permission: { agent: ["read"] } })
    ).structuredContent as Role;
    const updated = await executeArchestraTool(
      toolName("update_role"),
      { id: target.id, permission: { agent: ["delete"] } },
      limitedContext,
    );
    expect(updated.isError).toBe(true);
    expect(
      (await OrganizationRoleModel.getById(target.id, organizationId))
        ?.permission,
    ).toEqual({ agent: ["read"] });
  });

  test("a member is refused every role tool", async () => {
    for (const [tool, args] of [
      ["list_roles", {}],
      ["get_role", { id: "admin" }],
      ["create_role", { name: "Mine", permission: { agent: ["read"] } }],
      ["update_role", { id: "anything", name: "Renamed" }],
      ["delete_role", { id: "anything" }],
    ] as const) {
      const result = await executeArchestraTool(
        toolName(tool),
        args,
        memberContext,
      );
      expect(result.isError, tool).toBe(true);
    }
  });

  test("built-in roles cannot be changed or deleted", async () => {
    const updated = await executeArchestraTool(
      toolName("update_role"),
      { id: "editor", name: "Renamed" },
      adminContext,
    );
    const deleted = await executeArchestraTool(
      toolName("delete_role"),
      { id: "editor" },
      adminContext,
    );

    expect(text(updated)).toContain("Cannot update predefined roles");
    expect(text(deleted)).toContain("Cannot delete predefined roles");
  });

  test("a role somebody holds is not deleted", async ({
    makeUser,
    makeMember,
  }) => {
    const role = (
      await createRole({ name: "Held", permission: { agent: ["read"] } })
    ).structuredContent as Role;
    const holder = await makeUser();
    await makeMember(holder.id, organizationId, { role: role.role });

    const deleted = await executeArchestraTool(
      toolName("delete_role"),
      { id: role.id },
      adminContext,
    );

    expect(deleted.isError).toBe(true);
    expect(
      await OrganizationRoleModel.getById(role.id, organizationId),
    ).not.toBeNull();
  });

  test("a taken name and a role that grants nothing are refused", async () => {
    await createRole({ name: "Taken", permission: { agent: ["read"] } });

    const duplicate = await createRole({
      name: "Taken",
      permission: { agent: ["read"] },
    });
    const empty = await createRole({ name: "Empty", permission: {} });

    expect(text(duplicate)).toContain("That role name is already taken");
    expect(text(empty)).toContain("Select at least one permission");
  });
});
