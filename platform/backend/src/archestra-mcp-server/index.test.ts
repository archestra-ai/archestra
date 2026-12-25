// oxlint-disable typescript/no-explicit-any -- test...
import {
  ARCHESTRA_MCP_SERVER_NAME,
  ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME,
  type ArchestraToolShortName,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  TOOL_CREATE_HOOK_SHORT_NAME,
  TOOL_RUN_COMMAND_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_UPLOAD_FILE_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import config from "@/config";
import { beforeEach, describe, expect, test } from "@/test";
import type { Agent } from "@/types";
import {
  __test,
  type ArchestraContext,
  executeArchestraTool,
  getAllArchestraMcpTools,
  getArchestraMcpTools,
  preflightArchestraToolCall,
} from ".";
import { archestraMcpBranding } from "./branding";

describe("getAllArchestraMcpTools", () => {
  // A name that does not resolve to a short name is not a built-in; dropping it
  // can only make the completeness assertion below stricter.
  const shortNamesOf = (tools: { name: string }[]): string[] =>
    tools.flatMap(
      (tool) => archestraMcpBranding.getToolShortName(tool.name) ?? [],
    );

  test("returns every tool in the shared taxonomy, whatever this deployment configures", () => {
    const returned = new Set(shortNamesOf(getAllArchestraMcpTools()));

    const missing = Object.keys(ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME).filter(
      (shortName) => !returned.has(shortName),
    );

    expect(missing).toEqual([]);
  });

  test("keeps the code-runtime tools that getArchestraMcpTools drops when no runtime is configured", () => {
    // Exercise the unconfigured deployment regardless of the runner's runtime
    // settings. The test setup restores config after each test.
    config.skillsSandbox.enabled = false;
    config.hooks.enabled = false;

    const served = shortNamesOf(getArchestraMcpTools());
    const all = shortNamesOf(getAllArchestraMcpTools());

    for (const shortName of [
      TOOL_RUN_COMMAND_SHORT_NAME,
      TOOL_CREATE_HOOK_SHORT_NAME,
    ]) {
      expect(all).toContain(shortName);
      expect(served).not.toContain(shortName);
    }
  });

  test("sandbox and file tools name each other in full, under the deployment's prefix", () => {
    config.enterpriseFeatures.fullWhiteLabeling = true;
    archestraMcpBranding.syncFromOrganization({
      appName: "Acme Copilot",
      iconLogo: null,
    });
    const groups = new Set(["skill_sandbox", "files"]);
    const tools = getAllArchestraMcpTools().filter((tool) => {
      const shortName = archestraMcpBranding.getToolShortName(tool.name);
      return (
        shortName && groups.has(ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME[shortName])
      );
    });
    const textOf = (name: string) => {
      const tool = tools.find((candidate) => candidate.name === name);
      return JSON.stringify([
        tool?.description,
        tool?.inputSchema,
        tool?.outputSchema,
      ]);
    };

    expect(textOf("acme_copilot__upload_file")).toContain(
      "write it with acme_copilot__run_command instead",
    );
    // Any other spelling is a tool the model was not given.
    const shortNames = tools
      .map((tool) => archestraMcpBranding.getToolShortName(tool.name))
      .join("|");
    const wrongName = new RegExp(
      `archestra__|(?<![A-Za-z_])(?:${shortNames})(?![A-Za-z_])`,
    );
    const offenders = tools
      .filter((tool) => wrongName.test(textOf(tool.name)))
      .map((tool) => tool.name);
    expect(offenders).toEqual([]);
  });

  test("copies each schema once per branding, and again when the brand changes", () => {
    // The list is rebuilt for every request that needs it, and copying every
    // schema each time is slow enough to notice.
    config.enterpriseFeatures.fullWhiteLabeling = true;
    const propertiesOf = (shortName: ArchestraToolShortName) => {
      const name = archestraMcpBranding.getToolName(shortName);
      const tool = getArchestraMcpTools().find((entry) => entry.name === name);
      return Object.entries(tool?.inputSchema.properties ?? {}).filter(
        ([key]) => key !== "runtime_proof",
      );
    };
    const setBrand = (appName: string) =>
      archestraMcpBranding.syncFromOrganization({ appName, iconLogo: null });

    config.skillsSandbox.enabled = true;
    setBrand("Acme Copilot");
    for (const shortName of [
      TOOL_UPLOAD_FILE_SHORT_NAME,
      // Served with an extra `runtime_proof` argument.
      TOOL_STEER_AGENT_RUN_SHORT_NAME,
    ] as const) {
      const first = propertiesOf(shortName);
      const second = propertiesOf(shortName);
      expect(first.length).toBeGreaterThan(0);
      for (const [index, [, schema]] of first.entries()) {
        expect(second[index]?.[1]).toBe(schema);
      }
    }

    setBrand("Globex");
    const globex = JSON.stringify(propertiesOf(TOOL_UPLOAD_FILE_SHORT_NAME));
    expect(globex).toContain("globex__");
    expect(globex).not.toContain("acme_copilot__");
  });

  test("advertises no pattern a provider refuses as a regex", () => {
    // OpenAI fails every request from an agent holding a tool whose schema has
    // a pattern it refuses, not just the call: a Unicode property escape such
    // as \p{Cc} is rejected, and a group repeated with `+`, such as
    // `(\/[a-z]+)+`, ends the model's turn with no reply.
    const patterns = (schema: unknown): string[] =>
      schema && typeof schema === "object"
        ? Object.entries(schema).flatMap(([key, value]) =>
            key === "pattern" && typeof value === "string"
              ? [value]
              : patterns(value),
          )
        : [];
    const offenders = getAllArchestraMcpTools().filter((tool) =>
      patterns(tool.inputSchema).some(
        (pattern) => /\\[pP]\{/.test(pattern) || /\)\+/.test(pattern),
      ),
    );

    expect(offenders.map((tool) => tool.name)).toEqual([]);
  });
});

describe("executeArchestraTool", () => {
  let testAgent: Agent;
  let mockContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeMember, makeOrganization, makeUser }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    testAgent = await makeAgent({ name: "Test Agent", organizationId: org.id });
    mockContext = {
      agent: {
        id: testAgent.id,
        name: testAgent.name,
      },
      userId: user.id,
      organizationId: org.id,
    };
  });

  describe("run_tool", () => {
    test("sends the model to the remedy tool itself instead of refusing it as undeclared", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
        {
          tool_name: "archestra__execute_remedy_plan",
          tool_args: { offer_id: "offer-1" },
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toContain(
        "Call archestra__execute_remedy_plan directly, not through archestra__run_tool",
      );

      // A decorated suffix alone has no platform provenance. It can belong to
      // another MCP server, so it is dispatched normally rather than being
      // silently treated as this platform's control tool.
      const decorated = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
        {
          tool_name: "mcp__gw__archestra__execute_remedy_plan",
          tool_args: { offer_id: "offer-1" },
        },
        mockContext,
      );
      expect(JSON.stringify(decorated.content)).not.toContain(
        "Call archestra__execute_remedy_plan directly, not through archestra__run_tool",
      );

      // OpenCode-style decorations likewise require a persisted platform-tool
      // identity before they can become a control call.
      const opencode = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
        {
          tool_name: "gw_archestra__execute_remedy_plan",
          tool_args: { offer_id: "offer-1" },
        },
        mockContext,
      );
      expect(JSON.stringify(opencode.content)).not.toContain(
        "Call archestra__execute_remedy_plan directly, not through archestra__run_tool",
      );

      // Another server's tool that shares the short name is not the
      // platform's control tool, and is left to the ordinary path.
      const lookalike = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
        { tool_name: "xarchestra__execute_remedy_plan", tool_args: {} },
        mockContext,
      );
      expect(JSON.stringify(lookalike.content)).not.toContain(
        "Call archestra__execute_remedy_plan directly",
      );
    });

    test("tells the model the notice tool is the platform's to call, not its own", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
        { tool_name: "get_remedy_plans", tool_args: {} },
        mockContext,
      );

      expect(result.isError).toBe(true);
      // The platform hides the notice tool from the model; the refusal does
      // not hand its name back.
      const text = JSON.stringify(result.content);
      expect(text).toContain("places the remedy-plans call itself");
      expect(text).not.toContain("get_remedy_plans");
    });
  });

  describe("unknown tool", () => {
    test("steers an unknown tool name at the discovery path", async () => {
      const error = await executeArchestraTool(
        "unknown_tool",
        undefined,
        mockContext,
      ).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: -32601 });
      const message = (error as { message: string }).message;
      expect(message).toContain('No tool named "unknown_tool" exists');
      expect(message).toContain(
        archestraMcpBranding.getToolName(TOOL_SEARCH_TOOLS_SHORT_NAME),
      );
      expect(message).toContain("Do not guess tool names");
    });
  });

  describe("router validation", () => {
    test("rejects invalid tool args centrally with nested paths", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}bulk_assign_tools_to_agents`,
        {
          assignments: [
            {
              agentId: testAgent.id,
              toolId: "not-a-uuid",
            },
          ],
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__bulk_assign_tools_to_agents",
      );
      expect((result.content[0] as any).text).toContain(
        "assignments[0].toolId:",
      );
    });

    test("catches schema errors in one spot and reports the exact nested field", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}todo_write`,
        {
          todos: [
            {
              id: 1,
              content: "bad status todo",
              status: "blocked",
            },
          ],
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__todo_write",
      );
      expect((result.content[0] as any).text).toContain("todos[0].status:");
      expect((result.content[0] as any).text).toContain(
        'expected one of "pending"|"in_progress"|"completed"',
      );
    });

    test("returns structuredContent for tools with outputSchema", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}whoami`,
        {},
        mockContext,
      );

      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({
        agentId: testAgent.id,
        agentName: testAgent.name,
      });
    });

    test("validation errors carry machine-readable _meta.archestraValidation", async () => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}todo_write`,
        { todos: [{ id: 1, content: "bad status todo", status: "blocked" }] },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect(result._meta).toEqual({
        archestraValidation: {
          toolName: "archestra__todo_write",
          issues: [{ code: "invalid_value", path: "todos.0.status" }],
        },
      });
    });

    // The handler-thrown ZodError catch in executeArchestraTool shares the
    // same builder; no built-in handler lets a ZodError escape uncaught today
    // (they wrap zod .parse in catchError), so that site is pinned here at the
    // builder level with the schema-less formatting it uses.
    test("zodValidationErrorResult attaches validation meta without a schema", () => {
      const parsed = z
        .strictObject({
          edits: z.array(z.strictObject({ old_str: z.string() })),
        })
        .safeParse({ edits: [{}] });
      expect(parsed.success).toBe(false);
      if (parsed.success) return;

      const result = __test.zodValidationErrorResult({
        toolName: "archestra__edit_app",
        error: parsed.error,
      });

      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      expect(result._meta).toEqual({
        archestraValidation: {
          toolName: "archestra__edit_app",
          issues: [{ code: "invalid_type", path: "edits.0.old_str" }],
        },
      });
    });

    test("catches output schema errors in one spot", () => {
      const result = __test.validateToolResult(
        z.object({ requiredField: z.string() }),
        {
          content: [{ type: "text", text: "bad output" }],
          structuredContent: {},
          isError: false,
        },
        "archestra__test_tool",
      );

      expect("error" in result).toBe(true);
      if ("error" in result) {
        expect((result.error.content[0] as any).text).toContain(
          "Internal output validation error in archestra__test_tool",
        );
        expect((result.error.content[0] as any).text).toContain(
          "requiredField:",
        );
      }
    });
  });
});

