import {
  getArchestraToolFullName,
  TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
} from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import { archestraMcpBranding } from "@/archestra-mcp-server";
import config from "@/config";
import db, { schema } from "@/database";
import { beforeEach, describe, expect, test } from "@/test";
import AgentModel from "./agent";
import AgentToolModel from "./agent-tool";

// these suites assert exact assigned-tool sets after agent creation; pin the
// sandbox runtime off so its tools do not leak into the default-assignment
// counts. App tools are seeded and auto-assigned to every agent; their
// assignment is covered in tool-archestra-assignment.test.ts.
beforeEach(() => {
  (config.skillsSandbox as { enabled: boolean }).enabled = false;
});

describe("AgentToolModel.findById", () => {
  test("returns agent-tool with joined agent and tool data", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });
    const tool = await makeTool({ name: "test-tool" });
    const agentTool = await makeAgentTool(agent.id, tool.id);

    const result = await AgentToolModel.findById(agentTool.id);

    expect(result).toBeDefined();
    expect(result?.id).toBe(agentTool.id);
    expect(result?.agent.id).toBe(agent.id);
    expect(result?.agent.name).toBe("Test Agent");
    expect(result?.tool.id).toBe(tool.id);
    expect(result?.tool.name).toBe("test-tool");
  });

  test("returns undefined for non-existent ID", async () => {
    const result = await AgentToolModel.findById(
      "00000000-0000-0000-0000-000000000000",
    );
    expect(result).toBeUndefined();
  });

  test("includes static MCP server binding field", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeMcpServer,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool();
    const server = await makeMcpServer({ name: "Bound Server" });
    const agentTool = await makeAgentTool(agent.id, tool.id, {
      mcpServerId: server.id,
    });

    const result = await AgentToolModel.findById(agentTool.id);

    expect(result).toBeDefined();
    expect(result?.mcpServerId).toBe(server.id);
  });

  test("returns undefined when the assigned agent is soft-deleted", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool();
    const agentTool = await makeAgentTool(agent.id, tool.id);

    await AgentModel.delete(agent.id);

    await expect(
      AgentToolModel.findById(agentTool.id),
    ).resolves.toBeUndefined();
  });
});

describe("AgentToolModel delegation queries", () => {
  test("excludes soft-deleted delegation targets", async ({ makeAgent }) => {
    const sourceAgent = await makeAgent({ agentType: "agent" });
    const targetAgent = await makeAgent({ agentType: "agent" });
    await AgentToolModel.assignDelegation({
      agentId: sourceAgent.id,
      targetAgentId: targetAgent.id,
    });

    await AgentModel.delete(targetAgent.id);

    await expect(
      AgentToolModel.getDelegationTargets(sourceAgent.id),
    ).resolves.toEqual([]);
  });

  test("excludes delegation connections with soft-deleted source or target agents", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const organization = await makeOrganization({ legacyPermissions: true });
    const activeSource = await makeAgent({
      organizationId: organization.id,
      agentType: "agent",
    });
    const deletedSource = await makeAgent({
      organizationId: organization.id,
      agentType: "agent",
    });
    const activeTarget = await makeAgent({
      organizationId: organization.id,
      agentType: "agent",
    });
    const deletedTarget = await makeAgent({
      organizationId: organization.id,
      agentType: "agent",
    });

    await AgentToolModel.assignDelegation({
      agentId: activeSource.id,
      targetAgentId: activeTarget.id,
    });
    await AgentToolModel.assignDelegation({
      agentId: deletedSource.id,
      targetAgentId: activeTarget.id,
    });
    await AgentToolModel.assignDelegation({
      agentId: activeSource.id,
      targetAgentId: deletedTarget.id,
    });
    await AgentModel.delete(deletedSource.id);
    await AgentModel.delete(deletedTarget.id);

    const connections = await AgentToolModel.getAllDelegationConnections(
      organization.id,
    );

    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      sourceAgentId: activeSource.id,
      targetAgentId: activeTarget.id,
    });
  });
});

