import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { a2aTaskEventNotifier } from "@/agents/a2a/a2a-task-event-notifier";
import { CHATOPS_NO_REPLY_SENTINEL } from "@/agents/chatops/constants";
import { buildTaskCompletionNotification } from "@/agents/task-completion-notification";
import { credentialsNeededMessage } from "@/archestra-mcp-server/helpers";
import logger from "@/logging";
import {
  A2AArtifactModel,
  A2ATaskModel,
  AgentModel,
  AgentRunModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import { reportAgentRunCompletionDelivery } from "@/observability/metrics/agent-runtime";
import { setSpanError } from "@/observability/tracing";
import type {
  AgentRunCompletionTarget,
  AgentRunRecord,
  IncomingEmail,
} from "@/types";

export async function watchTaskCompletion(params: {
  taskId: string;
  target: AgentRunCompletionTarget;
  agentName: string;
  beforeDelivery?: () => Promise<void>;
}): Promise<void> {
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  try {
    while (Date.now() < deadline) {
      const task = await A2ATaskModel.findById(params.taskId);
      if (!task) return;

      const notification = buildTaskCompletionNotification({
        state: task.state,
        statusReason: task.statusReason,
        output: await artifactText(params.taskId),
      });
      if (notification) {
        await params.beforeDelivery?.();
        const execution = await AgentRunModel.findByTaskId(params.taskId);
        const claimedExecution = execution
          ? await AgentRunModel.claimCompletionNotification(params.taskId)
          : null;
        if (execution && !claimedExecution) return;
        try {
          await traceCompletionDelivery({
            taskId: params.taskId,
            target: params.target,
            callback: () =>
              deliver({
                taskId: params.taskId,
                target: params.target,
                agentName: params.agentName,
                text: withCredentialSetupNotice(notification, execution),
              }),
          });
          reportAgentRunCompletionDelivery(params.target.type, "success");
          if (claimedExecution) {
            await AgentRunModel.markCompletionNotified(claimedExecution.id);
          }
        } catch (error) {
          reportAgentRunCompletionDelivery(params.target.type, "failed");
          if (claimedExecution) {
            await AgentRunModel.releaseCompletionNotification(
              claimedExecution.id,
            );
          }
          throw error;
        }
        return;
      }

      await a2aTaskEventNotifier.wait({
        key: params.taskId,
        timeoutMs: TASK_WATCH_FALLBACK_MS,
      });
    }
  } catch (error) {
    logger.warn(
      { error, taskId: params.taskId, targetType: params.target.type },
      "Agent task completion watcher did not deliver",
    );
  }
}

/**
 * Tells the person a running run's personal credential stopped working, in
 * the chat thread the run reports to, with a link to connect it again. The
 * run keeps going and picks up the new value on its next credential refresh.
 * Runs that report nowhere (or by email) get nothing: there is no thread.
 */
export async function notifyRunCredentialReconnect(params: {
  session: Pick<
    AgentRunRecord,
    "taskId" | "agentId" | "organizationId" | "completionTarget"
  >;
  credentials: Array<{ key: string; credentialId: string }>;
}): Promise<void> {
  const target = params.session.completionTarget;
  if (target?.type !== "chatops" || params.credentials.length === 0) return;
  try {
    const missing = await Promise.all(
      params.credentials.map(async ({ key, credentialId }) => {
        const definition = await RuntimeCredentialDefinitionModel.find({
          organizationId: params.session.organizationId,
          key: credentialId,
        });
        return { key, label: definition?.name ?? key, reconnect: true };
      }),
    );
    const agent = await AgentModel.findById(params.session.agentId);
    const { chatOpsManager } = await import("@/agents/chatops/chatops-manager");
    await chatOpsManager.notifyBindingThread({
      bindingId: target.bindingId,
      threadId: target.threadId,
      pinnedAgentId: target.pinnedAgentId,
      agentName: agent?.name,
      text: credentialsNeededMessage({
        agentId: params.session.agentId,
        missing,
        duringRun: true,
      }),
      ...(target.conversationReference && {
        conversationReference: target.conversationReference,
      }),
    });
  } catch (error) {
    logger.warn(
      { err: error, taskId: params.session.taskId },
      "Failed to post the credential reconnect notice to the run's thread",
    );
  }
}

// === Internal helpers ===

/**
 * The reply with the setup link for the optional personal credentials the run
 * started without. Launch recorded them, so the link reaches the person
 * however the model worded its reply; a reply that already links to the
 * Agent's credential setup is left as it is.
 */
function withCredentialSetupNotice(
  text: string,
  run: Pick<AgentRunRecord, "agentId" | "unavailableCredentials"> | null,
): string {
  const unavailable = run?.unavailableCredentials ?? [];
  if (!run || unavailable.length === 0) return text;
  // A reply the model chose to keep silent stays silent.
  if (text.includes(CHATOPS_NO_REPLY_SENTINEL)) return text;
  if (text.includes(`/agents/${run.agentId}?setup=credentials`)) return text;
  const notice = credentialsNeededMessage({
    agentId: run.agentId,
    missing: unavailable,
    startedWithout: true,
  });
  return `${text}\n\n${notice}`;
}

async function artifactText(taskId: string): Promise<string> {
  const artifacts = await A2AArtifactModel.findByTaskId(taskId);
  return artifacts
    .flatMap((artifact) =>
      Array.isArray(artifact.parts) ? artifact.parts : [],
    )
    .map((part) =>
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("")
    .trim();
}

async function deliver(params: {
  taskId: string;
  target: AgentRunCompletionTarget;
  agentName: string;
  text: string;
}): Promise<void> {
  if (params.target.type === "chatops") {
    const { chatOpsManager } = await import("@/agents/chatops/chatops-manager");
    await chatOpsManager.notifyBindingThread({
      taskId: params.taskId,
      bindingId: params.target.bindingId,
      threadId: params.target.threadId,
      pinnedAgentId: params.target.pinnedAgentId,
      agentName: params.agentName,
      text: params.text,
      ...(params.target.conversationReference && {
        conversationReference: params.target.conversationReference,
      }),
      ...(params.target.originatingTaskId === params.taskId &&
        params.target.placeholderActivityId && {
          placeholderActivityId: params.target.placeholderActivityId,
        }),
      ...(params.target.originatingTaskId === params.taskId &&
        params.target.muteMarkerAtStart !== undefined && {
          muteMarkerAtStart: params.target.muteMarkerAtStart,
        }),
    });
    return;
  }

  const { getEmailProvider } = await import("@/agents/incoming-email");
  const provider = getEmailProvider();
  if (!provider || provider.providerId !== params.target.providerId) {
    throw new Error(
      `Email provider ${params.target.providerId} is not configured`,
    );
  }
  await provider.sendReply({
    originalEmail: toIncomingEmail(params.target),
    body: params.text,
    agentName: params.agentName,
  });
}

async function traceCompletionDelivery(params: {
  taskId: string;
  target: AgentRunCompletionTarget;
  callback: () => Promise<void>;
}): Promise<void> {
  const messagingSystem =
    params.target.type === "email" ? params.target.providerId : "chatops";
  return trace.getTracer("archestra").startActiveSpan(
    `send_completion ${messagingSystem}`,
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        "messaging.system": messagingSystem,
        "messaging.operation.name": "send_completion",
        "messaging.operation.type": "send",
        "messaging.message.id": params.taskId,
      },
    },
    async (span) => {
      try {
        await params.callback();
        span.setStatus({ code: SpanStatusCode.OK });
      } catch (error) {
        setSpanError({ span, error });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

function toIncomingEmail(
  target: Extract<AgentRunCompletionTarget, { type: "email" }>,
): IncomingEmail {
  return {
    messageId: target.originalMessageId,
    fromAddress: target.fromAddress,
    toAddress: target.toAddress,
    subject: target.subject ?? "",
    body: "",
    receivedAt: new Date(),
  };
}

const TASK_WATCH_FALLBACK_MS = 30_000;
