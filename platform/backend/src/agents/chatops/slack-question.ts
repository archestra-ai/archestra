import type { WebClient } from "@slack/web-api";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import logger from "@/logging";
import {
  answerChatOpsQuestion,
  type ChatOpsQuestion,
  type ChatOpsQuestionOption,
  createChatOpsQuestionElicitation,
  loadChatOpsQuestion,
} from "./chatops-question";
import { escapeSlackText } from "./slack-message-text";
import { errorMessage } from "./utils";

/**
 * Shows an agent's ask_user question in a Slack thread as buttons (one
 * choice) or checkboxes with a Submit button (several), and hands the click
 * back to the run waiting for it. Only the person the run answers can pick;
 * anyone else is told so privately.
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
  const { client, channelId, threadTs } = params;
  return createChatOpsQuestionElicitation<string>({
    requesterId: params.requesterId,
    abortSignal: params.abortSignal,
    beforeQuestion: params.beforeQuestion,
    post: async (posted) => {
      const result = await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: questionFallbackText(posted.question),
        blocks: buildQuestionBlocks(posted) as never,
        unfurl_links: false,
        unfurl_media: false,
      });
      if (!result.ts) throw new Error("Slack returned no message ts");
      return result.ts;
    },
    close: async ({ handle, question, outcome }) => {
      await client.chat.update({
        channel: channelId,
        ts: handle,
        ...closedQuestionContent(
          question,
          outcome === "unanswered"
            ? ":hourglass: No answer in time."
            : "This question was closed.",
        ),
      });
    },
  });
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

  const tellClicker = (text: string) =>
    client.chat
      .postEphemeral({
        channel: channelId,
        user: clickerId,
        ...(p.message?.thread_ts && { thread_ts: p.message.thread_ts }),
        text,
      })
      .catch((error) => {
        logger.debug(
          { error: errorMessage(error) },
          "[SlackQuestion] Could not answer a click privately",
        );
      });

  const question = await loadChatOpsQuestion(value.q);
  if (!question) {
    await updateQuietly(client, {
      channel: channelId,
      ts: messageTs,
      ...closedQuestionContent(undefined, NO_LONGER_OPEN),
    });
    return;
  }
  if (clickerId !== question.requesterId) {
    await tellClicker(
      `Only <@${question.requesterId}> can answer this question.`,
    );
    return;
  }

  const result = await answerChatOpsQuestion({
    id: value.q,
    question,
    picked: question.multiple
      ? selectedCheckboxIndexes(p.state)
      : typeof value.i === "number"
        ? [value.i]
        : [],
  });
  if (result.status === "nothing_picked") {
    await tellClicker("Pick at least one option, then press Submit.");
    return;
  }
  await updateQuietly(client, {
    channel: channelId,
    ts: messageTs,
    ...closedQuestionContent(
      question,
      result.status === "answered"
        ? `:white_check_mark: <@${clickerId}> picked ${result.labels
            .map((label) => `*${escapeSlackText(label)}*`)
            .join(", ")}`
        : NO_LONGER_OPEN,
    ),
  });
}

/** @public — exported for tests */
export function buildQuestionBlocks(params: {
  id: string;
  question: ChatOpsQuestion;
  options: ChatOpsQuestionOption[];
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

const NO_LONGER_OPEN = "This question is no longer open.";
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

function questionText(question: ChatOpsQuestion): string {
  const header = question.header
    ? `*${escapeSlackText(question.header)}*\n`
    : "";
  return truncate(
    `${header}${escapeSlackText(question.question)}`,
    SECTION_TEXT_MAX,
  );
}

function questionFallbackText(question: ChatOpsQuestion): string {
  return truncate(
    `${question.header ? `${question.header}: ` : ""}${question.question}`,
    SECTION_TEXT_MAX,
  );
}

/** The question with its buttons replaced by how it ended. */
function closedQuestionContent(
  question: ChatOpsQuestion | undefined,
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
      indexes.push(Number(option.value));
    }
  }
  return indexes;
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
