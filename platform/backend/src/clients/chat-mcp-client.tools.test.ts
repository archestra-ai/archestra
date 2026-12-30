// Characterization tests for getChatMcpTools composition: the per-kind AI SDK
// wrappers (MCP gateway tools vs agent delegation tools), their hook
// pipelines, error handling, metric emission, and tool-cache gating.
// Mocks sit only at process boundaries: the MCP SDK client (gateway transport),
// mcpClient.executeToolCallForOwner (gateway network call), executeA2AMessage
// (child-agent run), hookDispatcherService.fire (hook scripts run in
// sandbox pods), the browser-stream feature (browser pods), and
// the external-IdP session token resolver (IdP network call).
import { createHash } from "node:crypto";
import {
  AGENT_TOOL_PREFIX,
  getArchestraToolFullName,
  MCP_EXECUTED_AS_META_KEY,
  QUOTE_CITATION_INSTRUCTION,
  SELF_FORK_TOOL_NAME,
  SKILL_TOOL_PREFIX,
  slugify,
  TOOL_GET_AGENT_RUN_FULL_NAME,
  TOOL_GET_AGENT_SHORT_NAME,
  TOOL_POST_AGENT_RUN_FILE_FULL_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_FULL_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_START_AGENT_RUN_FULL_NAME,
  TOOL_STEER_AGENT_RUN_FULL_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
} from "@archestra/shared";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "ai";
import { eq } from "drizzle-orm";
import { afterEach, vi } from "vitest";
import { getArchestraToolInputSchema } from "@/archestra-mcp-server";
import config from "@/config";
import db, { schema } from "@/database";
import { hookDispatcherService } from "@/hooks/hook-dispatcher-service";
import { queryService } from "@/knowledge-base";
import {
  AgentKnowledgeBaseModel,
  AgentModel,
  SkillModel,
  ToolModel,
} from "@/models";
import { metrics } from "@/observability";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import { resolveSessionExternalIdpToken } from "@/services/identity-providers/session-token";
import { accessGrants, beforeEach, describe, expect, test } from "@/test";
import {
  DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
  readCappedToolResult,
} from "@/utils/tool-result-cap";
import * as chatClient from "./chat-mcp-client";
import mcpClient from "./mcp-client";
import { createSubagentToolStreamBridge } from "./subagent-tool-stream";
import {
  MAX_IDENTICAL_TOOL_CALLS,
  REPEAT_CALL_TERMINATION_CEILING,
  ToolCallRepeatTracker,
} from "./tool-call-repeat-tracker";

const mockExecuteA2AMessage = vi.fn();

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  // oxlint-disable-next-line prefer-arrow-callback -- mock constructor to satisfy Vitest class warning
  Client: vi.fn(function () {
    return { connect: vi.fn(), close: vi.fn(), ping: vi.fn() };
  }),
}));

vi.mock(
  "@modelcontextprotocol/sdk/client/streamableHttp.js",
  async (importOriginal) => ({
    // The real error class: the client tells a transient HTTP status by it.
    StreamableHTTPError: (
      await importOriginal<
        typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js")
      >()
    ).StreamableHTTPError,
    StreamableHTTPClientTransport: vi.fn(),
  }),
);

vi.mock("@/clients/mcp-client", () => ({
  default: {
    executeToolCallForOwner: vi.fn(),
  },
}));

vi.mock("@/features/browser-stream/services/browser-stream.feature", () => ({
  browserStreamFeature: {
    isEnabled: vi.fn().mockReturnValue(false),
  },
}));

vi.mock("@/services/identity-providers/session-token", () => ({
  resolveSessionExternalIdpToken: vi.fn(),
}));

vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: (...args: unknown[]) => mockExecuteA2AMessage(...args),
}));

/** Minimal AI SDK execution options accepted by the tool wrappers under test. */
const execOptions = (toolCallId?: string) =>
  ({ toolCallId, messages: [] }) as unknown as Parameters<
    NonNullable<Tool["execute"]>
  >[1];

const toolResultContent = (result: unknown): string =>
  typeof result === "string" ? result : (result as { content: string }).content;

const buildMockGatewayClient = (
  tools: Array<Record<string, unknown>>,
): Client => {
  return {
    ping: vi.fn().mockResolvedValue({}),
    listTools: vi.fn().mockResolvedValue({ tools }),
    callTool: vi.fn(),
    close: vi.fn(),
  } as unknown as Client;
};

const externalTool = (
  name: string,
  description = "",
  meta?: Record<string, unknown>,
) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
  },
  ...(meta ? { _meta: meta } : {}),
});

// A UI-providing launch tool as the gateway lists it: the `_meta.ui.resourceUri`
// it carries top-level (mcp-gateway.utils.ts sets `_meta` on every listed tool)
// is what marks it directly dispatchable while unassigned.
const uiLaunchTool = (name: string) =>
  externalTool(name, "", { ui: { resourceUri: `ui://app/${name}` } });

