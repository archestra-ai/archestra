import { randomUUID } from "node:crypto";
import { TimeInMs } from "@archestra/shared";
import type { WebClient } from "@slack/web-api";
import type { UIMessageChunk } from "ai";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import {
  type ChatMcpElicitationBridge,
  createChatMcpElicitationBridge,
  ELICITATION_ANSWER_TIMEOUT_MS,
  resolveChatMcpElicitation,
} from "@/clients/chat-mcp-elicitation";
import logger from "@/logging";
import { escapeSlackText } from "./slack-message-text";
import { errorMessage } from "./utils";

/**
 * Shows an agent's ask_user question in a Slack thread as buttons (one
 * choice) or checkboxes with a Submit button (several), and hands the click
 * back to the run waiting for it.
 *
 * The wait itself is the chat elicitation bridge's: a pending marker in the
 * shared cache, so a click that reaches another replica still answers the run.
 * Only the person the run answers can pick; anyone else is told so privately.
 */
export function createSlackQuestionElicitation(params: {
  client: WebClient;
  channelId: string;
  threadTs: string;
  /** Slack user id of the person whose message started the run. */
  requesterId: string;
  abortSignal?: AbortSignal;
  /** Runs before a question is posted (ends the streamed reply above it). */
  beforeQuestion?: () => Promise<void>;
}): Pick<ChatMcpElicitationBridge, "elicit"> {
  const { client, channelId, threadTs, requesterId, beforeQuestion } = params;
  // A key the bridge and the clicks share; no conversation row behind it.
  const conversationId = randomUUID();
  const bridge = createChatMcpElicitationBridge({
    conversationId,
    abortSignal: params.abortSignal,
  });
  /** Posted questions by elicitation id, until the bridge reports them closed. */
  const posted = new Map<string, Promise<string | null>>();

  const postQuestion = async (
    data: ElicitationChunkData,
  ): Promise<string | null> => {
    const question = parseChoiceQuestion(data.requestedSchema);
    if (!question) {
      await declineUnshown(data.id, "it is not a choice question");
      return null;
    }
    const stored: SlackQuestion = {
      conversationId,
      requesterId,
      header: data.header,
      question: data.message,
      multiple: question.multiple,
      labels: question.options.map((option) => option.label),
    };
    try {
      await cacheManager.set(
        slackQuestionCacheKey(data.id),
        stored,
        SLACK_QUESTION_TTL_MS,
      );
      await beforeQuestion?.().catch(() => {});
      const blocks = buildQuestionBlocks({
        id: data.id,
        question: stored,
        options: question.options,
      });
      const result = await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: questionFallbackText(stored),
        blocks: blocks as never,
        unfurl_links: false,
        unfurl_media: false,
      });
      return result.ts ?? null;
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), channelId },
        "[SlackQuestion] Could not post the question",
      );
      await declineUnshown(data.id, "it could not be posted");
      return null;
    }
  };

  // The question never reached anyone: end the wait at once instead of
  // holding the run for the whole answer timeout.
  const declineUnshown = async (id: string, reason: string) => {
    logger.info({ id, reason }, "[SlackQuestion] Declining a question");
    await resolveChatMcpElicitation({
      id,
      response: { conversationId, action: "decline" },
    }).catch((error) => {
      logger.warn(
        { error: errorMessage(error), id },
        "[SlackQuestion] Could not decline an unshown question",
      );
    });
  };

  const closeQuestion = async (
    id: string,
    outcome: "answered" | "unanswered" | "cancelled",
  ) => {
    const ts = await posted.get(id);
    posted.delete(id);
    // An answered question was already rewritten by the click that answered it.
    if (!ts || outcome === "answered") return;
    const stored = await cacheManager
      .get<SlackQuestion>(slackQuestionCacheKey(id))
      .catch(() => undefined);
    await client.chat
      .update({
        channel: channelId,
        ts,
        ...closedQuestionContent(
          stored,
          outcome === "unanswered"
            ? ":hourglass: No answer in time."
            : "This question was closed.",
        ),
      })
      .catch((error) => {
        logger.debug(
          { error: errorMessage(error), channelId },
          "[SlackQuestion] Could not close the question",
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

/** Whether a Slack interactive payload is a click on one of these questions. */
export function isSlackQuestionAction(payload: unknown): boolean {
  const p = payload as SlackQuestionPayload;
  return (
    p?.type === "block_actions" &&
    (p.actions ?? []).some((action) =>
      action.action_id?.startsWith(QUESTION_ACTION_PREFIX),
    )
  );
}

/**
 * Answer a question from a click on one of its buttons. A checkbox toggle is
 * not an answer: the Submit click reads the boxes' state.
 */
export async function handleSlackQuestionAction(params: {
  client: WebClient;
  payload: unknown;
}): Promise<void> {
  const { client } = params;
  const p = params.payload as SlackQuestionPayload;
  const action = p.actions?.find((candidate) =>
    candidate.action_id?.startsWith(QUESTION_ACTION_PREFIX),
  );
  if (!action || action.action_id === TOGGLE_ACTION_ID || !action.value) {
    return;
  }
  let value: QuestionButtonValue;
  try {
    value = JSON.parse(action.value) as QuestionButtonValue;
  } catch {
    return;
  }
  if (typeof value.q !== "string") return;

  const channelId = p.channel?.id;
  const messageTs = p.message?.ts;
  const clickerId = p.user?.id;
  if (!channelId || !messageTs || !clickerId) return;

  const stored = await cacheManager.get<SlackQuestion>(
    slackQuestionCacheKey(value.q),
  );
  if (!stored) {
    await updateQuietly(client, {
      channel: channelId,
      ts: messageTs,
      ...closedQuestionContent(undefined, "This question is no longer open."),
    });
    return;
  }
  if (clickerId !== stored.requesterId) {
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: clickerId,
        ...(p.message?.thread_ts && { thread_ts: p.message.thread_ts }),
        text: `Only <@${stored.requesterId}> can answer this question.`,
      })
      .catch((error) => {
        logger.debug(
          { error: errorMessage(error) },
          "[SlackQuestion] Could not tell another person they cannot answer",
        );
      });
    return;
  }

  const selected = stored.multiple
    ? selectedCheckboxIndexes(p.state)
    : typeof value.i === "number"
      ? [value.i]
      : [];
  const labels = selected
    .filter((index) => index >= 0 && index < stored.labels.length)
    .map((index) => stored.labels[index]);
  if (labels.length === 0) {
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: clickerId,
        ...(p.message?.thread_ts && { thread_ts: p.message.thread_ts }),
        text: "Pick at least one option, then press Submit.",
      })
      .catch(() => {});
    return;
  }

  const content = stored.multiple
    ? Object.fromEntries(
        stored.labels.map((label, index) => [
          `option_${index}`,
          labels.includes(label),
        ]),
      )
    : { choice: labels[0] };
  const accepted = await resolveChatMcpElicitation({
    id: value.q,
    response: {
      conversationId: stored.conversationId,
      action: "accept",
      content,
    },
  });
  await updateQuietly(client, {
    channel: channelId,
    ts: messageTs,
    ...closedQuestionContent(
      stored,
      accepted
        ? `:white_check_mark: <@${clickerId}> picked ${labels
            .map((label) => `*${escapeSlackText(label)}*`)
            .join(", ")}`
        : "This question is no longer open.",
    ),
  });
}

