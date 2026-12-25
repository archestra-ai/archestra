import { randomUUID } from "node:crypto";
import { TimeInMs } from "@archestra/shared";
import type { UIMessageChunk } from "ai";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import {
  type ChatMcpElicitationBridge,
  createChatMcpElicitationBridge,
  ELICITATION_ANSWER_TIMEOUT_MS,
  resolveChatMcpElicitation,
} from "@/clients/chat-mcp-elicitation";
import logger from "@/logging";
import type { ChatOpsProvider, IncomingChatMessage } from "@/types";
import { errorMessage } from "./utils";

/**
 * An agent's ask_user question shown in a messaging thread as clickable
 * choices, answered by the person whose message started the run.
 *
 * The wait itself is the chat elicitation bridge's: a pending marker in the
 * shared cache, so a click that reaches another replica still answers the run.
 * Each provider draws the question (`post`) and its closed state (`close`);
 * its click handler reads the question back with `loadChatOpsQuestion` and
 * answers it with `answerChatOpsQuestion`.
 */
export function createChatOpsQuestionElicitation<Handle>(params: {
  /** Provider id of the person whose message started the run. */
  requesterId: string;
  abortSignal?: AbortSignal;
  /** Runs before a question is posted (ends the reply so far above it). */
  beforeQuestion?: () => Promise<void>;
  /** Posts the question; throws when it cannot. */
  post: (question: PostedChatOpsQuestion) => Promise<Handle>;
  /** Replaces a posted question's choices with how it ended. */
  close: (params: {
    handle: Handle;
    question: ChatOpsQuestion | undefined;
    outcome: "unanswered" | "cancelled";
  }) => Promise<void>;
}): Pick<ChatMcpElicitationBridge, "elicit"> {
  const { requesterId, beforeQuestion } = params;
  // A key the bridge and the clicks share; no conversation row behind it.
  const conversationId = randomUUID();
  const bridge = createChatMcpElicitationBridge({
    conversationId,
    abortSignal: params.abortSignal,
  });
  /** Posted questions by elicitation id, until the bridge reports them closed. */
  const posted = new Map<string, Promise<{ handle: Handle } | null>>();

  // The question never reached anyone: end the wait at once instead of
  // holding the run for the whole answer timeout.
  const declineUnshown = async (id: string, reason: string) => {
    logger.info({ id, reason }, "[ChatOpsQuestion] Declining a question");
    await resolveChatMcpElicitation({
      id,
      response: { conversationId, action: "decline" },
    }).catch((error) => {
      logger.warn(
        { error: errorMessage(error), id },
        "[ChatOpsQuestion] Could not decline an unshown question",
      );
    });
  };

  const postQuestion = async (
    data: ElicitationChunkData,
  ): Promise<{ handle: Handle } | null> => {
    const parsed = parseChoiceQuestion(data.requestedSchema);
    if (!parsed) {
      await declineUnshown(data.id, "it is not a choice question");
      return null;
    }
    const question: ChatOpsQuestion = {
      conversationId,
      requesterId,
      header: data.header,
      question: data.message,
      multiple: parsed.multiple,
      labels: parsed.options.map((option) => option.label),
    };
    try {
      await cacheManager.set(
        questionCacheKey(data.id),
        question,
        QUESTION_TTL_MS,
      );
      await beforeQuestion?.().catch(() => {});
      const handle = await params.post({
        id: data.id,
        question,
        options: parsed.options,
      });
      return { handle };
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "[ChatOpsQuestion] Could not post the question",
      );
      await declineUnshown(data.id, "it could not be posted");
      return null;
    }
  };

  const closeQuestion = async (
    id: string,
    outcome: "answered" | "unanswered" | "cancelled",
  ) => {
    const result = await posted.get(id);
    posted.delete(id);
    // An answered question was already rewritten by the click that answered it.
    if (!result || outcome === "answered") return;
    const question = await loadChatOpsQuestion(id);
    await params
      .close({ handle: result.handle, question, outcome })
      .catch((error) => {
        logger.debug(
          { error: errorMessage(error) },
          "[ChatOpsQuestion] Could not close the question",
        );
      });
  };

  bridge.setWriter({
    write(chunk: UIMessageChunk) {
      if (chunk.type === "data-mcp-elicitation") {
        const data = chunk.data as ElicitationChunkData;
        posted.set(data.id, postQuestion(data));
        return;
      }
      if (chunk.type === "data-mcp-elicitation-resolved") {
        const data = chunk.data as {
          id: string;
          outcome: "answered" | "unanswered" | "cancelled";
        };
        void closeQuestion(data.id, data.outcome);
      }
    },
  });

  return { elicit: (request) => bridge.elicit(request) };
}