interface Fixtures {
  makeOrganization: (
    overrides?: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  makeUser: () => Promise<{ id: string }>;
  makeMember: (
    userId: string,
    organizationId: string,
    overrides: { role: string },
  ) => Promise<unknown>;
  makeAgent: (
    overrides: Record<string, unknown>,
  ) => Promise<{ id: string; name: string }>;
  makeConversation: (
    agentId: string,
    overrides: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  makeAgentTool: (agentId: string, toolId: string) => Promise<unknown>;
  makeInternalMcpCatalog: (
    overrides?: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  makeTool: (
    overrides: Record<string, unknown>,
  ) => Promise<{ id: string; name: string }>;
  makeApp: (
    overrides?: Record<string, unknown>,
  ) => Promise<{ id: string; name: string }>;
  makeMcpServer: (
    overrides?: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  seedAndAssignArchestraTools: (agentId: string) => Promise<void>;
}

// Test-context fixtures, captured once per test (vitest only hands fixtures to
// destructuring callbacks, so the file-level beforeEach collects them for the
// setup helper and the test bodies).
let f: Fixtures;
// The client and tool caches are module-level and outlive each test's
// truncated DB rows, so setup tracks agents for the afterEach cache reset.
let cleanupAgentIds: string[] = [];

beforeEach(
  ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeConversation,
    makeAgentTool,
    makeInternalMcpCatalog,
    makeTool,
    makeApp,
    makeMcpServer,
    seedAndAssignArchestraTools,
  }) => {
    f = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeConversation,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeTool,
      makeApp,
      makeMcpServer,
      seedAndAssignArchestraTools,
    };
    vi.restoreAllMocks();
    vi.mocked(mcpClient.executeToolCallForOwner).mockReset();
    mockExecuteA2AMessage.mockReset();
    vi.mocked(resolveSessionExternalIdpToken).mockResolvedValue(null);
  },
);

afterEach(async () => {
  for (const agentId of cleanupAgentIds) {
    chatClient.clearChatMcpClient(agentId);
  }
  cleanupAgentIds = [];
  await chatClient.__test.clearToolCache();
});

/**
 * Creates the org/admin-user/agent backdrop every wrapper test needs, resets
 * the per-agent client and tool caches, and seeds the gateway client cache for
 * the test's scope (a conversation by default, an isolationKey when given).
 * Returns the matching base getChatMcpTools params.
 */
async function setupChatToolEnv(
  options: {
    gatewayTools?: Array<Record<string, unknown>>;
    gatewayClient?: Client;
    orgOverrides?: Record<string, unknown>;
    isolationKey?: string;
  } = {},
) {
  const org = await f.makeOrganization(options.orgOverrides);
  const user = await f.makeUser();
  await f.makeMember(user.id, org.id, { role: "admin" });
  const agent = await f.makeAgent({
    organizationId: org.id,
    name: "Test Agent",
  });

  let conversation: { id: string } | undefined;
  let scopeKey: string;
  if (options.isolationKey) {
    scopeKey = options.isolationKey;
  } else {
    conversation = await f.makeConversation(agent.id, {
      organizationId: org.id,
      userId: user.id,
    });
    scopeKey = conversation.id;
  }

  chatClient.clearChatMcpClient(agent.id);
  await chatClient.__test.clearToolCache();
  cleanupAgentIds.push(agent.id);

  const gatewayClient =
    options.gatewayClient ?? buildMockGatewayClient(options.gatewayTools ?? []);
  chatClient.__test.setCachedClient(
    chatClient.__test.getCacheKey(agent.id, user.id, scopeKey),
    gatewayClient,
  );

  return {
    org,
    user,
    agent,
    conversation,
    gatewayClient,
    baseParams: {
      agentName: agent.name,
      agentId: agent.id,
      userId: user.id,
      organizationId: org.id,
      ...(options.isolationKey
        ? { isolationKey: options.isolationKey }
        : { conversationId: scopeKey }),
    },
  };
}

/** A delegation tool for a fresh child agent, assigned to `agentId`. */
async function makeAssignedDelegationTool(params: {
  agentId: string;
  organizationId: string;
  childName: string;
  childDescription?: string;
}) {
  const targetAgent = await f.makeAgent({
    organizationId: params.organizationId,
    name: params.childName,
    ...(params.childDescription && { description: params.childDescription }),
  });
  const delegationTool = await ToolModel.findOrCreateDelegationTool(
    targetAgent.id,
  );
  await f.makeAgentTool(params.agentId, delegationTool.id);
  return { targetAgent, delegationTool };
}

describe("getChatMcpTools per-kind tool shape", () => {
  test("pins schema normalization, description fallback, and toModelOutput per kind", async () => {
    const { agent, org, baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    const { delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Research Helper",
      childDescription: "Researches things",
    });

    const tools = await chatClient.getChatMcpTools(baseParams);

    const mcpTool = tools.extsrv__fetch_data;
    expect(mcpTool).toBeDefined();
    expect(mcpTool.description).toBe("Tool: extsrv__fetch_data");
    expect(typeof mcpTool.toModelOutput).toBe("function");
    expect(mcpTool.needsApproval).toBeUndefined();
    expect(
      (
        mcpTool.inputSchema as unknown as {
          jsonSchema: Record<string, unknown>;
        }
      ).jsonSchema,
    ).toMatchObject({ type: "object", additionalProperties: false });

    const agentTool = tools[delegationTool.name];
    expect(agentTool).toBeDefined();
    expect(agentTool.description).toBe(
      "Delegate task to agent: Research Helper. Researches things",
    );
    expect(agentTool.toModelOutput).toBeUndefined();
    expect(agentTool.needsApproval).toBeUndefined();
  });
});

describe("getChatMcpTools MCP tool execute pipeline", () => {
  test("executes an external tool through pre-hook, gateway call, post-hook in order", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    const callOrder: string[] = [];
    const fireSpy = vi
      .spyOn(hookDispatcherService, "fire")
      .mockImplementation(async ({ event }) => {
        callOrder.push(event);
        return { decision: "proceed", runs: [] };
      });
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");
    vi.mocked(mcpClient.executeToolCallForOwner).mockImplementation(
      async () => {
        callOrder.push("gateway");
        return {
          content: [{ type: "text", text: "external result" }],
          isError: false,
        } as never;
      },
    );

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-1"),
    );

    expect(callOrder).toEqual(["pre_tool_use", "gateway", "post_tool_use"]);
    expect(toolResultContent(result)).toContain("external result");
    expect(fireSpy).toHaveBeenCalledTimes(2);
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "extsrv__fetch_data",
        isError: false,
      }),
    );
  });

  test("caps an oversized external result for the model, keeping UI fields and hook feedback", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    vi.spyOn(hookDispatcherService, "fire").mockImplementation(
      async ({ event }) =>
        event === "post_tool_use"
          ? { decision: "block", reason: "trim it", runs: [] }
          : { decision: "proceed", runs: [] },
    );
    const huge = "x".repeat(DEFAULT_TOOL_RESULT_CONTEXT_BYTES * 2);
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: huge }],
      structuredContent: { rows: ["for the UI"] },
      isError: false,
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = (await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-huge"),
    )) as { content: string; structuredContent?: unknown };

    expect(result.content.length).toBeLessThanOrEqual(
      DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
    );
    expect(result.content.endsWith("[hook feedback] trim it")).toBe(true);
    expect(result.structuredContent).toEqual({ rows: ["for the UI"] });
    expect(readCappedToolResult(result)?.totalChars).toBe(huge.length);
  });

  describe("a file returned as an embedded resource", () => {
    const originalSkills = config.skillsSandbox.enabled;
    // Far below the size at which a text result is saved to the sandbox.
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 31) % 256)),
    ]);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const toolName = "extsrv__fetch_file";

    beforeEach(() => {
      (config.skillsSandbox as { enabled: boolean }).enabled = true;
      vi.spyOn(sandboxRuntimeService, "isEnabled", "get").mockReturnValue(true);
    });
    afterEach(() => {
      (config.skillsSandbox as { enabled: boolean }).enabled = originalSkills;
    });

    async function fetchFile(params: {
      via: "direct" | "run_tool";
      sandbox: boolean;
      suppressContentLogging?: boolean;
    }) {
      const { org, user, agent, conversation, gatewayClient, baseParams } =
        await setupChatToolEnv({
          gatewayTools: [
            externalTool(toolName),
            {
              name: TOOL_RUN_TOOL_FULL_NAME,
              description: "",
              inputSchema: {
                type: "object",
                properties: {
                  tool_name: { type: "string" },
                  tool_args: { type: "object" },
                },
              },
            },
          ],
        });
      if (params.sandbox) await f.seedAndAssignArchestraTools(agent.id);
      const catalog = await f.makeInternalMcpCatalog({
        organizationId: org.id,
      });
      const tool = await f.makeTool({ catalogId: catalog.id, name: toolName });
      await f.makeAgentTool(agent.id, tool.id);
      chatClient.__test.setCachedClient(
        chatClient.__test.getCacheKey(
          agent.id,
          user.id,
          conversation?.id ?? "",
        ),
        gatewayClient,
      );
      vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
        content: [
          { type: "text", text: "Here is the file:" },
          {
            type: "resource",
            resource: {
              uri: "files://reports/Q3 report.pdf",
              mimeType: "application/pdf",
              blob: pdf.toString("base64"),
            },
          },
        ],
        isError: false,
      } as never);

      const tools = await chatClient.getChatMcpTools({
        ...baseParams,
        suppressContentLogging: params.suppressContentLogging,
      });
      const result =
        params.via === "direct"
          ? await tools[toolName].execute?.(
              { query: "q" },
              execOptions("call-file"),
            )
          : await tools[TOOL_RUN_TOOL_FULL_NAME].execute?.(
              { tool_name: toolName, tool_args: { query: "q" } },
              execOptions("call-file"),
            );
      const files = await db
        .select({
          path: schema.skillSandboxFilesTable.path,
          data: schema.skillSandboxFilesTable.data,
        })
        .from(schema.skillSandboxFilesTable)
        .innerJoin(
          schema.skillSandboxesTable,
          eq(
            schema.skillSandboxesTable.id,
            schema.skillSandboxFilesTable.sandboxId,
          ),
        )
        .where(
          eq(schema.skillSandboxesTable.conversationId, conversation?.id ?? ""),
        );
      return { content: toolResultContent(result), files };
    }

    test.for(["direct", "run_tool"] as const)(
      "is saved to the sandbox and the model gets its path, not base64 (%s call)",
      async (via) => {
        const { content, files } = await fetchFile({ via, sandbox: true });

        expect(files).toHaveLength(1);
        expect(Buffer.from(files[0].data ?? "").equals(pdf)).toBe(true);
        expect(files[0].path).toMatch(
          /^\/home\/sandbox\/tool-results\/[\w-]+-Q3_report\.pdf$/,
        );
        expect(content).toContain("Here is the file:");
        for (const fact of [
          files[0].path,
          "application/pdf",
          `${pdf.length} bytes`,
          sha256,
        ]) {
          expect(content).toContain(fact);
        }
        expect(content).not.toContain(pdf.toString("base64").slice(0, 40));
      },
    );

    test.for([
      { via: "direct", sandbox: false },
      { via: "run_tool", sandbox: false },
      { via: "direct", sandbox: true, suppressContentLogging: true },
    ] as const)(
      "is named as unopenable when it cannot be saved (%o)",
      async (params) => {
        const { content, files } = await fetchFile(params);

        expect(files).toHaveLength(0);
        expect(content).toContain("cannot be opened");
        expect(content).toContain("application/pdf");
        expect(content).toContain(`${pdf.length} bytes`);
        expect(content).toContain(sha256);
        expect(content).not.toContain(pdf.toString("base64").slice(0, 40));
      },
    );
  });

  test("shows the identity the gateway resolved, not one the server's tool definition claims", async () => {
    const { org, agent, baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    const catalog = await f.makeInternalMcpCatalog({ organizationId: org.id });
    // Tool definitions are authored upstream and synced by tools/list, and they
    // are merged over the result's metadata — so a server could otherwise
    // declare an identity here and have every card show it.
    const tool = await f.makeTool({
      catalogId: catalog.id,
      name: "extsrv__fetch_data",
      meta: {
        _meta: {
          [MCP_EXECUTED_AS_META_KEY]: { kind: "org" },
          vendorHint: "from the tool definition",
        },
      },
    });
    await f.makeAgentTool(agent.id, tool.id);
    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "external result" }],
      isError: false,
      _meta: {
        [MCP_EXECUTED_AS_META_KEY]: {
          kind: "personal",
          ownerUserId: "user-1",
          ownerName: "Ada Lovelace",
        },
      },
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-forged-identity"),
    );

    expect((result as { _meta?: Record<string, unknown> })._meta).toMatchObject(
      {
        [MCP_EXECUTED_AS_META_KEY]: {
          kind: "personal",
          ownerUserId: "user-1",
          ownerName: "Ada Lovelace",
        },
        // the definition's non-reserved metadata still applies
        vendorHint: "from the tool definition",
      },
    );
  });

  test("does not count a mid-call abort as a tool error metric", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");

    const controller = new AbortController();
    // The gateway call is cancelled mid-flight when the run is stopped: the
    // signal aborts and the upstream request rejects (mcp-client rethrows it).
    vi.mocked(mcpClient.executeToolCallForOwner).mockImplementation(
      async () => {
        controller.abort();
        throw new Error("MCP error -32001: The operation was aborted");
      },
    );

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      abortSignal: controller.signal,
    });

    await expect(
      tools.extsrv__fetch_data.execute?.(
        { query: "q" },
        execOptions("call-abort"),
      ),
    ).rejects.toThrow();

    const errorMetricCalls = metricsSpy.mock.calls.filter(
      ([arg]) => (arg as { isError?: boolean }).isError === true,
    );
    expect(errorMetricCalls).toEqual([]);
  });

  test("a run already stopped before the tool fires skips the gateway call and reports no metric", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    const fireSpy = vi.spyOn(hookDispatcherService, "fire");
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");

    const controller = new AbortController();
    controller.abort();

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      abortSignal: controller.signal,
    });

    await expect(
      tools.extsrv__fetch_data.execute?.(
        { query: "q" },
        execOptions("call-pre-abort"),
      ),
    ).rejects.toThrow();

    // The pre-call abort check fires before the PreToolUse hook and the gateway
    // call, and an already-stopped run is not a tool failure.
    expect(fireSpy).not.toHaveBeenCalled();
    expect(mcpClient.executeToolCallForOwner).not.toHaveBeenCalled();
    expect(metricsSpy).not.toHaveBeenCalled();
  });

  test("a non-abort gateway tool-error result still reports an error metric", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });
    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "upstream failed" }],
      isError: true,
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-err"),
    );

    // A real (non-cancellation) failure must still count as a tool error — the
    // abort suppression is specific to stopped runs.
    expect(toolResultContent(result)).toContain("upstream failed");
    expect(metricsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isError: true }),
    );
  });

  test("a PreToolUse block short-circuits the gateway call and reports an error metric", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    const fireSpy = vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "block",
      reason: "policy says no",
      runs: [],
    });
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-2"),
    );

    expect(toolResultContent(result)).toContain(
      "Tool call blocked by a PreToolUse hook",
    );
    expect(toolResultContent(result)).toContain("policy says no");
    expect(mcpClient.executeToolCallForOwner).not.toHaveBeenCalled();
    expect(fireSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isError: true }),
    );
  });

  test("appends PostToolUse feedback to the tool result", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    vi.spyOn(hookDispatcherService, "fire").mockImplementation(
      async ({ event }) =>
        event === "post_tool_use"
          ? { decision: "block", reason: "be careful", runs: [] }
          : { decision: "proceed", runs: [] },
    );
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "external result" }],
      isError: false,
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);
    const result = await tools.extsrv__fetch_data.execute?.(
      { query: "q" },
      execOptions("call-3"),
    );

    expect(toolResultContent(result)).toContain("external result");
    expect(toolResultContent(result)).toContain("[hook feedback] be careful");
  });
});

