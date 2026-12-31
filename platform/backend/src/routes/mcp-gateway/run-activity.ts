import { randomUUID } from "node:crypto";
import { buildA2AToolActivity } from "@/agents/a2a/a2a-activity";
import { a2aTaskRunService } from "@/agents/a2a/a2a-task-run-service";
import type { TokenAuthContext } from "@/clients/mcp-client";
import logger from "@/logging";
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
 *
 * Reporting never decides the call: when the task cannot be read or an event
 * cannot be written, the tool still runs and its result is still returned.
 */
export async function trackRunToolActivity<T>(params: {
  tokenAuth: TokenAuthContext | undefined;
  agentId: string;
  toolName: string;
  input: unknown;
  execute: () => Promise<T>;
}): Promise<T> {
  const task = await currentTaskOfCallingRun(params).catch((error) => {
    logger.warn({ err: error }, "Could not resolve a gateway call's run task");
    return null;
  });
  if (!task) return params.execute();

  const toolCallId = randomUUID();
  const report = async (
    kind: "tool.started" | "tool.completed" | "tool.failed",
  ) => {
    try {
      await a2aTaskRunService.appendActivity({
        taskId: task.id,
        contextId: task.contextId,
        activity: buildA2AToolActivity({
          kind,
          toolCallId,
          toolName: params.toolName,
          input: params.input,
        }),
      });
    } catch (error) {
      logger.warn(
        { err: error, taskId: task.id, kind },
        "Could not report a gateway tool call as task activity",
      );
    }
  };

  await report("tool.started");
  let result: T;
  try {
    result = await params.execute();
  } catch (error) {
    await report("tool.failed");
    throw error;
  }
  await report(isErrorResult(result) ? "tool.failed" : "tool.completed");
  return result;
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

/** An MCP tool that failed returns a result marked as an error, not a throw. */
function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { isError?: unknown }).isError === true
  );
}