/**
 * The options an ask_user form offers, read from the schema the tool builds:
 * one `choice` enum, or one boolean per option. Anything else is not shown.
 *
 * @public — exported for tests
 */
export function parseChoiceQuestion(schema: unknown): {
  multiple: boolean;
  options: Array<{ label: string; description?: string }>;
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
  const options: Array<{ label: string; description?: string }> = [];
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

/** @public — exported for tests */
export function buildQuestionBlocks(params: {
  id: string;
  question: SlackQuestion;
  options: Array<{ label: string; description?: string }>;
}): Record<string, unknown>[] {
  const { id, question, options } = params;
  const value = (index?: number) =>
    JSON.stringify({ q: id, ...(index !== undefined && { i: index }) });
  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: questionText(question) },
    },
  ];
  if (question.multiple) {
    // Slack takes at most 10 options per checkbox group.
    for (let start = 0; start < options.length; start += CHECKBOX_MAX) {
      blocks.push({
        type: "actions",
        block_id: `${CHECKBOX_BLOCK_PREFIX}${start / CHECKBOX_MAX}`,
        elements: [
          {
            type: "checkboxes",
            action_id: TOGGLE_ACTION_ID,
            options: options
              .slice(start, start + CHECKBOX_MAX)
              .map((option, offset) => ({
                text: {
                  type: "plain_text",
                  text: truncate(option.label, OPTION_TEXT_MAX),
                },
                ...(option.description && {
                  description: {
                    type: "plain_text",
                    text: truncate(option.description, OPTION_TEXT_MAX),
                  },
                }),
                value: String(start + offset),
              })),
          },
        ],
      });
    }
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Submit" },
          action_id: SUBMIT_ACTION_ID,
          value: value(),
        },
      ],
    });
  } else {
    blocks.push({
      type: "actions",
      elements: options.map((option, index) => ({
        type: "button",
        text: {
          type: "plain_text",
          text: truncate(option.label, OPTION_TEXT_MAX),
        },
        action_id: `${CHOOSE_ACTION_PREFIX}${index}`,
        value: value(index),
      })),
    });
    const described = options.filter((option) => option.description);
    if (described.length > 0) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: truncate(
              described
                .map(
                  (option) =>
                    `*${escapeSlackText(option.label)}*: ${escapeSlackText(option.description ?? "")}`,
                )
                .join("\n"),
              CONTEXT_TEXT_MAX,
            ),
          },
        ],
      });
    }
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `<@${question.requesterId}> can answer. To answer in your own words, reply in this thread instead.`,
      },
    ],
  });
  return blocks;
}

