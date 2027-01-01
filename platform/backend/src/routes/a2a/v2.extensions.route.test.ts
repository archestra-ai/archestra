import { vi } from "vitest";
import type { A2AExecuteParams } from "@/agents/a2a-executor";
import {
  A2A_ACTIVITY_EXTENSION_URI,
  A2A_DELEGATED_RUNS_EXTENSION_URI,
  A2A_USAGE_EXTENSION_URI,
} from "@/agents/a2a/a2a-extensions";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import A2ATaskModel from "@/models/a2a/task";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

const { mockExecuteA2AMessage, mockValidateMCPGatewayToken } = vi.hoisted(
  () => ({
    mockExecuteA2AMessage: vi.fn(),
    mockValidateMCPGatewayToken: vi.fn(),
  }),
);

// The model is the boundary: everything from the route to the task store runs
// for real.
vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: (...args: unknown[]) => mockExecuteA2AMessage(...args),
}));

vi.mock("@/routes/mcp-gateway/utils", async () => {
  const actual = await vi.importActual<
    typeof import("@/routes/mcp-gateway/utils")
  >("@/routes/mcp-gateway/utils");
  return {
    ...actual,
    validateMCPGatewayToken: (...args: unknown[]) =>
      mockValidateMCPGatewayToken(...args),
  };
});

vi.mock("@/observability/tracing", async () => {
  const actual = await vi.importActual<
    typeof import("@/observability/tracing")
  >("@/observability/tracing");
  return {
    ...actual,
    startActiveChatSpan: async <T>(params: {
      callback: () => Promise<T>;
    }): Promise<T> => params.callback(),
  };
});

interface SseFrame {
  id: number;
  result: {
    task?: { id: string; metadata?: Record<string, unknown> };
    statusUpdate?: {
      status: { state: string };
      metadata?: Record<string, unknown>;
    };
    artifactUpdate?: unknown;
  };
}

/** Each frame with the SSE `id:` it was sent under. */
function parseSseFrames(body: string): SseFrame[] {
  return body
    .split("\n\n")
    .filter((frame) => frame.includes("data:"))
    .map((frame) => {
      const lines = frame.trim().split("\n");
      const id = lines.find((line) => line.startsWith("id:"));
      const data = lines.find((line) => line.startsWith("data:"));
      if (!id || !data) throw new Error(`Unexpected SSE frame: ${frame}`);
      return {
        id: Number(id.slice("id:".length).trim()),
        result: JSON.parse(data.slice("data:".length)).result,
      };
    });
}

function activityOf(frame: SseFrame) {
  return frame.result.statusUpdate?.metadata?.[A2A_ACTIVITY_EXTENSION_URI] as
    | { kind: string; toolName?: string; category?: string }
    | undefined;
}

function userMessage(text: string, extra?: Record<string, unknown>) {
  return {
    messageId: crypto.randomUUID(),
    role: "ROLE_USER",
    parts: [{ text }],
    ...extra,
  };
}

/** A run that calls one tool, then answers. */
function mockExecutorWithToolCall(text: string) {
  mockExecuteA2AMessage.mockImplementation(async (params: A2AExecuteParams) => {
    await params.onUiMessageChunk?.({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "github__create_issue",
      input: { title: "private title" },
    });
    await params.onUiMessageChunk?.({
      type: "tool-output-available",
      toolCallId: "call-1",
      output: { url: "https://example.com/private" },
    });
    params.onTextDelta?.(text);
    const messageId = crypto.randomUUID();
    return {
      messageId,
      text,
      finishReason: "stop",
      responseUiMessage: {
        id: messageId,
        role: "assistant",
        parts: [{ type: "text", text }],
      },
    };
  });
}

