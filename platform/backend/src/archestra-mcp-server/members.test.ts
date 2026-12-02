import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { AuditLogModel, MemberModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

describe("member tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let leaver: { userId: string; memberId: string; email: string };

  beforeEach(
    async ({
      makeAgent,
      makeUser,
      makeOrganization,
      makeMember,
      makeAccount,
    }) => {
      const org = await makeOrganization();
      organizationId = org.id;
      const admin = await makeUser();
      const member = await makeUser();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(member.id, org.id, { role: "member" });
      const leaverUser = await makeUser({ email: "leaver@example.com" });
      const leaverMember = await makeMember(leaverUser.id, org.id);
      await makeAccount(leaverUser.id);
      leaver = {
        userId: leaverUser.id,
        memberId: leaverMember.id,
        email: leaverUser.email,
      };
      const agent = await makeAgent({ organizationId: org.id });
      const base = {
        agent: { id: agent.id, name: agent.name },
        organizationId: org.id,
      };
      adminContext = { ...base, userId: admin.id };
      memberContext = { ...base, userId: member.id };
    },
  );

  const call = (
    tool: string,
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName(tool), args, context);

  test("an admin finds a member, reads what they own, removes them, and the removal is audited", async () => {
    const listed = await call("list_members", { name: "leaver" });
    expect(listed.structuredContent).toMatchObject({
      members: [{ userId: leaver.userId, email: leaver.email }],
      total: 1,
    });
    expect(
      (await call("get_member", { id_or_email: leaver.email }))
        .structuredContent,
    ).toMatchObject({ id: leaver.userId });
    expect(
      (await call("get_member_owned_resources", { user_ids: [leaver.userId] }))
        .structuredContent,
    ).toMatchObject({ shared: [], personal: expect.any(Array) });

    const removed = await call("remove_members", {
      targets: [{ kind: "member", id: leaver.memberId }],
    });

    expect(removed.structuredContent).toEqual({
      succeeded: [{ kind: "member", id: leaver.memberId }],
      failed: [],
    });
    expect(
      await MemberModel.getByUserId(leaver.userId, organizationId),
    ).toBeFalsy();
    const rows = async () =>
      (
        await AuditLogModel.findPaginated({
          organizationId,
          action: "member.bulk_deleted",
          limit: 10,
          offset: 0,
        })
      ).data;
    // The tool records its audit row after answering.
    await expect.poll(rows).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      before: { members: [{ kind: "member", id: leaver.memberId }] },
      after: { members: [] },
    });
  });

  test("removing nobody writes no audit row", async () => {
    const removed = await call("remove_members", {
      targets: [{ kind: "member", id: crypto.randomUUID() }],
    });

    expect(removed.structuredContent).toMatchObject({ succeeded: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      (
        await AuditLogModel.findPaginated({
          organizationId,
          action: "member.bulk_deleted",
          limit: 10,
          offset: 0,
        })
      ).data,
    ).toHaveLength(0);
  });

  test("a member with the built-in member role can neither list, read what members own, nor remove them", async () => {
    for (const [tool, args] of [
      ["list_members", {}],
      ["get_member_owned_resources", { user_ids: [leaver.userId] }],
      [
        "remove_members",
        { targets: [{ kind: "member", id: leaver.memberId }] },
      ],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(
      await MemberModel.getByUserId(leaver.userId, organizationId),
    ).toBeTruthy();
  });
});
