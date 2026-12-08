import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { a2aTaskEventNotifier } from "@/agents/a2a/a2a-task-event-notifier";
import { CHATOPS_NO_REPLY_SENTINEL } from "@/agents/chatops/constants";
import { buildTaskCompletionNotification } from "@/agents/task-completion-notification";
import {
  agentCredentialSetupUrl,
  credentialsNeededMessage,
} from "@/archestra-mcp-server/helpers";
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
                text: withCredentialSetupNotice({
                  text: notification,
                  state: task.state,
                  run: execution,
                  plainText: params.target.type === "email",
                }),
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
 * however the model worded its reply; a reply that already carries that exact
 * link is left as it is.
 */
function withCredentialSetupNotice(params: {
  text: string;
  state: string;
  run: Pick<AgentRunRecord, "agentId" | "unavailableCredentials"> | null;
  /** Email bodies are plain text: write the address out, not a Markdown link. */
  plainText: boolean;
}): string {
  const { text, run } = params;
  const unavailable = run?.unavailableCredentials ?? [];
  // Only a run that got going has a reply to add to; a failed launch never
  // started without anything.
  if (
    !run ||
    unavailable.length === 0 ||
    params.state !== "TASK_STATE_COMPLETED"
  )
    return text;
  // A reply the model chose to keep silent stays silent.
  if (text.includes(CHATOPS_NO_REPLY_SENTINEL)) return text;
  // Only a reply that brings up a credential gets the notice. An Agent may
  // declare optional credentials few people set up (a second provider's key,
  // a reviewer token); a run that never needed one says nothing about it, and
  // a notice on all its replies would teach people to skip the one that counts.
  if (!mentionsCredential(text, unavailable)) return text;
  const url = agentCredentialSetupUrl(
    run.agentId,
    unavailable.map(({ key }) => key),
  );
  // The exact link, not a longer one whose last key merely starts the same.
  if (new RegExp(`${escapeRegExp(url)}(?![\\w%-])`).test(text)) return text;
  const reconnect = unavailable.filter((entry) => entry.reconnect);
  const add = unavailable.filter((entry) => !entry.reconnect);
  const lines: string[] = [];
  if (add.length > 0)
    lines.push(
      `This run started without credentials you have not set up yet: ${inertLabels(add, params.plainText)}.`,
    );
  if (reconnect.length > 0)
    lines.push(
      `Your ${inertLabels(reconnect, params.plainText)} connection no longer works, so this run started without it. Connect it again.`,
    );
  const action = add.length === 0 ? "Reconnect" : "Set up credentials";
  lines.push(
    params.plainText
      ? `${action}: ${url} — then send your message again.`
      : `[${action}](${url}), then send your message again.`,
  );
  return [text, ...lines].join("\n\n");
}

/**
 * Credential labels as text that renders as nothing but itself. A person who
 * may only add a personal credential to an Agent still chooses its label, and
 * the notice goes out in other people's runs as the bot, so a label with
 * anything beyond words (a dot that could start a domain, a line break, link
 * syntax) is replaced by its key, an environment variable name.
 */
function inertLabels(
  entries: Array<{ key: string; label: string }>,
  plainText: boolean,
): string {
  return entries
    .map(({ key, label }) => {
      const name = SAFE_LABEL.test(label) ? label : key;
      return plainText ? `"${name}"` : `\`${name}\``;
    })
    .join(", ");
}

/**
 * Whether the reply talks about a credential: one of the missing ones by key
 * or label, or a credential or sign-in problem in general ("missing GitHub
 * credentials", "authentication is unavailable", "no GitHub login").
 */
function mentionsCredential(
  text: string,
  unavailable: Array<{ key: string; label: string }>,
): boolean {
  if (CREDENTIAL_WORDS.test(text)) return true;
  const lower = text.toLowerCase();
  return unavailable.some(
    ({ key, label }) =>
      new RegExp(`\\b${escapeRegExp(key)}\\b`).test(text) ||
      (label.trim().length > 0 && lower.includes(label.trim().toLowerCase())),
  );
}

const CREDENTIAL_WORDS =
  /\b(?:credentials?|auth|authenticat\w*|unauthori[sz]ed|re-?auth\w*|login|logged in|sign(?:ed)? in|reconnect\w*)\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SAFE_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} _'&+-]{0,79}$/u;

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