describe("preflightArchestraToolCall", () => {
  const todoWrite = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}todo_write`;
  const todo = { id: 1, content: "a", status: "pending" };
  let mockContext: ArchestraContext;
  let agentId: string;
  let organizationId: string;

  beforeEach(async ({ makeAgent, makeMember, makeOrganization, makeUser }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
    });
    agentId = agent.id;
    organizationId = org.id;
    mockContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
  });

  test.each([
    { name: "valid arguments", args: { todos: [todo] }, runs: true },
    {
      name: "an item missing its required id",
      args: { todos: [{ content: "a", status: "pending" }] },
      runs: false,
    },
    {
      name: "a JSON-string array the executor reparses",
      args: { todos: JSON.stringify([todo]) },
      runs: true,
    },
    {
      name: "a JSON-string array that is still invalid",
      args: { todos: JSON.stringify([{ content: "a" }]) },
      runs: false,
    },
    {
      name: "an unknown top-level key",
      args: { todos: [todo], extra: true },
      runs: false,
    },
  ])(
    "reaches the executor's verdict and error for $name",
    async ({ args, runs }) => {
      const refused = await preflightArchestraToolCall({
        toolName: todoWrite,
        args,
        context: mockContext,
      });
      const executed = await executeArchestraTool(todoWrite, args, mockContext);

      expect(refused === null).toBe(runs);
      expect(Boolean(executed.isError)).toBe(!runs);
      if (refused) expect(refused).toEqual(executed);
    },
  );

  test("refuses with the executor's permission error, before any argument check", async ({
    makeMember,
    makeUser,
  }) => {
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    const context = { ...mockContext, userId: member.id };
    const createTeam = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_team`;

    const refused = await preflightArchestraToolCall({
      toolName: createTeam,
      args: {},
      context,
    });

    expect(refused).toEqual(
      await executeArchestraTool(createTeam, {}, context),
    );
    expect((refused?.content[0] as any)?.text).toContain(
      "requires team:create",
    );
  });

  test("refuses with the executor's assignment error when the agent lacks the tool", async () => {
    const context = { ...mockContext, agentId };

    const refused = await preflightArchestraToolCall({
      toolName: todoWrite,
      args: { todos: [todo] },
      context,
    });

    expect(refused).toEqual(
      await executeArchestraTool(todoWrite, { todos: [todo] }, context),
    );
    expect((refused?.content[0] as any)?.text).toContain(
      "is not available through",
    );
  });

  test("passes an argument that run_tool unwraps, since run_tool runs it", async () => {
    const args = { todos: { items: [todo] } };

    expect(
      await preflightArchestraToolCall({
        toolName: todoWrite,
        args,
        context: mockContext,
      }),
    ).toBeNull();
    const viaRunTool = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}run_tool`,
      { tool_name: todoWrite, tool_args: args },
      mockContext,
    );
    expect(viaRunTool.isError).toBeFalsy();
  });
});
