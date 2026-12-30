import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { a2aTaskEventNotifier } from "@/agents/a2a/a2a-task-event-notifier";
import { CHATOPS_NO_REPLY_SENTINEL } from "@/agents/chatops/constants";
import { buildTaskCompletionNotification } from "@/agents/task-completion-notification";
import {
  agentCredentialSetupUrl,
  credentialsNeededMessage,
} from "@/archestra-mcp-server/helpers";
import { CacheKey, cacheManager } from "@/cache-manager";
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
        if (params.target.type === "a2a") {
          // Loaded here for the same reason as in `deliver` below.
          const { waitForDelegatingTurnToEnd } =
            await import("@/agents/a2a/a2a-delegated-result-delivery");
          await waitForDelegatingTurnToEnd(params.target);
        }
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
 * The run's final reply, with the setup link for the personal credentials it
 * started without when the reply is about one of them. Launch recorded them,
 * so the link reaches the person however the model worded its reply.
 */
function withCredentialSetupNotice(params: {
  text: string;
  state: string;
  run: Pick<AgentRunRecord, "agentId" | "unavailableCredentials"> | null;
  /** Email bodies are plain text: write the address out, not a Markdown link. */
  plainText: boolean;
}): string {
  const { text, run } = params;
  // Only a run that got going has a reply to add to; a failed launch never
  // started without anything.
  if (!run || params.state !== "TASK_STATE_COMPLETED") return text;
  // A reply the model chose to keep silent stays silent.
  if (text.includes(CHATOPS_NO_REPLY_SENTINEL)) return text;
  const notice = credentialSetupNotice({
    agentId: run.agentId,
    entries: credentialsBroughtUp(text, run.unavailableCredentials ?? []),
    plainText: params.plainText,
    text,
  });
  return notice ? `${text}\n\n${notice}` : text;
}

/**
 * A progress update the run posts to its thread, with the setup link for a
 * credential it started without when the update is about one, the first time
 * that credential comes up. A run that hits the wall says so as it happens,
 * long before its final reply.
 */
export async function withRunUpdateCredentialNotice(params: {
  text: string;
  run: Pick<AgentRunRecord, "taskId" | "agentId" | "unavailableCredentials">;
}): Promise<string> {
  const { text, run } = params;
  const told = await toldCredentialKeys(run.taskId);
  const entries = credentialsBroughtUp(
    text,
    run.unavailableCredentials ?? [],
  ).filter(({ key }) => !told.has(key));
  const notice = credentialSetupNotice({
    agentId: run.agentId,
    entries,
    plainText: false,
    text,
  });
  if (!notice) return text;
  await rememberToldCredentialKeys(
    run.taskId,
    entries.map(({ key }) => key),
  );
  return `${text}\n\n${notice}`;
}

/**
 * Tells the person, in the thread a run reports to, that it started without a
 * personal connection they had set up and that no longer works. They expect
 * it to be there, so they hear it when the run starts, not once it is stuck.
 * Credentials they never set up stay unmentioned until the run needs one.
 */
export async function notifyRunStartedWithoutConnection(
  run: Pick<
    AgentRunRecord,
    | "taskId"
    | "agentId"
    | "organizationId"
    | "completionTarget"
    | "unavailableCredentials"
  >,
): Promise<void> {
  const target = run.completionTarget;
  const broken = (run.unavailableCredentials ?? []).filter(
    (entry) => entry.reconnect,
  );
  if (target?.type !== "chatops" || broken.length === 0) return;
  const notice = credentialSetupNotice({
    agentId: run.agentId,
    entries: broken,
    plainText: false,
    text: "",
  });
  if (!notice) return;
  try {
    const agent = await AgentModel.findById(run.agentId);
    const { chatOpsManager } = await import("@/agents/chatops/chatops-manager");
    await chatOpsManager.notifyBindingThread({
      bindingId: target.bindingId,
      threadId: target.threadId,
      pinnedAgentId: target.pinnedAgentId,
      agentName: agent?.name,
      text: notice,
      ...(target.conversationReference && {
        conversationReference: target.conversationReference,
      }),
    });
    await rememberToldCredentialKeys(
      run.taskId,
      broken.map(({ key }) => key),
    );
  } catch (error) {
    logger.warn(
      { err: error, taskId: run.taskId },
      "Failed to tell the run's thread it started without a broken connection",
    );
  }
}