// =============================================================================
// Internal Helpers
// =============================================================================

/** The question as the click handler needs it, kept in the shared cache. */
export interface SlackQuestion {
  conversationId: string;
  requesterId: string;
  header?: string;
  question: string;
  multiple: boolean;
  labels: string[];
}

interface ElicitationChunkData {
  id: string;
  message: string;
  requestedSchema?: unknown;
  header?: string;
}

interface QuestionButtonValue {
  q?: unknown;
  i?: number;
}

interface SlackQuestionPayload {
  type?: string;
  actions?: Array<{ action_id?: string; value?: string }>;
  user?: { id?: string };
  channel?: { id?: string };
  message?: { ts?: string; thread_ts?: string };
  state?: {
    values?: Record<
      string,
      Record<string, { selected_options?: Array<{ value?: string }> }>
    >;
  };
}

const QUESTION_ACTION_PREFIX = "ask_user_";
const CHOOSE_ACTION_PREFIX = "ask_user_choose_";
const SUBMIT_ACTION_ID = "ask_user_submit";
const TOGGLE_ACTION_ID = "ask_user_toggle";
const CHECKBOX_BLOCK_PREFIX = "ask_user_options_";
const CHECKBOX_MAX = 10;
/** Slack's limit on button and option text. */
const OPTION_TEXT_MAX = 75;
/** Slack's limit on a section's or context element's text. */
const SECTION_TEXT_MAX = 3000;
const CONTEXT_TEXT_MAX = 3000;
/** As long as a run waits for an answer, with room for a late click. */
const SLACK_QUESTION_TTL_MS = ELICITATION_ANSWER_TIMEOUT_MS + TimeInMs.Hour;

function slackQuestionCacheKey(id: string): AllowedCacheKey {
  return `${CacheKey.SlackQuestion}-${id}`;
}

function questionText(question: SlackQuestion): string {
  const header = question.header
    ? `*${escapeSlackText(question.header)}*\n`
    : "";
  return truncate(
    `${header}${escapeSlackText(question.question)}`,
    SECTION_TEXT_MAX,
  );
}

function questionFallbackText(question: SlackQuestion): string {
  return truncate(
    `${question.header ? `${question.header}: ` : ""}${question.question}`,
    SECTION_TEXT_MAX,
  );
}

/** The question with its buttons replaced by how it ended. */
function closedQuestionContent(
  question: SlackQuestion | undefined,
  outcome: string,
): { text: string; blocks: never } {
  const blocks = [
    ...(question
      ? [
          {
            type: "section",
            text: { type: "mrkdwn", text: questionText(question) },
          },
        ]
      : []),
    { type: "context", elements: [{ type: "mrkdwn", text: outcome }] },
  ];
  return {
    text: question ? questionFallbackText(question) : outcome,
    blocks: blocks as never,
  };
}

function selectedCheckboxIndexes(
  state: SlackQuestionPayload["state"],
): number[] {
  const indexes: number[] = [];
  for (const [blockId, actions] of Object.entries(state?.values ?? {})) {
    if (!blockId.startsWith(CHECKBOX_BLOCK_PREFIX)) continue;
    for (const option of actions[TOGGLE_ACTION_ID]?.selected_options ?? []) {
      const index = Number(option.value);
      if (Number.isInteger(index)) indexes.push(index);
    }
  }
  return [...new Set(indexes)].sort((a, b) => a - b);
}

async function updateQuietly(
  client: WebClient,
  args: Parameters<WebClient["chat"]["update"]>[0],
): Promise<void> {
  try {
    await client.chat.update(args);
  } catch (error) {
    logger.debug(
      { error: errorMessage(error) },
      "[SlackQuestion] Could not update the question",
    );
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
