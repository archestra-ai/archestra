import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { SkillModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const deleteSkill = (id: string, context: ArchestraContext) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}delete_skill`,
    { id },
    context,
  );

describe("delete_skill", () => {
  let organizationId: string;
  let adminId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    adminId = admin.id;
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

  test("an admin deletes a skill they own", async ({ makeSkill }) => {
    const skill = await makeSkill(organizationId, { authorId: adminId });

    const result = await deleteSkill(skill.id, adminContext);

    expect(result.isError).toBe(false);
    expect(await SkillModel.findById(skill.id)).toBeNull();
  });

  test("a skill of another organization reads as not found", async ({
    makeOrganization,
    makeSkill,
  }) => {
    const foreign = await makeSkill((await makeOrganization()).id);

    const result = await deleteSkill(foreign.id, adminContext);

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Skill not found");
    expect(await SkillModel.findById(foreign.id)).not.toBeNull();
  });

  test("a member cannot delete an admin's skill", async ({ makeSkill }) => {
    const skill = await makeSkill(organizationId, { authorId: adminId });

    const result = await deleteSkill(skill.id, memberContext);

    expect(result.isError).toBe(true);
    expect(await SkillModel.findById(skill.id)).not.toBeNull();
  });
});
