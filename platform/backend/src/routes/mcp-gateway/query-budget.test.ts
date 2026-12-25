import {
  AGENT_TOOL_PREFIX,
  SKILL_TOOL_PREFIX,
  slugify,
  TOOL_GET_SCHEDULE_TRIGGER_RUN_TRANSCRIPT_SHORT_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_SEARCH_TOOLS_FULL_NAME,
} from "@archestra/shared";
import type { ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import {
  archestraMcpBranding,
  getArchestraMcpTools,
} from "@/archestra-mcp-server";
import {
  AgentConnectorAssignmentModel,
  AgentKnowledgeBaseModel,
  AgentModel,
  AgentToolModel,
  TeamModel,
  ToolModel,
  UserTokenModel,
} from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { recordQueries } from "@/test/query-counter";
import mcpGatewayRoutes from "./index";

setupTestCacheManager();

describe("MCP gateway tools/list query budget", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(mcpGatewayRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("a gateway lists Manual subagents, and keeps All agents and progressively loaded ones behind search without reading them", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeSkill,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const gateway = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
      toolExposureMode: "search_and_run_only",
    });
    await AgentModel.update(gateway.id, { accessAllSubagents: true });
    const target = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      name: "Discoverable worker",
    });
    const name = `${AGENT_TOOL_PREFIX}${slugify(target.name)}`;
    const skill = await makeSkill(org.id, {
      name: "discoverable-delegated-skill",
      agentName: target.name,
      access: "org",
    });
    const skillName = `${SKILL_TOOL_PREFIX}${slugify(skill.name)}`;
    const token = await UserTokenModel.create(user.id, org.id);
    const request = (method: string, params: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: `/v1/mcp/${gateway.id}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token.value}`,
        },
        payload: { jsonrpc: "2.0", id: 1, method, params },
      });
    const list = () => request("tools/list", {});
    const expanded = (statements: string[]) =>
      statements.filter(
        (query) =>
          query.includes('from "agents"') &&
          query.includes('"runtime" IS NOT NULL'),
      );
    const compact = await recordQueries(list);
    expect(compact.result.statusCode).toBe(200);
    expect(
      compact.result
        .json()
        .result.tools.map((tool: { name: string }) => tool.name),
    ).toEqual(
      expect.arrayContaining([
        TOOL_SEARCH_TOOLS_FULL_NAME,
        TOOL_RUN_TOOL_FULL_NAME,
      ]),
    );
    expect(JSON.stringify(compact.result.json().result.tools)).not.toContain(
      name,
    );
    expect(JSON.stringify(compact.result.json().result.tools)).not.toContain(
      skillName,
    );
    expect(expanded(compact.statements)).toHaveLength(0);
    const search = await request("tools/call", {
      name: TOOL_SEARCH_TOOLS_FULL_NAME,
      arguments: { query: target.name },
    });
    expect(search.statusCode).toBe(200);
    expect(JSON.stringify(search.json().result)).toContain(name);
    const skillSearch = await request("tools/call", {
      name: TOOL_SEARCH_TOOLS_FULL_NAME,
      arguments: { query: skill.name },
    });
    expect(skillSearch.statusCode).toBe(200);
    expect(JSON.stringify(skillSearch.json().result)).toContain(skillName);
    const toolNames = (response: Awaited<ReturnType<typeof list>>) =>
      response.json().result.tools.map((tool: { name: string }) => tool.name);
    const searchToolsDescription = (
      response: Awaited<ReturnType<typeof list>>,
    ) =>
      response
        .json()
        .result.tools.find(
          (tool: { name: string }) => tool.name === TOOL_SEARCH_TOOLS_FULL_NAME,
        ).description;

    // "All agents" stays behind search_tools/run_tool whatever the tools do,
    // so a gateway that lists every tool still lists that pair to reach them.
    await AgentModel.update(gateway.id, { toolExposureMode: "full" });
    const full = await recordQueries(list);
    expect(full.result.statusCode).toBe(200);
    expect(toolNames(full.result)).not.toContain(name);
    expect(toolNames(full.result)).toEqual(
      expect.arrayContaining([
        TOOL_SEARCH_TOOLS_FULL_NAME,
        TOOL_RUN_TOOL_FULL_NAME,
      ]),
    );
    expect(searchToolsDescription(full.result)).toContain(
      `tools named ${AGENT_TOOL_PREFIX}<name>`,
    );
    expect(toolNames(full.result)).toContain(skillName);
    // This guard proves the SQL matcher still recognizes the scans (here the
    // listed skill resolving its agent); the compact zero-query assertion
    // must never pass due to matcher drift.
    expect(expanded(full.statements).length).toBeGreaterThan(0);

    // Manual subagents are listed as tools of their own, also while the
    // gateway's tools are loaded progressively.
    await AgentModel.update(gateway.id, {
      accessAllSubagents: false,
      toolExposureMode: "search_and_run_only",
    });
    const delegationTool = await ToolModel.findOrCreateDelegationTool(
      target.id,
    );
    await AgentToolModel.create(gateway.id, delegationTool.id);
    const manual = await list();
    expect(toolNames(manual)).toEqual(
      expect.arrayContaining([name, TOOL_SEARCH_TOOLS_FULL_NAME]),
    );

    // Progressive subagent loading takes them out of the list; search_tools
    // names them instead.
    await AgentModel.update(gateway.id, { progressiveSubagentLoading: true });
    const progressive = await list();
    expect(toolNames(progressive)).not.toContain(name);
    expect(searchToolsDescription(progressive)).toContain(
      `Agents to delegate work to are found here too: ${name}.`,
    );

    // With no subagent assigned there is nothing to name, and nothing is read
    // to find that out.
    await AgentToolModel.removeDelegation(gateway.id, target.id);
    const unassigned = await recordQueries(list);
    expect(searchToolsDescription(unassigned.result)).not.toContain(
      "Agents to delegate work to",
    );
    expect(expanded(unassigned.statements)).toHaveLength(0);
  });

  test("search shares authorization reads within a request and observes revoked team access on the next request", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTool,
    makeAgentTool,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
      access: "org",
    });
    await seedAndAssignArchestraTools(agent.id);
    for (let index = 0; index < 3; index++) {
      const catalog = await makeInternalMcpCatalog({
        name: `search-budget-${index}`,
        organizationId: org.id,
        serverType: "remote",
        serverUrl: `https://budget.example/search-${index}`,
        access: { teams: [team.id], level: "use" },
      });
      const server = await makeMcpServer({
        catalogId: catalog.id,
        serverType: "remote",
        scope: "personal",
        ownerId: user.id,
      });
      const tool = await makeTool({
        name: `search-budget-${index}__lookup`,
        catalogId: catalog.id,
      });
      await makeAgentTool(agent.id, tool.id, { mcpServerId: server.id });
    }
    const token = await UserTokenModel.create(user.id, org.id);
    const search = () =>
      app.inject({
        method: "POST",
        url: `/v1/mcp/${agent.id}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token.value}`,
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: TOOL_SEARCH_TOOLS_FULL_NAME,
            arguments: { query: "search-budget", limit: 20 },
          },
        },
      });
    const { result: response, statements } = await recordQueries(search);
    expect(response.statusCode).toBe(200);
    expect(response.json().result.isError).not.toBe(true);
    expect(
      response
        .json()
        .result.structuredContent.tools.map(
          (tool: { toolName: string }) => tool.toolName,
        ),
    ).toEqual(
      expect.arrayContaining([
        "search-budget-0__lookup",
        "search-budget-2__lookup",
      ]),
    );
    expect(
      statements.filter(
        (query) =>
          query.includes('from "team_member"') ||
          query.includes("subject_teams"),
      ),
    ).toHaveLength(1);

    await TeamModel.removeMember(team.id, user.id);
    const revoked = await search();
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().result.isError).not.toBe(true);
    const revokedNames = revoked
      .json()
      .result.structuredContent.tools.map(
        (tool: { toolName: string }) => tool.toolName,
      );
    for (let index = 0; index < 3; index++) {
      expect(revokedNames).not.toContain(`search-budget-${index}__lookup`);
    }
  });

  test("member tools/list", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTool,
    makeAgentTool,
    makeSkill,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const team = await makeTeam(org.id, user.id);
    await makeTeamMember(team.id, user.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
      toolExposureMode: "full",
      access: { teams: [team.id], level: "use" },
    });
    await seedAndAssignArchestraTools(agent.id);
    for (let index = 0; index < 3; index++) {
      const catalog = await makeInternalMcpCatalog({
        name: `budget-${index}`,
        organizationId: org.id,
        serverType: "remote",
        serverUrl: `https://budget.example/catalog-${index}`,
      });
      const server = await makeMcpServer({
        catalogId: catalog.id,
        serverType: "remote",
        scope: "personal",
        ownerId: user.id,
      });
      for (let toolIndex = 0; toolIndex < 2; toolIndex++) {
        const tool = await makeTool({
          name: `budget-${index}__tool-${toolIndex}`,
          catalogId: catalog.id,
        });
        await makeAgentTool(agent.id, tool.id, { mcpServerId: server.id });
      }
    }
    for (let index = 0; index < 2; index++) {
      await makeSkill(org.id, { name: `budget-skill-${index}`, access: "org" });
    }
    const kb = await makeKnowledgeBase(org.id, { access: "org" });
    const connector = await makeKnowledgeBaseConnector(kb.id, org.id);
    await AgentKnowledgeBaseModel.assign(agent.id, kb.id);
    await AgentConnectorAssignmentModel.assign(agent.id, connector.id);
    const token = await UserTokenModel.create(user.id, org.id);

    const list = () =>
      app.inject({
        method: "POST",
        url: `/v1/mcp/${agent.id}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token.value}`,
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      });
    expect((await list()).statusCode).toBe(200);
    const { result: response, statements } = await recordQueries(list);
    expect(response.statusCode).toBe(200);
    const names = (response.json().result.tools as Array<{ name: string }>).map(
      (tool) => tool.name,
    );
    expect(names).toEqual(
      expect.arrayContaining([
        "archestra__query_knowledge_sources",
        "archestra__list_skills",
        "budget-0__tool-0",
        "budget-2__tool-1",
      ]),
    );
    // Was 157 before the caller and agent were resolved once per request.
    // One more: the constant check for tools whose installations describe
    // them differently (per-installation descriptions). Seven fewer since a
    // listing shares caller lookups between authentication and the listing.
    // Live credential validation adds one token lookup and one conditional
    // last-used update. Six more for the gateway's skills, now always listed.
    const credentialQueries = statements.filter(
      (query) =>
        query.includes('from "user_token"') ||
        query.startsWith('update "user_token"'),
    );
    expect(credentialQueries).toHaveLength(2);
    expect(statements.length - credentialQueries.length).toBeLessThanOrEqual(
      60,
    );
    // Listing several installations must batch catalog metadata and labels,
    // reuse caller teams, and avoid enriching each server with its users.
    expect(
      statements.filter((query) => query.includes('from "mcp_catalog_labels"')),
    ).toHaveLength(1);
    expect(
      statements.filter(
        (query) =>
          query.includes('from "internal_mcp_catalog"') &&
          query.includes('"installation_command"'),
      ),
    ).toHaveLength(1);
    // The caller's team memberships, read once by the combined lookup.
    expect(
      statements.filter(
        (query) =>
          query.includes('from "team_member"') ||
          query.includes("subject_teams"),
      ),
    ).toHaveLength(1);
    // Servers are not enriched with their users; the two lookups are the
    // caller's personal servers, read for the gateway's skills.
    expect(
      statements.filter((query) => query.includes('from "mcp_server_user"')),
    ).toHaveLength(2);
    expect(
      statements.filter(
        (query) =>
          query.startsWith("select distinct") &&
          query.includes('from "agent_tools"'),
      ),
    ).toHaveLength(0);

    // A tool call reads its catalog item once, without the labels, teams and
    // authors only catalog pages show. The upstream server is unreachable;
    // everything before the upstream call still runs.
    const call = () =>
      app.inject({
        method: "POST",
        url: `/v1/mcp/${agent.id}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token.value}`,
        },
        payload: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "budget-0__tool-0", arguments: {} },
        },
      });
    const { statements: callStatements } = await recordQueries(call);
    expect(
      callStatements.filter(
        (query) =>
          query.includes('from "internal_mcp_catalog"') &&
          query.includes('"installation_command"'),
      ),
    ).toHaveLength(1);
    expect(
      callStatements.filter(
        (query) =>
          query.includes('from "mcp_catalog_labels"') ||
          query.includes('from "user" where "user"."id" = ANY'),
      ),
    ).toHaveLength(0);
  });

  test("tools/list takes built-in titles and annotations from the registry and keeps upstream annotations", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTool,
    makeAgentTool,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
      toolExposureMode: "full",
    });
    await seedAndAssignArchestraTools(agent.id);
    const catalog = await makeInternalMcpCatalog({
      name: "annotated",
      organizationId: org.id,
      serverType: "remote",
      serverUrl: "https://annotated.example/mcp",
    });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "personal",
      ownerId: user.id,
    });
    const upstreamAnnotations = { readOnlyHint: false, destructiveHint: true };
    const upstream = await makeTool({
      name: "annotated__delete",
      catalogId: catalog.id,
      meta: { annotations: upstreamAnnotations },
    });
    await makeAgentTool(agent.id, upstream.id, { mcpServerId: server.id });
    const token = await UserTokenModel.create(user.id, org.id);

    const response = await app.inject({
      method: "POST",
      url: `/v1/mcp/${agent.id}`,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token.value}`,
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(response.statusCode).toBe(200);
    const listed = response.json().result.tools as ListToolsResult["tools"];
    const registry = new Map(
      getArchestraMcpTools().map((tool) => [tool.name, tool]),
    );
    const builtIns = listed.filter((tool) => registry.has(tool.name));
    expect(builtIns.length).toBeGreaterThan(0);
    expect(
      builtIns.map(({ name, title, annotations }) => ({
        name,
        title,
        annotations,
      })),
    ).toEqual(
      builtIns.map(({ name }) => ({
        name,
        title: registry.get(name)?.title || name,
        annotations: registry.get(name)?.annotations ?? {},
      })),
    );
    // A registry default that is not empty, so the comparison above is not
    // satisfied by every entry falling back to `{}`.
    expect(
      listed.find(
        (tool) =>
          tool.name ===
          archestraMcpBranding.getToolName(
            TOOL_GET_SCHEDULE_TRIGGER_RUN_TRANSCRIPT_SHORT_NAME,
          ),
      )?.annotations,
    ).toEqual({ readOnlyHint: true });
    expect(
      listed.find((tool) => tool.name === "annotated__delete")?.annotations,
    ).toEqual(upstreamAnnotations);
  });
});
