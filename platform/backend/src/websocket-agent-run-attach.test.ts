import { EventEmitter } from "node:events";
import type { ClientWebSocketMessage } from "@archestra/shared";
import { assert, vi } from "vitest";
import { WebSocket as WS } from "ws";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { agentRuntimeManager } from "@/k8s/agent-runtime";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
  ServiceAccountModel,
} from "@/models";
import AuditLogModel from "@/models/audit-log";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { INTERRUPT_AUDIT_WINDOW_MS } from "@/services/agent-runtime/terminal-audit";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import websocketService, { WebSocketService } from "@/websocket";

const service = websocketService as unknown as {
  handleMessage: (message: ClientWebSocketMessage, ws: WS) => Promise<void>;
  clientContexts: Map<
    WS,
    { userId: string; organizationId: string; userIsMcpServerAdmin: boolean }
  >;
  cleanupAgentRunSubscriptions: (ws: WS) => void;
};

type AttachParams = Parameters<typeof agentRuntimeManager.attach>[0];
type Attachment = Awaited<ReturnType<typeof agentRuntimeManager.attach>>;

function deferredAttachment(params: AttachParams) {
  let resolve!: (attachment: Attachment) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Attachment>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WS.OPEN,
    close: vi.fn(),
    send: vi.fn(),
  });
  const input: string[] = [];
  params.stdin.on("data", (chunk: Buffer) => input.push(chunk.toString()));
  return {
    params,
    socket,
    input,
    promise,
    resolve: () =>
      resolve({
        podName: "agent-run-pod",
        command: "tmux attach",
        socket: socket as unknown as Attachment["socket"],
      }),
    reject,
  };
}

