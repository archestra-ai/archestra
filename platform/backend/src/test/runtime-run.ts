import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
} from "@/models";
import type { OpenAppaSession } from "@/openappa/service";
import { runtimeOpenAppaSession } from "@/services/agent-runtime/runtime-identity";
import type { AgentWorkspace } from "@/types/agent-workspace";

/** A live run a user started, with the guardrails session it opened. */
export async function seedRuntimeRun(params: {
  organizationId: string;
  userId: string;
  agentId: string;
}): Promise<{
  taskId: string;
  workspace: AgentWorkspace;
  session: OpenAppaSession;
}> {
  const { organizationId, userId, agentId } = params;
  const actor = { actorKind: "user" as const, actorId: userId };
  const context = await A2AContextModel.create(actor);
  const task = await A2ATaskModel.create({
    contextId: context.id,
    agentId,
    state: "TASK_STATE_WORKING",
  });
  const run = {
    organizationId,
    agentId,
    ...actor,
    workloadName: `runtime-review-${task.id}`,
    backend: "kubernetes" as const,
    runtimeScope: "test",
  };
  await AgentRunModel.create({ ...run, taskId: task.id, actorUserId: userId });
  const workspace = await AgentWorkspaceModel.create({
    ...run,
    state: "active",
    activeTaskId: task.id,
    lastTaskId: task.id,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return {
    taskId: task.id,
    workspace,
    session: runtimeOpenAppaSession({
      ...run,
      workspaceId: workspace.id,
    }),
  };
}
