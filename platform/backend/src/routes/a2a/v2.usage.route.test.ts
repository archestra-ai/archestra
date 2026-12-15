import { vi } from "vitest";
import type { A2AExecuteParams } from "@/agents/a2a-executor";
import config from "@/config";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  A2AContextModel,
  A2AMessageModel,
  A2ATaskModel,
  InteractionModel,
  McpToolCallModel,
} from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { A2AContextUsage, A2ARunUsage } from "@/types/a2a-usage";

const { mockExecuteA2AMessage, mockValidateMCPGatewayToken } = vi.hoisted(
  () => ({
    mockExecuteA2AMessage: vi.fn(),
    mockValidateMCPGatewayToken: vi.fn(),
  }),
);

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

/** Text a prompt, a tool argument and a tool result carry; never usage. */
const PRIVATE = "the-private-quarterly-numbers";

function userMessage(text: string, extra?: Record<string, unknown>) {
  return {
    messageId: crypto.randomUUID(),
    role: "ROLE_USER",
    parts: [{ text }],
    ...extra,
  };
}

/**
 * The executor is replaced by one that answers at once, after `record` has
 * written what a real run writes: the model calls and tool executions, under
 * the run id the manager handed the executor.
 */
function mockExecutor(record: (params: A2AExecuteParams) => Promise<void>) {
  mockExecuteA2AMessage.mockImplementation(async (params: A2AExecuteParams) => {
    await record(params);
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
}

function requireRunId(params: A2AExecuteParams): string {
  if (!params.usageRunId) throw new Error("the run was given no usage run id");
  return params.usageRunId;
}

async function recordToolCall(params: {
  agentId: string;
  runId: string;
  toolName: string;
  isError: boolean;
}) {
  await McpToolCallModel.create({
    agentId: params.agentId,
    mcpServerName: "github",
    method: "tools/call",
    toolCall: {
      id: crypto.randomUUID(),
      name: params.toolName,
      arguments: { query: PRIVATE },
    },
    toolResult: {
      content: [{ type: "text", text: PRIVATE }],
      isError: params.isError,
    },
    runId: params.runId,
  });
}

describe("a2a v2 usage", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;
  let organizationId: string;
  let userId: string;

  beforeEach(async ({ makeInternalAgent, makeUser, makeMember }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    agentId = agent.id;
    organizationId = agent.organizationId;
    userId = user.id;

    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId,
      userId,
    });

    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./v2");
    await app.register(a2aV2Routes);
  });

  afterEach(async () => {
    config.logs.contentMode = "full";
    mockExecuteA2AMessage.mockReset();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  async function send(params: unknown) {
    const response = await app.inject({
      method: "POST",
      url: `/v2/a2a/${agentId}`,
      headers: { authorization: "Bearer test-token" },
      payload: { jsonrpc: "2.0", id: 1, method: "SendMessage", params },
    });
    return response.json().result;
  }

  function get(path: string, headers?: Record<string, string>) {
    return app.inject({
      method: "GET",
      url: `/v2/a2a/${agentId}${path}`,
      headers: headers ?? { authorization: "Bearer test-token" },
    });
  }

  async function runUsage(runId: string): Promise<A2ARunUsage> {
    const response = await get(`/runs/${runId}/usage`);
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  async function contextUsage(contextId: string): Promise<A2AContextUsage> {
    const response = await get(`/contexts/${contextId}/usage`);
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  async function settledTaskUsage(taskId: string): Promise<A2ARunUsage> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const usage = await runUsage(taskId);
      if (usage.coverage === "settled") return usage;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Run ${taskId} never settled`);
  }

  test("two turns in one conversation report two run totals and a conversation total that is their sum", async ({
    makeInteraction,
  }) => {
    // Turn 1: a plain blocking send, which gets no task.
    mockExecutor(async (params) => {
      const runId = requireRunId(params);
      await makeInteraction(agentId, {
        runId,
        inputTokens: 100,
        outputTokens: 10,
      });
      await makeInteraction(agentId, {
        runId,
        inputTokens: 200,
        outputTokens: 20,
      });
      await recordToolCall({
        agentId,
        runId,
        toolName: "github__search",
        isError: false,
      });
    });
    const first = userMessage("first question");
    const firstResult = await send({ message: first });
    const contextId: string = firstResult.message.contextId;

    // Turn 2: a detached send in the same conversation, which runs as a task.
    mockExecutor(async (params) => {
      const runId = requireRunId(params);
      await makeInteraction(agentId, {
        runId,
        inputTokens: 1000,
        outputTokens: 500,
      });
      await recordToolCall({
        agentId,
        runId,
        toolName: "github__create_issue",
        isError: true,
      });
    });
    const second = userMessage("second question", { contextId });
    const secondResult = await send({
      message: second,
      configuration: { returnImmediately: true },
    });
    const taskId: string = secondResult.task.id;

    const taskRun = await settledTaskUsage(taskId);
    const messageRun = await runUsage(first.messageId);

    expect(messageRun).toMatchObject({
      runId: first.messageId,
      kind: "message",
      taskId: null,
      contextId,
      invocationIds: [first.messageId],
      coverage: "settled",
    });
    expect(messageRun.usage.modelCalls.total).toBe(2);
    expect(messageRun.usage.tokens).toMatchObject({
      input: 300,
      output: 30,
      total: 330,
    });
    expect(messageRun.usage.toolCalls).toEqual({
      total: 1,
      succeeded: 1,
      failed: 0,
      blocked: 0,
      unknown: 0,
    });

    expect(taskRun).toMatchObject({
      runId: taskId,
      kind: "task",
      taskId,
      contextId,
      agentId,
      invocationIds: [second.messageId],
      state: "TASK_STATE_COMPLETED",
    });
    expect(taskRun.endedAt).toEqual(expect.any(String));
    expect(taskRun.usage.modelCalls.total).toBe(1);
    expect(taskRun.usage.tokens).toMatchObject({ input: 1000, output: 500 });
    expect(taskRun.usage.toolCalls).toMatchObject({ total: 1, failed: 1 });
    // The send that started a task names the same run as the task id.
    expect((await runUsage(second.messageId)).runId).toBe(taskId);

    const conversation = await contextUsage(contextId);
    expect(conversation.runs.map((run) => run.runId)).toEqual([
      taskId,
      first.messageId,
    ]);
    expect(conversation).toMatchObject({
      contextId,
      coverage: "settled",
      runCount: 2,
      runsTruncated: false,
    });
    expect(conversation.usage.modelCalls.total).toBe(3);
    expect(conversation.usage.tokens).toMatchObject({
      input: 1300,
      output: 530,
      total: 1830,
    });
    expect(conversation.usage.toolCalls).toEqual({
      total: 2,
      succeeded: 1,
      failed: 1,
      blocked: 0,
      unknown: 0,
    });
    expect(conversation.usage.tools).toEqual([
      {
        toolName: "github__create_issue",
        serverName: "github",
        succeeded: 0,
        failed: 1,
        unknown: 0,
      },
      {
        toolName: "github__search",
        serverName: "github",
        succeeded: 1,
        failed: 0,
        unknown: 0,
      },
    ]);
  });

  test("a subagent's calls are counted once, inside the run that delegated to it", async ({
    makeInternalAgent,
    makeInteraction,
  }) => {
    const subagent = await makeInternalAgent({ organizationId });
    mockExecutor(async (params) => {
      const runId = requireRunId(params);
      await makeInteraction(agentId, {
        runId,
        externalAgentId: agentId,
        inputTokens: 100,
        outputTokens: 10,
      });
      // What a delegated subagent writes: the same run, its own agent, and
      // the path that led to it.
      await makeInteraction(subagent.id, {
        runId,
        externalAgentId: `${agentId}:${subagent.id}`,
        inputTokens: 40,
        outputTokens: 4,
      });
    });
    const message = userMessage("delegate this");
    const result = await send({ message });

    const run = await runUsage(message.messageId);
    expect(run.usage.modelCalls).toMatchObject({
      total: 2,
      direct: 1,
      delegated: 1,
    });
    expect(run.usage.tokens).toMatchObject({ input: 140, output: 14 });
    expect(run.usage.agents).toEqual([
      expect.objectContaining({
        agentId,
        invocation: "direct",
        parentAgentId: null,
        delegationPath: [agentId],
        modelCalls: 1,
      }),
      expect.objectContaining({
        agentId: subagent.id,
        invocation: "delegated",
        parentAgentId: agentId,
        delegationPath: [agentId, subagent.id],
        modelCalls: 1,
      }),
    ]);

    const conversation = await contextUsage(result.message.contextId);
    expect(conversation.usage.modelCalls.total).toBe(2);
    expect(conversation.usage.tokens.input).toBe(140);
  });

  test("failed and blocked tool calls stay apart when log content is not stored, and no content is returned", async () => {
    config.logs.contentMode = "metadata_only";
    mockExecutor(async (params) => {
      const runId = requireRunId(params);
      await InteractionModel.create({
        profileId: agentId,
        runId,
        type: "openai:chatCompletions",
        request: {
          model: "gpt-4o",
          messages: [{ role: "user", content: PRIVATE }],
        },
        response: {
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: PRIVATE, refusal: null },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
        },
        model: "gpt-4o",
        inputTokens: 50,
        outputTokens: 5,
        // A guardrail refused two of the calls the model asked for.
        toolCallBlock: { reason: "blocked by policy", blockedToolCallCount: 2 },
      });
      await recordToolCall({
        agentId,
        runId,
        toolName: "github__search",
        isError: false,
      });
      await recordToolCall({
        agentId,
        runId,
        toolName: "github__create_issue",
        isError: true,
      });
    });
    const message = userMessage(PRIVATE);
    await send({ message });

    const response = await get(`/runs/${message.messageId}/usage`);
    expect(response.statusCode).toBe(200);
    const usage: A2ARunUsage = response.json();
    expect(usage.usage.toolCalls).toEqual({
      total: 4,
      succeeded: 1,
      failed: 1,
      blocked: 2,
      unknown: 0,
    });
    expect(usage.usage.tokens).toMatchObject({ input: 50, output: 5 });
    expect(response.body).not.toContain(PRIVATE);
  });

  test("tokens add cache reads and writes once and say what was estimated or unavailable", async ({
    makeInteraction,
  }) => {
    mockExecutor(async (params) => {
      const runId = requireRunId(params);
      await makeInteraction(agentId, {
        runId,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 1000,
        cacheWriteTokens: 300,
        cacheWrite1hTokens: 200,
      });
      await makeInteraction(agentId, {
        runId,
        inputTokens: 70,
        inputTokensEstimated: true,
        outputTokens: 0,
      });
      // A pool attempt that was refused and retried on another member, then
      // the attempt that answered.
      await makeInteraction(agentId, {
        runId,
        inputTokens: null,
        outputTokens: null,
        attempt: 1,
        attemptOutcome: "failed_over",
        failed: true,
      });
      await makeInteraction(agentId, {
        runId,
        inputTokens: 10,
        outputTokens: 1,
        attempt: 2,
        attemptOutcome: "answered",
      });
      await makeInteraction(agentId, {
        runId,
        inputTokens: 5,
        outputTokens: 0,
        failed: true,
      });
    });
    const message = userMessage("count tokens");
    await send({ message });

    const { usage } = await runUsage(message.messageId);
    expect(usage.tokens).toEqual({
      input: 185,
      inputEstimated: 70,
      cacheRead: 1000,
      cacheWrite: 300,
      cacheWrite1h: 200,
      output: 51,
      reasoning: null,
      total: 1536,
    });
    expect(usage.modelCalls).toEqual({
      total: 5,
      failed: 1,
      failedOver: 1,
      usageUnavailable: 1,
      inputEstimated: 1,
      direct: 5,
      delegated: 0,
    });
  });

  test("a run is readable only by the caller that owns its conversation", async ({
    makeUser,
    makeMember,
    makeInternalAgent,
    makeInteraction,
  }) => {
    mockExecutor(async (params) => {
      await makeInteraction(agentId, { runId: requireRunId(params) });
    });
    const message = userMessage("mine");
    const result = await send({ message });
    const contextId: string = result.message.contextId;

    // Another organization's request that names this run adds nothing to it.
    const foreignAgent = await makeInternalAgent();
    await makeInteraction(foreignAgent.id, { runId: message.messageId });
    expect((await runUsage(message.messageId)).usage.modelCalls.total).toBe(1);

    const noToken = await get(`/runs/${message.messageId}/usage`, {});
    expect(noToken.statusCode).toBe(401);

    // A valid credential of the same organization and agent, another caller.
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId,
      userId: other.id,
    });
    const foreignRun = await get(`/runs/${message.messageId}/usage`);
    const unknownRun = await get(`/runs/${crypto.randomUUID()}/usage`);
    expect(foreignRun.statusCode).toBe(404);
    // Refused exactly like a run that does not exist.
    expect(foreignRun.json()).toEqual(unknownRun.json());
    expect((await get(`/contexts/${contextId}/usage`)).statusCode).toBe(404);

    mockValidateMCPGatewayToken.mockResolvedValue(null);
    expect((await get(`/runs/${message.messageId}/usage`)).statusCode).toBe(
      401,
    );
  });

  test("a task is partial while it runs and settled once it ends", async ({
    makeInteraction,
  }) => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started!: () => void;
    const startedRunning = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockExecutor(async (params) => {
      await makeInteraction(agentId, { runId: requireRunId(params) });
      started();
      await finished;
    });
    const result = await send({
      message: userMessage("long work"),
      configuration: { returnImmediately: true },
    });
    const taskId: string = result.task.id;
    await startedRunning;

    const running = await runUsage(taskId);
    expect(running).toMatchObject({ coverage: "partial", endedAt: null });
    expect(running.usage.modelCalls.total).toBe(1);
    expect((await contextUsage(running.contextId)).coverage).toBe("partial");

    finish();
    const settled = await settledTaskUsage(taskId);
    expect(settled.state).toBe("TASK_STATE_COMPLETED");
    expect(settled.usage.modelCalls.total).toBe(1);
  });

  test("a send that got its task after it ran is one run under both ids", async ({
    makeInteraction,
  }) => {
    // A blocking send that paused for approval: its first model call was
    // recorded under the send's own id, the task was created afterwards, and
    // the resumed work was recorded under the task.
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: userId,
    });
    const messageId = crypto.randomUUID();
    await A2AMessageModel.createWithId({
      id: messageId,
      contextId: context.id,
      role: "ROLE_USER",
      parts: [],
      content: {},
    });
    await makeInteraction(agentId, { runId: messageId, inputTokens: 7 });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId,
      userMessageId: messageId,
    });
    await makeInteraction(agentId, { runId: task.id, inputTokens: 11 });

    const byTask = await runUsage(task.id);
    expect(byTask).toMatchObject({
      runId: task.id,
      kind: "task",
      invocationIds: [messageId],
    });
    expect(byTask.usage.modelCalls.total).toBe(2);
    expect(byTask.usage.tokens.input).toBe(18);
    expect((await runUsage(messageId)).usage.tokens.input).toBe(18);

    const conversation = await contextUsage(context.id);
    expect(conversation.runCount).toBe(1);
    expect(conversation.usage.tokens.input).toBe(18);
  });
});
