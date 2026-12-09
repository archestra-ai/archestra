import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import logger from "@/logging";
import {
  answerChatOpsQuestion,
  type ChatOpsQuestion,
  createChatOpsQuestionElicitation,
  loadChatOpsQuestion,
  type PostedChatOpsQuestion,
} from "./chatops-question";
import { errorMessage } from "./utils";

/**
 * Shows an agent's ask_user question in a Teams conversation as an Adaptive
 * Card: one button per option (one choice), or a checkbox list with a Submit
 * button (several). The card is rewritten with the answer, or closed when the
 * run stops waiting. Only the person the run answers can pick.
 *
 * Sending and updating go through the caller, which holds the conversation.
 */
export function createMsTeamsQuestionElicitation(params: {
  /** Entra object id of the person whose message started the run. */
  requesterId: string;
  requesterName: string;
  /**
   * Whether a typed reply from the requester replaces the waiting run (and
   * so answers in their own words); the card offers it only then.
   */
  typedReplyAnswers?: boolean;
  abortSignal?: AbortSignal;
  /** Runs before a question is posted (removes the "Thinking..." placeholder). */
  beforeQuestion?: () => Promise<void>;
  /** Sends a card into the conversation; resolves to the new activity id. */
  sendCard: (card: AdaptiveCard) => Promise<string | undefined>;
  /** Replaces a sent card. */
  updateCard: (activityId: string, card: AdaptiveCard) => Promise<void>;
}): Pick<ChatMcpElicitationBridge, "elicit"> {
  const { requesterName, typedReplyAnswers = false } = params;
  return createChatOpsQuestionElicitation<string>({
    requesterId: params.requesterId,
    abortSignal: params.abortSignal,
    beforeQuestion: params.beforeQuestion,
    post: async (posted) => {
      const activityId = await params.sendCard(
        buildMsTeamsQuestionCard({
          ...posted,
          requesterName,
          typedReplyAnswers,
        }),
      );
      if (!activityId) throw new Error("Teams returned no activity id");
      return activityId;
    },
    close: async ({ handle, question, outcome }) => {
      await params.updateCard(
        handle,
        buildClosedMsTeamsQuestionCard(
          question,
          outcome === "unanswered"
            ? "No answer in time."
            : "This question was closed.",
        ),
      );
    },
  });
}

/** The question id an Adaptive Card submit carries, when it is one of these. */
export function parseMsTeamsQuestionSubmit(value: unknown): {
  id: string;
  index?: number;
  picks?: string;
} | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.action !== QUESTION_ACTION || typeof v.q !== "string") return null;
  return {
    id: v.q,
    ...(typeof v.i === "number" && { index: v.i }),
    ...(typeof v[PICKS_INPUT_ID] === "string" && {
      picks: v[PICKS_INPUT_ID] as string,
    }),
  };
}

/**
 * Answer a question from a card submit. Returns the card to put in place of
 * the question, or text to reply with when the click did not answer it.
 */
export async function answerMsTeamsQuestionSubmit(params: {
  submit: { id: string; index?: number; picks?: string };
  clickerId: string;
  clickerName: string;
}): Promise<{ card: AdaptiveCard } | { reply: string }> {
  const { submit } = params;
  const question = await loadChatOpsQuestion(submit.id);
  if (!question) {
    return { card: buildClosedMsTeamsQuestionCard(undefined, NO_LONGER_OPEN) };
  }
  if (params.clickerId !== question.requesterId) {
    return { reply: "Only the person who asked can answer this question." };
  }
  const picked = question.multiple
    ? (submit.picks ?? "")
        .split(",")
        .filter((value) => value.trim() !== "")
        .map(Number)
    : submit.index !== undefined
      ? [submit.index]
      : [];
  try {
    const result = await answerChatOpsQuestion({
      id: submit.id,
      question,
      picked,
    });
    if (result.status === "nothing_picked") {
      return { reply: "Pick at least one option, then press Submit." };
    }
    return {
      card: buildClosedMsTeamsQuestionCard(
        question,
        result.status === "answered"
          ? `✅ ${params.clickerName} picked ${result.labels
              .map((label) => `**${label}**`)
              .join(", ")}`
          : NO_LONGER_OPEN,
      ),
    };
  } catch (error) {
    logger.warn(
      { error: errorMessage(error) },
      "[MSTeamsQuestion] Could not answer the question",
    );
    return { reply: "Your answer could not be saved. Please try again." };
  }
}

/** @public — exported for tests */
export function buildMsTeamsQuestionCard(
  params: PostedChatOpsQuestion & {
    requesterName: string;
    typedReplyAnswers?: boolean;
  },
): AdaptiveCard {
  const { id, question, options } = params;
  const body: Array<Record<string, unknown>> = questionBlocks(question);
  if (question.multiple) {
    body.push(
      {
        type: "Input.ChoiceSet",
        id: PICKS_INPUT_ID,
        isMultiSelect: true,
        style: "expanded",
        isRequired: true,
        errorMessage: "Pick at least one option.",
        choices: options.map((option, index) => ({
          title: option.description
            ? `${option.label} — ${option.description}`
            : option.label,
          value: String(index),
        })),
      },
      {
        type: "ActionSet",
        actions: [
          {
            type: "Action.Submit",
            title: "Submit",
            style: "positive",
            data: { action: QUESTION_ACTION, q: id },
          },
        ],
      },
    );
  } else {
    body.push({
      type: "ActionSet",
      actions: options.map((option, index) => ({
        type: "Action.Submit",
        title: option.label,
        data: { action: QUESTION_ACTION, q: id, i: index },
      })),
    });
    const described = options.filter((option) => option.description);
    if (described.length > 0) {
      body.push({
        type: "TextBlock",
        text: described
          .map((option) => `**${option.label}**: ${option.description ?? ""}`)
          .join("\n\n"),
        wrap: true,
        isSubtle: true,
        size: "Small",
      });
    }
  }
  // A typed reply answers only where it replaces the run waiting here;
  // elsewhere it starts a second run and this question keeps waiting.
  body.push({
    type: "TextBlock",
    text: params.typedReplyAnswers
      ? `${params.requesterName} can answer. To answer in your own words, send a reply instead.`
      : `Only ${params.requesterName} can answer.`,
    wrap: true,
    isSubtle: true,
    size: "Small",
  });
  return cardEnvelope(body);
}

/** A question with its choices replaced by how it ended. */
function buildClosedMsTeamsQuestionCard(
  question: ChatOpsQuestion | undefined,
  outcome: string,
): AdaptiveCard {
  return cardEnvelope([
    ...(question ? questionBlocks(question) : []),
    { type: "TextBlock", text: outcome, wrap: true, isSubtle: !question },
  ]);
}

export type AdaptiveCard = Record<string, unknown>;

// =============================================================================
// Internal Helpers
// =============================================================================

const QUESTION_ACTION = "askUserAnswer";
const PICKS_INPUT_ID = "askUserPicks";
const NO_LONGER_OPEN = "This question is no longer open.";

function questionBlocks(
  question: ChatOpsQuestion,
): Array<Record<string, unknown>> {
  return [
    ...(question.header
      ? [
          {
            type: "TextBlock",
            text: question.header,
            weight: "Bolder",
            wrap: true,
          },
        ]
      : []),
    {
      type: "TextBlock",
      text: question.question,
      wrap: true,
      spacing: question.header ? "Small" : "Default",
    },
  ];
}

function cardEnvelope(body: Array<Record<string, unknown>>): AdaptiveCard {
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    msteams: { width: "Full" },
    body,
  };
}
