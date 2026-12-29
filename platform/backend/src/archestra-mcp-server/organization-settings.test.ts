import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { AuditLogModel, OrganizationModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const call = (
  tool: string,
  args: Record<string, unknown>,
  context: ArchestraContext,
) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`,
    args,
    context,
  );

describe("organization settings tools", () => {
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

  test("an admin reads the settings without images and turns the online skill catalog off", async () => {
    const read = await call("get_organization_settings", {}, adminContext);
    expect(read.structuredContent).toMatchObject({
      id: organizationId,
      logo: null,
    });

    const updated = await call(
      "update_skills_settings",
      { onlineSkillCatalogEnabled: false },
      adminContext,
    );

    expect(updated.isError, JSON.stringify(updated.content)).toBe(false);
    expect(await OrganizationModel.getById(organizationId)).toMatchObject({
      onlineSkillCatalogEnabled: false,
    });
    const rows = async () =>
      (
        await AuditLogModel.findPaginated({
          organizationId,
          action: "organization.skills_settings_updated",
          limit: 10,
          offset: 0,
        })
      ).data;
    // The tool records its audit row after answering.
    await expect.poll(rows).toHaveLength(1);
  });

  test("an admin renames the default environment", async () => {
    const result = await call(
      "update_default_environment",
      { name: "Production" },
      adminContext,
    );

    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    expect(await OrganizationModel.getById(organizationId)).toMatchObject({
      defaultEnvironmentName: "Production",
    });
  });

  test("an admin sets the default role for new members", async () => {
    const result = await call(
      "update_auth_settings",
      { defaultMemberRole: "member" },
      adminContext,
    );

    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    expect(await OrganizationModel.getById(organizationId)).toMatchObject({
      defaultMemberRole: "member",
    });
  });

  test("a default role that does not exist is refused", async () => {
    const result = await call(
      "update_auth_settings",
      { defaultMemberRole: "no-such-role" },
      adminContext,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Default role not found");
  });

  test("an admin hides a model provider", async () => {
    const result = await call(
      "update_integration_settings",
      { modelProviderOverrides: { gemini: { hidden: true } } },
      adminContext,
    );

    expect(result.isError, JSON.stringify(result.content)).toBe(false);
  });

  test("a default gateway of another organization is refused", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const foreign = await makeAgent({
      organizationId: (await makeOrganization()).id,
      agentType: "mcp_gateway",
    });

    const result = await call(
      "update_connection_settings",
      { connectionDefaultMcpGatewayId: foreign.id },
      adminContext,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("MCP gateway not found");
  });

  test("a member can read the settings but change none", async () => {
    expect(
      (await call("get_organization_settings", {}, memberContext)).isError,
    ).toBe(false);
    for (const tool of [
      "update_skills_settings",
      "update_connection_settings",
      "update_knowledge_settings",
      "update_mcp_settings",
      "update_agent_settings",
      "update_integration_settings",
      "update_default_environment",
      "update_security_settings",
      "update_auth_settings",
    ]) {
      expect((await call(tool, {}, memberContext)).isError, tool).toBe(true);
    }
  });
});