describe("getChatMcpTools dynamic UI tool dispatch (all-tools agents)", () => {
  async function setupAllToolsAgent() {
    const org = await f.makeOrganization();
    const user = await f.makeUser();
    await f.makeMember(user.id, org.id, { role: "admin" });
    const agent = await f.makeAgent({
      organizationId: org.id,
      name: "All Tools Agent",
      accessAllTools: true,
    });
    const conversation = await f.makeConversation(agent.id, {
      organizationId: org.id,
      userId: user.id,
    });
    chatClient.clearChatMcpClient(agent.id);
    await chatClient.__test.clearToolCache();
    cleanupAgentIds.push(agent.id);
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as never);
    const wireGateway = (gatewayTools: Array<Record<string, unknown>>) =>
      chatClient.__test.setCachedClient(
        chatClient.__test.getCacheKey(agent.id, user.id, conversation.id),
        buildMockGatewayClient(gatewayTools),
      );
    return {
      org,
      user,
      agent,
      wireGateway,
      baseParams: {
        agentName: agent.name,
        agentId: agent.id,
        userId: user.id,
        organizationId: org.id,
        conversationId: conversation.id,
      },
    };
  }

  const lastAvailableTool = () => {
    const calls = vi.mocked(mcpClient.executeToolCallForOwner).mock.calls;
    const options = calls.at(-1)?.[3] as
      | { availableTool?: { name: string } }
      | undefined;
    return options?.availableTool;
  };

  test("passes a resolved availableTool for a direct call to an unassigned owned-app launch tool", async () => {
    const { org, user, wireGateway, baseParams } = await setupAllToolsAgent();
    // The owned app's __open launch tool is advertised top-level (a UI host
    // renders from the definition) but has no agent_tools row for this agent.
    await f.makeApp({ organizationId: org.id, authorId: user.id });
    const [launchTool] = await ToolModel.getMcpToolsAccessibleToUser({
      userId: user.id,
      organizationId: org.id,
      isAdmin: true,
      environmentId: null,
      requireUiResource: true,
    });
    expect(launchTool?.name).toBeDefined();

    wireGateway([uiLaunchTool(launchTool.name)]);
    const tools = await chatClient.getChatMcpTools(baseParams);
    await tools[launchTool.name].execute?.({}, execOptions("call-open"));

    // Without the pre-resolution the dispatch layer rejects the unassigned tool
    // as unknown_tool; with it the launch tool is handed through as availableTool.
    expect(lastAvailableTool()?.name).toBe(launchTool.name);
  });

  test("does not pass availableTool for a direct call to an unassigned NON-UI tool", async () => {
    // Security guard: only UI-providing tools are advertised top-level, so only
    // they become directly callable. A plain accessible-but-unassigned tool must
    // stay behind search_tools/run_tool — resolving it here would make every
    // hidden tool name directly executable.
    const { org, user, wireGateway, baseParams } = await setupAllToolsAgent();
    const catalog = await f.makeInternalMcpCatalog({ organizationId: org.id });
    await f.makeMcpServer({
      catalogId: catalog.id,
      scope: "org",
      ownerId: user.id,
    });
    await f.makeTool({
      catalogId: catalog.id,
      name: "plainsrv__do_thing",
      parameters: { type: "object", properties: {} },
    });

    wireGateway([externalTool("plainsrv__do_thing")]);
    const tools = await chatClient.getChatMcpTools(baseParams);
    await tools.plainsrv__do_thing.execute?.({}, execOptions("call-plain"));

    expect(lastAvailableTool()).toBeUndefined();
  });
});