describe("AgentToolModel.getAssignedAgentDetailsForMcpServers", () => {
  test("returns distinct agents assigned tools from each server's catalog, sorted by name", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog();
    const server = await makeMcpServer({ catalogId: catalog.id });
    const toolA = await makeTool({ catalogId: catalog.id });
    const toolB = await makeTool({ catalogId: catalog.id });

    const agentZed = await makeAgent({ name: "Zed Agent" });
    const agentAda = await makeAgent({ name: "Ada Agent" });
    // Two assignments for the same agent must collapse to one entry
    await makeAgentTool(agentZed.id, toolA.id);
    await makeAgentTool(agentZed.id, toolB.id);
    await makeAgentTool(agentAda.id, toolA.id);

    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers([
      server.id,
    ]);

    expect(result.get(server.id)).toEqual([
      expect.objectContaining({ id: agentAda.id, name: "Ada Agent" }),
      expect.objectContaining({ id: agentZed.id, name: "Zed Agent" }),
    ]);
  });

  test("returns each agent's full usage entry once per server, pinned over unpinned, without deleted agents", async ({
    makeAgent,
    makeUser,
    makeTool,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog();
    const server = await makeMcpServer({ catalogId: catalog.id });
    const idle = await makeMcpServer({ catalogId: catalog.id });
    const other = await makeMcpServer();
    const tool = await makeTool({ catalogId: catalog.id });
    const otherTool = await makeTool({ catalogId: other.catalogId });
    const author = await makeUser();

    const authored = await makeAgent({
      name: "Same Name",
      authorId: author.id,
    });
    const twin = await makeAgent({ name: "Same Name" });
    const both = await makeAgent({ name: "Both Kinds" });
    const removed = await makeAgent({ name: "Removed" });
    // Pinned to `server`: counts there only. A dynamic assignment of the same
    // agent to the same catalog must not add a second, unpinned entry.
    await makeAgentTool(both.id, tool.id, { mcpServerId: server.id });
    await makeAgentTool(
      both.id,
      (await makeTool({ catalogId: catalog.id })).id,
    );
    await makeAgentTool(authored.id, tool.id);
    await makeAgentTool(twin.id, tool.id);
    await makeAgentTool(removed.id, tool.id);
    await makeAgentTool(twin.id, otherTool.id);
    await db
      .update(schema.agentsTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.agentsTable.id, removed.id));

    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers([
      server.id,
      idle.id,
    ]);

    const entry = (
      agent: typeof both,
      pinned: boolean,
      owner?: { id: string; email: string },
    ) => ({
      id: agent.id,
      name: agent.name,
      agentType: agent.agentType,
      accessAllTools: agent.accessAllTools,
      organizationId: agent.organizationId,
      // The stored column, which the fixture always writes as "personal".
      scope: "personal",
      ownerId: owner?.id ?? null,
      ownerEmail: owner?.email ?? null,
      pinned,
    });
    const sameName = [entry(authored, false, author), entry(twin, false)].sort(
      (a, b) => a.id.localeCompare(b.id),
    );
    expect([...result.keys()]).toEqual([server.id, idle.id]);
    expect(result.get(server.id)).toEqual([entry(both, true), ...sameName]);
    expect(result.get(idle.id)).toEqual([entry(both, false), ...sameName]);
  });

  test("counts pinned assignments only toward the pinned install; unpinned toward every install of the catalog", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog();
    const serverOne = await makeMcpServer({ catalogId: catalog.id });
    const serverTwo = await makeMcpServer({ catalogId: catalog.id });
    const tool = await makeTool({ catalogId: catalog.id });

    const pinnedAgent = await makeAgent({ name: "Pinned Agent" });
    const dynamicAgent = await makeAgent({ name: "Dynamic Agent" });
    await makeAgentTool(pinnedAgent.id, tool.id, {
      mcpServerId: serverOne.id,
    });
    await makeAgentTool(dynamicAgent.id, tool.id);

    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers([
      serverOne.id,
      serverTwo.id,
    ]);

    // `pinned` tells the uninstall dialog which agents lose this install for
    // every caller, rather than only for callers who resolve to it.
    expect(result.get(serverOne.id)).toEqual([
      expect.objectContaining({
        id: dynamicAgent.id,
        name: "Dynamic Agent",
        pinned: false,
      }),
      expect.objectContaining({
        id: pinnedAgent.id,
        name: "Pinned Agent",
        pinned: true,
      }),
    ]);
    expect(result.get(serverTwo.id)).toEqual([
      expect.objectContaining({
        id: dynamicAgent.id,
        name: "Dynamic Agent",
        pinned: false,
      }),
    ]);
  });

  // The pinned and unpinned rules are fetched separately, so an agent holding
  // both kinds of assignment for one server appears in both result sets.
  test("lists an agent once when it matches both the pinned and unpinned rule", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog();
    const server = await makeMcpServer({ catalogId: catalog.id });
    const pinnedTool = await makeTool({ catalogId: catalog.id });
    const unpinnedTool = await makeTool({ catalogId: catalog.id });

    const agent = await makeAgent({ name: "Both Rules Agent" });
    await makeAgentTool(agent.id, pinnedTool.id, { mcpServerId: server.id });
    await makeAgentTool(agent.id, unpinnedTool.id);

    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers([
      server.id,
    ]);

    expect(result.get(server.id)).toEqual([
      expect.objectContaining({
        id: agent.id,
        name: "Both Rules Agent",
        pinned: true,
      }),
    ]);
  });

  test("excludes soft-deleted agents and returns empty arrays for unused servers", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog();
    const server = await makeMcpServer({ catalogId: catalog.id });
    const unusedServer = await makeMcpServer();
    const tool = await makeTool({ catalogId: catalog.id });

    const agent = await makeAgent();
    await makeAgentTool(agent.id, tool.id);
    await AgentModel.delete(agent.id);

    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers([
      server.id,
      unusedServer.id,
    ]);

    expect(result.get(server.id)).toEqual([]);
    expect(result.get(unusedServer.id)).toEqual([]);
  });

  test("returns an empty map for empty input", async () => {
    const result = await AgentToolModel.getAssignedAgentDetailsForMcpServers(
      [],
    );
    expect(result.size).toBe(0);
  });
});