describe("a2a v2 extensions", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;

  beforeEach(async ({ makeInternalAgent, makeUser, makeMember }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    agentId = agent.id;
    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId: agent.organizationId,
      userId: user.id,
    });
    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./v2");
    await app.register(a2aV2Routes);
  });

  afterEach(async () => {
    mockExecuteA2AMessage.mockReset();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  async function call(
    method: string,
    params: unknown,
    headers: Record<string, string> = {},
  ) {
    return await app.inject({
      method: "POST",
      url: `/v2/a2a/${agentId}`,
      headers: {
        authorization: "Bearer test-token",
        "a2a-version": "1.0",
        ...headers,
      },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    });
  }

  async function streamOneRun(extensions?: string) {
    mockExecutorWithToolCall("done");
    const response = await call(
      "SendStreamingMessage",
      { message: userMessage("open an issue") },
      extensions ? { "a2a-extensions": extensions } : {},
    );
    const frames = parseSseFrames(response.body);
    const taskId = frames[0].result.task?.id;
    if (!taskId) throw new Error("expected the stream to open with a task");
    return { response, frames, taskId };
  }

  test("a client that asks for nothing gets plain A2A", async () => {
    const { response, frames, taskId } = await streamOneRun();

    expect(response.headers["a2a-extensions"]).toBeUndefined();
    expect(frames.some((frame) => activityOf(frame))).toBe(false);

    const fetched = (await call("GetTask", { id: taskId })).json();
    expect(fetched.result.metadata?.[A2A_USAGE_EXTENSION_URI]).toBeUndefined();
    expect(
      fetched.result.metadata?.[A2A_DELEGATED_RUNS_EXTENSION_URI],
    ).toBeUndefined();
  });

  test("echoes the extensions it applied and leaves out the ones it does not know", async () => {
    const response = await call(
      "GetTask",
      { id: crypto.randomUUID() },
      {
        "a2a-extensions": `https://example.com/unknown/v1, ${A2A_USAGE_EXTENSION_URI}`,
      },
    );
    expect(response.headers["a2a-extensions"]).toBe(A2A_USAGE_EXTENSION_URI);
  });

  test("the activity extension streams a tool call's progress without its arguments or output", async () => {
    const { response, frames } = await streamOneRun(A2A_ACTIVITY_EXTENSION_URI);

    expect(response.headers["a2a-extensions"]).toBe(A2A_ACTIVITY_EXTENSION_URI);
    expect(frames.map((frame) => frame.id)).toEqual(
      frames.map((_, index) => index),
    );
    expect(frames.map(activityOf).filter(Boolean)).toEqual([
      {
        kind: "tool.started",
        toolCallId: "call-1",
        toolName: "github__create_issue",
        category: "mcp",
      },
      {
        kind: "tool.completed",
        toolCallId: "call-1",
        toolName: "github__create_issue",
        category: "mcp",
      },
    ]);
    expect(response.body).not.toContain("private");
    expect(frames.at(-1)?.result.statusUpdate?.status.state).toBe(
      "TASK_STATE_COMPLETED",
    );
  });

  test("Last-Event-ID replays a finished task's events after that ID", async () => {
    const { frames, taskId } = await streamOneRun(A2A_ACTIVITY_EXTENSION_URI);
    const started = frames.find(
      (frame) => activityOf(frame)?.kind === "tool.started",
    );
    if (!started) throw new Error("expected a tool.started event");

    const resumed = await call(
      "SubscribeToTask",
      { id: taskId },
      {
        "a2a-extensions": A2A_ACTIVITY_EXTENSION_URI,
        "last-event-id": String(started.id),
      },
    );
    const replayed = parseSseFrames(resumed.body);
    expect(replayed.map((frame) => frame.id)).toEqual(
      frames.filter((frame) => frame.id > started.id).map((frame) => frame.id),
    );
    expect(replayed.map(activityOf).filter(Boolean)).toMatchObject([
      { kind: "tool.completed" },
    ]);

    // The same resume without the extension skips the activity events, and
    // keeps the IDs of the events it does send.
    const plain = parseSseFrames(
      (
        await call(
          "SubscribeToTask",
          { id: taskId },
          { "last-event-id": String(started.id) },
        )
      ).body,
    );
    expect(plain.some((frame) => activityOf(frame))).toBe(false);
    expect(plain.map((frame) => frame.id)).toEqual(
      replayed.filter((frame) => !activityOf(frame)).map((frame) => frame.id),
    );

    // Without a cursor a finished task has no stream to join.
    const refused = (await call("SubscribeToTask", { id: taskId })).json();
    expect(refused.error.code).toBe(-32004);
  });

  test("the usage extension reports totals on the task and on the stream's last event", async () => {
    const { frames, taskId } = await streamOneRun(A2A_USAGE_EXTENSION_URI);

    const totals = {
      llmRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      toolCalls: 0,
      complete: true,
    };
    expect(
      frames.at(-1)?.result.statusUpdate?.metadata?.[A2A_USAGE_EXTENSION_URI],
    ).toMatchObject(totals);
    const fetched = (
      await call(
        "GetTask",
        { id: taskId },
        { "a2a-extensions": A2A_USAGE_EXTENSION_URI },
      )
    ).json();
    expect(fetched.result.metadata[A2A_USAGE_EXTENSION_URI]).toMatchObject(
      totals,
    );
  });

  test("the usage extension counts cache reads and writes apart from uncached input, per agent", async ({
    makeInternalAgent,
    makeInteraction,
  }) => {
    const { taskId } = await streamOneRun();
    const parent = await A2ATaskModel.findById(taskId);
    if (!parent) throw new Error("expected the parent task");
    const researcher = await makeInternalAgent({ name: "Researcher" });
    const child = await A2ATaskModel.create({
      contextId: parent.contextId,
      agentId: researcher.id,
      state: "TASK_STATE_COMPLETED",
      parentTaskId: parent.id,
    });
    // The root agent: one request that wrote the cache, one that read it.
    await makeInteraction(agentId, {
      runId: taskId,
      inputTokens: 40,
      cacheWriteTokens: 2000,
      cacheWrite1hTokens: 500,
      outputTokens: 10,
      cost: "0.01",
    });
    await makeInteraction(agentId, {
      runId: taskId,
      inputTokens: 25,
      cacheReadTokens: 2000,
      outputTokens: 30,
      cost: "0.002",
    });
    // An attempt a pool retried elsewhere is not a request of the task.
    await makeInteraction(agentId, {
      runId: taskId,
      inputTokens: 900,
      cacheReadTokens: 900,
      cacheWriteTokens: 900,
      attemptOutcome: "failed_over",
    });
    // The delegate's run, which reports no cache use at all.
    await makeInteraction(researcher.id, {
      runId: child.id,
      inputTokens: 7,
      outputTokens: 3,
      cost: "0.0005",
    });

    const fetched = (
      await call(
        "GetTask",
        { id: taskId },
        { "a2a-extensions": A2A_USAGE_EXTENSION_URI },
      )
    ).json();
    const usage = fetched.result.metadata[A2A_USAGE_EXTENSION_URI];
    expect(usage).toMatchObject({
      llmRequests: 3,
      inputTokens: 72,
      cacheReadTokens: 2000,
      // Every cache write, whatever its lifetime: the 1h ones are part of it.
      cacheWriteTokens: 2000,
      outputTokens: 43,
      complete: true,
    });
    expect(usage.costUsd).toBeCloseTo(0.0125, 10);
    expect(usage.byAgent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId,
          role: "root",
          llmRequests: 2,
          inputTokens: 65,
          cacheReadTokens: 2000,
          cacheWriteTokens: 2000,
          outputTokens: 40,
        }),
        expect.objectContaining({
          agentId: researcher.id,
          role: "delegate",
          llmRequests: 1,
          inputTokens: 7,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3,
        }),
      ]),
    );
    expect(usage.byAgent).toHaveLength(2);
  });

  test("a reply with no task carries usage in the message", async () => {
    mockExecutorWithToolCall("done");
    const sent = (
      await call(
        "SendMessage",
        { message: userMessage("quick question") },
        { "a2a-extensions": A2A_USAGE_EXTENSION_URI },
      )
    ).json();
    expect(sent.result.message.metadata[A2A_USAGE_EXTENSION_URI]).toMatchObject(
      { llmRequests: 0, complete: true },
    );
  });

  test("a reply with no task counts the cache use of its own turn", async ({
    makeInteraction,
  }) => {
    const message = userMessage("quick question");
    mockExecuteA2AMessage.mockImplementation(async () => {
      // What the model call of this turn records, under the caller's message ID.
      await makeInteraction(agentId, {
        runId: message.messageId,
        inputTokens: 12,
        cacheReadTokens: 300,
        cacheWriteTokens: 80,
        outputTokens: 5,
        cost: "0.001",
      });
      const messageId = crypto.randomUUID();
      return {
        messageId,
        text: "done",
        finishReason: "stop",
        responseUiMessage: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "text", text: "done" }],
        },
      };
    });
    const sent = (
      await call(
        "SendMessage",
        { message },
        { "a2a-extensions": A2A_USAGE_EXTENSION_URI },
      )
    ).json();
    expect(sent.result.message.metadata[A2A_USAGE_EXTENSION_URI]).toMatchObject(
      {
        llmRequests: 1,
        inputTokens: 12,
        cacheReadTokens: 300,
        cacheWriteTokens: 80,
        outputTokens: 5,
        byAgent: [
          {
            role: "root",
            inputTokens: 12,
            cacheReadTokens: 300,
            cacheWriteTokens: 80,
          },
        ],
      },
    );
  });

  test("the delegated-runs extension lists the runs a task handed to other agents, and usage waits for them", async ({
    makeInternalAgent,
  }) => {
    const { taskId } = await streamOneRun();
    const parent = await A2ATaskModel.findById(taskId);
    if (!parent) throw new Error("expected the parent task");
    const researcher = await makeInternalAgent({ name: "Researcher" });
    const child = await A2ATaskModel.create({
      contextId: parent.contextId,
      agentId: researcher.id,
      state: "TASK_STATE_WORKING",
      parentTaskId: parent.id,
    });

    const fetched = (
      await call(
        "GetTask",
        { id: taskId },
        {
          "a2a-extensions": `${A2A_DELEGATED_RUNS_EXTENSION_URI}, ${A2A_USAGE_EXTENSION_URI}`,
        },
      )
    ).json();
    expect(
      fetched.result.metadata[A2A_DELEGATED_RUNS_EXTENSION_URI].runs,
    ).toMatchObject([
      {
        taskId: child.id,
        agentId: researcher.id,
        agentName: "Researcher",
        state: "TASK_STATE_WORKING",
      },
    ]);
    // The child is still working, so the totals are not final yet.
    expect(fetched.result.metadata[A2A_USAGE_EXTENSION_URI].complete).toBe(
      false,
    );
  });
});
