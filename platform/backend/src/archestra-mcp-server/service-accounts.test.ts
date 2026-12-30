import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import ProjectModel from "@/models/project";
import ServiceAccountModel from "@/models/service-account";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

type Account = { id: string; name: string; role: string; disabled: boolean };

describe("service account tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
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

  const call = (
    tool: string,
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName(tool), args, context);

  test("an admin creates, reads, changes and deletes an account, and no key is ever shown", async () => {
    const created = await call("create_service_account", {
      name: "Nightly sync",
      description: "Runs the nightly sync",
      role: "member",
    });
    expect(created.isError, text(created)).toBe(false);
    const account = created.structuredContent as Account;
    expect(account).toMatchObject({
      name: "Nightly sync",
      role: "member",
      disabled: false,
    });
    const key = await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId,
      name: "nightly key",
    });

    const read = await call("get_service_account", { id: account.id });
    expect(read.structuredContent).toMatchObject({
      id: account.id,
      keyCount: 1,
    });
    expect(read.structuredContent).not.toHaveProperty("tokens");
    expect(JSON.stringify(read)).not.toContain(key.token);
    expect(JSON.stringify(read)).not.toContain("nightly key");

    const listed = await call("list_service_accounts", {});
    expect(
      (listed.structuredContent as { serviceAccounts: Account[] })
        .serviceAccounts,
    ).toMatchObject([{ id: account.id }]);

    const updated = await call("update_service_account", {
      id: account.id,
      disabled: true,
    });
    expect(updated.structuredContent).toMatchObject({
      name: "Nightly sync",
      disabled: true,
    });

    const deleted = await call("delete_service_account", { id: account.id });
    expect(deleted.isError).toBe(false);
    expect(
      await ServiceAccountModel.findById(account.id, organizationId),
    ).toBeNull();
  });

  test("deleting an account moves the project it owns to the named owner", async ({
    makeMember,
    makeServiceAccount,
    makeUser,
  }) => {
    const newOwner = await makeUser();
    await makeMember(newOwner.id, organizationId);
    const account = await makeServiceAccount(organizationId);
    const project = await ProjectModel.create({
      organizationId,
      userId: serviceAccountUserId(account.id),
      name: "Runbooks",
    });

    const owned = await call("get_service_account_owned_resources", {
      id: account.id,
    });
    expect(owned.isError, text(owned)).toBe(false);
    expect(owned.structuredContent).toMatchObject({
      shared: [{ kind: "project", id: project.id, name: "Runbooks" }],
      deleted: [],
    });

    const deleted = await call("delete_service_account", {
      id: account.id,
      new_owner_id: newOwner.id,
    });
    expect(deleted.isError, text(deleted)).toBe(false);
    expect((await ProjectModel.findById(project.id))?.userId).toBe(newOwner.id);
  });

  test("a caller cannot give an account a role that outranks their own", async ({
    makeUser,
    makeMember,
    makeCustomRole,
    makeServiceAccount,
  }) => {
    const limited = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { serviceAccount: ["read", "create", "update"] },
    });
    await makeMember(limited.id, organizationId, { role: role.role });
    const limitedContext = { ...adminContext, userId: limited.id };

    const created = await call(
      "create_service_account",
      { name: "Escalated", role: "admin" },
      limitedContext,
    );
    expect(created.isError).toBe(true);
    expect(
      await ServiceAccountModel.isNameTaken(organizationId, "Escalated"),
    ).toBe(false);

    const existing = await makeServiceAccount(organizationId, {
      role: "member",
    });
    const updated = await call(
      "update_service_account",
      { id: existing.id, role: "admin" },
      limitedContext,
    );
    expect(updated.isError).toBe(true);
    expect(
      (await ServiceAccountModel.findById(existing.id, organizationId))?.role,
    ).toBe("member");
  });

  test("a member reaches no account and creates none", async ({
    makeServiceAccount,
  }) => {
    const account = await makeServiceAccount(organizationId);

    expect(
      (await call("list_service_accounts", {}, memberContext))
        .structuredContent,
    ).toEqual({ serviceAccounts: [] });
    for (const [tool, args] of [
      ["get_service_account", { id: account.id }],
      ["update_service_account", { id: account.id, disabled: true }],
      ["delete_service_account", { id: account.id }],
      ["create_service_account", { name: "Mine", role: "member" }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(
      (await ServiceAccountModel.findById(account.id, organizationId))
        ?.disabled,
    ).toBe(false);
  });

  test("an account of another organization reads as missing", async ({
    makeOrganization,
    makeServiceAccount,
  }) => {
    const foreign = await makeServiceAccount((await makeOrganization()).id);

    for (const [tool, args] of [
      ["get_service_account", { id: foreign.id }],
      ["update_service_account", { id: foreign.id, disabled: true }],
      ["delete_service_account", { id: foreign.id }],
    ] as const) {
      const result = await call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(text(result)).toContain("not found");
    }
  });

  test("a taken name is refused", async ({ makeServiceAccount }) => {
    await makeServiceAccount(organizationId, { name: "Deploy bot" });

    const duplicate = await call("create_service_account", {
      name: "Deploy bot",
      role: "member",
    });

    expect(duplicate.isError).toBe(true);
  });
});
