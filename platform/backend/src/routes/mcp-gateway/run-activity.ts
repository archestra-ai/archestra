import { randomUUID } from "node:crypto";
import { buildA2AToolActivity } from "@/agents/a2a/a2a-activity";
import { a2aTaskRunService } from "@/agents/a2a/a2a-task-run-service";
import type { TokenAuthContext } from "@/clients/mcp-client";
import { A2ATaskModel, AgentRunModel, AgentWorkspaceModel } from "@/models";
import {
  agentRunIdOfGatewayToken,
  isAgentRunGatewayToken,
} from "@/services/agent-runtime/runtime-contract";
import { UuidIdSchema } from "@/types";

/**
 * Reports the tool calls an Agent Runtime run makes through the gateway as
 * activity on the run's task, so a client following the task sees them like
 * the tool calls of an agent that runs in process.
 *
 * Which task a call belongs to is read from the caller's credential, never
 * from a header: only the token issued to a run names that run. A run's
 * later turn has its own task, so the workspace's current task is used.
 *
 * What the client runs inside its container without the gateway (a shell
 * command, a file edit) is not seen here.
 */
export async function trackRunToolActivity<T>(params: {
  tokenAuth: TokenAuthContext | undefined;
  agentId: string;
  toolName: string;
  input: unknown;
  execute: () => Promise<T>;
}): Promise<T> {
  const task = await currentTaskOfCallingRun(params);
  if (!task) return params.execute();

  const toolCallId = randomUUID();
  const report = (kind: "tool.started" | "tool.completed" | "tool.failed") =>
    a2aTaskRunService.appendActivity({
      taskId: task.id,
      contextId: task.contextId,
      activity: buildA2AToolActivity({
        kind,
        toolCallId,
        toolName: params.toolName,
        input: params.input,
      }),
    });

  await report("tool.started");
  try {
    const result = await params.execute();
    await report("tool.completed");
    return result;
  } catch (error) {
    await report("tool.failed");
    throw error;
  }
}

// === Internal helpers ===

async function currentTaskOfCallingRun(params: {
  tokenAuth: TokenAuthContext | undefined;
  agentId: string;
}) {
  const { tokenAuth } = params;
  if (!tokenAuth || !isAgentRunGatewayToken(tokenAuth)) return null;
  const runId = agentRunIdOfGatewayToken(tokenAuth.tokenId);
  const gatewayTokenId = UuidIdSchema.safeParse(tokenAuth.tokenId);
  const run = await AgentRunModel.findLiveByCredential({
    agentId: params.agentId,
    ...(runId
      ? { runId }
      : gatewayTokenId.success
        ? { gatewayTokenId: gatewayTokenId.data }
        : {}),
  });
  if (!run) return null;
  const workspace = await AgentWorkspaceModel.findByWorkloadName(
    run.workloadName,
  );
  return A2ATaskModel.findById(workspace?.lastTaskId ?? run.taskId);
}