type UnavailableCredential = NonNullable<
  AgentRunRecord["unavailableCredentials"]
>[number];

/**
 * The credentials a message is about: the ones it names by key or label.
 * A message that only speaks of credentials or sign-in in general ("no GitHub
 * credentials are available") is about the connections that broke, which the
 * run was expected to have, or about all of them when none broke. An Agent may
 * declare optional credentials few people set up (a second provider's key, a
 * reviewer token); a message that does not bring one up says nothing of it.
 */
function credentialsBroughtUp(
  text: string,
  unavailable: UnavailableCredential[],
): UnavailableCredential[] {
  const lower = text.toLowerCase();
  const named = unavailable.filter(
    ({ key, label }) =>
      new RegExp(`\\b${escapeRegExp(key)}\\b`).test(text) ||
      (label.trim().length > 0 && lower.includes(label.trim().toLowerCase())),
  );
  if (named.length > 0) return named;
  if (!CREDENTIAL_WORDS.test(text)) return [];
  const broken = unavailable.filter((entry) => entry.reconnect);
  return broken.length > 0 ? broken : unavailable;
}

/**
 * What to tell the person about these credentials, with one link to set them
 * all up. Empty when there is nothing to tell, or the message already carries
 * that exact link.
 */
function credentialSetupNotice(params: {
  agentId: string;
  entries: UnavailableCredential[];
  plainText: boolean;
  /** The message the notice goes with. */
  text: string;
}): string {
  const { entries } = params;
  if (entries.length === 0) return "";
  const url = agentCredentialSetupUrl(
    params.agentId,
    entries.map(({ key }) => key),
  );
  // The exact link, not a longer one whose last key merely starts the same.
  if (new RegExp(`${escapeRegExp(url)}(?![\\w%-])`).test(params.text))
    return "";
  const reconnect = entries.filter((entry) => entry.reconnect);
  const add = entries.filter((entry) => !entry.reconnect);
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
  return lines.join("\n\n");
}

/** How long a run's thread remembers which setup links it was sent. */
const TOLD_CREDENTIALS_TTL_MS = 24 * 60 * 60 * 1000;

async function toldCredentialKeys(taskId: string): Promise<Set<string>> {
  const told = await cacheManager.get<string[]>(
    `${CacheKey.RunCredentialNotice}-${taskId}`,
  );
  return new Set(told ?? []);
}

/** Best effort: a lost write only means the link may be sent once more. */
async function rememberToldCredentialKeys(
  taskId: string,
  keys: string[],
): Promise<void> {
  try {
    const told = await toldCredentialKeys(taskId);
    await cacheManager.set(
      `${CacheKey.RunCredentialNotice}-${taskId}`,
      [...new Set([...told, ...keys])],
      TOLD_CREDENTIALS_TTL_MS,
    );
  } catch (error) {
    logger.warn(
      { err: error, taskId },
      "Could not remember which credential setup links a run's thread was sent",
    );
  }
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

  if (params.target.type === "a2a") {
    // Loaded here: starting a task reaches the A2A manager, which reaches
    // this module through the run tools.
    const { deliverDelegatedResultToA2AContext } =
      await import("@/agents/a2a/a2a-delegated-result-delivery");
    await deliverDelegatedResultToA2AContext({
      taskId: params.taskId,
      target: params.target,
      agentName: params.agentName,
      text: params.text,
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
    params.target.type === "email"
      ? params.target.providerId
      : params.target.type;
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