describe("AgentToolModel.findAll", () => {
  test("excludes assignments for soft-deleted agents", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const activeAgent = await makeAgent();
    const deletedAgent = await makeAgent();
    const activeTool = await makeTool({ name: "active-agent-tool" });
    const deletedTool = await makeTool({ name: "deleted-agent-tool" });
    await makeAgentTool(activeAgent.id, activeTool.id);
    await makeAgentTool(deletedAgent.id, deletedTool.id);
    await AgentModel.delete(deletedAgent.id);

    const result = await AgentToolModel.findAll({ skipPagination: true });

    expect(result.data.map((row) => row.agent.id)).toContain(activeAgent.id);
    expect(result.data.map((row) => row.agent.id)).not.toContain(
      deletedAgent.id,
    );
  });

  describe("Pagination", () => {
    test("returns paginated results with correct metadata", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "tool-1" }),
        makeTool({ name: "tool-2" }),
        makeTool({ name: "tool-3" }),
        makeTool({ name: "tool-4" }),
        makeTool({ name: "tool-5" }),
      ]);

      // Create agent-tool relationships
      for (const tool of tools) {
        await makeAgentTool(agent.id, tool.id);
      }

      // Test first page
      const page1 = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 0 },
        filters: { excludeArchestraTools: true },
      });
      expect(page1.data).toHaveLength(2);
      expect(page1.pagination.total).toBe(5);
      expect(page1.pagination.currentPage).toBe(1);
      expect(page1.pagination.totalPages).toBe(3);
      expect(page1.pagination.hasNext).toBe(true);
      expect(page1.pagination.hasPrev).toBe(false);

      // Test second page
      const page2 = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 2 },
        filters: { excludeArchestraTools: true },
      });
      expect(page2.data).toHaveLength(2);
      expect(page2.pagination.currentPage).toBe(2);
      expect(page2.pagination.hasNext).toBe(true);
      expect(page2.pagination.hasPrev).toBe(true);

      // Test last page
      const page3 = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 4 },
        filters: { excludeArchestraTools: true },
      });
      expect(page3.data).toHaveLength(1);
      expect(page3.pagination.currentPage).toBe(3);
      expect(page3.pagination.hasNext).toBe(false);
      expect(page3.pagination.hasPrev).toBe(true);
    });

    test("respects custom page size", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "tool-1" }),
        makeTool({ name: "tool-2" }),
        makeTool({ name: "tool-3" }),
        makeTool({ name: "tool-4" }),
        makeTool({ name: "tool-5" }),
      ]);

      for (const tool of tools) {
        await makeAgentTool(agent.id, tool.id);
      }

      const result = await AgentToolModel.findAll({
        pagination: { limit: 3, offset: 0 },
        filters: { excludeArchestraTools: true },
      });
      expect(result.data).toHaveLength(3);
      expect(result.pagination.limit).toBe(3);
      expect(result.pagination.totalPages).toBe(2);
    });

    test("handles empty results", async () => {
      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
      });
      expect(result.data).toHaveLength(0);
      expect(result.pagination.total).toBe(0);
      expect(result.pagination.totalPages).toBe(0);
      expect(result.pagination.hasNext).toBe(false);
      expect(result.pagination.hasPrev).toBe(false);
    });
  });

  describe("Skip Pagination", () => {
    test("returns all results when skipPagination is true", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "tool-1" }),
        makeTool({ name: "tool-2" }),
        makeTool({ name: "tool-3" }),
        makeTool({ name: "tool-4" }),
        makeTool({ name: "tool-5" }),
      ]);

      for (const tool of tools) {
        await makeAgentTool(agent.id, tool.id);
      }

      // With skipPagination, should return all 5 tools even with limit: 2
      const result = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 0 },
        filters: { excludeArchestraTools: true },
        skipPagination: true,
      });

      expect(result.data).toHaveLength(5);
      expect(result.pagination.total).toBe(5);
      expect(result.pagination.totalPages).toBe(1);
      expect(result.pagination.hasNext).toBe(false);
      expect(result.pagination.hasPrev).toBe(false);
    });

    test("skipPagination respects filters", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });
      const tool3 = await makeTool({ name: "tool-3" });

      // Assign tools to different agents
      await makeAgentTool(agent1.id, tool1.id);
      await makeAgentTool(agent1.id, tool2.id);
      await makeAgentTool(agent2.id, tool3.id);

      // With skipPagination and agentId filter, should return only agent1's tools
      const result = await AgentToolModel.findAll({
        filters: { agentId: agent1.id, excludeArchestraTools: true },
        skipPagination: true,
      });

      expect(result.data).toHaveLength(2);
      expect(result.data.every((at) => at.agent.id === agent1.id)).toBe(true);
    });

    test("skipPagination with default pagination parameter works", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "tool-1" }),
        makeTool({ name: "tool-2" }),
        makeTool({ name: "tool-3" }),
      ]);

      for (const tool of tools) {
        await makeAgentTool(agent.id, tool.id);
      }

      // Call without explicit pagination - should still return all results
      const result = await AgentToolModel.findAll({
        filters: { excludeArchestraTools: true },
        skipPagination: true,
      });

      expect(result.data).toHaveLength(3);
      expect(result.pagination.total).toBe(3);
    });

    test("skipPagination with empty results does not cause division by zero", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent();

      // Query for a specific agent with no tools assigned, using skipPagination
      // This should not produce NaN values in pagination metadata
      const result = await AgentToolModel.findAll({
        filters: { agentId: agent.id, excludeArchestraTools: true },
        skipPagination: true,
      });

      expect(result.data).toHaveLength(0);
      expect(result.pagination.total).toBe(0);
      // These should be valid numbers, not NaN
      expect(Number.isNaN(result.pagination.totalPages)).toBe(false);
      expect(Number.isNaN(result.pagination.currentPage)).toBe(false);
      expect(result.pagination.totalPages).toBe(0);
      expect(result.pagination.currentPage).toBe(1);
      expect(result.pagination.hasNext).toBe(false);
      expect(result.pagination.hasPrev).toBe(false);
    });
  });

  describe("Sorting", () => {
    test("sorts by tool name ascending", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const toolC = await makeTool({ name: "c-tool" });
      const toolA = await makeTool({ name: "a-tool" });
      const toolB = await makeTool({ name: "b-tool" });

      await makeAgentTool(agent.id, toolC.id);
      await makeAgentTool(agent.id, toolA.id);
      await makeAgentTool(agent.id, toolB.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        sorting: { sortBy: "name", sortDirection: "asc" },
        filters: { excludeArchestraTools: true },
      });

      expect(result.data[0].tool.name).toBe("a-tool");
      expect(result.data[1].tool.name).toBe("b-tool");
      expect(result.data[2].tool.name).toBe("c-tool");
    });

    test("sorts by tool name descending", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const toolC = await makeTool({ name: "c-tool" });
      const toolA = await makeTool({ name: "a-tool" });
      const toolB = await makeTool({ name: "b-tool" });

      await makeAgentTool(agent.id, toolC.id);
      await makeAgentTool(agent.id, toolA.id);
      await makeAgentTool(agent.id, toolB.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        sorting: { sortBy: "name", sortDirection: "desc" },
        filters: { excludeArchestraTools: true },
      });

      expect(result.data[0].tool.name).toBe("c-tool");
      expect(result.data[1].tool.name).toBe("b-tool");
      expect(result.data[2].tool.name).toBe("a-tool");
    });

    test("sorts by agent name", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agentZ = await makeAgent({ name: "Z-Agent" });
      const agentA = await makeAgent({ name: "A-Agent" });
      const agentM = await makeAgent({ name: "M-Agent" });
      const tool = await makeTool();

      await makeAgentTool(agentZ.id, tool.id);
      await makeAgentTool(agentA.id, tool.id);
      await makeAgentTool(agentM.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        sorting: { sortBy: "agent", sortDirection: "asc" },
        filters: { excludeArchestraTools: true },
      });

      expect(result.data[0].agent.name).toBe("A-Agent");
      expect(result.data[1].agent.name).toBe("M-Agent");
      expect(result.data[2].agent.name).toBe("Z-Agent");
    });

    test("sorts by origin (MCP vs LLM Proxy)", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
      makeInternalMcpCatalog,
    }) => {
      const agent = await makeAgent();
      const catalog = await makeInternalMcpCatalog();

      // LLM Proxy tool (no catalogId)
      const llmProxyTool = await makeTool({ name: "llm-proxy-tool" });

      // MCP tool (with catalogId)
      const mcpTool = await makeTool({
        name: "mcp-tool",
        catalogId: catalog.id,
      });

      await makeAgentTool(agent.id, llmProxyTool.id);
      await makeAgentTool(agent.id, mcpTool.id);

      const resultAsc = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        sorting: { sortBy: "origin", sortDirection: "asc" },
      });

      // MCP tools come first (1-mcp), LLM Proxy comes last (2-llm-proxy)
      expect(resultAsc.data[0].tool.catalogId).toBe(catalog.id);
      expect(resultAsc.data[1].tool.catalogId).toBeNull();
    });

    test("sorts by createdAt by default", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });
      const tool3 = await makeTool({ name: "tool-3" });

      const agentTool1 = await makeAgentTool(agent.id, tool1.id);
      const agentTool2 = await makeAgentTool(agent.id, tool2.id);
      const agentTool3 = await makeAgentTool(agent.id, tool3.id);
      // Pin distinct timestamps: now() is fixed within a transaction.
      for (const [index, agentTool] of [
        agentTool1,
        agentTool2,
        agentTool3,
      ].entries()) {
        await db
          .update(schema.agentToolsTable)
          .set({ createdAt: new Date(Date.UTC(2024, 0, 1, 0, index)) })
          .where(eq(schema.agentToolsTable.id, agentTool.id));
      }

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        sorting: { sortBy: "createdAt", sortDirection: "desc" },
        filters: { excludeArchestraTools: true },
      });

      // Most recent first
      expect(result.data[0].id).toBe(agentTool3.id);
      expect(result.data[1].id).toBe(agentTool2.id);
      expect(result.data[2].id).toBe(agentTool1.id);
    });
  });

  describe("Filtering", () => {
    test("filters by search query (tool name)", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool1 = await makeTool({ name: "read-file-tool" });
      const tool2 = await makeTool({ name: "write-file-tool" });
      const tool3 = await makeTool({ name: "database-query" });

      await makeAgentTool(agent.id, tool1.id);
      await makeAgentTool(agent.id, tool2.id);
      await makeAgentTool(agent.id, tool3.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { search: "file", excludeArchestraTools: true },
      });

      expect(result.data).toHaveLength(2);
      expect(result.data[0].tool.name).toContain("file");
      expect(result.data[1].tool.name).toContain("file");
    });

    test("search is case-insensitive", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool = await makeTool({ name: "ReadFile" });

      await makeAgentTool(agent.id, tool.id);

      const resultLower = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { search: "readfile" },
      });

      const resultUpper = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { search: "READFILE" },
      });

      expect(resultLower.data).toHaveLength(1);
      expect(resultUpper.data).toHaveLength(1);
    });

    test("filters by agentId", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool = await makeTool();

      await makeAgentTool(agent1.id, tool.id);
      await makeAgentTool(agent2.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { agentId: agent1.id, excludeArchestraTools: true },
      });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].agent.id).toBe(agent1.id);
    });

    test("filters by origin (catalogId)", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
      makeInternalMcpCatalog,
    }) => {
      const agent = await makeAgent();
      const catalog1 = await makeInternalMcpCatalog({ name: "Catalog 1" });
      const catalog2 = await makeInternalMcpCatalog({ name: "Catalog 2" });

      const tool1 = await makeTool({ name: "tool-1", catalogId: catalog1.id });
      const tool2 = await makeTool({ name: "tool-2", catalogId: catalog2.id });
      const llmProxyTool = await makeTool({ name: "llm-tool" });

      await makeAgentTool(agent.id, tool1.id);
      await makeAgentTool(agent.id, tool2.id);
      await makeAgentTool(agent.id, llmProxyTool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { origin: catalog1.id },
      });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].tool.catalogId).toBe(catalog1.id);
    });

    test("filters by mcpServerOwnerId", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
      makeMcpServer,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const owner = await makeUser();
      const otherOwner = await makeUser();

      const ownerServer1 = await makeMcpServer({
        name: "Server 1",
        ownerId: owner.id,
      });
      const ownerServer2 = await makeMcpServer({
        name: "Server 2",
        ownerId: owner.id,
      });
      const otherOwnerServer = await makeMcpServer({
        name: "Server 3",
        ownerId: otherOwner.id,
      });

      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });
      const tool3 = await makeTool({ name: "tool-3" });
      const tool4 = await makeTool({ name: "tool-4" });

      await makeAgentTool(agent.id, tool1.id, {
        mcpServerId: ownerServer1.id,
      });
      await makeAgentTool(agent.id, tool2.id, {
        mcpServerId: ownerServer2.id,
      });
      await makeAgentTool(agent.id, tool3.id, {
        mcpServerId: otherOwnerServer.id,
      });
      await makeAgentTool(agent.id, tool4.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { mcpServerOwnerId: owner.id },
      });

      expect(result.data).toHaveLength(2);
      expect(
        result.data.some(
          (agentTool) => agentTool.mcpServerId === ownerServer1.id,
        ),
      ).toBe(true);
      expect(
        result.data.some(
          (agentTool) => agentTool.mcpServerId === ownerServer2.id,
        ),
      ).toBe(true);
      expect(
        result.data.every(
          (agentTool) =>
            agentTool.mcpServerId === ownerServer1.id ||
            agentTool.mcpServerId === ownerServer2.id,
        ),
      ).toBe(true);
    });

    test("excludeArchestraTools excludes built-in MCP tools by catalog ID", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
      seedAndAssignArchestraTools,
    }) => {
      const agent = await makeAgent();
      await seedAndAssignArchestraTools(agent.id);

      // Create regular tools
      const regularTool1 = await makeTool({ name: "exclude_test_regular_1" });
      const regularTool2 = await makeTool({ name: "exclude_test_regular_2" });

      // Create non-built-in tools that happen to use the default prefix.
      const archestraTool1 = await makeTool({
        name: "archestra__exclude_test_tool_1",
      });
      const archestraTool2 = await makeTool({
        name: "archestra__exclude_test_tool_2",
      });

      // Create tools with similar names that should NOT be excluded
      const singleUnderscoreTool = await makeTool({
        name: "archestra_single_underscore_test",
      });
      const noUnderscoreTool = await makeTool({
        name: "archestranounderscore_test",
      });

      await makeAgentTool(agent.id, regularTool1.id);
      await makeAgentTool(agent.id, regularTool2.id);
      await makeAgentTool(agent.id, archestraTool1.id);
      await makeAgentTool(agent.id, archestraTool2.id);
      await makeAgentTool(agent.id, singleUnderscoreTool.id);
      await makeAgentTool(agent.id, noUnderscoreTool.id);

      // With excludeArchestraTools: true - should exclude only built-in MCP tools.
      const resultExcluded = await AgentToolModel.findAll({
        pagination: { limit: 100, offset: 0 },
        filters: { agentId: agent.id, excludeArchestraTools: true },
      });

      const excludedToolNames = resultExcluded.data.map((at) => at.tool.name);
      expect(excludedToolNames).toContain("exclude_test_regular_1");
      expect(excludedToolNames).toContain("exclude_test_regular_2");
      expect(excludedToolNames).toContain("archestra__exclude_test_tool_1");
      expect(excludedToolNames).toContain("archestra__exclude_test_tool_2");
      expect(excludedToolNames).toContain("archestra_single_underscore_test");
      expect(excludedToolNames).toContain("archestranounderscore_test");
      expect(excludedToolNames).not.toContain("archestra__todo_write");

      // Without excludeArchestraTools - should include all tools including archestra__ ones.
      // The page must cover every seeded built-in tool: rows created in one
      // transaction share createdAt, so the default order does not put the
      // newest rows first.
      const resultIncluded = await AgentToolModel.findAll({
        pagination: { limit: 1000, offset: 0 },
        filters: { agentId: agent.id },
      });

      const includedToolNames = resultIncluded.data.map((at) => at.tool.name);
      expect(includedToolNames).toContain("archestra__exclude_test_tool_1");
      expect(includedToolNames).toContain("archestra__exclude_test_tool_2");
    });

    test("non-admin users can see org-agent tools bound to org-scoped MCP servers", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const organization = await makeOrganization({ legacyPermissions: true });
      const user = await makeUser();
      await makeMember(user.id, organization.id);

      const catalog = await makeInternalMcpCatalog({
        organizationId: organization.id,
      });
      const agent = await makeAgent({
        organizationId: organization.id,
      });
      const tool = await makeTool({
        name: "org-installed-mcp-tool",
        catalogId: catalog.id,
      });
      const mcpServer = await makeMcpServer({
        catalogId: catalog.id,
        scope: "org",
      });

      await makeAgentTool(agent.id, tool.id, {
        mcpServerId: mcpServer.id,
      });

      const result = await AgentToolModel.findAll({
        filters: {
          agentId: agent.id,
          excludeArchestraTools: true,
        },
        userId: user.id,
        organizationId: organization.id,
        isAgentAdmin: false,
        skipPagination: true,
      });

      expect(result.data.map((assignment) => assignment.tool.id)).toContain(
        tool.id,
      );
    });

    test("non-admin users can see org-agent tools bound to an org-wide install of a global registry entry", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const organization = await makeOrganization({ legacyPermissions: true });
      const installer = await makeUser();
      await makeMember(installer.id, organization.id);
      const reader = await makeUser();
      await makeMember(reader.id, organization.id);

      const globalCatalog = await makeInternalMcpCatalog({
        organizationId: null,
      });
      const agent = await makeAgent({ organizationId: organization.id });
      const tool = await makeTool({
        name: "global-catalog-org-installed-tool",
        catalogId: globalCatalog.id,
      });
      const mcpServer = await makeMcpServer({
        catalogId: globalCatalog.id,
        scope: "org",
        ownerId: installer.id,
      });
      await makeAgentTool(agent.id, tool.id, { mcpServerId: mcpServer.id });

      const result = await AgentToolModel.findAll({
        filters: { agentId: agent.id, excludeArchestraTools: true },
        userId: reader.id,
        organizationId: organization.id,
        isAgentAdmin: false,
        skipPagination: true,
      });

      expect(result.data.map((assignment) => assignment.tool.id)).toContain(
        tool.id,
      );
    });

    test("an org-wide install of a global registry entry made in another organization stays hidden", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const organization = await makeOrganization({ legacyPermissions: true });
      const otherOrganization = await makeOrganization();
      const reader = await makeUser();
      await makeMember(reader.id, organization.id);
      const outsider = await makeUser();
      await makeMember(outsider.id, otherOrganization.id);

      const globalCatalog = await makeInternalMcpCatalog({
        organizationId: null,
      });
      const agent = await makeAgent({ organizationId: organization.id });
      const tool = await makeTool({
        name: "global-catalog-foreign-install-tool",
        catalogId: globalCatalog.id,
      });
      const foreignServer = await makeMcpServer({
        catalogId: globalCatalog.id,
        scope: "org",
        ownerId: outsider.id,
      });
      await makeAgentTool(agent.id, tool.id, { mcpServerId: foreignServer.id });

      const result = await AgentToolModel.findAll({
        filters: { agentId: agent.id, excludeArchestraTools: true },
        userId: reader.id,
        organizationId: organization.id,
        isAgentAdmin: false,
        skipPagination: true,
      });

      expect(result.data.map((assignment) => assignment.tool.id)).not.toContain(
        tool.id,
      );
    });
  });

  describe("Combined Filters, Sorting, and Pagination", () => {
    test("applies multiple filters, sorting, and pagination together", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
      makeInternalMcpCatalog,
    }) => {
      const agent = await makeAgent();
      const catalog = await makeInternalMcpCatalog();

      // Create MCP tools with "read" in name
      const tool1 = await makeTool({
        name: "read-file",
        catalogId: catalog.id,
      });
      const tool2 = await makeTool({
        name: "read-database",
        catalogId: catalog.id,
      });
      const tool3 = await makeTool({
        name: "write-file",
        catalogId: catalog.id,
      });
      const tool4 = await makeTool({
        name: "read-config",
        catalogId: catalog.id,
      });

      await makeAgentTool(agent.id, tool1.id);
      await makeAgentTool(agent.id, tool2.id);
      await makeAgentTool(agent.id, tool3.id);
      await makeAgentTool(agent.id, tool4.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 0 },
        sorting: { sortBy: "name", sortDirection: "asc" },
        filters: {
          search: "read",
          agentId: agent.id,
          origin: catalog.id,
        },
      });

      expect(result.data).toHaveLength(2);
      expect(result.pagination.total).toBe(3);
      // Sorted alphabetically, so "read-config" and "read-database"
      expect(result.data[0].tool.name).toBe("read-config");
      expect(result.data[1].tool.name).toBe("read-database");
    });
  });

  describe("Access Control", () => {
    test("admin sees all agent-tools", async ({
      makeAdmin,
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const admin = await makeAdmin();
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool = await makeTool();

      await makeAgentTool(agent1.id, tool.id);
      await makeAgentTool(agent2.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { excludeArchestraTools: true },
        userId: admin.id,
        isAgentAdmin: true,
      });

      expect(result.data).toHaveLength(2);
    });

    test("member only sees agent-tools for agents in their teams", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const user = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization({ legacyPermissions: true });
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(user.id, org.id);
      const team1 = await makeTeam(org.id, admin.id, { name: "Team 1" });
      const team2 = await makeTeam(org.id, admin.id, { name: "Team 2" });

      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
        access: { teams: [team1.id] },
      });
      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Agent 2",
        access: { teams: [team2.id] },
      });

      // Add user to team1 via team membership
      await makeTeamMember(team1.id, user.id);

      const tool = await makeTool();

      await makeAgentTool(agent1.id, tool.id);
      await makeAgentTool(agent2.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        filters: { excludeArchestraTools: true },
        userId: user.id,
        isAgentAdmin: false,
      });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].agent.id).toBe(agent1.id);
    });

    test("member with no team access sees org-wide agent tools", async ({
      makeUser,
      makeMember,
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const user = await makeUser();
      const agent = await makeAgent(); // agent with no teams is org-wide
      await makeMember(user.id, agent.organizationId);
      const tool = await makeTool();

      await makeAgentTool(agent.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 0 },
        userId: user.id,
        isAgentAdmin: false,
      });

      // Teamless agents are org-wide, so their tools are visible to all members
      expect(result.data).toHaveLength(1);
      expect(result.pagination.total).toBe(1);
    });
  });

  describe("Edge Cases", () => {
    test("handles offset beyond total results", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool = await makeTool();

      await makeAgentTool(agent.id, tool.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 10, offset: 100 },
        filters: { excludeArchestraTools: true },
      });

      expect(result.data).toHaveLength(0);
      expect(result.pagination.total).toBe(1);
      expect(result.pagination.hasNext).toBe(false);
    });

    test("handles very large limit", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });

      await makeAgentTool(agent.id, tool1.id);
      await makeAgentTool(agent.id, tool2.id);

      const result = await AgentToolModel.findAll({
        pagination: { limit: 1000, offset: 0 },
        filters: { excludeArchestraTools: true },
      });

      expect(result.data).toHaveLength(2);
    });

    test("returns correct pagination metadata with filters", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "read-file" }),
        makeTool({ name: "write-file" }),
        makeTool({ name: "delete-file" }),
        makeTool({ name: "database-query" }),
      ]);

      for (const tool of tools) {
        await makeAgentTool(agent.id, tool.id);
      }

      const result = await AgentToolModel.findAll({
        pagination: { limit: 2, offset: 0 },
        filters: { search: "file", excludeArchestraTools: true },
      });

      expect(result.data).toHaveLength(2);
      expect(result.pagination.total).toBe(3); // 3 tools match "file"
      expect(result.pagination.totalPages).toBe(2);
    });
  });

  describe("createManyIfNotExists", () => {
    test("creates multiple agent-tool relationships in bulk", async ({
      makeAgent,
      makeTool,
    }) => {
      const agent = await makeAgent();
      const tools = await Promise.all([
        makeTool({ name: "tool-1" }),
        makeTool({ name: "tool-2" }),
        makeTool({ name: "tool-3" }),
      ]);

      const initialToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);

      await AgentToolModel.createManyIfNotExists(
        agent.id,
        tools.map((t) => t.id),
      );

      const finalToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
      expect(finalToolIds.length).toBe(initialToolIds.length + 3);
      expect(finalToolIds).toContain(tools[0].id);
      expect(finalToolIds).toContain(tools[1].id);
      expect(finalToolIds).toContain(tools[2].id);
    });

    test("skips existing relationships and only creates new ones", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });
      const tool3 = await makeTool({ name: "tool-3" });

      const initialToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);

      // Create one relationship manually
      await makeAgentTool(agent.id, tool1.id);

      // Try to create all three relationships in bulk
      await AgentToolModel.createManyIfNotExists(agent.id, [
        tool1.id,
        tool2.id,
        tool3.id,
      ]);

      const finalToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
      expect(finalToolIds.length).toBe(initialToolIds.length + 3);
      expect(finalToolIds).toContain(tool1.id);
      expect(finalToolIds).toContain(tool2.id);
      expect(finalToolIds).toContain(tool3.id);
    });

    test("handles empty tool IDs array", async ({ makeAgent }) => {
      const agent = await makeAgent();

      const initialToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);

      await AgentToolModel.createManyIfNotExists(agent.id, []);

      const finalToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
      expect(finalToolIds.length).toBe(initialToolIds.length);
    });
  });

  describe("bulkCreateForAgentsAndTools", () => {
    test("creates agent-tool relationships for multiple agents and tools in bulk", async ({
      makeAgent,
      makeTool,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });

      await AgentToolModel.bulkCreateForAgentsAndTools(
        [agent1.id, agent2.id],
        [tool1.id, tool2.id],
      );

      // Verify all combinations were created
      const agent1Tools = await AgentToolModel.findToolIdsByAgent(agent1.id);
      const agent2Tools = await AgentToolModel.findToolIdsByAgent(agent2.id);

      expect(agent1Tools).toContain(tool1.id);
      expect(agent1Tools).toContain(tool2.id);
      expect(agent2Tools).toContain(tool1.id);
      expect(agent2Tools).toContain(tool2.id);
    });

    test("applies options to all created relationships", async ({
      makeAgent,
      makeTool,
      makeMcpServer,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool1 = await makeTool({ name: "bulk-test-tool-1" });
      const tool2 = await makeTool({ name: "bulk-test-tool-2" });
      const mcpServer = await makeMcpServer();

      await AgentToolModel.bulkCreateForAgentsAndTools(
        [agent1.id, agent2.id],
        [tool1.id, tool2.id],
        {
          mcpServerId: mcpServer.id,
        },
      );

      // Verify options were applied by checking specific tool assignments
      const agent1Tools = await AgentToolModel.findToolIdsByAgent(agent1.id);
      const agent2Tools = await AgentToolModel.findToolIdsByAgent(agent2.id);

      expect(agent1Tools).toContain(tool1.id);
      expect(agent1Tools).toContain(tool2.id);
      expect(agent2Tools).toContain(tool1.id);
      expect(agent2Tools).toContain(tool2.id);

      // Verify options by querying the assignments directly
      const allAssignments = await AgentToolModel.findAll({
        skipPagination: true,
      });
      const relevantAssignments = allAssignments.data.filter(
        (at) =>
          [agent1.id, agent2.id].includes(at.agent.id) &&
          [tool1.id, tool2.id].includes(at.tool.id),
      );

      expect(relevantAssignments).toHaveLength(4);
      relevantAssignments.forEach((assignment) => {
        expect(assignment.mcpServerId).toBe(mcpServer.id);
      });
    });

    test("skips existing relationships and only creates new ones", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });
      const agent2 = await makeAgent({ name: "Agent 2" });
      const tool1 = await makeTool({ name: "tool-1" });
      const tool2 = await makeTool({ name: "tool-2" });
      const tool3 = await makeTool({ name: "tool-3" });

      // Create one relationship manually
      await makeAgentTool(agent1.id, tool1.id);

      // Try to create all combinations in bulk
      await AgentToolModel.bulkCreateForAgentsAndTools(
        [agent1.id, agent2.id],
        [tool1.id, tool2.id, tool3.id],
      );

      // Verify all relationships exist (including the pre-existing one)
      const agent1Tools = await AgentToolModel.findToolIdsByAgent(agent1.id);
      const agent2Tools = await AgentToolModel.findToolIdsByAgent(agent2.id);

      expect(agent1Tools).toContain(tool1.id);
      expect(agent1Tools).toContain(tool2.id);
      expect(agent1Tools).toContain(tool3.id);
      expect(agent2Tools).toContain(tool1.id);
      expect(agent2Tools).toContain(tool2.id);
      expect(agent2Tools).toContain(tool3.id);
    });

    test("handles empty agent IDs array", async ({ makeTool }) => {
      const tool1 = await makeTool({ name: "tool-1" });

      await AgentToolModel.bulkCreateForAgentsAndTools([], [tool1.id]);

      // Should not throw and should not create any relationships
      const allAssignments = await AgentToolModel.findAll({
        skipPagination: true,
      });
      const relevantAssignments = allAssignments.data.filter(
        (at) => at.tool.id === tool1.id,
      );
      expect(relevantAssignments).toHaveLength(0);
    });

    test("handles empty tool IDs array", async ({
      makeAgent,
      seedAndAssignArchestraTools,
    }) => {
      const agent1 = await makeAgent({ name: "Agent 1" });

      // Seed and assign Archestra tools first
      await seedAndAssignArchestraTools(agent1.id);

      await AgentToolModel.bulkCreateForAgentsAndTools([agent1.id], []);

      // Should not throw and should not create any relationships beyond Archestra tools
      const agent1Tools = await AgentToolModel.findToolIdsByAgent(agent1.id);
      // Only Archestra tools should be present
      expect(agent1Tools.length).toBeGreaterThan(0);
    });
  });

  describe("Knowledge sources tool filtering", () => {
    beforeEach(() => {
      archestraMcpBranding.syncFromOrganization(null);
    });

    test("findAll excludes query_knowledge_sources tool", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const agent = await makeAgent();
      const regularTool = await makeTool({ name: "regular-tool" });
      const kbTool = await makeTool({
        name: TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
      });
      await makeAgentTool(agent.id, regularTool.id);
      await makeAgentTool(agent.id, kbTool.id);

      const result = await AgentToolModel.findAll({
        filters: { agentId: agent.id, excludeArchestraTools: true },
        skipPagination: true,
      });

      const toolNames = result.data.map((at) => at.tool.name);
      expect(toolNames).toContain("regular-tool");
      expect(toolNames).not.toContain(TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME);
    });

    test("findAll excludes the white-labeled knowledge tool name as well", async ({
      makeAgent,
      makeTool,
      makeAgentTool,
    }) => {
      const brandedKbToolName = getArchestraToolFullName(
        TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
        {
          appName: "Acme Copilot",
          fullWhiteLabeling: true,
        },
      );
      // Create the agent first: AgentModel.create assigns the default
      // built-ins, which re-syncs the branding singleton from the first org
      // (unbranded here) and would wipe a manually-set branding.
      const agent = await makeAgent();
      archestraMcpBranding.syncFromOrganization({
        appName: "Acme Copilot",
        iconLogo: null,
      });
      const regularTool = await makeTool({ name: "regular-tool" });
      const kbTool = await makeTool({ name: brandedKbToolName });
      await makeAgentTool(agent.id, regularTool.id);
      await makeAgentTool(agent.id, kbTool.id);

      // Set the branding after agent creation: creating an agent re-syncs the
      // branding singleton to its (default-named) org, which would otherwise
      // clobber this branded name before findAll's archestra-tool filter reads
      // it.
      archestraMcpBranding.syncFromOrganization({
        appName: "Acme Copilot",
        iconLogo: null,
      });

      const result = await AgentToolModel.findAll({
        filters: { agentId: agent.id, excludeArchestraTools: true },
        skipPagination: true,
      });

      const toolNames = result.data.map((at) => at.tool.name);
      expect(toolNames).toContain("regular-tool");
      expect(toolNames).not.toContain(brandedKbToolName);
    });
  });
});

