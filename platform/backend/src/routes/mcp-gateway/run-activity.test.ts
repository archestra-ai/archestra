import { A2A_ACTIVITY_EXTENSION_URI } from "@/agents/a2a/a2a-extensions";
import type { TokenAuthContext } from "@/clients/mcp-client";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import { agentRunGatewayTokenId } from "@/services/agent-runtime/runtime-contract";
import { describe, expect, test } from "@/test";
import { trackRunToolActivity } from "./run-activity";

describe("trackRunToolActivity", () => {
  async function activitiesOf(taskId: string) {
    const read = await A2ATaskModel.readTaskAndEventsAfter({
      taskId,
      afterSeq: 0,
    });
    return (read?.events ?? []).flatMap((event) => {
      const activity =
        event.payload.statusUpdate?.metadata?.[A2A_ACTIVITY_EXTENSION_URI];
      return activity ? [activity] : [];
    });
  }

  test("a run's own token reports its gateway tool calls on the run's task", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    const run = await AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName: `agent-run-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      virtualApiKeyId: null,
    });
    const runToken = {
      tokenId: agentRunGatewayTokenId(run.id),
      teamId: null,
      isOrganizationToken: false,
      organizationId: agent.organizationId,
      userId: user.id,
    } satisfies TokenAuthContext;

    const result = await trackRunToolActivity({
      tokenAuth: runToken,
      agentId: agent.id,
      toolName: "github__create_issue",
      input: { title: "never reported" },
      execute: async () => "ok",
    });
    await expect(
      trackRunToolActivity({
        tokenAuth: runToken,
        agentId: agent.id,
        toolName: "github__create_issue",
        input: {},
        execute: async () => {
          throw new Error("upstream is down");
        },
      }),
    ).rejects.toThrow("upstream is down");
    // An MCP tool that fails returns a result marked as an error.
    const refused = await trackRunToolActivity({
      tokenAuth: runToken,
      agentId: agent.id,
      toolName: "github__create_issue",
      input: {},
      execute: async () => ({ isError: true, content: [] }),
    });
    expect(refused).toEqual({ isError: true, content: [] });

    expect(result).toBe("ok");
    const activities = await activitiesOf(task.id);
    expect(activities.map((activity) => activity.kind)).toEqual([
      "tool.started",
      "tool.completed",
      "tool.started",
      "tool.failed",
      "tool.started",
      "tool.failed",
    ]);
    // The tool and a category, never what it was called with.
    expect(activities[0]).toEqual({
      kind: "tool.started",
      toolCallId: expect.any(String),
      toolName: "github__create_issue",
      category: "mcp",
    });

    // A person's own token names no run, whatever agent it calls.
    await trackRunToolActivity({
      tokenAuth: { ...runToken, tokenId: crypto.randomUUID() },
      agentId: agent.id,
      toolName: "github__create_issue",
      input: {},
      execute: async () => "ok",
    });
    // Nor does a run's token report on another agent's gateway.
    const otherAgent = await makeInternalAgent();
    await trackRunToolActivity({
      tokenAuth: runToken,
      agentId: otherAgent.id,
      toolName: "github__create_issue",
      input: {},
      execute: async () => "ok",
    });
    expect(await activitiesOf(task.id)).toHaveLength(6);
  });
});