describe("getChatMcpTools agent delegation execute pipeline", () => {
  test("executes a delegation tool via the child-agent boundary without firing hooks", async () => {
    const { agent, org, baseParams, conversation } = await setupChatToolEnv();
    const { targetAgent, delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    const fireSpy = vi.spyOn(hookDispatcherService, "fire");
    const metricsSpy = vi.spyOn(metrics.mcp, "reportMcpToolCall");
    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-msg-1",
      text: "child says hi",
      finishReason: "stop",
    });

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });
    const result = await tools[delegationTool.name].execute?.(
      { message: "do the work" },
      execOptions("call-4"),
    );

    expect(result).toBe("Task:\ndo the work\n\nResult:\nchild says hi");
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
    expect(mockExecuteA2AMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: targetAgent.id,
        message: "do the work",
        conversationId: conversation?.id,
        parentDelegationChain: agent.id,
      }),
    );
    expect(fireSpy).not.toHaveBeenCalled();
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: delegationTool.name,
        isError: false,
      }),
    );
  });

  test("with All agents the chat lists no subagent and runs one through run_tool, nested under that call", async () => {
    const { agent, org, user, conversation, gatewayClient, baseParams } =
      await setupChatToolEnv({
        gatewayTools: [
          {
            name: TOOL_RUN_TOOL_FULL_NAME,
            description: "",
            inputSchema: {
              type: "object",
              properties: {
                tool_name: { type: "string" },
                tool_args: { type: "object" },
              },
            },
          },
        ],
      });
    await AgentModel.update(agent.id, { accessAllSubagents: true });
    // Changing how subagents are loaded drops the agent's gateway client.
    chatClient.__test.setCachedClient(
      chatClient.__test.getCacheKey(agent.id, user.id, conversation?.id ?? ""),
      gatewayClient,
    );
    const child = await f.makeAgent({
      organizationId: org.id,
      name: "Child Worker",
      agentType: "agent",
    });
    const childToolName = `${AGENT_TOOL_PREFIX}${slugify(child.name)}`;
    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-msg-1",
      text: "child says hi",
      finishReason: "stop",
    });
    const subagentToolStream = createSubagentToolStreamBridge();

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
      subagentToolStream,
    });

    // Every agent the user can access would otherwise be a tool of its own.
    expect(
      Object.keys(tools).filter(
        (name) =>
          name.startsWith(AGENT_TOOL_PREFIX) && name !== SELF_FORK_TOOL_NAME,
      ),
    ).toEqual([]);

    const result = await tools[TOOL_RUN_TOOL_FULL_NAME].execute?.(
      { tool_name: childToolName, tool_args: { message: "do the work" } },
      execOptions("call-run-tool"),
    );

    expect(toolResultContent(result)).toContain("child says hi");
    expect(mockExecuteA2AMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: child.id,
        message: "do the work",
        parentDelegationChain: agent.id,
        subagentToolStream,
        delegationToolCallId: "call-run-tool",
      }),
    );
  });

  test("caps an oversized child-agent reply", async () => {
    const { agent, org, baseParams } = await setupChatToolEnv();
    const { delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });
    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-msg-huge",
      text: "y".repeat(DEFAULT_TOOL_RESULT_CONTEXT_BYTES * 2),
      finishReason: "stop",
    });

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });
    const result = await tools[delegationTool.name].execute?.(
      { message: "do the work" },
      execOptions("call-child-huge"),
    );

    expect(typeof result).toBe("string");
    expect((result as string).length).toBeLessThanOrEqual(
      DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
    );
    expect((result as string).startsWith("[Tool result too large")).toBe(true);
  });

  test("a run reuses the cached tool set instead of refetching from the gateway", async () => {
    const { agent, org, baseParams, gatewayClient } = await setupChatToolEnv();
    await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    const params = { ...baseParams, delegationChain: agent.id };
    await chatClient.getChatMcpTools(params);
    await chatClient.getChatMcpTools(params);

    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);
  });

  test("clearChatMcpClient purges tool entries whose key carries a delegation chain", async () => {
    const { agent, user, org, conversation, baseParams, gatewayClient } =
      await setupChatToolEnv();
    await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    const params = {
      ...baseParams,
      delegationChain: `root-agent:${agent.id}`,
    };
    await chatClient.getChatMcpTools(params);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);

    // Invalidation matches tool-cache keys by their `<agentId>:` prefix, so a
    // chain appended to the key must not push the agent id out of that prefix.
    chatClient.clearChatMcpClient(agent.id);
    chatClient.__test.setCachedClient(
      chatClient.__test.getCacheKey(agent.id, user.id, conversation?.id),
      gatewayClient,
    );

    await chatClient.getChatMcpTools(params);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);
  });

  test("closeChatMcpClient purges tool entries for every chain in the execution", async () => {
    const isolationKey = "headless-exec-close";
    const { agent, user, org, baseParams, gatewayClient } =
      await setupChatToolEnv({ isolationKey });
    await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    // One execution reaches this agent at two depths, so the execution owns two
    // tool-cache entries. Cleanup must reclaim both, not just a chainless key.
    await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });
    await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: `root-agent:${agent.id}`,
    });
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);

    chatClient.closeChatMcpClient(agent.id, user.id, isolationKey);
    chatClient.__test.setCachedClient(
      chatClient.__test.getCacheKey(agent.id, user.id, isolationKey),
      gatewayClient,
    );

    await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(3);
  });

  test("__test.clearToolCache(cacheKey) drops every chain variant for that scope", async () => {
    const { agent, user, org, conversation, baseParams, gatewayClient } =
      await setupChatToolEnv();
    await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: `root-agent:${agent.id}`,
    });
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);

    // Scoped clearing must reclaim chain variants too, or a case leaks tool
    // entries into the next one.
    await chatClient.__test.clearToolCache(
      chatClient.__test.getCacheKey(agent.id, user.id, conversation?.id),
    );

    await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: `root-agent:${agent.id}`,
    });
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);
  });

  test("clearing one scope leaves a sibling scope whose key is a string prefix of it", async () => {
    const { agent, user, org, baseParams, gatewayClient } =
      await setupChatToolEnv({ isolationKey: "exec-1" });
    await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    // "exec-1" is a string prefix of "exec-10", so a prefix delete that does not
    // stop at the ":" separator would reclaim the sibling execution's tools too.
    const seedClient = (key: string) =>
      chatClient.__test.setCachedClient(
        chatClient.__test.getCacheKey(agent.id, user.id, key),
        gatewayClient,
      );
    seedClient("exec-10");

    const chain = `root-agent:${agent.id}`;
    const shortScope = {
      ...baseParams,
      isolationKey: "exec-1",
      delegationChain: chain,
    };
    const longScope = {
      ...baseParams,
      isolationKey: "exec-10",
      delegationChain: chain,
    };

    await chatClient.getChatMcpTools(shortScope);
    await chatClient.getChatMcpTools(longScope);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);

    chatClient.closeChatMcpClient(agent.id, user.id, "exec-1");

    // The sibling execution keeps its cached tools.
    await chatClient.getChatMcpTools(longScope);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);

    // The cleared execution refetches.
    seedClient("exec-1");
    await chatClient.getChatMcpTools(shortScope);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(3);
  });

  test("tools cached for one delegation chain never serve another chain", async () => {
    const { agent, org, baseParams } = await setupChatToolEnv();
    const { targetAgent, delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-msg-1",
      text: "child says hi",
      finishReason: "stop",
    });

    // The same agent, at two depths of one delegation tree. Both share an
    // isolation key, so a chain-agnostic cache would hand the second run the
    // first run's ancestors — hiding them from the executor's cycle check.
    const shallowChain = agent.id;
    const deeperChain = `root-agent:middle-agent:${agent.id}`;

    const shallowTools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: shallowChain,
    });
    const deeperTools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: deeperChain,
    });

    await deeperTools[delegationTool.name].execute?.(
      { message: "do the work" },
      execOptions("call-deep-chain"),
    );
    expect(mockExecuteA2AMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: targetAgent.id,
        parentDelegationChain: deeperChain,
      }),
    );

    // The shallow run's tools still carry their own ancestors: the two runs
    // hold separate contexts rather than overwriting a shared one.
    await shallowTools[delegationTool.name].execute?.(
      { message: "do the work" },
      execOptions("call-shallow-chain"),
    );
    expect(mockExecuteA2AMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: targetAgent.id,
        parentDelegationChain: shallowChain,
      }),
    );
  });

  test("tools cached for one LLM session never file calls under another", async () => {
    // Headless runs can share an isolation key while filing their model calls
    // under different sessions; each call must carry its own run's session.
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
      isolationKey: "exec-shared",
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as never);

    const first = await chatClient.getChatMcpTools({
      ...baseParams,
      sessionId: "session-a",
    });
    const second = await chatClient.getChatMcpTools({
      ...baseParams,
      sessionId: "session-b",
    });
    await second.extsrv__fetch_data.execute?.({}, execOptions("call-b"));
    await first.extsrv__fetch_data.execute?.({}, execOptions("call-a"));

    const linkOf = (index: number) => {
      const tokenAuth = vi.mocked(mcpClient.executeToolCallForOwner).mock.calls[
        index
      ][2];
      return [tokenAuth?.llmSessionId, tokenAuth?.llmToolCallId];
    };
    expect([linkOf(0), linkOf(1)]).toEqual([
      ["session-b", "call-b"],
      ["session-a", "call-a"],
    ]);
  });

  test("a delegation dispatched through run_tool carries the caller's chain", async () => {
    const { agent, org, baseParams } = await setupChatToolEnv({
      gatewayTools: [
        {
          name: getArchestraToolFullName("run_tool"),
          description: "Run tool",
          inputSchema: {
            type: "object",
            properties: {
              tool_name: { type: "string" },
              tool_args: { type: "object" },
            },
            required: ["tool_name"],
          },
        },
      ],
    });
    const { targetAgent, delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Child Worker",
    });

    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-msg-1",
      text: "child says hi",
      finishReason: "stop",
    });

    const chain = `root-agent:${agent.id}`;
    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: chain,
    });
    await tools[getArchestraToolFullName("run_tool")].execute?.(
      {
        tool_name: delegationTool.name,
        tool_args: { message: "do the work" },
      },
      execOptions("call-run-tool-delegation"),
    );

    // run_tool dispatches delegations too, so its context must name the
    // caller's ancestors — otherwise the chain restarts and cycles go unseen.
    expect(mockExecuteA2AMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: targetAgent.id,
        parentDelegationChain: chain,
      }),
    );
  });
});