describe("AgentToolModel.bulkCreateOrUpdateCredentials", () => {
  test("creates multiple new assignments in a single batch", async ({
    makeAgent,
    makeTool,
  }) => {
    const agent = await makeAgent();
    const tool1 = await makeTool({ name: "tool-1" });
    const tool2 = await makeTool({ name: "tool-2" });

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent.id, toolId: tool1.id },
      { agentId: agent.id, toolId: tool2.id },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("created");
    expect(results[1].status).toBe("created");

    // Verify they exist in DB
    const tools = await AgentToolModel.findToolIdsByAgent(agent.id);
    expect(tools).toContain(tool1.id);
    expect(tools).toContain(tool2.id);
  });

  test("returns unchanged for duplicate assignments", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "tool-1" });
    await makeAgentTool(agent.id, tool.id);

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent.id, toolId: tool.id },
    ]);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("unchanged");
  });

  test("handles mix of new, existing, and updated assignments", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool1 = await makeTool({ name: "tool-existing" });
    const tool2 = await makeTool({ name: "tool-new" });
    await makeAgentTool(agent.id, tool1.id);

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent.id, toolId: tool1.id }, // already exists, unchanged
      { agentId: agent.id, toolId: tool2.id }, // new
    ]);

    expect(results).toHaveLength(2);
    const statusMap = new Map(
      results.map((r) => [`${r.agentId}:${r.toolId}`, r.status]),
    );
    expect(statusMap.get(`${agent.id}:${tool1.id}`)).toBe("unchanged");
    expect(statusMap.get(`${agent.id}:${tool2.id}`)).toBe("created");
  });

  test("returns empty array for empty input", async () => {
    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([]);
    expect(results).toEqual([]);
  });

  test("updates credentials when they differ from existing", async ({
    makeAgent,
    makeTool,
    makeMcpServer,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "tool-cred-update" });
    const server1 = await makeMcpServer();
    const server2 = await makeMcpServer();

    // Create initial assignment with server1 as credential source
    await makeAgentTool(agent.id, tool.id, {
      mcpServerId: server1.id,
    });

    // Bulk update to server2
    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      {
        agentId: agent.id,
        toolId: tool.id,
        mcpServerId: server2.id,
      },
    ]);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("updated");
  });

  test("updates credentialResolutionMode when it differs", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "tool-dynamic-cred" });
    await makeAgentTool(agent.id, tool.id);

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      {
        agentId: agent.id,
        toolId: tool.id,
        credentialResolutionMode: "dynamic",
      },
    ]);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("updated");
  });

  test("handles multiple agents with multiple tools", async ({
    makeAgent,
    makeTool,
  }) => {
    const agent1 = await makeAgent({ name: "Agent 1" });
    const agent2 = await makeAgent({ name: "Agent 2" });
    const tool1 = await makeTool({ name: "tool-multi-1" });
    const tool2 = await makeTool({ name: "tool-multi-2" });

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent1.id, toolId: tool1.id },
      { agentId: agent1.id, toolId: tool2.id },
      { agentId: agent2.id, toolId: tool1.id },
      { agentId: agent2.id, toolId: tool2.id },
    ]);

    expect(results).toHaveLength(4);
    expect(results.every((r) => r.status === "created")).toBe(true);

    const agent1Tools = await AgentToolModel.findToolIdsByAgent(agent1.id);
    const agent2Tools = await AgentToolModel.findToolIdsByAgent(agent2.id);
    expect(agent1Tools).toHaveLength(2);
    expect(agent2Tools).toHaveLength(2);
  });

  // The write is one upsert whose conflict clause copies `excluded.mcp_server_id`.
  // Omitting the column for an absent pin would make that read the row's own
  // stale value, so an unpin would silently not happen.
  test("clears a previously pinned mcpServerId when the assignment omits one", async ({
    makeAgent,
    makeTool,
    makeMcpServer,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "tool-unpin" });
    const server = await makeMcpServer();
    await makeAgentTool(agent.id, tool.id, { mcpServerId: server.id });

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      {
        agentId: agent.id,
        toolId: tool.id,
        credentialResolutionMode: "dynamic",
      },
    ]);

    expect(results[0].status).toBe("updated");
    const [row] = await db
      .select()
      .from(schema.agentToolsTable)
      .where(
        and(
          eq(schema.agentToolsTable.agentId, agent.id),
          eq(schema.agentToolsTable.toolId, tool.id),
        ),
      );
    expect(row.mcpServerId).toBeNull();
    expect(row.credentialResolutionMode).toBe("dynamic");
  });

  // `unchanged` pairs are kept out of the upsert entirely. Including them would
  // bump `updatedAt` for a write that changes nothing else about the row.
  test("leaves updatedAt untouched for an unchanged assignment", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    const agent = await makeAgent();
    const [unchangedTool, changedTool] = await Promise.all([
      makeTool({ name: "tool-untouched" }),
      makeTool({ name: "tool-touched" }),
    ]);
    await makeAgentTool(agent.id, unchangedTool.id);
    await makeAgentTool(agent.id, changedTool.id);

    const before = new Map(
      (
        await db
          .select({
            toolId: schema.agentToolsTable.toolId,
            updatedAt: schema.agentToolsTable.updatedAt,
          })
          .from(schema.agentToolsTable)
          .where(eq(schema.agentToolsTable.agentId, agent.id))
      ).map((r) => [r.toolId, r.updatedAt.getTime()]),
    );

    // Same batch as a row that DOES change, so this proves the row was excluded
    // from the statement rather than the statement never running.
    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent.id, toolId: unchangedTool.id },
      {
        agentId: agent.id,
        toolId: changedTool.id,
        credentialResolutionMode: "dynamic",
      },
    ]);
    const statusByTool = new Map(results.map((r) => [r.toolId, r.status]));
    expect(statusByTool.get(unchangedTool.id)).toBe("unchanged");
    expect(statusByTool.get(changedTool.id)).toBe("updated");

    const after = await db
      .select({
        toolId: schema.agentToolsTable.toolId,
        updatedAt: schema.agentToolsTable.updatedAt,
        credentialResolutionMode:
          schema.agentToolsTable.credentialResolutionMode,
      })
      .from(schema.agentToolsTable)
      .where(eq(schema.agentToolsTable.agentId, agent.id));
    const unchangedRow = after.find((r) => r.toolId === unchangedTool.id);
    const changedRow = after.find((r) => r.toolId === changedTool.id);

    expect(unchangedRow?.updatedAt.getTime()).toBe(
      before.get(unchangedTool.id),
    );
    // The statement really did run — asserted on the value it wrote rather than
    // on a timestamp, which two writes in the same millisecond would not
    // distinguish.
    expect(changedRow?.credentialResolutionMode).toBe("dynamic");
  });

  // One upsert cannot name the same conflict target twice, so a body that
  // repeats a pair has to be collapsed before the write rather than throwing.
  test("collapses a pair repeated within one batch instead of failing", async ({
    makeAgent,
    makeTool,
    makeAgentTool,
    makeMcpServer,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "tool-repeated" });
    const server = await makeMcpServer();
    await makeAgentTool(agent.id, tool.id);

    const results = await AgentToolModel.bulkCreateOrUpdateCredentials([
      { agentId: agent.id, toolId: tool.id, mcpServerId: server.id },
      { agentId: agent.id, toolId: tool.id, mcpServerId: server.id },
    ]);

    // Reported per input entry, written once.
    expect(results).toHaveLength(2);
    const rows = await db
      .select()
      .from(schema.agentToolsTable)
      .where(
        and(
          eq(schema.agentToolsTable.agentId, agent.id),
          eq(schema.agentToolsTable.toolId, tool.id),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0].mcpServerId).toBe(server.id);
  });
});

