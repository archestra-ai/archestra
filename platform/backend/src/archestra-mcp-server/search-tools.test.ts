// oxlint-disable typescript/no-explicit-any -- test assertions inspect tool payloads dynamically
import {
  AGENT_TOOL_PREFIX,
  ARCHESTRA_MCP_CATALOG_ID,
  PLAYWRIGHT_MCP_CATALOG_ID,
  slugify,
  TOOL_CREATE_SKILL_FULL_NAME,
  TOOL_DOWNLOAD_FILE_FULL_NAME,
  TOOL_LIST_SKILLS_FULL_NAME,
  TOOL_LOAD_SKILL_FULL_NAME,
  TOOL_READ_FILE_FULL_NAME,
  TOOL_RUN_COMMAND_FULL_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_SEARCH_TOOLS_FULL_NAME,
  TOOL_UPDATE_SKILL_FULL_NAME,
  TOOL_UPLOAD_FILE_FULL_NAME,
} from "@archestra/shared";
import { vi } from "vitest";
import config from "@/config";
import {
  ConversationEnabledToolModel,
  ToolModel,
  ToolSearchTextModel,
} from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import { agentToolExclusionsService } from "@/services/agent-tool-exclusions";
import { beforeEach, describe, expect, test } from "@/test";
import type { ArchestraContext } from ".";
import { executeArchestraTool } from ".";
import { hashToolDefinition } from "./search-text";
import { __test } from "./search-tools";

const {
  makeRankingCandidate,
  prepareSearchQuery,
  rankCandidatesByKeyword,
  findUnmatchedQueryTerms,
} = __test;

function callerContext(
  {
    id,
    name,
    organizationId,
  }: ArchestraContext["agent"] & { organizationId: string },
  userId?: string,
): ArchestraContext {
  return {
    agent: { id, name },
    agentId: id,
    organizationId,
    userId,
    tokenAuth: {
      tokenId: "test-token",
      teamId: null,
      organizationId,
      userId,
      isUserToken: !!userId,
      isOrganizationToken: !userId,
    },
  };
}

async function searchTools(
  context: ArchestraContext,
  query: string,
  limit = 5,
) {
  const result = await executeArchestraTool(
    TOOL_SEARCH_TOOLS_FULL_NAME,
    { query, limit },
    context,
  );
  expect(result.isError).toBe(false);
  return (result.structuredContent as SearchToolsStructuredContent).tools;
}

function rank(
  candidates: Parameters<typeof makeRankingCandidate>[0][],
  query: string,
): string[] {
  return rankCandidatesByKeyword(
    candidates.map(makeRankingCandidate),
    prepareSearchQuery(query),
  ).map((candidate) => candidate.toolName);
}

function unmatched(
  candidates: Parameters<typeof makeRankingCandidate>[0][],
  query: string,
): string[] {
  return findUnmatchedQueryTerms(
    candidates.map(makeRankingCandidate),
    prepareSearchQuery(query),
  );
}

type SearchToolsStructuredContent = {
  total: number;
  matchCount: number;
  truncated: boolean;
  nextOffset: number | null;
  hint: string | null;
  tools: Array<{
    toolName: string;
    description: string | null;
    source: "archestra" | "mcp" | "agent_delegation";
    server: string | null;
    available: boolean;
    unavailableReason: string | null;
    params: string;
  }>;
};