describe("websocket Agent run attach ownership", () => {
  let runId: string;
  let ws: WS;
  let send: ReturnType<typeof vi.fn>;
  let pending: ReturnType<typeof deferredAttachment>[];

  beforeEach(async ({ makeAgent, makeMember, makeOrganization, makeUser }) => {
    pending = [];
    const organization = await makeOrganization();
    const owner = await makeUser();
    await makeMember(owner.id, organization.id, { role: "member" });
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: owner.id,
      agentType: "agent",
    });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: owner.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    runId = task.id;
    await AgentRunModel.create({
      organizationId: organization.id,
      taskId: runId,
      agentId: agent.id,
      actorKind: "user",
      actorId: owner.id,
      actorUserId: owner.id,
      workloadName: `agent-run-${runId}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      virtualApiKeyId: null,
    });
    send = vi.fn();
    ws = { readyState: WS.OPEN, send } as unknown as WS;
    service.clientContexts.set(ws, {
      userId: owner.id,
      organizationId: organization.id,
      userIsMcpServerAdmin: false,
    });
    vi.spyOn(agentRuntimeManager, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(agentRuntimeManager, "attach").mockImplementation((params) => {
      const attachment = deferredAttachment(params);
      pending.push(attachment);
      return attachment.promise;
    });
  });

  afterEach(() => {
    service.cleanupAgentRunSubscriptions(ws);
    service.clientContexts.delete(ws);
    for (const { params, socket } of pending) {
      params.stdin.destroy();
      params.stdout.destroy();
      params.stderr.destroy();
      socket.removeAllListeners();
    }
    vi.restoreAllMocks();
  });

  async function startAttach() {
    const index = pending.length;
    const done = service.handleMessage(
      { type: "subscribe_agent_run_attach", payload: { runId } },
      ws,
    );
    await vi.waitFor(() => expect(pending).toHaveLength(index + 1));
    return { ...pending[index], done };
  }

  const messages = () =>
    send.mock.calls.map(([message]) => JSON.parse(message));

  test("a service account can attach to its own run", async ({
    makeServiceAccount,
  }) => {
    const context = service.clientContexts.get(ws);
    assert(context);
    const existing = await AgentRunModel.findByTaskId(runId);
    assert(existing);
    const account = await makeServiceAccount(context.organizationId);
    const task = await A2ATaskModel.create({
      contextId: (
        await A2AContextModel.create({
          actorKind: "serviceAccount",
          actorId: account.id,
        })
      ).id,
      agentId: existing.agentId,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      ...existing,
      id: undefined,
      taskId: task.id,
      actorKind: "serviceAccount",
      actorId: account.id,
      actorUserId: null,
      workloadName: `agent-run-${task.id}`,
    });
    runId = task.id;
    context.userId = serviceAccountUserId(account.id);
    const create = vi.spyOn(AuditLogModel, "create");
    const attachment = await startAttach();
    attachment.resolve();
    await attachment.done;
    expect(messages().at(-1)?.type).toBe("agent_run_attach_started");
    // The audit row names the account, not a missing person.
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0][0]).toMatchObject({
      action: "agentRun.terminal_attached",
      actorType: "service_account",
      actorId: null,
      actorName: account.name,
      after: { serviceAccountId: account.id },
    });
    await create.mock.results[0].value;
  });

  test("only a manager of the owning service account with Agent use access may attach", async ({
    makeServiceAccount,
    makeUser,
    makeMember,
  }) => {
    const context = service.clientContexts.get(ws);
    assert(context);
    const existing = await AgentRunModel.findByTaskId(runId);
    assert(existing);
    const account = await makeServiceAccount(context.organizationId);
    const other = await makeServiceAccount(context.organizationId);
    const task = await A2ATaskModel.create({
      contextId: (
        await A2AContextModel.create({
          actorKind: "serviceAccount",
          actorId: account.id,
        })
      ).id,
      agentId: existing.agentId,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      ...existing,
      id: undefined,
      taskId: task.id,
      actorKind: "serviceAccount",
      actorId: account.id,
      actorUserId: null,
      workloadName: `agent-run-${task.id}`,
    });
    runId = task.id;
    const grant = async (scope: string, actions: ("read" | "update")[]) => {
      const key = {
        organizationId: context.organizationId,
        resource: "serviceAccount" as const,
        scope,
      };
      const policy = await ResourcePermissionPolicyModel.find(key);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy?.revision ?? 0,
        grants: [{ subject: { type: "user", id: context.userId }, actions }],
      });
    };
    const denied = async () => {
      await service.handleMessage(
        { type: "subscribe_agent_run_attach", payload: { runId } },
        ws,
      );
      expect(messages().at(-1)?.type).toBe("agent_run_attach_error");
      expect(pending).toHaveLength(0);
    };
    await denied();
    await grant(other.id, ["update"]);
    await denied();
    await grant(account.id, ["read"]);
    await denied();
    await grant(account.id, ["update"]);
    const attachment = await startAttach();
    attachment.resolve();
    await attachment.done;
    expect(messages().at(-1)?.type).toBe("agent_run_attach_started");

    const owned = await AgentRunModel.findByTaskId(runId);
    assert(owned);
    const currentTask = await A2ATaskModel.create({
      contextId: task.contextId,
      agentId: existing.agentId,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      ...owned,
      id: undefined,
      taskId: currentTask.id,
    });
    await AgentWorkspaceModel.create({
      organizationId: context.organizationId,
      agentId: existing.agentId,
      actorKind: "serviceAccount",
      actorId: account.id,
      backend: "kubernetes",
      runtimeScope: owned.runtimeScope,
      workloadName: owned.workloadName,
      state: "active",
      activeTaskId: currentTask.id,
      lastTaskId: currentTask.id,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const current = await startAttach();
    expect(current.params.session.taskId).toBe(currentTask.id);
    current.resolve();
    await current.done;
    const stream = vi
      .spyOn(agentRuntimeManager, "streamLogs")
      .mockImplementation(async ({ destination }) => {
        destination.end("service account output");
      });
    await service.handleMessage(
      { type: "subscribe_agent_run_logs", payload: { runId: currentTask.id } },
      ws,
    );
    expect(stream).toHaveBeenCalledOnce();
    expect(messages()).toContainEqual({
      type: "agent_run_logs",
      payload: { runId: currentTask.id, logs: "service account output" },
    });
    pending = [];
    await ServiceAccountModel.update(account.id, context.organizationId, {
      disabled: true,
    });
    await denied();
    await ServiceAccountModel.update(account.id, context.organizationId, {
      disabled: false,
    });
    const organizationId = context.organizationId;
    context.organizationId = crypto.randomUUID();
    await denied();
    context.organizationId = organizationId;

    // The account grant alone cannot bypass the Agent's audience.
    const stranger = await makeUser();
    await makeMember(stranger.id, context.organizationId, { role: "member" });
    context.userId = stranger.id;
    await grant(account.id, ["update"]);
    const agentKey = {
      organizationId: context.organizationId,
      resource: "agent" as const,
      scope: existing.agentId,
    };
    const policy = await ResourcePermissionPolicyModel.find(agentKey);
    await ResourcePermissionPolicyModel.replace({
      ...agentKey,
      revision: policy?.revision ?? 0,
      grants: [],
    });
    pending = [];
    await denied();
  });

  test("an Agent administrator cannot attach to another person's run", async ({
    makeUser,
    makeMember,
  }) => {
    const context = service.clientContexts.get(ws);
    assert(context);
    const admin = await makeUser();
    await makeMember(admin.id, context.organizationId, { role: "admin" });
    context.userId = admin.id;
    await service.handleMessage(
      { type: "subscribe_agent_run_attach", payload: { runId } },
      ws,
    );
    expect(messages().at(-1)?.type).toBe("agent_run_attach_error");
    expect(pending).toHaveLength(0);
  });

  test.each(["old first", "new first"])(
    "keeps the newest terminal when overlapping attaches finish %s",
    async (order) => {
      const old = await startAttach();
      const current = await startAttach();
      for (const attachment of order === "old first"
        ? [old, current]
        : [current, old]) {
        attachment.resolve();
        await attachment.done;
      }
      expect(messages().map(({ type }) => type)).toEqual([
        "agent_run_attach_started",
      ]);
      expect(old.socket.close).toHaveBeenCalledOnce();
      expect(current.socket.close).not.toHaveBeenCalled();

      await service.handleMessage(
        { type: "agent_run_attach_input", payload: { runId, data: "hello" } },
        ws,
      );
      expect(old.input).toEqual([]);
      expect(current.input).toEqual(["hello"]);
      current.params.stdout.write("hello");
      expect(messages().at(-1)).toEqual({
        type: "agent_run_attach_output",
        payload: { runId, data: "hello" },
      });
    },
  );

  test.each(["unsubscribe", "disconnect"])(
    "closes a pending attach that completes after %s",
    async (action) => {
      const attachment = await startAttach();
      if (action === "disconnect") {
        service.cleanupAgentRunSubscriptions(ws);
        service.clientContexts.delete(ws);
      } else {
        await service.handleMessage(
          { type: "unsubscribe_agent_run_attach", payload: { runId } },
          ws,
        );
      }
      attachment.resolve();
      await attachment.done;
      expect(attachment.socket.close).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    },
  );

  test("ignores an obsolete attach rejection after a replacement is live", async () => {
    const old = await startAttach();
    const current = await startAttach();
    current.resolve();
    await current.done;
    send.mockClear();
    old.reject(new Error("obsolete attach failed"));
    await old.done;
    expect(send).not.toHaveBeenCalled();
    expect(current.socket.close).not.toHaveBeenCalled();
  });

  test("ignores late events from a replaced terminal", async () => {
    const old = await startAttach();
    old.resolve();
    await old.done;
    const current = await startAttach();
    current.resolve();
    await current.done;
    send.mockClear();

    old.params.onProgress?.({
      phase: "attaching",
      message: "old progress",
      detail: null,
    });
    old.params.onStatus?.({ status: "Failure", message: "old failure" });
    old.params.stdout.emit("data", Buffer.from("old output"));
    old.socket.emit("close");
    expect(send).not.toHaveBeenCalled();
    expect(current.socket.close).not.toHaveBeenCalled();
  });
  test("records who attached, each interrupt burst they sent, and the detach", async () => {
    const create = vi.spyOn(AuditLogModel, "create");
    const context = service.clientContexts.get(ws);
    assert(context);
    const attempt = await startAttach();
    attempt.resolve();
    await attempt.done;
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0][0]).toMatchObject({
      action: "agentRun.terminal_attached",
      actorType: "user",
      actorId: context.userId,
      organizationId: context.organizationId,
      resourceType: "agentRun",
      resourceId: runId,
      after: { runId, taskId: runId, podName: "agent-run-pod" },
    });

    // Ordinary typing is not an event.
    await service.handleMessage(
      { type: "agent_run_attach_input", payload: { runId, data: "ls\r" } },
      ws,
    );
    await vi.waitFor(() => expect(attempt.input).toEqual(["ls\r"]));
    expect(create).toHaveBeenCalledOnce();

    // Ctrl+C is: it stops the agent's turn. A burst is one row.
    // The last message carries two, as a fast double press can.
    for (const data of ["\x03", "\x03", "y\x03\x03"]) {
      await service.handleMessage(
        { type: "agent_run_attach_input", payload: { runId, data } },
        ws,
      );
    }
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1][0]).toMatchObject({
      action: "agentRun.terminal_interrupted",
      actorId: context.userId,
      resourceId: runId,
    });
    await vi.waitFor(() =>
      expect(attempt.input).toEqual(["ls\r", "\x03", "\x03", "y\x03\x03"]),
    );

    // Once the window has passed, the next Ctrl+C is a new event.
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(
      () => realNow() + INTERRUPT_AUDIT_WINDOW_MS + 1_000,
    );
    await service.handleMessage(
      { type: "agent_run_attach_input", payload: { runId, data: "\x03" } },
      ws,
    );
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    expect(create.mock.calls[2][0]).toMatchObject({
      action: "agentRun.terminal_interrupted",
    });

    await service.handleMessage(
      { type: "unsubscribe_agent_run_attach", payload: { runId } },
      ws,
    );
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    expect(create.mock.calls[3][0]).toMatchObject({
      action: "agentRun.terminal_detached",
      actorId: context.userId,
      resourceId: runId,
      after: { durationSeconds: expect.any(Number), interruptCount: 5 },
    });
    // The rows were written, not only attempted.
    for (const call of create.mock.results) await call.value;
  });

  test("records nothing for an attach that never became live", async () => {
    const create = vi.spyOn(AuditLogModel, "create");
    const attempt = await startAttach();
    attempt.reject(new Error("pod is gone"));
    await attempt.done;
    expect(messages().at(-1)).toMatchObject({
      type: "agent_run_attach_error",
      payload: { runId, error: "pod is gone" },
    });
    await service.handleMessage(
      { type: "unsubscribe_agent_run_attach", payload: { runId } },
      ws,
    );
    expect(create).not.toHaveBeenCalled();
  });

  test("ends live terminals at shutdown so their detach rows are written", async () => {
    const context = service.clientContexts.get(ws);
    assert(context);
    // A replica of its own, so stopping it leaves the shared service alone.
    const replica = new WebSocketService();
    const internals = replica as unknown as typeof service & {
      stop: () => void;
    };
    const replicaWs = { readyState: WS.OPEN, send: vi.fn() } as unknown as WS;
    internals.clientContexts.set(replicaWs, { ...context });
    const create = vi.spyOn(AuditLogModel, "create");
    const index = pending.length;
    const done = internals.handleMessage(
      { type: "subscribe_agent_run_attach", payload: { runId } },
      replicaWs,
    );
    await vi.waitFor(() => expect(pending).toHaveLength(index + 1));
    pending[index].resolve();
    await done;
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());

    internals.stop();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1][0]).toMatchObject({
      action: "agentRun.terminal_detached",
      actorId: context.userId,
      resourceId: runId,
    });
    expect(pending[index].socket.close).toHaveBeenCalled();
    for (const call of create.mock.results) await call.value;
  });
});