describe("AgentToolModel.bulkUpsert", () => {
  test("inserts multiple rows in a single operation", async ({
    makeAgent,
    makeTool,
  }) => {
    const agent = await makeAgent();
    const tool1 = await makeTool({ name: "bulk-1" });
    const tool2 = await makeTool({ name: "bulk-2" });
    const tool3 = await makeTool({ name: "bulk-3" });

    const rows = await AgentToolModel.bulkUpsert([
      { agentId: agent.id, toolId: tool1.id },
      { agentId: agent.id, toolId: tool2.id },
      { agentId: agent.id, toolId: tool3.id },
    ]);

    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.agentId === agent.id)).toBe(true);

    const toolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
    expect(toolIds).toContain(tool1.id);
    expect(toolIds).toContain(tool2.id);
    expect(toolIds).toContain(tool3.id);
  });

  test("returns empty array for empty input", async () => {
    const rows = await AgentToolModel.bulkUpsert([]);
    expect(rows).toEqual([]);
  });

  test("persists credential fields on bulk-created rows", async ({
    makeAgent,
    makeTool,
    makeMcpServer,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "bulk-cred" });
    const server = await makeMcpServer();

    const rows = await AgentToolModel.bulkUpsert([
      {
        agentId: agent.id,
        toolId: tool.id,
        mcpServerId: server.id,
        credentialResolutionMode: "dynamic",
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].mcpServerId).toBe(server.id);
    expect(rows[0].credentialResolutionMode).toBe("dynamic");
  });

  test("persists enterprise-managed mode on bulk-created rows", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const agent = await makeAgent();
    const catalog = await makeInternalMcpCatalog({ serverType: "remote" });
    const tool = await makeTool({
      name: "bulk-enterprise-managed",
      catalogId: catalog.id,
    });

    const rows = await AgentToolModel.bulkUpsert([
      {
        agentId: agent.id,
        toolId: tool.id,
        credentialResolutionMode: "enterprise_managed",
      },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].credentialResolutionMode).toBe("enterprise_managed");
  });
});

describe("AgentToolModel.create", () => {
  test("creates a basic agent-tool assignment", async ({
    makeAgent,
    makeTool,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "create-basic" });

    const agentTool = await AgentToolModel.create(agent.id, tool.id);

    expect(agentTool.agentId).toBe(agent.id);
    expect(agentTool.toolId).toBe(tool.id);
    expect(agentTool.mcpServerId).toBeNull();
    expect(agentTool.credentialResolutionMode).toBe("static");
  });

  test("creates assignment with credential options", async ({
    makeAgent,
    makeTool,
    makeMcpServer,
  }) => {
    const agent = await makeAgent();
    const tool = await makeTool({ name: "create-with-creds" });
    const server = await makeMcpServer();

    const agentTool = await AgentToolModel.create(agent.id, tool.id, {
      mcpServerId: server.id,
    });

    expect(agentTool.mcpServerId).toBe(server.id);
  });
});
