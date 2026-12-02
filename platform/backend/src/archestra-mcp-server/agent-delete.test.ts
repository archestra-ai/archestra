import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { AgentModel, MemberModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const deleteAgent = (id: string, context: ArchestraContext) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}delete_agent`,
    { id },
    context,
  );

describe("delete_agent", () => {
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
    const caller = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: caller.id, name: caller.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  test("an admin deletes an agent and members who pinned it are unpinned", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ organizationId, agentType: "agent" });
    await MemberModel.setDefaultAgent(adminId, organizationId, agent.id);

    const result = await deleteAgent(agent.id, adminContext);

    expect(result.isError).toBe(false);
    expect(await AgentModel.findById(agent.id)).toBeNull();
    expect(
      await MemberModel.getDefaultAgentId(adminId, organizationId),
    ).toBeNull();
  });

  test("an agent of another organization reads as not found", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const foreign = await makeAgent({
      organizationId: (await makeOrganization()).id,
      agentType: "agent",
    });

    const result = await deleteAgent(foreign.id, adminContext);

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Agent not found");
    expect(await AgentModel.findById(foreign.id)).not.toBeNull();
  });

  test("a member without a delete grant cannot delete it", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ organizationId, agentType: "agent" });

    const result = await deleteAgent(agent.id, memberContext);

    expect(result.isError).toBe(true);
    expect(await AgentModel.findById(agent.id)).not.toBeNull();
  });
});
