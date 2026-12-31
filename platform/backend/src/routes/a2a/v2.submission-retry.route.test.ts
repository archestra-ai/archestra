import { vi } from "vitest";
import type { A2AExecuteParams } from "@/agents/a2a-executor";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { A2AContextModel, A2AMessageModel, A2ATaskModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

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

type SseEvent = {
  result?: {
    task?: { id: string; contextId?: string; status: { state: string } };
    statusUpdate?: { taskId: string; status: { state: string } };
  };
  error?: { code: number; message: string };
};

function parseSseEvents(body: string): SseEvent[] {
  return (
    body
      .split("\n\n")
      // A frame may open with its `id:` line: the event is on the `data:` line.
      .map((chunk) =>
        chunk.split("\n").find((line) => line.startsWith("data:")),
      )
      .filter((line) => line !== undefined)
      .map((line) => JSON.parse(line.slice("data:".length).trim()) as SseEvent)
  );
}

function agentReply(text: string) {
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
}

/** Executor that holds every run open until `release`; later runs answer at once. */
function mockExecutorGated() {
  const releases: ((text: string) => void)[] = [];
  let released: string | undefined;
  mockExecuteA2AMessage.mockImplementation(
    (params: A2AExecuteParams) =>
      new Promise((resolve, reject) => {
        if (released !== undefined) {
          resolve(agentReply(released));
          return;
        }
        params.abortSignal?.addEventListener("abort", () =>
          reject(new Error("run aborted")),
        );
        releases.push((text) => resolve(agentReply(text)));
      }),
  );
  return {
    release: (text: string) => {
      released = text;
      for (const release of releases.splice(0)) release(text);
    },
  };
}

describe("a2a v2 submission retries", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;
  let organizationId: string;
  let userId: string;
  let gate: ReturnType<typeof mockExecutorGated> | undefined;
  const startedTaskIds = new Set<string>();

  beforeEach(async ({ makeInternalAgent, makeUser, makeMember }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    agentId = agent.id;
    organizationId = agent.organizationId;
    userId = user.id;

    mockValidateMCPGatewayToken.mockResolvedValue({ organizationId, userId });

    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./v2");
    await app.register(a2aV2Routes);
  });

  afterEach(async () => {
    // Let every run a test left open finish, so none writes after its file.
    gate?.release("done");
    gate = undefined;
    for (const taskId of startedTaskIds) {
      await vi.waitFor(
        async () => {
          const task = await A2ATaskModel.findById(taskId);
          expect(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]).not.toContain(
            task?.state,
          );
        },
        { timeout: 5000 },
      );
    }
    startedTaskIds.clear();
    vi.restoreAllMocks();
    mockExecuteA2AMessage.mockReset();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  async function rpc(
    method: string,
    params: unknown,
    options?: { agentId?: string; headers?: Record<string, string> },
  ) {
    const response = await app.inject({
      method: "POST",
      url: `/v2/a2a/${options?.agentId ?? agentId}`,
      headers: { authorization: "Bearer test-token", ...options?.headers },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    });
    const taskId = /"task":\{"id":"([0-9a-f-]+)"/.exec(response.body)?.[1];
    if (taskId) startedTaskIds.add(taskId);
    return response;
  }

  /** Hold every run open until the test (or its teardown) releases it. */
  function holdRuns() {
    gate = mockExecutorGated();
    return gate;
  }

  async function pollTaskUntil(taskId: string, state: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const body = (await rpc("GetTask", { id: taskId })).json();
      if (body.result?.status?.state === state) return body.result;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Task ${taskId} never reached ${state}`);
  }

  function submission(messageId: string, text = "audit every open PR") {
    return {
      message: { messageId, role: "ROLE_USER", parts: [{ text }] },
      configuration: { returnImmediately: true },
    };
  }

  test("a retry after a lost response returns the original task and starts no second run", async () => {
    const runs = holdRuns();
    const messageId = crypto.randomUUID();

    // The submission is accepted, but the client never sees this response.
    const lost = (await rpc("SendMessage", submission(messageId))).json();
    const original = lost.result.task;

    // While the run is still going, the client retries the same submission.
    const retry = (await rpc("SendMessage", submission(messageId))).json();
    expect(retry.error).toBeUndefined();
    expect(retry.result.task.id).toBe(original.id);
    expect(retry.result.task.contextId).toBe(original.contextId);
    expect(retry.result.task.history[0].messageId).toBe(messageId);

    runs.release("done");
    await pollTaskUntil(original.id, "TASK_STATE_COMPLETED");

    // A retry after the run finished still resolves to the same task, now
    // carrying its outcome, and still runs nothing.
    const lateRetry = (await rpc("SendMessage", submission(messageId))).json();
    expect(lateRetry.result.task.id).toBe(original.id);
    expect(lateRetry.result.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(lateRetry.result.task.artifacts[0].parts).toEqual([
      { text: "done" },
    ]);

    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
    const listed = (await rpc("ListTasks", {})).json();
    expect(listed.result.tasks.map((task: { id: string }) => task.id)).toEqual([
      original.id,
    ]);
  });

  test("a retry that names the context the first reply would have returned gets the same task", async () => {
    holdRuns();
    const context = (
      await rpc("SendMessage", submission(crypto.randomUUID(), "first turn"))
    ).json().result.task.contextId;
    const messageId = crypto.randomUUID();
    const request = submission(messageId, "second turn");
    const withContext = {
      ...request,
      message: { ...request.message, contextId: context },
    };

    const first = (await rpc("SendMessage", withContext)).json();
    const retry = (await rpc("SendMessage", withContext)).json();

    expect(retry.result.task.id).toBe(first.result.task.id);
    expect(retry.result.task.contextId).toBe(context);
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(2);
  });

  test("two concurrent identical submissions produce one task and one run", async () => {
    holdRuns();
    const messageId = crypto.randomUUID();

    const responses = await Promise.all([
      rpc("SendMessage", submission(messageId)),
      rpc("SendMessage", submission(messageId)),
      rpc("SendMessage", submission(messageId)),
    ]);
    const bodies = responses.map((response) => response.json());

    for (const body of bodies) {
      expect(body.error).toBeUndefined();
    }
    const taskIds = new Set(bodies.map((body) => body.result.task.id));
    expect(taskIds.size).toBe(1);
    expect(new Set(bodies.map((body) => body.result.task.contextId)).size).toBe(
      1,
    );

    // Every loser returned without starting anything; give a stray second run
    // a moment to show up before counting.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
    expect(await A2ATaskModel.getTotalCount()).toBe(1);
  });

  test("a submission that loses the race to store its messageId returns the winner's task", async () => {
    holdRuns();
    const messageId = crypto.randomUUID();
    const original = (await rpc("SendMessage", submission(messageId))).json()
      .result.task;

    // The loser looked the id up before the winner committed, so it saw
    // nothing and went on to accept the submission itself.
    const lookup = vi
      .spyOn(A2AMessageModel, "findById")
      .mockResolvedValueOnce(null);
    const accept = vi.spyOn(A2ATaskModel, "acceptSubmission");

    const loser = (await rpc("SendMessage", submission(messageId))).json();

    expect(accept).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(loser.error).toBeUndefined();
    expect(loser.result.task.id).toBe(original.id);
    expect(loser.result.task.contextId).toBe(original.contextId);
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
    // The refused insert left no second task and no stray context.
    expect(await A2ATaskModel.getTotalCount()).toBe(1);
    expect(await A2AContextModel.getTotalCount()).toBe(1);
  });

  test("the same messageId with different content is a conflict, not a second run", async ({
    makeInternalAgent,
  }) => {
    holdRuns();
    const messageId = crypto.randomUUID();
    const original = (await rpc("SendMessage", submission(messageId))).json()
      .result.task;

    const differentText = (
      await rpc("SendMessage", submission(messageId, "delete every open PR"))
    ).json();
    expect(differentText.result).toBeUndefined();
    expect(differentText.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining("different submission"),
    });

    // Another context is a different conversation history for the run.
    const otherContext = (
      await rpc("SendMessage", submission(crypto.randomUUID(), "other"))
    ).json().result.task.contextId;
    const request = submission(messageId);
    const differentContext = (
      await rpc("SendMessage", {
        ...request,
        message: { ...request.message, contextId: otherContext },
      })
    ).json();
    expect(differentContext.error).toMatchObject({ code: -32602 });
    expect(differentContext.result).toBeUndefined();

    // Another agent would run different instructions and tools.
    const otherAgent = await makeInternalAgent({ organizationId });
    const differentAgent = (
      await rpc("SendMessage", submission(messageId), {
        agentId: otherAgent.id,
      })
    ).json();
    expect(differentAgent.error).toMatchObject({ code: -32602 });
    expect(differentAgent.result).toBeUndefined();

    // Two runs: the original and the unrelated "other" submission.
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(2);
    const fetched = (await rpc("GetTask", { id: original.id })).json();
    expect(fetched.result.history[0].parts).toEqual([
      { text: "audit every open PR" },
    ]);
  });

  test("another caller reusing a messageId never receives the original caller's task", async ({
    makeUser,
    makeMember,
  }) => {
    holdRuns();
    const messageId = crypto.randomUUID();
    const original = (await rpc("SendMessage", submission(messageId))).json()
      .result.task;

    const otherUser = await makeUser();
    await makeMember(otherUser.id, organizationId);
    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId,
      userId: otherUser.id,
    });

    const body = (await rpc("SendMessage", submission(messageId))).json();
    expect(body.result).toBeUndefined();
    expect(body.error).toMatchObject({ code: -32602 });
    expect(JSON.stringify(body)).not.toContain(original.id);
    expect(JSON.stringify(body)).not.toContain(original.contextId);
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
  });

  test("a streaming retry rejoins the original task instead of starting another", async () => {
    const runs = holdRuns();
    const messageId = crypto.randomUUID();
    const original = (await rpc("SendMessage", submission(messageId))).json()
      .result.task;

    const streamed = rpc(
      "SendStreamingMessage",
      { message: submission(messageId).message },
      { headers: { "a2a-version": "1.0" } },
    );
    // The retry's stream follows the original run, so it ends when that does.
    await new Promise((resolve) => setTimeout(resolve, 100));
    runs.release("streamed answer");

    const events = parseSseEvents((await streamed).body);
    expect(events[0].error).toBeUndefined();
    expect(events[0].result?.task?.id).toBe(original.id);
    expect(events[events.length - 1].result?.statusUpdate).toMatchObject({
      taskId: original.id,
      status: { state: "TASK_STATE_COMPLETED" },
    });
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
  });

  test("a blocking send that answered with a message is rejected on replay, never re-run", async () => {
    mockExecuteA2AMessage.mockImplementation(async () => agentReply("answer"));
    const request = {
      message: {
        messageId: crypto.randomUUID(),
        role: "ROLE_USER",
        parts: [{ text: "what is open?" }],
      },
    };

    const first = (await rpc("SendMessage", request)).json();
    expect(first.result.message.parts).toEqual([{ text: "answer" }]);

    // No task was created, so there is no acceptance to hand back.
    const replay = (await rpc("SendMessage", request)).json();
    expect(replay.result).toBeUndefined();
    expect(replay.error).toMatchObject({ code: -32602 });
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
  });
});