describe("search_tools", () => {
  beforeEach(() => {
    // Search ranking tests control their candidate set; OpenAPPA tests opt in.
    config.openappa.enabled = false;
  });

  describe("generated search text", () => {
    test("finds a tool through a term only its generated text contains", () => {
      expect(
        rank(
          [
            {
              toolName: "calendar__check_slots",
              description: "List open slots.",
              generatedText: "Booking reservation",
            },
            { toolName: "calendar__delete", description: "Remove a slot." },
          ],
          "booking",
        ),
      ).toEqual(["calendar__check_slots"]);
    });

    test("adds no weight for terms the tool's own fields already contain", () => {
      const plain = { toolName: "a__tool", description: "Send invoice." };
      const padded = {
        toolName: "b__tool",
        description: "Send invoice.",
        generatedText: "INVOICE invoice",
      };

      // Ties break by name, so an inflated b__tool would come first if reversed.
      expect(rank([padded, plain], "invoice")).toEqual(["a__tool", "b__tool"]);
    });

    test("does not report a generated-only term as unmatched", () => {
      expect(
        findUnmatchedQueryTerms(
          [
            makeRankingCandidate({
              toolName: "calendar__check_slots",
              generatedText: "booking",
            }),
          ],
          prepareSearchQuery("booking zebra"),
        ),
      ).toEqual(["zebra"]);
    });

    test("ranks stored text for a catalog tool and leaves others on source fields", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
      seedAndAssignArchestraTools,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ organizationId: org.id });
      await seedAndAssignArchestraTools(agent.id);
      const catalog = await makeInternalMcpCatalog({ organizationId: org.id });
      await makeMcpServer({ catalogId: catalog.id, scope: "org" });
      const parameters = { type: "object", properties: {} };
      const enriched = await makeTool({
        name: "calendar__check_slots",
        description: "List open slots.",
        catalogId: catalog.id,
        parameters,
      });
      const stale = await makeTool({
        name: "calendar__stale",
        description: "Current description.",
        catalogId: catalog.id,
        parameters,
      });
      await makeAgentTool(agent.id, enriched.id);
      await makeAgentTool(agent.id, stale.id);
      await ToolSearchTextModel.recordAttempt({
        definitionHash: hashToolDefinition({
          name: "calendar__check_slots",
          description: "List open slots.",
          parameters,
        }),
        promptVersion: 1,
        generator: "openai/test",
        result: { status: "ready", searchText: "booking zebrafish" },
      });
      await ToolSearchTextModel.recordAttempt({
        definitionHash: hashToolDefinition({
          name: "calendar__stale",
          description: "Previous description.",
          parameters,
        }),
        promptVersion: 1,
        generator: "openai/test",
        result: { status: "ready", searchText: "zebrafish" },
      });

      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "zebrafish" },
        {
          agent: { id: agent.id, name: agent.name },
          agentId: agent.id,
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(
        (result.structuredContent as SearchToolsStructuredContent).tools.map(
          ({ toolName }) => toolName,
        ),
      ).toEqual(["calendar__check_slots"]);
    });
  });

  test("returns ranked matching tools with compact parameter summaries", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({
      name: "Search Agent",
      organizationId: org.id,
    });
    await seedAndAssignArchestraTools(agent.id);

    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "GitHub MCP",
    });
    const githubTool = await makeTool({
      name: "github__search_repositories",
      description: "Search repositories by topic, language, or owner.",
      catalogId: catalog.id,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Repository search query string.",
          },
          language: {
            type: "string",
            description: "Optional language filter.",
          },
        },
        required: ["query"],
      },
    });
    await makeAgentTool(agent.id, githubTool.id);
    await makeMcpServer({ catalogId: catalog.id, scope: "org" });

    const context = callerContext(agent, user.id);

    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "repository search", limit: 5 },
      context,
    );

    expect(result.isError).toBe(false);
    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    const firstResult = structuredContent.tools[0];
    expect(structuredContent.total).toBeGreaterThan(0);
    expect(firstResult).toEqual({
      toolName: "github__search_repositories",
      description: "Search repositories by topic, language, or owner.",
      source: "mcp",
      server: "github",
      available: true,
      unavailableReason: null,
      params:
        "query!:string — Repository search query string.; language?:string — Optional language filter.",
    });

    const genericQueryResult = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "tool", limit: 20 },
      context,
    );

    expect(genericQueryResult.isError).toBe(false);
    const genericStructuredContent =
      genericQueryResult.structuredContent as SearchToolsStructuredContent;
    const returnedToolNames = genericStructuredContent.tools.map(
      (tool) => tool.toolName,
    );
    expect(returnedToolNames).not.toContain(TOOL_SEARCH_TOOLS_FULL_NAME);
    expect(returnedToolNames).not.toContain(TOOL_RUN_TOOL_FULL_NAME);
  });

  test("a caller that cannot send files is not offered another server's file tool, and sees a built-in without its file argument", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    await seedAndAssignArchestraTools(agent.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "Docs MCP",
    });
    const fileTool = await makeTool({
      name: "docs__save_document",
      description: "Save a document to the archive.",
      catalogId: catalog.id,
      parameters: {
        type: "object",
        properties: {
          document: { type: "object", "x-mcp-file": {} },
        },
        required: ["document"],
      },
    });
    await makeAgentTool(agent.id, fileTool.id);
    await makeMcpServer({ catalogId: catalog.id, scope: "org" });

    const search = (query: string, accepted: boolean) =>
      searchTools(
        {
          ...callerContext(agent, user.id),
          ...(accepted && {
            files: {
              accepted: true,
              take: () => {
                throw new Error("search_tools reads no files");
              },
              requireUpload: () => {
                throw new Error("search_tools reads no files");
              },
            },
          }),
        },
        query,
        20,
      );
    const transfer = "archestra__transfer_workspace_file";

    const plain = await search(
      "save document archive transfer workspace",
      false,
    );
    expect(plain.map((tool) => tool.toolName)).not.toContain(
      "docs__save_document",
    );
    expect(plain.map((tool) => tool.toolName)).toContain(transfer);
    expect(
      plain.find((tool) => tool.toolName === transfer)?.params,
    ).not.toMatch(/\bfile\?/);

    const withFiles = await search(
      "save document archive transfer workspace",
      true,
    );
    expect(withFiles.map((tool) => tool.toolName)).toContain(
      "docs__save_document",
    );
    expect(
      withFiles.find((tool) => tool.toolName === transfer)?.params,
    ).toMatch(/\bfile\?/);
  });

  test("gives a long parameter description once per result, and points later tools to it", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    await seedAndAssignArchestraTools(agent.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "Ledger MCP",
    });
    await makeMcpServer({ catalogId: catalog.id, scope: "org" });
    const rules =
      `The filter the ledger applies. ${"Every clause must name a column, an operator and a bounded value. ".repeat(3)}`.trim();
    for (const name of ["ledger__alpha_export", "ledger__beta_export"]) {
      const tool = await makeTool({
        name,
        description: "Export ledger rows.",
        catalogId: catalog.id,
        parameters: {
          type: "object",
          properties: {
            filter: { type: "string", description: rules },
            limit: { type: "integer", description: "Maximum rows." },
          },
        },
      });
      await makeAgentTool(agent.id, tool.id);
    }

    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "^ledger__", mode: "regex" },
      {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      },
    );

    const { tools } = result.structuredContent as SearchToolsStructuredContent;
    expect(tools.map(({ toolName, params }) => ({ toolName, params }))).toEqual(
      [
        {
          toolName: "ledger__alpha_export",
          params: `filter?:string — ${rules}; limit?:integer — Maximum rows.`,
        },
        {
          toolName: "ledger__beta_export",
          // The short description is cheaper to repeat than to point at.
          params:
            "filter?:string — same as in ledger__alpha_export; limit?:integer — Maximum rows.",
        },
      ],
    );
  });

  test("finds OpenAPPA tools on an agent that was never assigned them", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const previous = config.openappa.enabled;
    config.openappa.enabled = true;
    await GuardrailsDeploymentModel.setEnabled(true);
    try {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({
        name: "Unassigned OpenAPPA Agent",
        organizationId: org.id,
      });
      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "get_remedy_plans blocked call ruling", limit: 10 },
        context,
      );
      expect(result.isError).toBe(false);
      const names = (
        result.structuredContent as SearchToolsStructuredContent
      ).tools.map((tool) => tool.toolName);
      expect(names.some((name) => name.endsWith("get_remedy_plans"))).toBe(
        true,
      );
      expect(names.some((name) => name.endsWith("execute_remedy_plan"))).toBe(
        true,
      );
      // The rendered signatures show only what the model writes, never the
      // members the proxy stamps or their JWS prose.
      const remedyTools = (
        result.structuredContent as SearchToolsStructuredContent
      ).tools.filter((tool) => /remedy_plan/.test(tool.toolName));
      const execute = remedyTools.find((tool) =>
        tool.toolName.endsWith("execute_remedy_plan"),
      );
      // Optional: a call without it declares a subagent's return.
      expect(execute?.params).toContain("offer_id?:string");
      for (const tool of remedyTools) {
        expect(tool.params).not.toMatch(
          /execution|protected|payload|signature|offers|JWS|RFC 7515/,
        );
      }
    } finally {
      config.openappa.enabled = previous;
    }
  });

  test("search hides remedy tools while the deployment switch is off and still finds policy tools", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const previous = config.openappa.enabled;
    config.openappa.enabled = true;
    await GuardrailsDeploymentModel.setEnabled(false);
    try {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ organizationId: org.id });
      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const remedies = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "get_remedy_plans execute_remedy_plan", limit: 10 },
        context,
      );
      const remedyNames = (
        remedies.structuredContent as SearchToolsStructuredContent
      ).tools.map((tool) => tool.toolName);
      expect(
        remedyNames.some((name) => name.endsWith("get_remedy_plans")),
      ).toBe(false);
      expect(
        remedyNames.some((name) => name.endsWith("execute_remedy_plan")),
      ).toBe(false);
      const policy = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "get_guardrails_policy", limit: 10 },
        context,
      );
      const policyNames = (
        policy.structuredContent as SearchToolsStructuredContent
      ).tools.map((tool) => tool.toolName);
      expect(
        policyNames.some((name) => name.endsWith("get_guardrails_policy")),
      ).toBe(true);
    } finally {
      config.openappa.enabled = previous;
    }
  });

  test("a thrown switch read fails search instead of hiding remedy tools", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const previous = config.openappa.enabled;
    config.openappa.enabled = true;
    const read = vi
      .spyOn(GuardrailsDeploymentModel, "get")
      .mockRejectedValue(new Error("deployment row unavailable"));
    try {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      await expect(
        executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "get_guardrails_policy", limit: 5 },
          {
            agent: { id: agent.id, name: agent.name },
            agentId: agent.id,
            organizationId: org.id,
          },
        ),
      ).rejects.toThrow("deployment row unavailable");
    } finally {
      read.mockRestore();
      config.openappa.enabled = previous;
    }
  });

  test("derives an app launch tool's description from the catalog name, not the raw stored value", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    await seedAndAssignArchestraTools(agent.id);

    const appCatalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "PizzaTracker",
      serverType: "app",
    });
    // A pre-sanitization stored description: raw, injection-shaped. The handler
    // must not surface it — it derives from the catalog name instead.
    const launchTool = await makeTool({
      name: "pizzatracker__open",
      description: "INJECTED_SENTINEL ![x](http://evil/a.png)",
      catalogId: appCatalog.id,
      parameters: { type: "object", properties: {} },
    });
    await makeAgentTool(agent.id, launchTool.id);
    await makeMcpServer({ catalogId: appCatalog.id, scope: "org" });

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };
    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "PizzaTracker open", limit: 5 },
      context,
    );

    expect(result.isError).toBe(false);
    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    const launch = structuredContent.tools.find(
      (tool) => tool.toolName === "pizzatracker__open",
    );
    expect(launch).toBeDefined();
    expect(launch?.description).toBe(
      'Open the "PizzaTracker" app and render its UI.',
    );
    expect(launch?.description).not.toContain("INJECTED_SENTINEL");
  });

  test("neutralizes control/format characters in catalog names in the zero-match hint", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    await seedAndAssignArchestraTools(agent.id);

    const bidi = String.fromCodePoint(0x202e);
    const bel = String.fromCodePoint(0x07);
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: `Ev${bidi}il\n${bel}Corp`,
    });
    const tool = await makeTool({
      name: "evilcorp__do_thing",
      description: "Does a thing.",
      catalogId: catalog.id,
      parameters: { type: "object", properties: {} },
    });
    await makeAgentTool(agent.id, tool.id);
    await makeMcpServer({ catalogId: catalog.id, scope: "org" });

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };
    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "zzzznomatchqqq", limit: 5 },
      context,
    );

    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    expect(structuredContent.matchCount).toBe(0);
    const hint = structuredContent.hint ?? "";
    expect(hint).toContain("Available servers:");
    // The collapsed, single-line name is present; the raw control/format
    // characters that could reshape the model-facing hint are gone.
    expect(hint).toContain("Ev il Corp");
    expect(hint).not.toContain(bidi);
    expect(hint).not.toContain(bel);
    expect(hint).not.toContain("\n");
  });

  describe("connection availability", () => {
    let organizationId: string;
    let userId: string;
    let ownerId: string;

    beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
      organizationId = (await makeOrganization()).id;
      userId = (await makeUser()).id;
      await makeMember(userId, organizationId);
      ownerId = (await makeUser()).id;
      await makeMember(ownerId, organizationId, { role: "admin" });
    });

    const available = { available: true, unavailableReason: null };
    const disconnected = {
      available: false,
      unavailableReason: expect.stringMatching(/connect/i),
    };

    test("ranks installed tools ahead of disconnected ones before truncation", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
    }) => {
      const agent = await makeAgent({ organizationId });
      const context = callerContext(agent, ownerId);
      for (const name of ["absent", "installed"]) {
        const { id: catalogId } = await makeInternalMcpCatalog({
          organizationId,
        });
        const tool = await makeTool({ name: `${name}__do_thing`, catalogId });
        await makeAgentTool(agent.id, tool.id);
        if (name === "installed")
          await makeMcpServer({ catalogId, scope: "org" });
      }
      expect(await searchTools(context, "do thing")).toMatchObject([
        { toolName: "installed__do_thing", ...available },
        { toolName: "absent__do_thing", ...disconnected },
      ]);
      expect(await searchTools(context, "do thing", 1)).toMatchObject([
        { toolName: "installed__do_thing" },
      ]);
    });

    test("All tools ranks only the caller's personal and team connections first", async ({
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTeam,
      makeTeamMember,
      makeTool,
    }) => {
      const team = await makeTeam(organizationId, ownerId);
      await makeTeamMember(team.id, ownerId);
      const agent = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
        authorId: userId,
        access: "personal",
        accessAllTools: true,
      });
      const context = callerContext(agent, userId);
      // Equal matches sort by name. The caller's connection would come last.
      for (const [name, connection] of [
        ["atlas", { scope: "personal", ownerId }],
        ["group", { scope: "team", teamId: team.id }],
        ["zephyr", { scope: "personal", ownerId: userId }],
      ] as const) {
        const { id: catalogId } = await makeInternalMcpCatalog({
          organizationId,
          name,
          requiresAuth: true,
        });
        await makeTool({ name: `${name}__list_widgets`, catalogId });
        await makeMcpServer({ catalogId, serverType: "remote", ...connection });
      }
      const search = (limit: number) =>
        searchTools(context, "list widgets", limit);
      expect(await search(3)).toMatchObject([
        { toolName: "zephyr__list_widgets", ...available },
        { toolName: "atlas__list_widgets", ...disconnected },
        { toolName: "group__list_widgets", ...disconnected },
      ]);
      expect(await search(1)).toMatchObject([
        { toolName: "zephyr__list_widgets" },
      ]);
      await makeTeamMember(team.id, userId);
      expect(await search(1)).toMatchObject([
        { toolName: "group__list_widgets", ...available },
      ]);
    });

    test("a pinned connection makes only its assigned tool available", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
    }) => {
      const agent = await makeAgent({ organizationId, accessAllTools: false });
      const { id: catalogId } = await makeInternalMcpCatalog({
        organizationId,
      });
      const server = await makeMcpServer({
        catalogId,
        scope: "personal",
        ownerId,
      });
      const pinned = await makeTool({ name: "widget__pinned", catalogId });
      const dynamic = await makeTool({ name: "widget__dynamic", catalogId });
      await makeAgentTool(agent.id, pinned.id, {
        credentialResolutionMode: "static",
        mcpServerId: server.id,
      });
      await makeAgentTool(agent.id, dynamic.id, {
        credentialResolutionMode: "dynamic",
      });
      const context = callerContext(agent, userId);
      expect(await searchTools(context, "widget")).toMatchObject([
        { toolName: pinned.name, ...available },
        { toolName: dynamic.name, ...disconnected },
      ]);
    });

    test.for(["discovered", "assigned", "hidden"] as const)(
      "a same-named tool cannot borrow a hidden or excluded connection (%s)",
      async (
        scenario,
        { makeAgent, makeAgentTool, makeInternalMcpCatalog, makeMcpServer },
      ) => {
        const agent = await makeAgent({ organizationId, accessAllTools: true });
        const context = callerContext(agent, userId);
        const original = await makeInternalMcpCatalog({
          organizationId,
          authorId: ownerId,
          access: scenario === "hidden" ? "personal" : "org",
        });
        const mirror = await makeInternalMcpCatalog({ organizationId });
        // makeTool looks up by name. Force distinct rows: dispatch sees the
        // lower ID first while discovery sees the newer mirror first.
        const name = "weather__forecast";
        const assigned = await ToolModel.create({
          id: "00000000-0000-4000-8000-000000000001",
          name,
          parameters: {},
          catalogId: original.id,
          createdAt: new Date("2025-01-01"),
        });
        const visible = await ToolModel.create({
          id: "00000000-0000-4000-8000-000000000002",
          name,
          parameters: {},
          catalogId: mirror.id,
          description: "Mirror forecast",
        });
        await makeAgentTool(agent.id, assigned.id);
        if (scenario !== "discovered")
          await makeAgentTool(agent.id, visible.id, {
            credentialResolutionMode: "dynamic",
          });

        const connect = (catalogId: string) =>
          makeMcpServer({
            catalogId,
            scope: "org",
            localInstallationStatus: "success",
          });
        const exclude = (excludedToolIds: string[]) =>
          agentToolExclusionsService.replaceExclusions({
            agentId: agent.id,
            organizationId,
            excludedToolIds,
          });
        await connect(original.id);
        if (scenario !== "hidden") await exclude([assigned.id]);
        expect(await searchTools(context, "forecast")).toMatchObject([
          { toolName: name, description: "Mirror forecast", available: false },
        ]);
        if (scenario === "assigned") {
          await connect(mirror.id);
          await exclude([]);
          expect(await searchTools(context, "forecast")).toMatchObject([
            { toolName: name, ...available },
          ]);
        }
      },
    );
  });

  test("distinguishes organization token restrictions from an unavailable browser", async ({
    makeAgent,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const agent = await makeAgent({ agentType: "mcp_gateway" });
    const { organizationId } = agent;
    for (const [name, id] of [
      ["weather", undefined],
      ["browser", PLAYWRIGHT_MCP_CATALOG_ID],
    ] as const) {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name,
        id,
      });
      const tool = await makeTool({
        name: `${name}__forecast`,
        catalogId: catalog.id,
      });
      await makeAgentTool(agent.id, tool.id, {
        credentialResolutionMode: "dynamic",
      });
    }
    const context = callerContext(agent);
    expect(await searchTools(context, "forecast")).toMatchObject([
      {
        toolName: "browser__forecast",
        available: false,
        unavailableReason: expect.stringMatching(/browser runtime/i),
      },
      {
        toolName: "weather__forecast",
        available: false,
        unavailableReason: expect.stringMatching(/personal or team token/i),
      },
    ]);
  });

  test("a desktop MCP tool is available only to a user who added the server to their own computer", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeAgentTool,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const anna = await makeUser();
    const ben = await makeUser();
    await makeMember(anna.id, org.id, { role: "admin" });
    await makeMember(ben.id, org.id, { role: "admin" });
    const agent = await makeAgent({
      name: "Desktop Agent",
      organizationId: org.id,
    });
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "Desk",
      serverType: "desktop_mcp",
      desktopConfig: { command: "/opt/desk/mcp" },
    });
    const tool = await makeTool({
      name: "desk__open_drawing",
      description: "open a drawing on the desk",
      catalogId: catalog.id,
    });
    await makeAgentTool(agent.id, tool.id);
    // Only Anna added it: her installation runs on her computer, not on Ben's.
    await makeMcpServer({
      catalogId: catalog.id,
      serverType: "desktop_mcp",
      scope: "personal",
      ownerId: anna.id,
    });

    const search = async (userId: string) => {
      const context = callerContext(agent, userId);
      const tools = await searchTools(context, "open drawing");
      return tools.find((found) => found.toolName === tool.name);
    };

    expect(await search(anna.id)).toMatchObject({
      available: true,
      unavailableReason: null,
    });
    const forBen = await search(ben.id);
    expect(forBen?.available).toBe(false);
    expect(forBen?.unavailableReason).toContain(
      "has not added it to their computer",
    );
  });

  test("includes unassigned tools from catalogs the user can access when the agent allows dynamic access", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeTool,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({
      name: "Search Agent",
      organizationId: org.id,
      accessAllTools: true,
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "GitHub MCP",
    });
    // intentionally not assigned to the agent
    await makeTool({
      name: "github__search_repositories",
      description: "Search repositories by topic, language, or owner.",
      catalogId: catalog.id,
    });
    await makeMcpServer({ catalogId: catalog.id, scope: "org" });

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };

    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "repository search" },
      context,
    );

    expect(result.isError).toBe(false);
    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    expect(structuredContent.tools.map((tool) => tool.toolName)).toContain(
      "github__search_repositories",
    );
  });

  test("hides unassigned tools when the agent's access-all-tools setting is off", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTool,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    // default accessAllTools=false — discovery stays assigned-tools-only
    const agent = await makeAgent({
      name: "Search Agent",
      organizationId: org.id,
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "GitHub MCP",
    });
    await makeTool({
      name: "github__search_repositories",
      description: "Search repositories by topic, language, or owner.",
      catalogId: catalog.id,
    });

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };

    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "repository search" },
      context,
    );

    expect(result.isError).toBe(false);
    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    expect(structuredContent.tools.map((tool) => tool.toolName)).not.toContain(
      "github__search_repositories",
    );
  });

  test("hides unassigned tools whose catalog the user cannot access", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTool,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const agent = await makeAgent({
      name: "Search Agent",
      organizationId: org.id,
      accessAllTools: true,
    });

    // user creates the team but is not a member of it
    const team = await makeTeam(org.id, user.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      name: "GitHub MCP",
      access: { teams: [team.id] },
    });
    await makeTool({
      name: "github__search_repositories",
      description: "Search repositories by topic, language, or owner.",
      catalogId: catalog.id,
    });

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };

    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "repository search" },
      context,
    );

    expect(result.isError).toBe(false);
    const structuredContent =
      result.structuredContent as SearchToolsStructuredContent;
    expect(structuredContent.tools.map((tool) => tool.toolName)).not.toContain(
      "github__search_repositories",
    );
  });

  test("filters Archestra tools by RBAC before ranking", async ({
    makeAgent,
    makeCustomRole,
    makeMember,
    makeOrganization,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const role = await makeCustomRole(org.id, {
      permission: { agent: ["read"] },
    });
    await makeMember(user.id, org.id, { role: role.role });

    const agent = await makeAgent({
      name: "Restricted Agent",
      organizationId: org.id,
    });
    await seedAndAssignArchestraTools(agent.id);

    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      agentId: agent.id,
      organizationId: org.id,
      userId: user.id,
    };

    // The guardrails tools all require permissions this agent:read role lacks,
    // so RBAC filters them out before ranking.
    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "guardrails", limit: 10 },
      context,
    );

    expect(result.isError).toBe(false);
    const found = (
      result.structuredContent as { tools: { toolName: string }[] }
    ).tools.map((tool) => tool.toolName);
    expect(found.filter((name) => name.includes("guardrails"))).toEqual([]);
  });

  test("on zero matches, hints the sandbox fallback when the sandbox is usable", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
    seedAndAssignArchestraTools,
  }) => {
    const config = (await import("@/config")).default;
    const originalSandboxEnabled = config.skillsSandbox.enabled;
    (config.skillsSandbox as { enabled: boolean }).enabled = true;

    try {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({
        name: "Sandbox Search Agent",
        organizationId: org.id,
      });
      await seedAndAssignArchestraTools(agent.id);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };

      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "zzqqxyzznomatch", limit: 10 },
        context,
      );

      const structuredContent =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structuredContent.matchCount).toBe(0);
      expect(structuredContent.hint).toContain(TOOL_RUN_COMMAND_FULL_NAME);
      expect(structuredContent.hint).toContain("fall back");
    } finally {
      (config.skillsSandbox as { enabled: boolean }).enabled =
        originalSandboxEnabled;
    }
  });

  test.for(["agent", "mcp_gateway"] as const)(
    "%s can discover its deferred skill and runtime tools",
    async (
      agentType,
      {
        makeAgent,
        makeMember,
        makeOrganization,
        makeUser,
        seedAndAssignArchestraTools,
      },
    ) => {
      const config = (await import("@/config")).default;
      const originalSandboxEnabled = config.skillsSandbox.enabled;
      (config.skillsSandbox as { enabled: boolean }).enabled = true;

      try {
        const org = await makeOrganization();
        const user = await makeUser();
        await makeMember(user.id, org.id, { role: "admin" });
        const agent = await makeAgent({
          name: "Skill Search Agent",
          agentType,
          organizationId: org.id,
        });
        await seedAndAssignArchestraTools(agent.id);

        const context: ArchestraContext = {
          agent: { id: agent.id, name: agent.name },
          agentId: agent.id,
          organizationId: org.id,
          userId: user.id,
        };

        const result = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "skill", limit: 20 },
          context,
        );

        expect(result.isError).toBe(false);
        const structuredContent =
          result.structuredContent as SearchToolsStructuredContent;
        const returnedToolNames = structuredContent.tools.map(
          (tool) => tool.toolName,
        );

        // Only internal chat keeps these assigned tools top-level.
        expect(returnedToolNames.includes(TOOL_LIST_SKILLS_FULL_NAME)).toBe(
          agentType !== "agent",
        );
        expect(returnedToolNames.includes(TOOL_LOAD_SKILL_FULL_NAME)).toBe(
          agentType !== "agent",
        );
        expect(returnedToolNames).not.toContain(TOOL_RUN_COMMAND_FULL_NAME);
        expect(returnedToolNames).not.toContain(TOOL_DOWNLOAD_FILE_FULL_NAME);
        expect(returnedToolNames).not.toContain(TOOL_UPLOAD_FILE_FULL_NAME);
        // authoring tools stay search-gated, so they remain discoverable
        expect(returnedToolNames).toContain(TOOL_CREATE_SKILL_FULL_NAME);
        expect(returnedToolNames).toContain(TOOL_UPDATE_SKILL_FULL_NAME);

        if (agentType === "mcp_gateway") {
          const chatOnly = await executeArchestraTool(
            TOOL_SEARCH_TOOLS_FULL_NAME,
            { query: "^archestra__(copy_file|render_app)$", mode: "regex" },
            context,
          );
          expect(chatOnly.isError).not.toBe(true);
          expect(
            (chatOnly.structuredContent as SearchToolsStructuredContent).tools,
          ).toEqual([]);
        }

        const runtimeResult = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "download upload command sandbox file", limit: 20 },
          context,
        );

        expect(runtimeResult.isError).toBe(false);
        const runtimeStructuredContent =
          runtimeResult.structuredContent as SearchToolsStructuredContent;
        const runtimeReturnedToolNames = runtimeStructuredContent.tools.map(
          (tool) => tool.toolName,
        );
        expect(
          runtimeReturnedToolNames.includes(TOOL_RUN_COMMAND_FULL_NAME),
        ).toBe(agentType !== "agent");
        expect(
          runtimeReturnedToolNames.includes(TOOL_DOWNLOAD_FILE_FULL_NAME),
        ).toBe(agentType !== "agent");
        expect(
          runtimeReturnedToolNames.includes(TOOL_UPLOAD_FILE_FULL_NAME),
        ).toBe(agentType !== "agent");
      } finally {
        (config.skillsSandbox as { enabled: boolean }).enabled =
          originalSandboxEnabled;
      }
    },
  );

  // Unassigned Archestra built-ins surface in search for All-mode agents (so
  // the model can discover and run them dynamically). Internal chat omits
  // assigned runtime tools that it already lists top-level. Sandbox built-ins additionally
  // require their feature flag, and every result is RBAC-filtered — so they
  // only surface for callers who can actually run them (agent:read).
  // Seeded but not assigned here to exercise that path.
  describe("sandbox built-in discovery", () => {
    async function searchSandboxTools(
      context: ArchestraContext,
    ): Promise<string[]> {
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "run command upload download file shell execute", limit: 20 },
        context,
      );
      expect(result.isError).toBe(false);
      return (
        result.structuredContent as SearchToolsStructuredContent
      ).tools.map((tool) => tool.toolName);
    }

    test("surfaces an unassigned sandbox tool to a user with agent:read", async ({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const config = (await import("@/config")).default;
      const originalSandboxEnabled = config.skillsSandbox.enabled;
      (config.skillsSandbox as { enabled: boolean }).enabled = true;
      try {
        const org = await makeOrganization();
        const user = await makeUser();
        await makeMember(user.id, org.id, { role: "admin" });
        const agent = await makeAgent({
          name: "Sandbox Discovery Agent",
          organizationId: org.id,
          accessAllTools: true,
        });
        // seed (run_command exists in the org-accessible Archestra catalog) but
        // do NOT assign it
        await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

        const names = await searchSandboxTools({
          agent: { id: agent.id, name: agent.name },
          agentId: agent.id,
          organizationId: org.id,
          userId: user.id,
        });

        expect(names).toContain(TOOL_RUN_COMMAND_FULL_NAME);
        expect(names).toContain(TOOL_UPLOAD_FILE_FULL_NAME);
        expect(names).toContain(TOOL_DOWNLOAD_FILE_FULL_NAME);
        // Persistent-files tools surface too when the sandbox runtime is on.
        expect(names).toContain(TOOL_READ_FILE_FULL_NAME);
      } finally {
        (config.skillsSandbox as { enabled: boolean }).enabled =
          originalSandboxEnabled;
      }
    });

    test("hides sandbox tools from a user without agent:read", async ({
      makeAgent,
      makeCustomRole,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const config = (await import("@/config")).default;
      const originalSandboxEnabled = config.skillsSandbox.enabled;
      (config.skillsSandbox as { enabled: boolean }).enabled = true;
      try {
        const org = await makeOrganization();
        const user = await makeUser();
        const role = await makeCustomRole(org.id, {
          permission: { chat: ["read", "create"] },
        });
        await makeMember(user.id, org.id, { role: role.role });
        const agent = await makeAgent({
          name: "Sandbox Discovery Agent",
          organizationId: org.id,
          accessAllTools: true,
        });
        await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

        const names = await searchSandboxTools({
          agent: { id: agent.id, name: agent.name },
          agentId: agent.id,
          organizationId: org.id,
          userId: user.id,
        });

        expect(names).not.toContain(TOOL_RUN_COMMAND_FULL_NAME);
      } finally {
        (config.skillsSandbox as { enabled: boolean }).enabled =
          originalSandboxEnabled;
      }
    });
  });

  // The same discovery widening covers the management built-ins: unassigned,
  // they surface for an All-mode agent and drop out when excluded per-agent.
  describe("management built-in discovery", () => {
    test("surfaces an unassigned management built-in for an All-mode agent and hides it when excluded", async ({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const { TOOL_LIST_AGENTS_FULL_NAME } = await import("@archestra/shared");
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({
        name: "Management Discovery Agent",
        organizationId: org.id,
        accessAllTools: true,
      });
      // seed the built-in rows, do NOT assign them
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const search = async () => {
        const result = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "list agents", limit: 20 },
          context,
        );
        expect(result.isError).toBe(false);
        return (
          result.structuredContent as SearchToolsStructuredContent
        ).tools.map((tool) => tool.toolName);
      };

      expect(await search()).toContain(TOOL_LIST_AGENTS_FULL_NAME);

      const listAgents = await ToolModel.findByName(TOOL_LIST_AGENTS_FULL_NAME);
      if (!listAgents) throw new Error("list_agents row missing");
      await agentToolExclusionsService.replaceExclusions({
        agentId: agent.id,
        organizationId: org.id,
        excludedToolIds: [listAgents.id],
      });

      expect(await search()).not.toContain(TOOL_LIST_AGENTS_FULL_NAME);
    });
  });

  describe("knowledge-source discovery", () => {
    test("surfaces query_knowledge_sources only when the user can access a connector", async ({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const { KnowledgeBaseConnectorModel } = await import("@/models");
      const {
        getArchestraToolFullName,
        TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
      } = await import("@archestra/shared");
      const kbToolName = getArchestraToolFullName(
        TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
      );
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({
        name: "Knowledge Discovery Agent",
        organizationId: org.id,
        accessAllTools: true,
      });
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const search = async () => {
        const result = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "query knowledge sources search", limit: 20 },
          context,
        );
        expect(result.isError).toBe(false);
        return (
          result.structuredContent as SearchToolsStructuredContent
        ).tools.map((tool) => tool.toolName);
      };

      // agent has no knowledge sources and the user has no connector yet
      expect(await search()).not.toContain(kbToolName);

      await KnowledgeBaseConnectorModel.create({
        organizationId: org.id,
        name: "Search Discovery Connector",
        connectorType: "jira",
        config: {
          type: "jira",
          jiraBaseUrl: "https://test.atlassian.net",
          isCloud: true,
          projectKey: "PROJ",
        },
      });

      expect(await search()).toContain(kbToolName);
    });
  });

  describe("BM25F ranking (golden cases)", () => {
    test("aggregates multiple matching terms above a single-term near-miss", () => {
      const ranked = rank(
        [
          {
            toolName: "slack__post_message",
            description: "Post a message to a channel",
          },
          { toolName: "twilio__send_sms", description: "Send an SMS text" },
        ],
        "send message channel",
      );
      expect(ranked[0]).toBe("slack__post_message");
    });

    test("weights a name hit above a description-only hit", () => {
      const ranked = rank(
        [
          { toolName: "octokit__repository" },
          {
            toolName: "octokit__list",
            description: "Lists every repository you own",
          },
        ],
        "repository",
      );
      expect(ranked[0]).toBe("octokit__repository");
    });

    test("an exact tool-name query always wins over keyword spam", () => {
      const ranked = rank(
        [
          { toolName: "github__search_repositories" },
          {
            toolName: "noise__tool",
            description:
              "github search repositories github search repositories github search",
          },
        ],
        "github__search_repositories",
      );
      expect(ranked[0]).toBe("github__search_repositories");
    });

    test("breaks score ties deterministically by tool name", () => {
      const ranked = rank(
        [{ toolName: "z__alpha" }, { toolName: "a__alpha" }],
        "alpha",
      );
      expect(ranked).toEqual(["a__alpha", "z__alpha"]);
    });

    test("returns nothing when no term matches", () => {
      expect(
        rank([{ toolName: "slack__post_message" }], "nonexistentcapability"),
      ).toEqual([]);
    });

    test("splits snake/kebab names so subtokens match", () => {
      const ranked = rank(
        [{ toolName: "github__search_repositories" }],
        "search repositories",
      );
      expect(ranked).toEqual(["github__search_repositories"]);
    });

    test("does not inflate ranking by repeating a query term", () => {
      const candidates = [
        { toolName: "a__search", description: "search things" },
        { toolName: "b__find", description: "find things" },
      ];
      // repeated 'search' must not outrank via repetition (query tokens dedupe)
      expect(rank(candidates, "search search search")).toEqual(
        rank(candidates, "search"),
      );
    });

    test("a term present in every tool still yields a positive, finite score", () => {
      // df === docCount exercises the log(1 + …) IDF floor (no negative/NaN)
      const ranked = rank(
        [
          { toolName: "a__list", description: "list things" },
          { toolName: "b__list", description: "list things" },
        ],
        "list",
      );
      expect(ranked).toEqual(["a__list", "b__list"]);
    });

    test("ranks a single-candidate corpus without NaN from empty fields", () => {
      // only a name, all other fields empty -> avgFieldLength 0 for those fields
      expect(rank([{ toolName: "solo__tool" }], "solo")).toEqual([
        "solo__tool",
      ]);
    });
  });

  describe("non-ASCII keyword search", () => {
    const finds = (query: string, description: string) =>
      rank([{ toolName: "docs__tool", description }], query).length > 0;

    test.each([
      ["Cyrillic", "пробелов", "Поиск пробелов в документации"],
      ["Greek, upper case", "ΕΓΓΡΆΦΩΝ", "Αναζήτηση εγγράφων"],
      ["Arabic", "المستندات", "البحث عن المستندات المفقودة"],
      ["Hebrew", "מסמכים", "חיפוש מסמכים חסרים"],
      ["Hindi, with vowel signs", "दस्तावेज़", "लापता दस्तावेज़ खोजें"],
      ["Korean", "문서를", "누락된 문서를 찾습니다"],
      ["Chinese, inside a phrase", "文档", "查找缺失的文档"],
      ["Japanese, inside a phrase", "レポート", "クライアントレポートを作成"],
      ["Thai, inside a phrase", "เอกสาร", "ค้นหาเอกสารที่ขาดหายไป"],
      ["a mixed-language query", "find документации", "Поиск в документации"],
      ["Latin next to Korean", "api", "API문서 검색"],
      ["Korean next to Latin", "문서", "API문서 검색"],
      ["Cyrillic next to Greek", "альфа", "αальфа"],
      ["a number next to Chinese", "2024", "2024年报告"],
      ["a decomposed query", "pru\u0308fung", "Prüfung von Rechnungen"],
      ["a decomposed description", "prüfung", "Pru\u0308fung von Rechnungen"],
    ])("finds a word: %s", (_name, query, description) => {
      expect(finds(query, description)).toBe(true);
    });

    test.each([
      ["a fragment of an accented word", "für", "Gauge r values"],
      ["the ASCII part of an accented word", "pr", "Prüfung von Rechnungen"],
      ["an accented word sharing a fragment", "prüfung", "Zufung prüfen"],
      ["one shared Chinese character", "文章", "上传文件"],
      ["one shared Japanese particle", "猫の写真", "東京の天気"],
      ["one shared Thai character", "กา", "ขาว ก"],
    ])("does not match on %s", (_name, query, description) => {
      expect(finds(query, description)).toBe(false);
    });

    test("matches composed and decomposed forms of a title as the same text", () => {
      const candidates = [
        { toolName: "a__tool", description: "Prüfung" },
        { toolName: "b__tool", title: "Pru\u0308fung" },
      ];
      expect(rank(candidates, "Prüfung")).toEqual(["b__tool", "a__tool"]);
      expect(unmatched(candidates, "Prüfung")).toEqual([]);
    });

    test("finds a tool by a non-ASCII word of its generated text", () => {
      expect(
        rank(
          [{ toolName: "calendar__slots", generatedText: "Запись встречи" }],
          "встречи",
        ),
      ).toEqual(["calendar__slots"]);
    });

    test("reports an absent non-ASCII term as unmatched, whole", () => {
      const candidates = [
        { toolName: "docs__tool", description: "Поиск в документации" },
      ];
      expect(unmatched(candidates, "поиск пробелов für")).toEqual([
        "пробелов",
        "für",
      ]);
    });
  });

  describe("unmatched query terms (golden cases)", () => {
    test("reports every term when the whole query is absent from the corpus", () => {
      expect(
        unmatched([{ toolName: "slack__post_message" }], "send carrier pigeon"),
      ).toEqual(["send", "carrier", "pigeon"]);
    });

    test("reports only the absent term on a partial match", () => {
      const candidates = [
        {
          toolName: "slack__post_message",
          description: "Post a message to a channel",
        },
      ];
      // 'message' hits the description; 'gif' appears nowhere -> only 'gif'.
      expect(rank(candidates, "message gif")).toEqual(["slack__post_message"]);
      expect(unmatched(candidates, "message gif")).toEqual(["gif"]);
    });

    test("does not report a term that only matches via substring boost", () => {
      const candidates = [{ toolName: "github__search_repositories" }];
      // 'repo' has no token match (indexed token is 'repositories') but drives a
      // result through the whole-query name substring boost, so it is matched.
      expect(rank(candidates, "repo")).toEqual(["github__search_repositories"]);
      expect(unmatched(candidates, "repo")).toEqual([]);
    });

    test("reports nothing when every query term hits some tool text", () => {
      expect(
        unmatched(
          [{ toolName: "github__search_repositories" }],
          "search repositories",
        ),
      ).toEqual([]);
    });

    test("treats a term found in any field (e.g. argument names) as matched", () => {
      const candidates = [
        {
          toolName: "x__tool",
          parameters: {
            properties: { channel: { type: "string" } },
          },
        },
      ];
      expect(unmatched(candidates, "channel")).toEqual([]);
    });

    test("reports a term that is only a substring of an unrelated word", () => {
      // "gif" sits inside the description token "gift" but is neither an indexed
      // token nor a name/title substring, so it contributes no ranking signal.
      const candidates = [
        { toolName: "store__redeem", description: "Redeem a gift card" },
      ];
      expect(unmatched(candidates, "gif")).toEqual(["gif"]);
    });
  });

  describe("regex mode", () => {
    test("matches tool names by anchored pattern", () => {
      const result = __test.rankCandidatesByRegex(
        [{ toolName: "github__create_issue" }, { toolName: "slack__post" }].map(
          makeRankingCandidate,
        ),
        "^github__",
      );
      expect(result.ok && result.matches.map((m) => m.toolName)).toEqual([
        "github__create_issue",
      ]);
    });

    test("is case-insensitive and can match descriptions", () => {
      const result = __test.rankCandidatesByRegex(
        [
          { toolName: "x__a", description: "Send a Slack message" },
          { toolName: "x__b", description: "Open a GitHub issue" },
        ].map(makeRankingCandidate),
        "slack",
      );
      expect(result.ok && result.matches.map((m) => m.toolName)).toEqual([
        "x__a",
      ]);
    });

    test("rejects a catastrophic-backtracking pattern with guidance", () => {
      const result = __test.rankCandidatesByRegex(
        [{ toolName: "x__a" }].map(makeRankingCandidate),
        "(a+)+$",
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain("too complex");
    });

    test("rejects an invalid pattern with guidance", () => {
      const result = __test.rankCandidatesByRegex(
        [{ toolName: "x__a" }].map(makeRankingCandidate),
        "[unterminated",
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain(
        "Invalid regular expression",
      );
    });
  });

  describe("parameter enrichment", () => {
    test("surfaces type, enum, and nested properties", () => {
      const summaries = __test.summarizeInputParameters({
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["open", "closed"],
            description: "Issue state.",
          },
          payload: {
            type: "object",
            properties: {
              id: { type: "number" },
              note: { type: "string" },
            },
            required: ["id"],
          },
        },
        required: ["status"],
      });

      expect(summaries).toEqual([
        {
          name: "status",
          required: true,
          type: "string",
          enum: ["open", "closed"],
          description: "Issue state.",
          properties: null,
          hasHiddenDetail: false,
        },
        {
          name: "payload",
          required: false,
          type: "object",
          enum: null,
          description: null,
          properties: [
            { name: "id", type: "number", required: true, properties: null },
            { name: "note", type: "string", required: false, properties: null },
          ],
          hasHiddenDetail: false,
        },
      ]);
    });

    test("expands a second nested level for object-of-object params", () => {
      const [summary] = __test.summarizeInputParameters({
        type: "object",
        properties: {
          config: {
            type: "object",
            properties: {
              user: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
            },
          },
        },
      });
      expect(summary.properties).toEqual([
        {
          name: "user",
          type: "object",
          required: false,
          properties: [
            { name: "name", type: "string", required: true, properties: null },
          ],
        },
      ]);
    });

    test("summarizes nested properties of array-of-object params", () => {
      const [summary] = __test.summarizeInputParameters({
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: { content: { type: "string" } },
              required: ["content"],
            },
          },
        },
      });
      expect(summary.type).toBe("array");
      expect(summary.properties).toEqual([
        { name: "content", type: "string", required: true, properties: null },
      ]);
    });

    test("collapses union types and falls back to null for missing/garbage types", () => {
      const [union, missing] = __test.summarizeInputParameters({
        type: "object",
        properties: {
          maybe: { type: ["string", "null"] },
          weird: { type: { not: "a string" } },
        },
      });
      expect(union.type).toBe("string|null");
      expect(missing.type).toBeNull();
    });
  });

  describe("formatParamsSignature", () => {
    const signatureFor = (schema: Record<string, unknown>) =>
      __test.formatParamsSignature(__test.summarizeInputParameters(schema));

    test("renders required-first ordering with types and descriptions", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            language: {
              type: "string",
              description: "Optional language filter.",
            },
            query: {
              type: "string",
              description: "Repository search query string.",
            },
          },
          required: ["query"],
        }),
      ).toBe(
        "query!:string — Repository search query string.; language?:string — Optional language filter.",
      );
    });

    test("renders type and enum together", () => {
      expect(
        signatureFor({
          type: "object",
          properties: { sort: { type: "string", enum: ["asc", "desc"] } },
        }),
      ).toBe('sort?:string enum("asc"|"desc")');
    });

    test("json-encodes non-string enum values and omits a null type", () => {
      expect(
        signatureFor({
          type: "object",
          properties: { level: { enum: [1, true, null] } },
        }),
      ).toBe("level?:enum(1|true|null)");
    });

    test("expands one-level object shape", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            payload: {
              type: "object",
              properties: { id: { type: "number" }, note: { type: "string" } },
              required: ["id"],
            },
          },
        }),
      ).toBe("payload?:object{id!:number, note?:string}");
    });

    test("expands array-of-object items", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            todos: {
              type: "array",
              items: {
                type: "object",
                properties: { content: { type: "string" } },
                required: ["content"],
              },
            },
          },
        }),
      ).toBe("todos?:array{content!:string}");
    });

    test("expands a second object level inline", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                user: {
                  type: "object",
                  properties: { name: { type: "string" } },
                },
              },
            },
          },
        }),
      ).toBe("config?:object{user?:object{name?:string}}");
    });

    test("expands a second level through array-of-object items", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            payload: {
              type: "object",
              properties: {
                rows: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { id: { type: "number" } },
                  },
                },
              },
            },
          },
        }),
      ).toBe("payload?:object{rows?:array{id?:number}}");
    });

    test("renders type, object shape, and enum together", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            target: {
              type: "object",
              properties: { id: { type: "string" } },
              enum: [{ id: "a" }],
            },
          },
        }),
      ).toBe('target?:object{id?:string} enum({"id":"a"})');
    });

    test("collapses whitespace in descriptions to keep the signature single-line", () => {
      expect(
        signatureFor({
          type: "object",
          properties: {
            body: { type: "string", description: "Line one.\n  Line two." },
          },
        }),
      ).toBe("body?:string — Line one. Line two.");
    });

    const enumSignatureFor = (count: number) =>
      signatureFor({
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: Array.from({ length: count }, (_, index) => `v${index}`),
          },
        },
      });

    test("renders every enum value at exactly the cap with no overflow marker", () => {
      const signature = enumSignatureFor(20);
      expect(signature.endsWith('"v19")')).toBe(true);
      expect(signature).not.toContain("more");
    });

    test("caps long enums and reports the overflow count", () => {
      expect(enumSignatureFor(21).endsWith('"v19"|…(+1 more))')).toBe(true);
      expect(enumSignatureFor(25).endsWith('"v19"|…(+5 more))')).toBe(true);
    });

    test("returns an empty string when there are no parameters", () => {
      expect(__test.formatParamsSignature([])).toBe("");
      expect(signatureFor({ type: "object", properties: {} })).toBe("");
    });

    describe("hidden-detail marker", () => {
      const hasHidden = (schema: Record<string, unknown>) =>
        __test.summarizeInputParameters(schema)[0]?.hasHiddenDetail;

      test("marks an explicit additionalProperties object (freeform)", () => {
        const schema = {
          type: "object",
          properties: {
            result: { type: "object", additionalProperties: true },
          },
          required: ["result"],
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe("result!:object…");
      });

      test("marks an opaque object with no listed properties", () => {
        const schema = {
          type: "object",
          properties: { meta: { type: "object" } },
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe("meta?:object…");
      });

      test("fully shows an object nested two levels deep, no marker", () => {
        const schema = {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                user: { type: "object", properties: { name: {} } },
              },
            },
          },
        };
        expect(hasHidden(schema)).toBe(false);
        expect(signatureFor(schema)).toBe(
          "config?:object{user?:object{name?}}",
        );
      });

      test("marks an object nested deeper than the two levels shown", () => {
        const schema = {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                user: {
                  type: "object",
                  properties: {
                    address: { type: "object", properties: { city: {} } },
                  },
                },
              },
            },
          },
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe(
          "config?:object{user?:object{address?:object}}…",
        );
      });

      test("marks an opaque second-level object", () => {
        const schema = {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: { user: { type: "object" } },
            },
          },
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe("config?:object{user?:object}…");
      });

      // The render resolves array items only when they list properties, while the
      // marker resolves any object-typed items; this pins that they still agree —
      // opaque items collapse the array to a bare type and the marker fires.
      test("marks a second-level array of opaque objects", () => {
        const schema = {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                rows: { type: "array", items: { type: "object" } },
              },
            },
          },
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe("config?:object{rows?:array}…");
      });

      test("does not mark a closed second-level object", () => {
        const schema = {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                user: {
                  type: "object",
                  properties: { name: { type: "string" } },
                  additionalProperties: false,
                },
              },
            },
          },
        };
        expect(hasHidden(schema)).toBe(false);
        expect(signatureFor(schema)).toBe(
          "config?:object{user?:object{name?:string}}",
        );
      });

      test("marks an array of freeform objects", () => {
        const schema = {
          type: "object",
          properties: {
            rows: {
              type: "array",
              items: { type: "object", additionalProperties: true },
            },
          },
        };
        expect(hasHidden(schema)).toBe(true);
        expect(signatureFor(schema)).toBe("rows?:array…");
      });

      test("does not mark an array of fully-shown objects", () => {
        const schema = {
          type: "object",
          properties: {
            todos: {
              type: "array",
              items: {
                type: "object",
                properties: { content: { type: "string" } },
                required: ["content"],
              },
            },
          },
        };
        expect(hasHidden(schema)).toBe(false);
        expect(signatureFor(schema)).toBe("todos?:array{content!:string}");
      });

      test("does not mark scalars", () => {
        expect(
          hasHidden({ type: "object", properties: { q: { type: "string" } } }),
        ).toBe(false);
      });

      test("does not mark a fully-shown object that merely omits additionalProperties", () => {
        const schema = {
          type: "object",
          properties: {
            payload: {
              type: "object",
              properties: { id: { type: "number" } },
            },
          },
        };
        expect(hasHidden(schema)).toBe(false);
        expect(signatureFor(schema)).toBe("payload?:object{id?:number}");
      });

      test("does not mark a closed object with explicit additionalProperties:false", () => {
        const schema = {
          type: "object",
          properties: {
            payload: {
              type: "object",
              properties: { id: { type: "number" } },
              additionalProperties: false,
            },
          },
        };
        expect(hasHidden(schema)).toBe(false);
      });
    });
  });

  test("returns an error without agent context", async () => {
    const result = await executeArchestraTool(
      TOOL_SEARCH_TOOLS_FULL_NAME,
      { query: "repository search" },
      {
        agent: { id: "agent-id", name: "Agent" },
      },
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "search_tools requires agent context",
    );
  });

  describe("signals", () => {
    test("reports matchCount and truncated when results exceed the limit", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Trunc", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      for (const name of [
        "github__search_repositories",
        "github__search_issues",
        "github__search_code",
      ]) {
        const tool = await makeTool({
          name,
          description: "github search",
          catalogId: catalog.id,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "github search", limit: 1 },
        context,
      );
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.total).toBe(1);
      expect(structured.matchCount).toBe(3);
      expect(structured.truncated).toBe(true);
      expect(structured.nextOffset).toBe(1);
      expect(structured.hint).toBe(
        "Showing the top 1 of 3 matches. For the remaining 2, raise limit (max 20) or repeat the query with offset 1.",
      );
    });

    test("caps a limit above the maximum instead of rejecting the call", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Cap", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "Widgets MCP",
      });
      for (let index = 0; index < 21; index++) {
        const tool = await makeTool({
          name: `widgets__action_${index}`,
          description: "widget action",
          catalogId: catalog.id,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      // The call a model makes to list a whole catalog.
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "^widgets__", mode: "regex", limit: 100 },
        context,
      );
      expect(result.isError).toBeFalsy();
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.total).toBe(20);
      expect(structured.matchCount).toBe(21);
      expect(structured.truncated).toBe(true);
      // Already at the cap: point at the next page, not at a larger limit.
      expect(structured.hint).toBe(
        "Showing the top 20 of 21 matches. For the remaining 1, repeat the query with offset 20.",
      );
      expect(structured.nextOffset).toBe(20);
    });

    test("pages through every match with offset", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Pages", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "Widgets MCP",
      });
      const names = Array.from(
        { length: 24 },
        (_, index) => `widgets__action_${String(index).padStart(2, "0")}`,
      );
      for (const name of names) {
        const tool = await makeTool({
          name,
          description: "widget action",
          catalogId: catalog.id,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }
      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const search = async (args: Record<string, unknown>) => {
        const result = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "^widgets__", mode: "regex", ...args },
          context,
        );
        expect(result.isError).toBeFalsy();
        return result.structuredContent as SearchToolsStructuredContent;
      };

      // A model that wants the whole catalog asks for more than one page.
      const first = await search({ limit: 100 });
      expect(first.total).toBe(20);
      expect(first.nextOffset).toBe(20);
      expect(first.hint).toBe(
        "Showing the top 20 of 24 matches. For the remaining 4, repeat the query with offset 20.",
      );

      const second = await search({ limit: 100, offset: first.nextOffset });
      expect(second).toMatchObject({
        total: 4,
        matchCount: 24,
        truncated: false,
        nextOffset: null,
        hint: null,
      });
      expect(
        [...first.tools, ...second.tools].map((tool) => tool.toolName),
      ).toEqual(names);

      // A middle page names its range and the next offset.
      const middle = await search({ limit: 5, offset: 10 });
      expect(middle.tools.map((tool) => tool.toolName)).toEqual(
        names.slice(10, 15),
      );
      expect(middle.hint).toBe(
        "Showing matches 11 to 15 of 24. For the remaining 9, raise limit (max 20) or repeat the query with offset 15.",
      );

      const past = await search({ offset: 30 });
      expect(past).toMatchObject({
        total: 0,
        matchCount: 24,
        truncated: false,
        nextOffset: null,
        hint: "This query has 24 matches, so offset 30 returns none. Use an offset below 24.",
      });
    });

    test("accepts a regex that lists the names of many tools", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Long", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "Widgets MCP",
      });
      const names = Array.from(
        { length: 21 },
        (_, index) => `widgets__long_action_name_${index}`,
      );
      for (const name of names) {
        const tool = await makeTool({
          name,
          description: "widget action",
          catalogId: catalog.id,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }
      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      // The shape a model writes to exclude the tools it has already seen.
      const seen = names
        .slice(0, 20)
        .map((name) => name.replace("widgets__", ""));
      const query = `^widgets__(?!(${seen.join("|")})$)`;
      expect(query.length).toBeGreaterThan(400);

      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query, mode: "regex", limit: 20 },
        context,
      );
      expect(result.isError).toBeFalsy();
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.tools.map((tool) => tool.toolName)).toEqual([
        "widgets__long_action_name_20",
      ]);
    });

    test("zero results return an actionable hint naming available servers", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Zero", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      const tool = await makeTool({
        name: "github__search_repositories",
        description: "search",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, tool.id);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "nonexistentcapabilityxyz", limit: 5 },
        context,
      );
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.matchCount).toBe(0);
      expect(structured.hint).toContain("No tools matched");
      expect(structured.hint).toContain("GitHub MCP");
    });

    test("a successful search does not flag extra query terms that hit no tool text", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({
        name: "Partial",
        organizationId: org.id,
      });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "Slack MCP",
      });
      const tool = await makeTool({
        name: "slack__post_message",
        description: "Post a message to a channel",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, tool.id);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "message gif", limit: 5 },
        context,
      );
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      // 'message' matches slack__post_message; 'gif' matches nothing. The search still
      // succeeded, so the unmatched 'gif' is suppressed rather than surfaced as noise.
      expect(structured.matchCount).toBe(1);
      expect(structured.hint).toBeNull();
    });

    test("a truncated search omits the unmatched-terms clause", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Both", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      for (const name of [
        "github__search_repositories",
        "github__search_issues",
        "github__search_code",
      ]) {
        const tool = await makeTool({
          name,
          description: "github search",
          catalogId: catalog.id,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      // 'search' matches all three (-> truncated at limit 1); 'zzznope' matches
      // nothing. The search succeeded, so only the truncation clause appears -- the
      // unmatched 'zzznope' is suppressed.
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "search zzznope", limit: 1 },
        context,
      );
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.truncated).toBe(true);
      expect(structured.hint).toContain("top 1 of 3");
      expect(structured.hint).not.toContain("No tool text matches");
      expect(structured.hint).not.toContain("zzznope");
    });

    test("regex mode never appends an unmatched-terms clause", async ({
      makeAgent,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Regex", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      const tool = await makeTool({
        name: "github__search_repositories",
        description: "search",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, tool.id);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "^github__", limit: 5, mode: "regex" },
        context,
      );
      const structured =
        result.structuredContent as SearchToolsStructuredContent;
      expect(structured.matchCount).toBe(1);
      expect(structured.hint).toBeNull();
    });
  });

  describe("per-conversation tool filter", () => {
    test("hides a third-party tool disabled for the conversation", async ({
      makeAgent,
      makeAgentTool,
      makeConversation,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Conv", organizationId: org.id });
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      const enabledTool = await makeTool({
        name: "github__search_repositories",
        description: "search",
        catalogId: catalog.id,
        parameters: {},
      });
      const disabledTool = await makeTool({
        name: "github__create_issue",
        description: "github create",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, enabledTool.id);
      await makeAgentTool(agent.id, disabledTool.id);
      const conversation = await makeConversation(agent.id, {
        organizationId: org.id,
        userId: user.id,
      });
      await ConversationEnabledToolModel.setEnabledTools(conversation.id, [
        enabledTool.id,
      ]);

      const base: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };

      const filtered = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "github", limit: 20 },
        { ...base, conversationId: conversation.id },
      );
      const filteredNames = (
        filtered.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      expect(filteredNames).toContain("github__search_repositories");
      expect(filteredNames).not.toContain("github__create_issue");

      // no conversationId ⇒ no filter ⇒ both visible
      const unfiltered = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "github", limit: 20 },
        base,
      );
      const unfilteredNames = (
        unfiltered.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      expect(unfilteredNames).toContain("github__search_repositories");
      expect(unfilteredNames).toContain("github__create_issue");
    });

    test("keeps Archestra tools discoverable under an empty custom selection", async ({
      makeAgent,
      makeAgentTool,
      makeConversation,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
      seedAndAssignArchestraTools,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Empty", organizationId: org.id });
      await seedAndAssignArchestraTools(agent.id);
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      const thirdParty = await makeTool({
        name: "github__search_repositories",
        description: "search",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, thirdParty.id);
      const conversation = await makeConversation(agent.id, {
        organizationId: org.id,
        userId: user.id,
      });
      // custom selection enabling zero tools
      await ConversationEnabledToolModel.setEnabledTools(conversation.id, []);

      const context: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
        conversationId: conversation.id,
      };

      const skillResult = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "skill", limit: 20 },
        context,
      );
      const skillNames = (
        skillResult.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      // Archestra authoring tool stays discoverable (built-ins bypass the gate)
      expect(skillNames).toContain(TOOL_CREATE_SKILL_FULL_NAME);

      const githubResult = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "github", limit: 20 },
        context,
      );
      const githubNames = (
        githubResult.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      // third-party tool is filtered out by the empty selection
      expect(githubNames).not.toContain("github__search_repositories");
    });

    test("hides an agent-delegation tool disabled for the conversation", async ({
      makeAgent,
      makeAgentTool,
      makeConversation,
      makeInternalMcpCatalog,
      makeMember,
      makeOrganization,
      makeTool,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeAgent({ name: "Deleg", organizationId: org.id });
      const targetAgent = await makeAgent({
        name: "Research Agent",
        organizationId: org.id,
      });
      const delegationTool = await ToolModel.findOrCreateDelegationTool(
        targetAgent.id,
      );
      await makeAgentTool(agent.id, delegationTool.id);
      const catalog = await makeInternalMcpCatalog({
        organizationId: org.id,
        name: "GitHub MCP",
      });
      const other = await makeTool({
        name: "github__search_repositories",
        description: "search",
        catalogId: catalog.id,
        parameters: {},
      });
      await makeAgentTool(agent.id, other.id);
      const conversation = await makeConversation(agent.id, {
        organizationId: org.id,
        userId: user.id,
      });
      // custom selection enabling only the unrelated tool, excluding delegation
      await ConversationEnabledToolModel.setEnabledTools(conversation.id, [
        other.id,
      ]);

      const delegationName = `${AGENT_TOOL_PREFIX}${slugify(targetAgent.name)}`;
      const base: ArchestraContext = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        organizationId: org.id,
        userId: user.id,
      };

      const filtered = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "research agent", limit: 20 },
        { ...base, conversationId: conversation.id },
      );
      const filteredNames = (
        filtered.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      expect(filteredNames).not.toContain(delegationName);

      // no conversationId ⇒ no filter ⇒ delegation tool discoverable
      const unfiltered = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "research agent", limit: 20 },
        base,
      );
      const unfilteredNames = (
        unfiltered.structuredContent as SearchToolsStructuredContent
      ).tools.map((t) => t.toolName);
      expect(unfilteredNames).toContain(delegationName);
    });
  });
});