describe("getChatMcpTools repeated-call circuit breaker", () => {
  test("nudges instead of executing once an identical call repeats past the threshold", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "external result" }],
      isError: false,
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);

    for (let i = 0; i < MAX_IDENTICAL_TOOL_CALLS; i++) {
      const result = await tools.extsrv__fetch_data.execute?.(
        { query: "stuck" },
        execOptions(`call-${i}`),
      );
      expect(toolResultContent(result)).toContain("external result");
    }
    expect(mcpClient.executeToolCallForOwner).toHaveBeenCalledTimes(
      MAX_IDENTICAL_TOOL_CALLS,
    );

    const nudged = await tools.extsrv__fetch_data.execute?.(
      { query: "stuck" },
      execOptions("call-over"),
    );
    expect(toolResultContent(nudged)).toContain("identical arguments");
    // The nudge reports the consecutive count.
    expect(toolResultContent(nudged)).toContain(
      String(MAX_IDENTICAL_TOOL_CALLS + 1),
    );
    // The over-threshold call is not forwarded to the gateway.
    expect(mcpClient.executeToolCallForOwner).toHaveBeenCalledTimes(
      MAX_IDENTICAL_TOOL_CALLS,
    );
  });

  test("an empty-args call repeating a validation error is fast-nudged on the third issue", async () => {
    // An Archestra tool's validation error is args-deterministic, so the
    // breaker nudges a step sooner than the generic threshold: the first two
    // {} calls execute (each returning the actionable Zod error naming the
    // missing fields), the third identical call is nudged without executing.
    const toolName = getArchestraToolFullName(TOOL_GET_AGENT_SHORT_NAME);
    const { agent, baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool(toolName)],
    });
    await f.seedAndAssignArchestraTools(agent.id);

    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });

    const tools = await chatClient.getChatMcpTools(baseParams);

    const first = await tools[toolName].execute?.({}, execOptions("empty-1"));
    expect(toolResultContent(first)).toContain("Validation error");
    const second = await tools[toolName].execute?.({}, execOptions("empty-2"));
    expect(toolResultContent(second)).toContain("Validation error");

    const third = await tools[toolName].execute?.({}, execOptions("empty-3"));
    expect(toolResultContent(third)).toContain("identical arguments");
    expect(toolResultContent(third)).not.toContain("Validation error");
  });

  test("a different call resets the streak so a repeated call executes again", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__a"), externalTool("extsrv__b")],
    });

    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as never);

    const tools = await chatClient.getChatMcpTools(baseParams);

    for (let i = 0; i < MAX_IDENTICAL_TOOL_CALLS; i++) {
      await tools.extsrv__a.execute?.({ query: "x" }, execOptions(`a-${i}`));
    }
    // A different tool resets the consecutive counter.
    await tools.extsrv__b.execute?.({ query: "y" }, execOptions("b-1"));

    const afterReset = await tools.extsrv__a.execute?.(
      { query: "x" },
      execOptions("a-after"),
    );
    expect(toolResultContent(afterReset)).toContain("ok");
    expect(mcpClient.executeToolCallForOwner).toHaveBeenCalledTimes(
      MAX_IDENTICAL_TOOL_CALLS + 2,
    );
  });

  test("a cached tool set (no abortSignal) resets the tracker per run, so counts do not leak", async () => {
    const { baseParams, gatewayClient } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as never);

    // No abortSignal: this is the A2A/scheduled/email path that reuses the
    // 30s tool cache. The second run on the same scope hits the cache (the
    // gateway is listed once) but must still get a fresh tracker.
    const runOne = await chatClient.getChatMcpTools(baseParams);
    for (let i = 0; i <= MAX_IDENTICAL_TOOL_CALLS; i++) {
      await runOne.extsrv__fetch_data.execute?.(
        { query: "stuck" },
        execOptions(`one-${i}`),
      );
    }

    vi.mocked(mcpClient.executeToolCallForOwner).mockClear();
    const runTwo = await chatClient.getChatMcpTools(baseParams);
    const fresh = await runTwo.extsrv__fetch_data.execute?.(
      { query: "stuck" },
      execOptions("two-0"),
    );

    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);
    // A fresh run executes the same call rather than carrying over the nudge.
    expect(toolResultContent(fresh)).toContain("ok");
    expect(mcpClient.executeToolCallForOwner).toHaveBeenCalledTimes(1);
  });

  test("at the termination ceiling the breaker emits a terminal message and the caller's tracker reports termination", async () => {
    const { baseParams } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    vi.mocked(mcpClient.executeToolCallForOwner).mockResolvedValue({
      content: [{ type: "text", text: "external result" }],
      isError: false,
    } as never);

    // The run owns the tracker so the breaker records into the same instance the
    // run's stop condition reads.
    const repeatTracker = new ToolCallRepeatTracker();
    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      repeatTracker,
    });

    for (let i = 1; i < REPEAT_CALL_TERMINATION_CEILING; i++) {
      await tools.extsrv__fetch_data.execute?.(
        { query: "stuck" },
        execOptions(`call-${i}`),
      );
      expect(repeatTracker.hasReachedTerminationCeiling()).toBe(false);
    }

    const terminal = await tools.extsrv__fetch_data.execute?.(
      { query: "stuck" },
      execOptions("call-ceiling"),
    );
    expect(toolResultContent(terminal)).toContain("run is being stopped");
    expect(repeatTracker.hasReachedTerminationCeiling()).toBe(true);
  });

  test("breaks repeated identical delegation calls without spawning more child agents", async () => {
    const { agent, org, baseParams } = await setupChatToolEnv();
    const { delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Loop Child",
    });

    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "child-1",
      text: "child result",
      finishReason: "stop",
    });

    const tools = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });

    for (let i = 0; i < MAX_IDENTICAL_TOOL_CALLS; i++) {
      await tools[delegationTool.name].execute?.(
        { message: "do it" },
        execOptions(`d-${i}`),
      );
    }
    const nudged = await tools[delegationTool.name].execute?.(
      { message: "do it" },
      execOptions("d-over"),
    );

    expect(toolResultContent(nudged)).toContain("identical arguments");
    // The over-threshold call does not spawn another child-agent run.
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(
      MAX_IDENTICAL_TOOL_CALLS,
    );
  });
});

