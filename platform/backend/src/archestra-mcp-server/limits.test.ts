// oxlint-disable typescript/no-explicit-any -- test
import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import { beforeEach, describe, expect, test } from "@/test";
import type { Agent } from "@/types";
import { LimitCleanupIntervalSchema } from "@/types/limit";
import { type ArchestraContext, executeArchestraTool } from ".";

describe("limit tool execution", () => {
  let testAgent: Agent;
  let organizationId: string;
  let mockContext: ArchestraContext & {
    virtualApiKeyId: string;
  };

  beforeEach(
    async ({
      makeAgent,
      makeUser,
      makeVirtualApiKey,
      makeOrganization,
      makeMember,
    }) => {
      const org = await makeOrganization();
      organizationId = org.id;
      const user = await makeUser();
      const virtualApiKey = await makeVirtualApiKey(org.id);
      await makeMember(user.id, org.id, { role: "admin" });
      testAgent = await makeAgent({
        name: "Test Agent",
        organizationId: org.id,
      });
      mockContext = {
        agent: { id: testAgent.id, name: testAgent.name },
        userId: user.id,
        organizationId: org.id,
        virtualApiKeyId: virtualApiKey.id,
      };
    },
  );

  test("creates and updates all thirty combinations through the MCP contract", async () => {
    const name = (tool: string) =>
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`;
    for (const limit_type of ["token_cost", "requests", "tokens"]) {
      for (const cleanup_interval of LimitCleanupIntervalSchema.options) {
        const created = await executeArchestraTool(
          name("create_limit"),
          {
            entity_type: "organization",
            entity_id: mockContext.organizationId,
            limit_type,
            cleanup_interval,
            limit_value: 10,
          },
          mockContext,
        );
        expect(created.isError).toBe(false);
        const id = (created.structuredContent as { limit: { id: string } })
          .limit.id;
        const updated = await executeArchestraTool(
          name("update_limit"),
          { id, limit_value: 11 },
          mockContext,
        );
        expect(updated.isError).toBe(false);
        expect(updated.structuredContent).toMatchObject({
          limit: {
            limitType: limit_type,
            cleanupInterval: cleanup_interval,
            limitValue: 11,
          },
        });
      }
    }
  });

  test("manages scoped throughput through MCP and keeps another organization's rules private", async ({
    makeOrganization,
  }) => {
    const name = (tool: string) =>
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`;
    const orgId = mockContext.organizationId;
    if (!orgId) throw new Error("Missing organization");
    const created = await executeArchestraTool(
      name("create_limit"),
      {
        entity_type: "organization",
        entity_id: orgId,
        limit_type: "requests_per_minute",
        limit_value: 10,
      },
      mockContext,
    );
    expect(created.isError).toBe(false);
    const [rule] = await LimitModel.findAll("organization", orgId);
    expect(rule.cleanupInterval).toBe("minute");
    await LlmThroughputModel.admit({
      entities: [{ entityType: "organization", entityId: orgId }],
      model: "model-a",
    });
    const updated = await executeArchestraTool(
      name("update_limit"),
      {
        id: rule.id,
        limit_value: 5,
        model: ["model-a"],
      },
      mockContext,
    );
    expect(updated.isError).toBe(false);
    const listed = await executeArchestraTool(
      name("get_limits"),
      {},
      mockContext,
    );
    expect(listed.structuredContent).toMatchObject({
      limits: [
        expect.objectContaining({
          id: rule.id,
          model: ["model-a"],
          limitValue: 5,
          throughputUsage: {
            currentUsage: expect.any(Number),
            resetsAt: expect.any(String),
          },
        }),
      ],
    });
    const usage = (await LlmThroughputModel.usage([rule])).get(rule.id);
    expect(usage?.currentUsage).toBeGreaterThan(0.9);
    expect(usage?.currentUsage).toBeLessThanOrEqual(1);
    const other = await makeOrganization();
    const privateRule = await LimitModel.create({
      entityType: "organization",
      entityId: other.id,
      limitType: "requests_per_minute",
      limitValue: 1,
    });
    expect(
      (
        await executeArchestraTool(
          name("update_limit"),
          {
            id: privateRule.id,
            limit_value: 100,
          },
          mockContext,
        )
      ).isError,
    ).toBe(true);
    const hidden = await executeArchestraTool(
      name("get_limits"),
      {
        entity_type: "organization",
        entity_id: other.id,
      },
      mockContext,
    );
    expect(hidden.structuredContent).toMatchObject({ limits: [] });
  });

  test("create_limit returns error when required fields are missing", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Validation error in archestra__create_limit",
    );
    expect((result.content[0] as any).text).toContain("entity_type:");
    expect((result.content[0] as any).text).toContain("entity_id:");
    expect((result.content[0] as any).text).toContain("limit_type:");
    expect((result.content[0] as any).text).toContain("limit_value:");
  });

  test("create_limit succeeds with omitted model (all models)", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "token_cost",
        limit_value: 1000,
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain("Model: All models");
  });

  test("create_limit rejects an LLM Proxy cost budget", async ({
    makeAgent,
  }) => {
    const proxy = await makeAgent({
      organizationId: mockContext.organizationId,
      agentType: "llm_proxy",
    });
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: proxy.id,
        limit_type: "token_cost",
        limit_value: 1000,
      },
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining("Use an organization limit instead"),
      }),
    ]);
    expect(await LimitModel.findAll("agent", proxy.id)).toEqual([]);
  });

  test("create_limit succeeds with null model (all models)", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "token_cost",
        limit_value: 1000,
        model: null,
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain("Model: All models");
  });

  test("create_limit succeeds with empty model array (all models)", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "token_cost",
        limit_value: 1000,
        model: [],
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain("Model: All models");
  });

  test("create_limit returns error when mcp_server_calls limit missing mcp_server_name", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "mcp_server_calls",
        limit_value: 100,
      },
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "mcp_server_name is required for mcp_server_calls",
    );
    expect((result.content[0] as any).text).toContain("mcp_server_name:");
  });

  test("create_limit returns error when tool_calls limit missing fields", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "tool_calls",
        limit_value: 50,
      },
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "mcp_server_name and tool_name are required for tool_calls",
    );
    expect((result.content[0] as any).text).toContain("tool_name:");
  });

  test("get_limits returns empty when no limits exist", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_limits`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ limits: [] });
    expect((result.content[0] as any).text).toContain("No limits found");
  });

  test("update_limit returns error when id is missing", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}update_limit`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Validation error in archestra__update_limit",
    );
    expect((result.content[0] as any).text).toContain("id:");
  });

  test("update_limit returns error when no fields provided", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}update_limit`,
      { id: "00000000-0000-4000-8000-000000000001" },
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "No fields provided to update",
    );
  });

  test("delete_limit returns error when id is missing", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}delete_limit`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Validation error in archestra__delete_limit",
    );
    expect((result.content[0] as any).text).toContain("id:");
  });

  test("get_agent_token_usage returns usage for current agent", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_agent_token_usage`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      id: testAgent.id,
      totalInputTokens: expect.any(Number),
      totalOutputTokens: expect.any(Number),
      totalTokens: expect.any(Number),
    });
    expect((result.content[0] as any).text).toContain("Token usage for agent");
    expect((result.content[0] as any).text).toContain("Total Input Tokens");
  });

  test("get_agent_token_usage returns usage for another agent the caller can read", async ({
    makeAgent,
  }) => {
    const other = await makeAgent({
      organizationId: mockContext.organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_agent_token_usage`,
      { id: other.id },
      mockContext,
    );

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ id: other.id });
  });

  test("get_agent_token_usage treats an agent of another organization as not found", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const otherOrg = await makeOrganization();
    const foreignAgent = await makeAgent({ organizationId: otherOrg.id });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_agent_token_usage`,
      { id: foreignAgent.id },
      mockContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("Agent not found");
  });

  test("get_agent_token_usage refuses an agent the caller cannot read", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const organizationId = mockContext.organizationId as string;
    const user = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { llmLimit: ["read"] },
    });
    await makeMember(user.id, organizationId, { role: role.role });
    const other = await makeAgent({ organizationId, access: "personal" });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_agent_token_usage`,
      { id: other.id },
      { ...mockContext, userId: user.id },
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("permission");
  });

  test("full limit CRUD lifecycle", async () => {
    // Create a token_cost limit
    const createResult = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "token_cost",
        limit_value: 1000,
        model: ["gpt-4o"],
        cleanup_interval: "12h",
      },
      mockContext,
    );
    expect(createResult.isError).toBe(false);
    const createText = (createResult.content[0] as any).text;
    expect(createText).toContain("Successfully created limit");
    expect(createText).toContain("Limit Type: token_cost");
    expect(createText).toContain("Limit Value: 1000");
    expect(createText).toContain("Cleanup Interval: 12h");

    // Extract the limit ID
    const idMatch = createText.match(/Limit ID: (.+)/);
    expect(idMatch).toBeTruthy();
    const limitId = idMatch?.[1].trim();

    // Get limits and verify the created limit appears
    const getResult = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_limits`,
      { entity_type: "agent", entity_id: testAgent.id },
      mockContext,
    );
    expect(getResult.isError).toBe(false);
    const getText = (getResult.content[0] as any).text;
    expect(getText).toContain("Found 1 limit(s)");
    expect(getText).toContain(limitId);
    expect(getText).toContain("token_cost");

    // Update the limit value
    const updateResult = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}update_limit`,
      { id: limitId, limit_value: 2000, cleanup_interval: "1w" },
      mockContext,
    );
    expect(updateResult.isError).toBe(false);
    expect((updateResult.content[0] as any).text).toContain(
      "Successfully updated limit",
    );
    expect((updateResult.content[0] as any).text).toContain(
      "Cleanup Interval: 1w",
    );
    expect((updateResult.content[0] as any).text).toContain(
      "Limit Value: 2000",
    );

    // Delete the limit
    const deleteResult = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}delete_limit`,
      { id: limitId },
      mockContext,
    );
    expect(deleteResult.isError).toBe(false);
    expect((deleteResult.content[0] as any).text).toContain(
      "Successfully deleted limit",
    );

    // Verify the limit is gone
    const verifyResult = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_limits`,
      { entity_type: "agent", entity_id: testAgent.id },
      mockContext,
    );
    expect(verifyResult.isError).toBe(false);
    expect((verifyResult.content[0] as any).text).toContain("No limits found");
  });

  test("create_limit succeeds for mcp_server_calls type", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "mcp_server_calls",
        limit_value: 100,
        mcp_server_name: "test-server",
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain(
      "MCP Server: test-server",
    );
  });

  test("create_limit succeeds for tool_calls type", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "agent",
        entity_id: testAgent.id,
        limit_type: "tool_calls",
        limit_value: 50,
        mcp_server_name: "test-server",
        tool_name: "test-tool",
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain(
      "MCP Server: test-server",
    );
    expect((result.content[0] as any).text).toContain("Tool: test-tool");
  });

  test("create_limit succeeds for user entity type", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "user",
        entity_id: mockContext.userId,
        limit_type: "token_cost",
        limit_value: 1000,
        model: ["gpt-4o"],
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain("Entity Type: user");
  });

  test("create_limit succeeds for virtual_key entity type", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "virtual_key",
        entity_id: mockContext.virtualApiKeyId,
        limit_type: "token_cost",
        limit_value: 1000,
        model: ["gpt-4o"],
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain(
      "Successfully created limit",
    );
    expect((result.content[0] as any).text).toContain(
      "Entity Type: virtual_key",
    );
  });

  test("update_limit returns error for nonexistent limit", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}update_limit`,
      { id: crypto.randomUUID(), limit_value: 999 },
      mockContext,
    );
    expect(result.isError).toBe(true);
  });

  test("delete_limit returns error for nonexistent limit", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}delete_limit`,
      { id: crypto.randomUUID() },
      mockContext,
    );
    expect(result.isError).toBe(true);
  });

  test("a team admin without the llmLimit permission is refused, as with an API key on the routes", async ({
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    const lead = await makeUser();
    await makeMember(lead.id, organizationId, { role: "member" });
    const team = await makeTeam(organizationId, lead.id);
    await makeTeamMember(team.id, lead.id, { manages: true });
    const leadContext = { ...mockContext, userId: lead.id };

    const read = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_limits`,
      {},
      leadContext,
    );
    const create = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_limit`,
      {
        entity_type: "team",
        entity_id: team.id,
        limit_type: "requests",
        limit_value: 5,
      },
      leadContext,
    );

    expect(read.isError).toBe(true);
    expect(JSON.stringify(read.content)).toContain(
      "signed-in person who manages the team",
    );
    expect(create.isError).toBe(true);
    expect(await LimitModel.findAll("team", team.id)).toHaveLength(0);
  });

  test("a credential with no user is refused", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_limits`,
      {},
      { ...mockContext, userId: undefined },
    );
    expect(result.isError).toBe(true);
  });
});
