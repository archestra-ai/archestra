import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import AuditLogModel from "@/models/audit-log";
import SkillModel from "@/models/skill";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("transfer_ownership", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let recipientId: string;
  let makeOwnedSkill: (orgId?: string) => Promise<{ id: string }>;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const recipient = await makeUser();
    recipientId = recipient.id;
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(recipient.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    adminContext = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
      userId: admin.id,
    };
    makeOwnedSkill = async (orgId = org.id) => {
      const row = await SkillModel.createWithFiles({
        skill: {
          organizationId: orgId,
          authorId: admin.id,
          name: `handoff-${crypto.randomUUID().slice(0, 8)}`,
          description: "Test handoff",
          content: "# Report",
        },
        files: [],
      });
      if (!row) throw new Error("Missing skill");
      return row;
    };
  });

  const transfer = (
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName("transfer_ownership"), args, context);

  test("hands a skill to another member and records the skill route's event", async () => {
    const skill = await makeOwnedSkill();

    const result = await transfer({
      kind: "skill",
      id: skill.id,
      owner_id: recipientId,
    });

    expect(result.isError, text(result)).toBe(false);
    expect(
      await SkillModel.findByIdForAudit(skill.id, organizationId),
    ).toMatchObject({ authorId: recipientId });
    // The tool records its audit row after answering.
    const rows = async () =>
      (
        await AuditLogModel.findPaginated({
          organizationId,
          resourceId: skill.id,
          action: "skill.updated",
          limit: 10,
          offset: 0,
        })
      ).data;
    await expect.poll(rows).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      resourceType: "skill",
      after: { authorId: recipientId },
    });
  });

  test("a skill of another organization reads as not found", async ({
    makeOrganization,
  }) => {
    const foreign = await makeOwnedSkill((await makeOrganization()).id);

    const result = await transfer({
      kind: "skill",
      id: foreign.id,
      owner_id: recipientId,
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not found/i);
  });

  test("a project transfer needs the project:update permission its route needs", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const reader = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { project: ["read"] },
    });
    await makeMember(reader.id, organizationId, { role: role.role });

    const result = await transfer(
      { kind: "project", id: crypto.randomUUID(), owner_id: recipientId },
      { ...adminContext, userId: reader.id },
    );

    expect(text(result)).toContain("project:update");
  });

  test("a new owner outside the organization is refused", async ({
    makeUser,
  }) => {
    const skill = await makeOwnedSkill();
    const outsider = await makeUser();

    const result = await transfer({
      kind: "skill",
      id: skill.id,
      owner_id: outsider.id,
    });

    expect(result.isError).toBe(true);
    expect(
      await SkillModel.findByIdForAudit(skill.id, organizationId),
    ).not.toMatchObject({ authorId: outsider.id });
  });
});