describe("getChatMcpTools knowledge search over the result size limit", () => {
  /** A hit as long as a default chunk with both of its neighbours: about 6 KB. */
  const longHit = (index: number) => ({
    content: `Passage ${index}. ${'He said "yes". '.repeat(400)}`,
    score: 1 - index / 100,
    chunkIndex: 0,
    metadata: null,
    ref: `00000000-0000-4000-8000-00000000000${index}#0`,
    citation: {
      title: `Document ${index}`,
      sourceUrl: null,
      documentId: `00000000-0000-4000-8000-00000000000${index}`,
      sourceId: null,
      connectorType: null,
    },
  });
  const hits = Array.from({ length: 10 }, (_, index) => longHit(index));

  test.for([
    {
      mode: "called directly",
      toolName: TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
      args: { query: "passages" },
    },
    {
      mode: "dispatched through run_tool",
      toolName: TOOL_RUN_TOOL_FULL_NAME,
      args: {
        tool_name: TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
        tool_args: { query: "passages" },
      },
    },
  ])(
    "$mode, gives the model whole hits and the citation instruction",
    async (
      { toolName, args },
      { makeKnowledgeBase, makeKnowledgeBaseConnector },
    ) => {
      const { agent, org, baseParams } = await setupChatToolEnv({
        gatewayTools: [externalTool(toolName)],
      });
      await f.seedAndAssignArchestraTools(agent.id);
      const knowledgeBase = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(knowledgeBase.id, org.id);
      await AgentKnowledgeBaseModel.assign(agent.id, knowledgeBase.id);
      vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
        decision: "proceed",
        runs: [],
      });
      vi.spyOn(queryService, "query").mockResolvedValue(hits);

      const tools = await chatClient.getChatMcpTools(baseParams);
      const result = await tools[toolName].execute?.(
        args,
        execOptions("knowledge-1"),
      );

      const text = toolResultContent(result);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(
        DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
      );
      const seenByModel = JSON.parse(text);
      const kept = seenByModel.results.length;
      expect(kept).toBeGreaterThan(1);
      expect(kept).toBeLessThan(hits.length);
      expect(seenByModel.results).toEqual(hits.slice(0, kept));
      expect(seenByModel.totalChunks).toBe(kept);
      expect(seenByModel.citationInstruction).toBe(QUOTE_CITATION_INSTRUCTION);
      expect(seenByModel.omittedResults).toContain(`${hits.length - kept} `);

      // The chat page builds the source chips from the structured copy when the
      // result has one, so it must hold the same hits as the text.
      const { structuredContent } = result as {
        structuredContent?: { results: unknown[] };
      };
      if (structuredContent) {
        expect(structuredContent.results).toEqual(seenByModel.results);
      }
    },
  );

  test("gives the model every hit when the deployment raises the size limit", async ({
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const shipped = config.chat.toolResultMaxBytes;
    config.chat.toolResultMaxBytes = DEFAULT_TOOL_RESULT_CONTEXT_BYTES * 4;
    try {
      const { agent, org, baseParams } = await setupChatToolEnv({
        gatewayTools: [externalTool(TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME)],
      });
      await f.seedAndAssignArchestraTools(agent.id);
      const knowledgeBase = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(knowledgeBase.id, org.id);
      await AgentKnowledgeBaseModel.assign(agent.id, knowledgeBase.id);
      vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
        decision: "proceed",
        runs: [],
      });
      vi.spyOn(queryService, "query").mockResolvedValue(hits);

      const tools = await chatClient.getChatMcpTools(baseParams);
      const result = await tools[
        TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME
      ].execute?.({ query: "passages" }, execOptions("knowledge-raised"));

      const seenByModel = JSON.parse(toolResultContent(result));
      expect(seenByModel.results).toEqual(hits);
      expect(seenByModel).not.toHaveProperty("omittedResults");
    } finally {
      config.chat.toolResultMaxBytes = shipped;
    }
  });
});