/**
 * A provider that can show the run's ordinary ask_user questions in the
 * sender's conversation as clickable choices, answerable only by that sender.
 * Providers without interactive messages leave ask_user headless.
 */
export interface ChatOpsQuestionProvider {
  /**
   * Undefined when this message has nowhere to show a question.
   * `beforeQuestion` ends the reply written so far, above the question.
   */
  createQuestionElicitation(params: {
    message: IncomingChatMessage;
    abortSignal?: AbortSignal;
    beforeQuestion?: () => Promise<void>;
  }): Pick<ChatMcpElicitationBridge, "elicit"> | undefined;
}

export function canAskChatOpsQuestions(
  provider: ChatOpsProvider,
): provider is ChatOpsProvider & ChatOpsQuestionProvider {
  return (
    typeof (provider as Partial<ChatOpsQuestionProvider>)
      .createQuestionElicitation === "function"
  );
}

/** A posted question, as a click on it finds it in the shared cache. */
export async function loadChatOpsQuestion(
  id: string,
): Promise<ChatOpsQuestion | undefined> {
  return cacheManager
    .get<ChatOpsQuestion>(questionCacheKey(id))
    .catch(() => undefined);
}

/**
 * Answer a question with the options picked, by index. The caller has already
 * checked that the person clicking is the question's requester.
 */
export async function answerChatOpsQuestion(params: {
  id: string;
  question: ChatOpsQuestion;
  picked: number[];
}): Promise<
  | { status: "answered"; labels: string[] }
  | { status: "nothing_picked" }
  | { status: "closed" }
> {
  const { id, question } = params;
  const indexes = [...new Set(params.picked)]
    .filter(
      (index) =>
        Number.isInteger(index) && index >= 0 && index < question.labels.length,
    )
    .sort((a, b) => a - b);
  const labels = (question.multiple ? indexes : indexes.slice(0, 1)).map(
    (index) => question.labels[index],
  );
  if (labels.length === 0) return { status: "nothing_picked" };
  const content = question.multiple
    ? Object.fromEntries(
        question.labels.map((label, index) => [
          `option_${index}`,
          labels.includes(label),
        ]),
      )
    : { choice: labels[0] };
  const accepted = await resolveChatMcpElicitation({
    id,
    response: {
      conversationId: question.conversationId,
      action: "accept",
      content,
    },
  });
  return accepted ? { status: "answered", labels } : { status: "closed" };
}

/**
 * The options an ask_user form offers, read from the schema the tool builds:
 * one `choice` enum, or one boolean per option. Anything else is not shown.
 *
 * @public — exported for tests
 */
export function parseChoiceQuestion(schema: unknown): {
  multiple: boolean;
  options: ChatOpsQuestionOption[];
} | null {
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  const properties = schema.properties;
  const choice = properties.choice;
  if (isRecord(choice) && Array.isArray(choice.enum)) {
    const labels = choice.enum.filter(
      (label): label is string => typeof label === "string",
    );
    const descriptions = Array.isArray(choice.enumDescriptions)
      ? choice.enumDescriptions
      : [];
    if (labels.length === 0) return null;
    return {
      multiple: false,
      options: labels.map((label, index) => {
        const description = descriptions[index];
        return typeof description === "string" && description
          ? { label, description }
          : { label };
      }),
    };
  }
  const options: ChatOpsQuestionOption[] = [];
  for (let index = 0; isRecord(properties[`option_${index}`]); index++) {
    const option = properties[`option_${index}`] as Record<string, unknown>;
    if (option.type !== "boolean" || typeof option.title !== "string") {
      return null;
    }
    options.push(
      typeof option.description === "string" && option.description
        ? { label: option.title, description: option.description }
        : { label: option.title },
    );
  }
  return options.length > 0 ? { multiple: true, options } : null;
}

/** The question as a click handler needs it, kept in the shared cache. */
export interface ChatOpsQuestion {
  conversationId: string;
  requesterId: string;
  header?: string;
  question: string;
  multiple: boolean;
  labels: string[];
}

export interface ChatOpsQuestionOption {
  label: string;
  description?: string;
}

/** What a provider draws: the question, its options, and the id clicks carry. */
export interface PostedChatOpsQuestion {
  id: string;
  question: ChatOpsQuestion;
  options: ChatOpsQuestionOption[];
}

// =============================================================================
// Internal Helpers
// =============================================================================

interface ElicitationChunkData {
  id: string;
  message: string;
  requestedSchema?: unknown;
  header?: string;
}

/** As long as a run waits for an answer, with room for a late click. */
const QUESTION_TTL_MS = ELICITATION_ANSWER_TIMEOUT_MS + TimeInMs.Hour;

function questionCacheKey(id: string): AllowedCacheKey {
  return `${CacheKey.ChatOpsQuestion}-${id}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
