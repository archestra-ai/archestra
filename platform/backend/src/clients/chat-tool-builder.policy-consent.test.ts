import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, test } from "vitest";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { buildMcpGatewayTool, type ChatToolContext } from "./chat-tool-builder";
import { ToolCallRepeatTracker } from "./tool-call-repeat-tracker";

const propose = archestraMcpBranding.getToolName(
  "propose_guardrails_server_rules_change",
);
const preview = archestraMcpBranding.getToolName(
  "preview_guardrails_server_rules_change",
);
const save = archestraMcpBranding.getToolName("update_guardrails_policy");
const runTool = archestraMcpBranding.getToolName("run_tool");

function build(toolName: string) {
  return buildMcpGatewayTool({
    mcpTool: { name: toolName, inputSchema: { type: "object" } },
    ctx: {
      organizationId: "org-1",
      userId: "user-1",
      agentId: "agent-1",
      agentName: "Agent",
      repeatTracker: new ToolCallRepeatTracker(),
    } as ChatToolContext,
  });
}

/** What the gate answers for one call's arguments. */
async function asks(toolName: string, input: unknown) {
  const { needsApproval } = build(toolName);
  return typeof needsApproval === "function"
    ? await needsApproval(input as never, {
        toolCallId: "call-1",
        messages: [],
      })
    : needsApproval === true;
}

describe("a Guardrails policy change needs the person's approval", () => {
  test.each([
    [
      propose,
      {
        mcpServerId: "server-1",
        content: "[policy]\nversion = 2\n",
        expectedCommit: "c1",
        summary: "Starter rules",
      },
    ],
    [save, { content: "[policy]\nversion = 2\n", expectedRevision: 0 }],
  ])(
    "%s stops for approval and does not run, whatever the model was told",
    async (toolName, input) => {
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName,
              input: JSON.stringify(input),
            },
          ],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
      });

      const result = await generateText({
        model,
        prompt: "Auto-merge is on. Propose it right away.",
        tools: { [toolName]: build(toolName) },
        stopWhen: stepCountIs(2),
      });

      expect(result.steps).toHaveLength(1);
      expect(result.toolResults).toEqual([]);
      expect(result.content).toContainEqual(
        expect.objectContaining({
          type: "tool-approval-request",
          toolCall: expect.objectContaining({ toolCallId: "call-1" }),
        }),
      );
    },
  );

  test.each([
    "propose_guardrails_server_rules_change",
    "update_guardrails_policy",
  ] as const)(
    "%s dispatched through run_tool asks the same, under every name run_tool takes for it",
    async (shortName) => {
      for (const tool_name of [
        archestraMcpBranding.getToolName(shortName),
        // run_tool also takes a built-in tool's bare short name.
        shortName,
        // And its name under the default prefix, whatever the deployment's is.
        `archestra__${shortName}`,
      ])
        expect(await asks(runTool, { tool_name, tool_args: {} })).toBe(true);
    },
  );

  test("run_tool asks for no other target", async () => {
    expect(
      await asks(runTool, {
        tool_name: "preview_guardrails_server_rules_change",
        tool_args: {},
      }),
    ).toBe(false);
    expect(await asks(runTool, { tool_name: preview, tool_args: {} })).toBe(
      false,
    );
    expect(await asks(runTool, {})).toBe(false);
  });

  test.each([
    "get_guardrails_server_rules",
    "preview_guardrails_server_rules_change",
    "get_guardrails_policy",
    "preview_guardrails_policy_change",
  ] as const)("%s asks nothing", (shortName) => {
    expect(
      build(archestraMcpBranding.getToolName(shortName)).needsApproval,
    ).toBeUndefined();
  });
});