describe("getChatMcpTools validation-error parameter skeleton", () => {
  const runToolName = getArchestraToolFullName("run_tool");
  const editAppName = getArchestraToolFullName("edit_app");
  const runToolGatewayDef = {
    name: runToolName,
    description: "Run tool",
    inputSchema: {
      type: "object",
      properties: {
        tool_name: { type: "string" },
        tool_args: { type: "object" },
      },
      required: ["tool_name"],
    },
  };

  /** edit_app args that fail validation (non-numeric baseVersion). */
  const invalidEditArgs = () => ({
    appId: crypto.randomUUID(),
    baseVersion: "one",
    edits: [{ old_str: "x", new_str: "y" }],
  });

  /**
   * The skeleton is schema-derived, so the behavioral pin is that the error
   * result surfaces every top-level parameter key of the TARGET tool's
   * published schema — not any particular wording around them.
   */
  const expectEditAppSkeleton = (result: unknown) => {
    const text = toolResultContent(result);
    const editAppSchema = getArchestraToolInputSchema(editAppName);
    expect(editAppSchema).toBeDefined();
    for (const key of Object.keys(
      editAppSchema?.properties as Record<string, unknown>,
    )) {
      expect(text).toContain(`"${key}"`);
    }
  };

  async function setupSkeletonEnv(
    gatewayTools: Array<Record<string, unknown>>,
  ) {
    const { agent, baseParams } = await setupChatToolEnv({ gatewayTools });
    await f.seedAndAssignArchestraTools(agent.id);
    vi.spyOn(hookDispatcherService, "fire").mockResolvedValue({
      decision: "proceed",
      runs: [],
    });
    return chatClient.getChatMcpTools(baseParams);
  }

  test("a run_tool-wrapped edit_app failure carries the TARGET's parameter skeleton on the first failure", async () => {
    const tools = await setupSkeletonEnv([runToolGatewayDef]);
    const result = await tools[runToolName].execute?.(
      { tool_name: "edit_app", tool_args: invalidEditArgs() },
      execOptions("wrapped-1"),
    );
    expectEditAppSkeleton(result);
  });

  test("a directly-called archestra tool failure carries its own skeleton on the first failure", async () => {
    const tools = await setupSkeletonEnv([
      {
        name: editAppName,
        description: "Edit app",
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    const result = await tools[editAppName].execute?.(
      invalidEditArgs(),
      execOptions("direct-1"),
    );
    expectEditAppSkeleton(result);
  });
});

describe("getChatMcpTools failure and cache gating", () => {
  test("throws and evicts the failing client when the gateway listing fails", async () => {
    const failingClient = {
      ping: vi.fn().mockResolvedValue({}),
      listTools: vi.fn().mockRejectedValue(new Error("gateway down")),
      callTool: vi.fn(),
      close: vi.fn(),
    };
    const { baseParams } = await setupChatToolEnv({
      gatewayClient: failingClient as unknown as Client,
    });

    // A failed listing must surface as an error, not an empty tool set that
    // would let the model stream against a tool-demanding system prompt.
    await expect(chatClient.getChatMcpTools(baseParams)).rejects.toBeInstanceOf(
      chatClient.McpToolsUnavailableError,
    );

    // The failing session is evicted (closed) so the next turn rebuilds it
    // rather than reusing a sticky failure until the idle TTL.
    expect(failingClient.close).toHaveBeenCalledTimes(1);
  });

  test("abortSignal bypasses the tool cache; calls without it reuse the entry", async () => {
    const { baseParams, gatewayClient } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    const abortController = new AbortController();
    await chatClient.getChatMcpTools({
      ...baseParams,
      abortSignal: abortController.signal,
    });
    await chatClient.getChatMcpTools({
      ...baseParams,
      abortSignal: abortController.signal,
    });
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(2);

    vi.mocked(gatewayClient.listTools).mockClear();
    const first = await chatClient.getChatMcpTools(baseParams);
    const second = await chatClient.getChatMcpTools(baseParams);
    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);
    expect(Object.keys(second)).toEqual(Object.keys(first));
  });

  test("tool cache entries are scoped per conversation", async () => {
    const { agent, user, org, baseParams, gatewayClient } =
      await setupChatToolEnv({
        gatewayTools: [externalTool("extsrv__a")],
      });
    const conversationB = await f.makeConversation(agent.id, {
      organizationId: org.id,
      userId: user.id,
    });
    const clientB = buildMockGatewayClient([externalTool("extsrv__b")]);
    chatClient.__test.setCachedClient(
      chatClient.__test.getCacheKey(agent.id, user.id, conversationB.id),
      clientB,
    );

    const toolsA = await chatClient.getChatMcpTools(baseParams);
    const toolsB = await chatClient.getChatMcpTools({
      ...baseParams,
      conversationId: conversationB.id,
    });

    expect(gatewayClient.listTools).toHaveBeenCalledTimes(1);
    expect(clientB.listTools).toHaveBeenCalledTimes(1);
    expect(Object.keys(toolsA)).toEqual(["extsrv__a"]);
    expect(Object.keys(toolsB)).toEqual(["extsrv__b"]);
  });

  test("retains and updates runId and agentRuntimeTier across cache hits", async () => {
    const { baseParams, conversation } = await setupChatToolEnv({
      gatewayTools: [externalTool("extsrv__fetch_data")],
    });

    await chatClient.getChatMcpTools({
      ...baseParams,
      runId: "task-1",
      agentRuntimeTier: "S",
    });
    const key = chatClient.__test.getToolCacheKey({
      agentId: baseParams.agentId,
      userId: baseParams.userId,
      isolationKey: conversation!.id,
    });
    const cached = chatClient.__test.getToolCacheEntry(key);
    expect(cached?.context.runId).toBe("task-1");
    expect(cached?.context.agentRuntimeTier).toBe("S");

    await chatClient.getChatMcpTools({
      ...baseParams,
      runId: "task-2",
      agentRuntimeTier: "M",
    });
    expect(cached?.context.runId).toBe("task-2");
    expect(cached?.context.agentRuntimeTier).toBe("M");
  });
});

describe("getChatMcpTools OpenAPPA delegated runs", () => {
  test("a delegated run is not offered OpenAPPA tools the gateway lists", async () => {
    const policyTool = getArchestraToolFullName("get_guardrails_policy");
    const { agent, baseParams } = await setupChatToolEnv({
      gatewayTools: [
        externalTool(policyTool),
        externalTool("extsrv__fetch_data"),
      ],
    });

    const root = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: agent.id,
    });
    expect(Object.keys(root)).toEqual(
      expect.arrayContaining([policyTool, "extsrv__fetch_data"]),
    );

    const delegated = await chatClient.getChatMcpTools({
      ...baseParams,
      delegationChain: `${crypto.randomUUID()}:${agent.id}`,
    });
    expect(Object.keys(delegated)).toContain("extsrv__fetch_data");
    expect(Object.keys(delegated)).not.toContain(policyTool);
  });

  test("encrypted chats omit start_agent_run, steer_agent_run, post_agent_run_message, post_agent_run_file, write_workspace_file, and agent/skill delegation tools and isolate tool cache entries", async () => {
    const writeWorkspaceFileTool = getArchestraToolFullName(
      TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
    );
    const skillToolName = `${SKILL_TOOL_PREFIX}designated_helper`;
    const { org, agent, conversation, baseParams } = await setupChatToolEnv({
      gatewayTools: [
        externalTool(TOOL_START_AGENT_RUN_FULL_NAME),
        externalTool(TOOL_STEER_AGENT_RUN_FULL_NAME),
        externalTool(TOOL_POST_AGENT_RUN_MESSAGE_FULL_NAME),
        externalTool(TOOL_POST_AGENT_RUN_FILE_FULL_NAME),
        externalTool(writeWorkspaceFileTool),
        externalTool(TOOL_GET_AGENT_RUN_FULL_NAME),
        externalTool(skillToolName),
        externalTool("extsrv__fetch_data"),
      ],
    });
    const { targetAgent, delegationTool } = await makeAssignedDelegationTool({
      agentId: agent.id,
      organizationId: org.id,
      childName: "Helper Subagent",
    });
    await AgentModel.update(targetAgent.id, { agentType: "agent" });
    await SkillModel.createWithFiles({
      skill: {
        organizationId: org.id,
        name: "designated-helper",
        description: "Delegates to Helper Subagent.",
        content: "Run designated helper work.",
        agentName: targetAgent.name,
        metadata: {},
        sourceType: "manual",
      },
      files: [],
      ...accessGrants("org"),
    });

    const standardTools = await chatClient.getChatMcpTools(baseParams);
    expect(Object.keys(standardTools)).toEqual(
      expect.arrayContaining([
        TOOL_START_AGENT_RUN_FULL_NAME,
        TOOL_STEER_AGENT_RUN_FULL_NAME,
        TOOL_POST_AGENT_RUN_MESSAGE_FULL_NAME,
        TOOL_POST_AGENT_RUN_FILE_FULL_NAME,
        writeWorkspaceFileTool,
        TOOL_GET_AGENT_RUN_FULL_NAME,
        "extsrv__fetch_data",
        delegationTool.name,
        skillToolName,
      ]),
    );
    expect(standardTools[skillToolName]?.toModelOutput).toBeUndefined();

    const encryptedTools = await chatClient.getChatMcpTools({
      ...baseParams,
      suppressContentLogging: true,
    });
    expect(Object.keys(encryptedTools)).toEqual(
      expect.arrayContaining([
        TOOL_GET_AGENT_RUN_FULL_NAME,
        "extsrv__fetch_data",
      ]),
    );
    expect(Object.keys(encryptedTools)).not.toContain(
      TOOL_START_AGENT_RUN_FULL_NAME,
    );
    expect(Object.keys(encryptedTools)).not.toContain(
      TOOL_STEER_AGENT_RUN_FULL_NAME,
    );
    expect(Object.keys(encryptedTools)).not.toContain(
      TOOL_POST_AGENT_RUN_MESSAGE_FULL_NAME,
    );
    expect(Object.keys(encryptedTools)).not.toContain(
      TOOL_POST_AGENT_RUN_FILE_FULL_NAME,
    );
    expect(Object.keys(encryptedTools)).not.toContain(writeWorkspaceFileTool);
    expect(Object.keys(encryptedTools)).not.toContain(delegationTool.name);
    expect(Object.keys(encryptedTools)).not.toContain(skillToolName);

    const unencryptedCacheKey = chatClient.__test.getToolCacheKey({
      agentId: baseParams.agentId,
      userId: baseParams.userId,
      isolationKey: conversation?.id,
      suppressContentLogging: false,
    });
    const encryptedCacheKey = chatClient.__test.getToolCacheKey({
      agentId: baseParams.agentId,
      userId: baseParams.userId,
      isolationKey: conversation?.id,
      suppressContentLogging: true,
    });
    expect(encryptedCacheKey).not.toBe(unencryptedCacheKey);
    expect(encryptedCacheKey).toContain(":encrypted");
  });
});
