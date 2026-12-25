import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import config from "@/config";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const FULL_ACCESS = ["read", "use", "update", "delete", "manage-permissions"];

type Policy = {
  revision: number;
  grants: { subject: { type: string; id: string }; actions: string[] }[];
};

describe("resource permission tools", () => {
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    config.enterpriseFeatures.core = true;
    const org = await makeOrganization();
    const admin = await makeUser();
    const member = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
    });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  test("an admin reads the organization default of a type, and scope defaults to it", async () => {
    const result = await executeArchestraTool(
      toolName("get_resource_permissions"),
      { resource: "skill" },
      adminContext,
    );

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      resource: "skill",
      scope: "*",
    });
  });

  test("an admin adds a role to the organization default, and the read shows it", async () => {
    const before = (
      await executeArchestraTool(
        toolName("get_resource_permissions"),
        { resource: "skill", scope: "*" },
        adminContext,
      )
    ).structuredContent as Policy;
    const editorCanRead = {
      subject: { type: "role", id: "editor" },
      actions: ["read"],
    };

    const updated = await executeArchestraTool(
      toolName("update_resource_permissions"),
      {
        resource: "skill",
        scope: "*",
        revision: before.revision,
        grants: [
          { subject: { type: "role", id: "admin" }, actions: FULL_ACCESS },
          editorCanRead,
        ],
      },
      adminContext,
    );

    expect(updated.isError).toBe(false);
    const after = (
      await executeArchestraTool(
        toolName("get_resource_permissions"),
        { resource: "skill", scope: "*" },
        adminContext,
      )
    ).structuredContent as Policy;
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(
      after.grants.map(({ subject, actions }) => ({ subject, actions })),
    ).toContainEqual(editorCanRead);
  });

  test("an update based on an old revision is refused", async () => {
    const result = await executeArchestraTool(
      toolName("update_resource_permissions"),
      {
        resource: "skill",
        scope: "*",
        revision: 9999,
        grants: [
          { subject: { type: "role", id: "admin" }, actions: FULL_ACCESS },
        ],
      },
      adminContext,
    );

    expect(result.isError).toBe(true);
  });

  test("a member can neither read nor change an organization default", async () => {
    const read = await executeArchestraTool(
      toolName("get_resource_permissions"),
      { resource: "skill", scope: "*" },
      memberContext,
    );
    const write = await executeArchestraTool(
      toolName("update_resource_permissions"),
      {
        resource: "skill",
        scope: "*",
        revision: 0,
        grants: [
          { subject: { type: "role", id: "member" }, actions: FULL_ACCESS },
        ],
      },
      memberContext,
    );

    expect(read.isError).toBe(true);
    expect(write.isError).toBe(true);
  });

  test("a credential with no user is refused", async () => {
    const result = await executeArchestraTool(
      toolName("get_resource_permissions"),
      { resource: "skill", scope: "*" },
      { ...adminContext, userId: undefined },
    );

    expect(result.isError).toBe(true);
  });
});
