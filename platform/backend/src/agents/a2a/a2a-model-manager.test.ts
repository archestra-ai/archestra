import { describe, expect, test } from "vitest";
import { type A2AActor, A2AErrorKind } from "./a2a-base";
import { A2AContextManager, A2ATaskManager } from "./a2a-model-manager";
import { A2AProtocolRole, A2AProtocolTaskState } from "./a2a-protocol";

const actor: A2AActor = {
  kind: "user",
  id: "test-user",
  organizationId: "test-org",
};

async function createEmptyTask() {
  const context = await A2AContextManager.createContext(actor);
  const task = await A2ATaskManager.createTask({
    context,
    actor,
    state: A2AProtocolTaskState.Submitted,
    approvalRequests: [],
  });

  return { context, task };
}

describe("A2AContextManager", () => {
  test("createContext and findAndValidateContext", async () => {
    const context = await A2AContextManager.createContext(actor);

    expect(context.actorKind).toBe(actor.kind);
    expect(context.actorId).toBe(actor.id);
    expect(
      await A2AContextManager.findAndValidateContext(context.id, actor),
    ).toMatchObject({
      id: context.id,
      actorKind: actor.kind,
      actorId: actor.id,
    });
    await expect(
      A2AContextManager.findAndValidateContext(context.id, {
        ...actor,
        id: "other-user",
      }),
    ).rejects.toMatchObject({ kind: A2AErrorKind.ContextNotFound });
  });

  test("addMessageToContext throws when message id exists in the db", async () => {
    const context = await A2AContextManager.createContext(actor);
    const messageId = crypto.randomUUID();
    await A2AContextManager.addMessageToContext({
      context,
      message: {
        messageId,
        role: A2AProtocolRole.Agent,
        parts: [{ text: "Msg1" }],
      },
      uiMessage: {
        id: messageId,
        role: "assistant",
        parts: [{ type: "text", text: "UI Msg1" }],
      },
    });

    await expect(
      A2AContextManager.addMessageToContext({
        context,
        message: {
          messageId,
          role: A2AProtocolRole.Agent,
          parts: [{ text: "Msg1" }],
        },
        uiMessage: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "text", text: "UI Msg1" }],
        },
      }),
    ).rejects.toMatchObject({ kind: A2AErrorKind.MessageIdAlreadyExists });
  });
});

describe("A2ATaskManager", () => {
  test("createTask sorts approval requests and loads them without a preloaded context", async () => {
    const context = await A2AContextManager.createContext(actor);

    const task = await A2ATaskManager.createTask({
      context,
      actor,
      state: A2AProtocolTaskState.Submitted,
      approvalRequests: [
        {
          approvalId: "approval-2",
          toolCallId: "tool-call-2",
          toolName: "Test Tool 2",
          approved: false,
          resolved: false,
        },
        {
          approvalId: "approval-1",
          toolCallId: "tool-call-1",
          toolName: "Test Tool 1",
          approved: false,
          resolved: false,
        },
      ],
    });

    expect(task.approvalRequests.map(({ approvalId }) => approvalId)).toEqual([
      "approval-1",
      "approval-2",
    ]);

    const loaded = await A2ATaskManager.findAndValidateTaskWithContext(
      task.id,
      undefined,
      actor,
    );
    expect(loaded.context.id).toBe(context.id);
    expect(loaded.task.state).toBe(A2AProtocolTaskState.Submitted);
    expect(
      loaded.task.approvalRequests.map(({ approvalId }) => approvalId),
    ).toEqual(["approval-1", "approval-2"]);
  });

  test("addMessageToTask", async () => {
    let { context, task } = await createEmptyTask();
    const messageId = crypto.randomUUID();
    const { task: updatedTask } = await A2ATaskManager.addMessageToTask({
      task,
      message: {
        messageId: messageId,
        role: A2AProtocolRole.Agent,
        parts: [{ text: "Msg1" }],
      },
      uiMessage: {
        id: messageId,
        role: "assistant",
        parts: [{ type: "text", text: "UI Msg1" }],
      },
    });
    task = updatedTask;

    expect(task.history).toEqual([
      {
        id: expect.any(String),
        contextId: context.id,
        taskId: task.id,
        role: A2AProtocolRole.Agent,
        parts: [{ text: "Msg1" }],
        content: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "text", text: "UI Msg1" }],
        },
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    ]);
    expect(task.statusMessage).toEqual(task.history[0]);
    expect(
      (
        await A2ATaskManager.findAndValidateTaskWithContext(
          task.id,
          context,
          actor,
        )
      ).task,
    ).toEqual(task);

    // Replace
    const { task: updatedTask2 } = await A2ATaskManager.addMessageToTask({
      task,
      message: {
        messageId: messageId,
        role: A2AProtocolRole.Agent,
        parts: [{ text: "Msg1" }, { text: "Msg1-UPD" }],
      },
      uiMessage: {
        id: messageId,
        role: "assistant",
        parts: [
          { type: "text", text: "UI Msg1" },
          { type: "text", text: "UI Msg1-UPD" },
        ],
      },
    });
    task = updatedTask2;

    expect(task.history).toEqual([
      {
        id: expect.any(String),
        contextId: context.id,
        taskId: task.id,
        role: A2AProtocolRole.Agent,
        parts: [{ text: "Msg1" }, { text: "Msg1-UPD" }],
        content: {
          id: messageId,
          role: "assistant",
          parts: [
            { type: "text", text: "UI Msg1" },
            { type: "text", text: "UI Msg1-UPD" },
          ],
        },
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    ]);
    expect(task.statusMessage).toEqual(task.history[0]);
    // UpdatedAt is not updated locally.
    expect(
      (
        await A2ATaskManager.findAndValidateTaskWithContext(
          task.id,
          context,
          actor,
        )
      ).task,
    ).toEqual({
      ...task,
      history: task.history.map((message) => ({
        ...message,
        updatedAt: expect.any(Date),
      })),
      statusMessage: { ...task.statusMessage, updatedAt: expect.any(Date) },
    });
  });
});
