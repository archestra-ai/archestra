import {
  APP_ARCHESTRA_TOOL_SHORT_NAMES,
  ARCHESTRA_MCP_CATALOG_ID,
  DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES,
  getArchestraToolFullName,
  getArchestraToolShortName,
  getCreationDefaultArchestraToolShortNames,
  isAppRuntimeOnlyArchestraToolShortName,
  PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  TOOL_CREATE_SKILL_FULL_NAME,
  TOOL_DOWNLOAD_FILE_FULL_NAME,
  TOOL_LOAD_SKILL_FULL_NAME,
  TOOL_RUN_COMMAND_FULL_NAME,
  TOOL_UPLOAD_FILE_FULL_NAME,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { getArchestraMcpTools } from "@/archestra-mcp-server";
import config from "@/config";
import db, { schema } from "@/database";
import { beforeEach, describe, expect, test } from "@/test";
import AgentModel from "./agent";
import AgentToolModel from "./agent-tool";
import OrganizationModel from "./organization";
import ToolModel from "./tool";

describe("Archestra Tools Dynamic Assignment", () => {
  // Pin the sandbox flag that gates create-time tool assignment. Tests below
  // assert EXACT assigned-tool sets and toggle the flag themselves (with
  // try/finally); trusting the worker baseline let a rare cross-file ordering
  // surface sandbox tools in counts that expected zero.
  beforeEach(() => {
    (config.skillsSandbox as { enabled: boolean }).enabled = false;
  });

  /**
   * Names of the tools assigned to the agent, straight from the junction
   * table (no query-time filtering like the knowledge-tool visibility gate).
   */
  async function assignedToolNames(agentId: string): Promise<string[]> {
    const rows = await db
      .select({ name: schema.toolsTable.name })
      .from(schema.agentToolsTable)
      .innerJoin(
        schema.toolsTable,
        eq(schema.agentToolsTable.toolId, schema.toolsTable.id),
      )
      .where(eq(schema.agentToolsTable.agentId, agentId));
    return rows.map((row) => row.name);
  }

  test("agents get Archestra tools after explicit assignment", async ({
    makeAgent,
    makeKnowledgeBase,
    seedAndAssignArchestraTools,
  }) => {
    // Create a new agent
    const agent = await makeAgent({ name: "New Agent" });

    // Create a knowledge base and assign to agent so KG tool is visible
    const kg = await makeKnowledgeBase(agent.organizationId);
    await db
      .insert(schema.agentKnowledgeBasesTable)
      .values({ agentId: agent.id, knowledgeBaseId: kg.id });

    // Explicitly seed and assign Archestra tools
    await seedAndAssignArchestraTools(agent.id);

    // Verify agent has Archestra tools assigned
    const toolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
    const archestraToolCount = seededArchestraTools().length;
    expect(toolIds).toHaveLength(archestraToolCount);

    // Verify getMcpToolsByAgent returns Archestra tools
    const tools = await ToolModel.getMcpToolsByAgent(agent.id);
    expect(tools).toHaveLength(archestraToolCount);

    // Verify the tool names match
    const toolNames = tools.map((t) => t.name).sort();
    const expectedNames = seededArchestraTools()
      .map((t) => t.name)
      .sort();
    expect(toolNames).toEqual(expectedNames);
  });

  test("does not duplicate Archestra tools on subsequent getMcpToolsByAgent calls", async ({
    makeAgent,
    makeKnowledgeBase,
    seedAndAssignArchestraTools,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    // Create a knowledge base and assign to agent so KG tool is visible
    const kg = await makeKnowledgeBase(agent.organizationId);
    await db
      .insert(schema.agentKnowledgeBasesTable)
      .values({ agentId: agent.id, knowledgeBaseId: kg.id });

    // Seed and assign Archestra tools first
    await seedAndAssignArchestraTools(agent.id);

    // First call
    const firstCall = await ToolModel.getMcpToolsByAgent(agent.id);
    const firstCount = firstCall.length;

    // Second call - should not duplicate
    const secondCall = await ToolModel.getMcpToolsByAgent(agent.id);
    const secondCount = secondCall.length;

    expect(firstCount).toBe(secondCount);
    expect(firstCount).toBeGreaterThan(0);
  });

  test("getMcpToolsByAgent includes both Archestra and MCP server tools", async ({
    makeAgent,
    makeKnowledgeBase,
    makeTool,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const user = await makeUser();
    const agent = await makeAgent({ name: "Test Agent" });

    // Create a knowledge base and assign to agent so KG tool is visible
    const kg = await makeKnowledgeBase(agent.organizationId);
    await db
      .insert(schema.agentKnowledgeBasesTable)
      .values({ agentId: agent.id, knowledgeBaseId: kg.id });

    // Seed and assign Archestra tools first
    await seedAndAssignArchestraTools(agent.id);

    // Create an MCP server tool
    const catalogItem = await makeInternalMcpCatalog({
      name: "test-mcp-server",
      serverUrl: "https://test.com/mcp/",
    });

    await makeMcpServer({
      name: "test-server",
      catalogId: catalogItem.id,
      ownerId: user.id,
    });

    const mcpTool = await makeTool({
      name: "test_mcp_tool",
      description: "Test MCP tool",
      parameters: {},
      catalogId: catalogItem.id,
    });

    // Assign MCP tool to agent
    await AgentToolModel.create(agent.id, mcpTool.id);

    // Get all tools - should include Archestra + MCP server tool
    const tools = await ToolModel.getMcpToolsByAgent(agent.id);

    const archestraToolCount = seededArchestraTools().length;
    expect(tools).toHaveLength(archestraToolCount + 1); // Archestra tools + 1 MCP tool

    // Verify MCP tool is included
    const mcpToolFound = tools.find((t) => t.name === "test_mcp_tool");
    expect(mcpToolFound).toBeDefined();

    // Verify Archestra tools are included
    const archestraToolNames = seededArchestraTools().map((t) => t.name);
    for (const name of archestraToolNames) {
      const archestraToolFound = tools.find((t) => t.name === name);
      expect(archestraToolFound).toBeDefined();
    }
  });

  test("does not include proxy-discovered tools in getMcpToolsByAgent", async ({
    makeAgent,
    makeKnowledgeBase,
    makeTool,
    seedAndAssignArchestraTools,
  }) => {
    const agent = await makeAgent({ name: "Test Agent" });

    // Create a knowledge base and assign to agent so KG tool is visible
    const kg = await makeKnowledgeBase(agent.organizationId);
    await db
      .insert(schema.agentKnowledgeBasesTable)
      .values({ agentId: agent.id, knowledgeBaseId: kg.id });

    // Seed and assign Archestra tools first
    await seedAndAssignArchestraTools(agent.id);

    // Create a proxy-discovered tool (agentId set, catalogId null)
    await makeTool({
      agentId: agent.id,
      name: "proxy_discovered_tool",
      description: "Proxy discovered tool",
      parameters: {},
    });

    // Get MCP tools - should NOT include proxy-discovered tool
    const tools = await ToolModel.getMcpToolsByAgent(agent.id);

    const proxyTool = tools.find((t) => t.name === "proxy_discovered_tool");
    expect(proxyTool).toBeUndefined();

    // Should only have Archestra tools (proxy-discovered tools are excluded)
    const archestraToolCount = seededArchestraTools().length;
    expect(tools).toHaveLength(archestraToolCount);
  });

  test("backfillSkillToolsToOrgAgents assigns the skill tools to every agent in the org", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agentA = await makeAgent({
      organizationId: org.id,
      name: "Agent A",
    });
    const agentB = await makeAgent({
      organizationId: org.id,
      name: "Agent B",
    });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    const count = await ToolModel.backfillSkillToolsToOrgAgents(org.id);
    expect(count).toBe(2);

    const skillToolNames = [
      TOOL_LOAD_SKILL_FULL_NAME,
      TOOL_CREATE_SKILL_FULL_NAME,
    ];
    for (const agentId of [agentA.id, agentB.id]) {
      const tools = await ToolModel.getMcpToolsByAgent(agentId);
      const names = tools.map((t) => t.name);
      for (const skillTool of skillToolNames) {
        expect(names).toContain(skillTool);
      }
    }
  });

  test("backfillSkillToolsToOrgAgents covers mcp_gateway agents too", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const gateway = await makeAgent({
      organizationId: org.id,
      name: "My Gateway",
      agentType: "mcp_gateway",
      access: "personal",
    });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await ToolModel.backfillSkillToolsToOrgAgents(org.id);

    const names = (await ToolModel.getMcpToolsByAgent(gateway.id)).map(
      (t) => t.name,
    );
    expect(names).toContain(TOOL_LOAD_SKILL_FULL_NAME);
  });

  test("backfillSkillToolsToOrgAgents is idempotent", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await ToolModel.backfillSkillToolsToOrgAgents(org.id);
    await ToolModel.backfillSkillToolsToOrgAgents(org.id);

    const toolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
    expect(new Set(toolIds).size).toBe(toolIds.length);
  });

  test("backfillSkillToolsToOrgAgents does not touch agents in other orgs", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const orgA = await makeOrganization();
    const orgB = await makeOrganization();
    await makeAgent({ organizationId: orgA.id, name: "In A" });
    const agentB = await makeAgent({ organizationId: orgB.id, name: "In B" });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await ToolModel.backfillSkillToolsToOrgAgents(orgA.id);

    const toolsB = await ToolModel.getMcpToolsByAgent(agentB.id);
    expect(toolsB.map((t) => t.name)).not.toContain(TOOL_LOAD_SKILL_FULL_NAME);
  });

  test("backfillSkillToolsToOrgAgents skips soft-deleted agents", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const activeAgent = await makeAgent({
      organizationId: org.id,
      name: "Active Agent",
    });
    const deletedAgent = await makeAgent({
      organizationId: org.id,
      name: "Deleted Agent",
    });

    await AgentModel.delete(deletedAgent.id);
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

    const count = await ToolModel.backfillSkillToolsToOrgAgents(org.id);

    expect(count).toBe(1);
    const activeTools = await ToolModel.getMcpToolsByAgent(activeAgent.id);
    expect(activeTools.map((tool) => tool.name)).toContain(
      TOOL_LOAD_SKILL_FULL_NAME,
    );

    const deletedToolIds = await AgentToolModel.findToolIdsByAgent(
      deletedAgent.id,
    );
    expect(deletedToolIds).toHaveLength(0);
  });

  test("assignSkillToolsToAgent no-ops when org flag is off", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await ToolModel.assignSkillToolsToAgent(agent.id, org.id);

    const tools = await ToolModel.getMcpToolsByAgent(agent.id);
    expect(tools.map((t) => t.name)).not.toContain(TOOL_LOAD_SKILL_FULL_NAME);
  });

  test("assignSkillToolsToAgent assigns when org flag is on", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });
    await OrganizationModel.patch(org.id, { skillToolsEnabled: true });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await ToolModel.assignSkillToolsToAgent(agent.id, org.id);

    const names = (await ToolModel.getMcpToolsByAgent(agent.id)).map(
      (t) => t.name,
    );
    expect(names).toContain(TOOL_LOAD_SKILL_FULL_NAME);
  });

  test("backfillNewSkillToolsToEnabledOrgs backfills agents of opted-in orgs when a skill tool first appears", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const enabledOrg = await makeOrganization();
    const disabledOrg = await makeOrganization();
    await OrganizationModel.patch(enabledOrg.id, { skillToolsEnabled: true });
    const enabledAgent = await makeAgent({
      organizationId: enabledOrg.id,
      name: "Enabled Agent",
    });
    const disabledAgent = await makeAgent({
      organizationId: disabledOrg.id,
      name: "Disabled Agent",
    });

    // first seed reports every built-in tool as newly created, including the skill tools
    const newToolNames = await ToolModel.seedArchestraTools(
      ARCHESTRA_MCP_CATALOG_ID,
    );
    await ToolModel.backfillNewSkillToolsToEnabledOrgs(newToolNames);

    const enabledNames = (
      await ToolModel.getMcpToolsByAgent(enabledAgent.id)
    ).map((t) => t.name);
    expect(enabledNames).toContain(TOOL_CREATE_SKILL_FULL_NAME);

    // org that never opted in is left untouched
    const disabledNames = (
      await ToolModel.getMcpToolsByAgent(disabledAgent.id)
    ).map((t) => t.name);
    expect(disabledNames).not.toContain(TOOL_CREATE_SKILL_FULL_NAME);
  });

  test("backfillNewSkillToolsToEnabledOrgs is a no-op when no skill tools were created", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    await OrganizationModel.patch(org.id, { skillToolsEnabled: true });
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });

    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    // a re-seed creates nothing new; passing a non-skill tool name must not backfill
    await ToolModel.backfillNewSkillToolsToEnabledOrgs([]);

    const names = (await ToolModel.getMcpToolsByAgent(agent.id)).map(
      (t) => t.name,
    );
    expect(names).not.toContain(TOOL_CREATE_SKILL_FULL_NAME);
  });

  test("AgentModel.create assigns app tools", async ({ makeAgent }) => {
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    const agent = await makeAgent({ name: "Apps Agent" });

    const names = (await ToolModel.getMcpToolsByAgent(agent.id)).map(
      (t) => t.name,
    );
    for (const shortName of APP_ARCHESTRA_TOOL_SHORT_NAMES) {
      expect(names).toContain(getArchestraToolFullName(shortName));
    }
  });

  test("AgentModel.create assigns sandbox runtime and file tools when the runtime is enabled", async ({
    makeAgent,
  }) => {
    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    sandboxConfig.enabled = true;
    try {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await makeAgent({ name: "Sandbox Agent" });

      const names = (await ToolModel.getMcpToolsByAgent(agent.id)).map(
        (t) => t.name,
      );
      for (const fullName of [
        TOOL_RUN_COMMAND_FULL_NAME,
        TOOL_UPLOAD_FILE_FULL_NAME,
        TOOL_DOWNLOAD_FILE_FULL_NAME,
      ]) {
        expect(names).toContain(fullName);
      }
      for (const shortName of PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES) {
        expect(names).toContain(getArchestraToolFullName(shortName));
      }
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }
  });

  test("AgentModel.create assigns the always-on default tools in the general create path", async ({
    makeAgent,
  }) => {
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    const agent = await makeAgent({ name: "Defaults Agent" });

    const names = await assignedToolNames(agent.id);
    for (const shortName of DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES) {
      expect(names).toContain(getArchestraToolFullName(shortName));
    }
  });

  test("AgentModel.create assigns exactly the shared creation-default composer set with every flag on", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    const openappaConfig = config.openappa as {
      enabled: boolean;
      yellEnabled: boolean;
    };
    const originalOpenappa = openappaConfig.enabled;
    const originalYell = openappaConfig.yellEnabled;
    sandboxConfig.enabled = true;
    openappaConfig.enabled = true;
    openappaConfig.yellEnabled = true;
    try {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const org = await makeOrganization();
      await OrganizationModel.patch(org.id, { skillToolsEnabled: true });

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Composer Agent",
      });

      const expected = getCreationDefaultArchestraToolShortNames({
        skillsEnabled: true,
        sandboxEnabled: true,
        openappaEnabled: true,
      })
        .map((shortName) => getArchestraToolFullName(shortName))
        .sort();
      expect((await assignedToolNames(agent.id)).sort()).toEqual(expected);
    } finally {
      sandboxConfig.enabled = originalSandbox;
      openappaConfig.enabled = originalOpenappa;
      openappaConfig.yellEnabled = originalYell;
    }
  });

  test("backfills required OpenAPPA tools to every agent across pages", async ({
    makeAgent,
  }) => {
    const openappaConfig = config.openappa as {
      enabled: boolean;
      yellEnabled: boolean;
    };
    const originalEnabled = openappaConfig.enabled;
    const originalYell = openappaConfig.yellEnabled;
    try {
      openappaConfig.enabled = false;
      const first = await makeAgent({ name: "First Existing Agent" });
      const second = await makeAgent({
        name: "Second Existing Agent",
        organizationId: first.organizationId,
      });
      openappaConfig.enabled = true;
      openappaConfig.yellEnabled = true;
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

      await ToolModel.backfillOpenAppaToolsToAllAgents({ pageSize: 1 });

      for (const agent of [first, second]) {
        expect(await assignedToolNames(agent.id)).toEqual(
          expect.arrayContaining(
            REQUIRED_OPENAPPA_TOOL_SHORT_NAMES.map(getArchestraToolFullName),
          ),
        );
      }
    } finally {
      openappaConfig.enabled = originalEnabled;
      openappaConfig.yellEnabled = originalYell;
    }
  });

  test("backfills required OpenAPPA tools once after the feature is enabled", async ({
    makeAgent,
  }) => {
    const openappaConfig = config.openappa as {
      enabled: boolean;
      yellEnabled: boolean;
    };
    const originalEnabled = openappaConfig.enabled;
    const originalYell = openappaConfig.yellEnabled;
    try {
      openappaConfig.enabled = false;
      const agent = await makeAgent({ name: "Existing Agent" });
      const before = await assignedToolNames(agent.id);
      openappaConfig.enabled = true;
      openappaConfig.yellEnabled = true;
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

      openappaConfig.enabled = false;
      await ToolModel.backfillOpenAppaToolsToAllAgents();
      expect(await assignedToolNames(agent.id)).toEqual(before);

      const firstRequiredTool = await ToolModel.findByName(
        getArchestraToolFullName(REQUIRED_OPENAPPA_TOOL_SHORT_NAMES[0]),
      );
      expect(firstRequiredTool).not.toBeNull();
      if (!firstRequiredTool) throw new Error("Required tool was not seeded");
      await AgentToolModel.createManyIfNotExists(agent.id, [
        firstRequiredTool.id,
      ]);

      openappaConfig.enabled = true;
      await ToolModel.backfillOpenAppaToolsToAllAgents();
      const requiredTools = await Promise.all(
        REQUIRED_OPENAPPA_TOOL_SHORT_NAMES.map((name) =>
          ToolModel.findByName(getArchestraToolFullName(name)),
        ),
      );
      expect(
        await AgentModel.findNonBuiltInIdsMissingToolAssignments({
          organizationId: agent.organizationId,
          toolIds: requiredTools.map((tool) => {
            if (!tool) throw new Error("Required tool was not seeded");
            return tool.id;
          }),
        }),
      ).toEqual([]);
      await ToolModel.backfillOpenAppaToolsToAllAgents();
      expect((await assignedToolNames(agent.id)).sort()).toEqual(
        [
          ...new Set([
            ...before,
            ...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES.map(getArchestraToolFullName),
          ]),
        ].sort(),
      );
    } finally {
      openappaConfig.enabled = originalEnabled;
      openappaConfig.yellEnabled = originalYell;
    }
  });

  test("backfillNewSandboxToolsToAgents assigns the new sandbox tools to every agent kind, skipping built-in system agents", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    // Agents created while the runtime is off (the beforeEach pins the flag
    // false): the create-time sandbox assignment no-ops for all of them.
    const chatAgent = await makeAgent({
      organizationId: org.id,
      name: "Chat Agent",
    });
    const allToolsAgent = await makeAgent({
      organizationId: org.id,
      name: "All-tools Agent",
      accessAllTools: true,
    });
    const gateway = await makeAgent({
      organizationId: org.id,
      name: "Gateway",
      agentType: "mcp_gateway",
      access: "personal",
    });
    const [builtInAgent] = await db
      .insert(schema.agentsTable)
      .values({
        organizationId: org.id,
        name: "System Agent",
        agentType: "agent",
        scope: "org",
        builtInAgentConfig: { name: "app-runtime-llm-agent" },
      })
      .returning();

    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    sandboxConfig.enabled = true;
    try {
      // First seed with the runtime on: the sandbox tools are newly created.
      const newToolNames = await ToolModel.seedArchestraTools(
        ARCHESTRA_MCP_CATALOG_ID,
      );
      await ToolModel.backfillNewSandboxToolsToAgents(newToolNames);
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }

    for (const agent of [chatAgent, allToolsAgent, gateway]) {
      const names = await assignedToolNames(agent.id);
      expect(names).toContain(TOOL_RUN_COMMAND_FULL_NAME);
      for (const shortName of PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES) {
        expect(names).toContain(getArchestraToolFullName(shortName));
      }
    }
    expect(await assignedToolNames(builtInAgent.id)).not.toContain(
      TOOL_RUN_COMMAND_FULL_NAME,
    );
  });

  test("backfillNewSandboxToolsToAgents is idempotent and only assigns the newly created short names", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });

    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    sandboxConfig.enabled = true;
    try {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      // Simulate a later boot where only run_command is newly created.
      await ToolModel.backfillNewSandboxToolsToAgents([
        TOOL_RUN_COMMAND_FULL_NAME,
      ]);
      await ToolModel.backfillNewSandboxToolsToAgents([
        TOOL_RUN_COMMAND_FULL_NAME,
      ]);
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }

    const names = await assignedToolNames(agent.id);
    expect(
      names.filter((name) => name === TOOL_RUN_COMMAND_FULL_NAME),
    ).toHaveLength(1);
    expect(names).not.toContain(TOOL_UPLOAD_FILE_FULL_NAME);
  });

  test("backfillNewSandboxToolsToAgents is a no-op when no sandbox tools were created", async ({
    makeOrganization,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const agent = await makeAgent({ organizationId: org.id, name: "Agent" });

    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    sandboxConfig.enabled = true;
    try {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      // A re-seed creates nothing new; a non-sandbox name must not backfill.
      await ToolModel.backfillNewSandboxToolsToAgents([
        TOOL_LOAD_SKILL_FULL_NAME,
      ]);
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }

    expect(await assignedToolNames(agent.id)).not.toContain(
      TOOL_RUN_COMMAND_FULL_NAME,
    );
  });

  test("AgentModel.create assigns the file tools but not the runtime tools when the runtime is disabled", async ({
    makeAgent,
  }) => {
    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    // Seed with the runtime on so the runtime tools exist too; turning it off
    // must keep them off the new agent while the file tools still land.
    sandboxConfig.enabled = true;
    try {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      sandboxConfig.enabled = false;
      const agent = await makeAgent({ name: "No Runtime Agent" });

      const names = (await ToolModel.getMcpToolsByAgent(agent.id)).map(
        (t) => t.name,
      );
      for (const fullName of [
        TOOL_RUN_COMMAND_FULL_NAME,
        TOOL_UPLOAD_FILE_FULL_NAME,
        TOOL_DOWNLOAD_FILE_FULL_NAME,
      ]) {
        expect(names).not.toContain(fullName);
      }
      expect(names).toEqual(
        expect.arrayContaining(
          PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES.map(
            getArchestraToolFullName,
          ),
        ),
      );
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }
  });

  test("with the runtime off, the file tools are seeded and backfilled to existing agents", async ({
    makeAgent,
  }) => {
    const sandboxConfig = config.skillsSandbox as { enabled: boolean };
    const originalSandbox = sandboxConfig.enabled;
    sandboxConfig.enabled = false;
    try {
      // An agent that predates the file tools' rows (the upgrade case).
      const agent = await makeAgent({ name: "Existing Agent" });
      const created = await ToolModel.seedArchestraTools(
        ARCHESTRA_MCP_CATALOG_ID,
      );
      const fileToolNames = PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES.map(
        getArchestraToolFullName,
      );
      expect(created).toEqual(expect.arrayContaining(fileToolNames));
      expect(created).not.toContain(TOOL_RUN_COMMAND_FULL_NAME);

      await ToolModel.backfillNewSandboxToolsToAgents(created);

      const names = await assignedToolNames(agent.id);
      expect(names).toEqual(expect.arrayContaining(fileToolNames));
      expect(names).not.toContain(TOOL_RUN_COMMAND_FULL_NAME);
    } finally {
      sandboxConfig.enabled = originalSandbox;
    }
  });
});

// The built-ins that become tool rows: app-runtime-only ones never do (see
// `ToolModel.seedArchestraTools`).
function seededArchestraTools() {
  return getArchestraMcpTools().filter((tool) => {
    const shortName = getArchestraToolShortName(tool.name);
    return !(shortName && isAppRuntimeOnlyArchestraToolShortName(shortName));
  });
}
