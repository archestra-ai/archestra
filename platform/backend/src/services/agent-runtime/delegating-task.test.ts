import { A2AContextModel, A2ATaskModel } from "@/models";
import { describe, expect, test } from "@/test";
import {
  delegatedRunA2ACompletionTarget,
  delegatedRunLineage,
  resolveDelegatingTask,
} from "./delegating-task";

describe("resolveDelegatingTask", () => {
  async function makeTask(params: {
    actorId: string;
    agentId: string;
    deliversDelegatedResults?: boolean;
  }) {
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: params.actorId,
    });
    return await A2ATaskModel.create({
      contextId: context.id,
      agentId: params.agentId,
      state: "TASK_STATE_WORKING",
      deliversDelegatedResults: params.deliversDelegatedResults ?? false,
    });
  }

  test("links a run to the caller's own task of the delegating agent", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const task = await makeTask({
      actorId: user.id,
      agentId: agent.id,
      deliversDelegatedResults: true,
    });

    const delegating = await resolveDelegatingTask({
      runId: task.id,
      actor: {
        kind: "user",
        id: user.id,
        organizationId: agent.organizationId,
      },
      delegatingAgentId: agent.id,
    });

    expect(delegating).toEqual({
      taskId: task.id,
      contextId: task.contextId,
      agentId: agent.id,
      deliversDelegatedResults: true,
    });
    expect(delegatedRunLineage(delegating)).toEqual({ parentTaskId: task.id });
    expect(delegatedRunA2ACompletionTarget(delegating)).toEqual({
      type: "a2a",
      parentTaskId: task.id,
      parentContextId: task.contextId,
      parentAgentId: agent.id,
    });
  });

  test("a task that no A2A caller reads links the run but takes no result back", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const task = await makeTask({ actorId: user.id, agentId: agent.id });

    const delegating = await resolveDelegatingTask({
      runId: task.id,
      actor: {
        kind: "user",
        id: user.id,
        organizationId: agent.organizationId,
      },
      delegatingAgentId: agent.id,
    });

    expect(delegatedRunLineage(delegating)).toEqual({ parentTaskId: task.id });
    expect(delegatedRunA2ACompletionTarget(delegating)).toBeUndefined();
  });

  test("a run ID that names someone else's task, another agent's task, a finished task or no task is no link", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const otherAgent = await makeInternalAgent({
      organizationId: agent.organizationId,
    });
    const user = await makeUser();
    const stranger = await makeUser();
    const actor = {
      kind: "user" as const,
      id: user.id,
      organizationId: agent.organizationId,
    };
    const strangersTask = await makeTask({
      actorId: stranger.id,
      agentId: agent.id,
    });
    const otherAgentsTask = await makeTask({
      actorId: user.id,
      agentId: otherAgent.id,
    });

    const finishedTask = await makeTask({
      actorId: user.id,
      agentId: agent.id,
    });
    await A2ATaskModel.updateState(finishedTask.id, "TASK_STATE_COMPLETED");

    for (const runId of [
      strangersTask.id,
      otherAgentsTask.id,
      finishedTask.id,
      crypto.randomUUID(),
      "not-a-task-id",
      undefined,
    ]) {
      const delegating = await resolveDelegatingTask({
        runId,
        actor,
        delegatingAgentId: agent.id,
      });
      expect(delegating).toBeNull();
      expect(delegatedRunLineage(delegating)).toBeUndefined();
    }
  });
});
