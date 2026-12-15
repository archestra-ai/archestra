import {
  ASK_USER_OTHER_ANSWER_FIELD,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_TODO_WRITE_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import logger from "@/logging";
import OpenAppaSpawnCorrelationModel from "@/models/openappa-spawn-correlation";
import {
  CurrentTrajectorySchema,
  parseCurrentTrajectory,
} from "@/openappa/current-trajectory";
import {
  BACKGROUND_CHILD_REVIEW_MESSAGE,
  getHitlAskUserArguments,
  getHitlInspectableAskUserArguments,
  getHitlInspectionResult,
  hitlRulingFromLabels,
  peekHitlDecision,
  recordHitlRuling,
  resolveHitlInspectableAnswer,
  reviewSessionFromTrajectory,
  sealHitlClosure,
} from "@/openappa/hitl-review";
import { hitlReviewCardAnswer } from "@/openappa/hitl-review-overview";
import type { OpenAppaSession } from "@/openappa/service";
import {
  authenticatedRuntimeSpender,
  parseWorkloadPrincipal,
} from "@/services/agent-runtime/runtime-identity";
import { archestraMcpBranding } from "./branding";
import {
  catchError,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import type { ArchestraContext } from "./types";

// === Constants ===

const TodoItemSchema = z
  .object({
    id: z.number().int().describe("Unique identifier for the todo item."),
    content: z
      .string()
      .describe("The content or description of the todo item."),
    status: z
      .enum(["pending", "in_progress", "completed"])
      .describe("The current status of the todo item."),
  })
  .strict();

const TodoWriteOutputSchema = z.object({
  success: z.literal(true).describe("Whether the write succeeded."),
  todoCount: z
    .number()
    .int()
    .nonnegative()
    .describe("How many todo items were written."),
});

const AskUserOptionSchema = z
  .object({
    label: z.string().min(1).max(200).describe("The option shown to the user."),
    description: z
      .string()
      .max(500)
      .optional()
      .describe("Optional extra detail shown next to the option."),
  })
  .strict();

// A plain string is the label alone; models often write options that way.
const AskUserOptionsSchema = z
  .array(
    z.union([
      AskUserOptionSchema,
      z
        .string()
        .min(1)
        .max(200)
        .transform((label) => ({ label })),
    ]),
  )
  .min(2)
  .max(12);

const AskUserOutputSchema = z.object({
  action: z
    .enum(["accept", "decline", "cancel"])
    .describe("Whether the choice form was submitted, declined, or canceled."),
  selected: z
    .array(z.string())
    .describe("The labels the user selected. Empty when declined or canceled."),
  text: z
    .string()
    .optional()
    .describe("What the user typed instead of picking an option."),
  timedOut: z
    .boolean()
    .optional()
    .describe("True when the question expired without an answer."),
});

const AskUserSchema = z.object({
  question: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      "The question shown above the options, as plain text. Put links and commands in your reply text.",
    ),
  header: z
    .string()
    .trim()
    .min(1)
    .max(30)
    .optional()
    .describe(
      "A very short label shown as the question's tab, e.g. 'Visibility'.",
    ),
  options: AskUserOptionsSchema.optional().describe(
    "The options the user can pick, each a label string or an object with a label and description. Labels must be unique. Required unless remedy_offer_ids names exactly one review awaiting approval; then the platform shows its own fixed choices and ignores these.",
  ),
  allowMultiple: z
    .boolean()
    .optional()
    .describe(
      "When true, the user may select more than one option. Defaults to false (exactly one).",
    ),
  remedy_offer_ids: z
    .array(z.string().min(1).max(128))
    .max(12)
    .optional()
    .describe(
      "Exact offer IDs from the blocked ruling that this question asks the user to decide: a review execute_remedy_plan requires, or a plan that would prevent what the user asked for. Say in the question what it would prevent. Omit for ordinary questions.",
    ),
});

const OrdinaryAskUserSchema = AskUserSchema.extend({
  options: AskUserOptionsSchema,
});

const AskUserExecutionSchema = AskUserSchema.extend({
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // The proxy can replace the question with a complete HITL review. Its size
  // is not bounded by the ordinary question limit; the handler resolves the
  // scoped, server-held review before allowing that exception.
  question: z.string().min(1),
  // SPDX-SnippetEnd
  // A live review shows server-held options and ignores these, including the
  // previews earlier proxy versions attached. An ordinary question checks
  // them against the public schema in the handler.
  // An array, so a JSON-encoded one is still repaired before the handler.
  options: z.array(z.unknown()).optional(),
  trajectory: CurrentTrajectorySchema.optional(),
});

const NO_CHOICE_FORM_MESSAGE =
  "This client did not answer the choice form. Use its own question tool only if the user permits it and it supports all choices. Otherwise explain that this gateway question could not be shown and wait for the user. Do not repeat this call unchanged or treat it as a user answer. Do not ask this as a plain-text chat question.";

// A headless run (A2A, ChatOps, a schedule, a subagent) has no one to show a
// form to; the reply is the only place a question can reach the user.
const NO_VIEWER_MESSAGE =
  "No one can answer a choice form in this session. Ask the question in your reply instead, and list the options.";

const HITL_NO_VIEWER_MESSAGE =
  "This client cannot show the HITL review. Keep the tool call blocked. Do not ask for approval in plain text and do not retry it.";

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_TODO_WRITE_SHORT_NAME,
    title: "Write Todos",
    description:
      "Write todos to the current conversation. You have access to this tool to help you manage and plan tasks. Use it VERY frequently to ensure that you are tracking your tasks and giving the user visibility into your progress. This tool is also EXTREMELY helpful for planning tasks, and for breaking down larger complex tasks into smaller steps. If you do not use this tool when planning, you may forget to do important tasks - and that is unacceptable. It is critical that you mark todos as completed as soon as you are done with a task. Do not batch up multiple tasks before marking them as completed.",
    schema: z
      .object({
        todos: z
          .array(TodoItemSchema)
          .describe("Array of todo items to write to the conversation."),
      })
      .strict(),
    outputSchema: TodoWriteOutputSchema,
    async handler({ args, context }) {
      const { agent: contextAgent } = context;

      logger.info(
        {
          agentId: contextAgent.id,
          argumentKeys: Object.keys(args),
          argumentsSize: JSON.stringify(args).length,
        },
        "todo_write tool called",
      );

      try {
        return structuredSuccessResult(
          { success: true, todoCount: args.todos.length },
          `Successfully wrote ${args.todos.length} todo item(s) to the conversation`,
        );
      } catch (error) {
        return catchError(error, "writing todos");
      }
    },
  }),
  defineArchestraTool({
    shortName: TOOL_ASK_USER_SHORT_NAME,
    title: "Ask User",
    description: `Ask the user to pick from a short list of options. For guardrail reviews, use this tool with the offer IDs: the platform shows the review in the client's own question card or form. Do not substitute a native question or a plain-text answer for that review. For connected clients, the platform renders an offer-bound approval card; its native schema omits remedy_offer_ids by design. Do not reconstruct the card or mistake its platform-generated text for your own. Supported clients offer Inspect to show the complete review in the conversation. For ordinary questions, prefer the client's own question tool (Claude Code AskUserQuestion, Codex, OpenCode) when it supports all choices and the user has not explicitly requested this gateway tool. Otherwise call this tool: ${archestraMcpBranding.appName} chat shows the options as a form, and MCP clients get them with elicitation/create. Some clients use proxy conversion to their native question tool when it supports all choices. Other clients without MCP elicitation cannot show this form. Ask multiple-choice questions, including yes or no, with a question tool rather than in plain text. Links and commands go in your reply text, not in the question or options: question forms show them as plain text. The form always adds its own "Type something" choice, so the user may type an answer instead of picking, returned as \`text\`; do not add an "Other" option. It is not for secrets, so never ask for a password, token, or key this way. To ask several questions at once, call this tool once per question in the same turn and give each a short header.`,
    schema: AskUserExecutionSchema,
    publicSchema: AskUserSchema,
    outputSchema: AskUserOutputSchema,
    async handler({ args, context, toolName }) {
      const review = remedyReviewScope(args, context);
      const liveOffers = review?.ids ?? [];
      const session = review?.session;
      const hitlArgs = session
        ? await getHitlAskUserArguments({
            session,
            offerIds: liveOffers,
            presentation: "form",
          })
        : undefined;
      // The live review text is gone once the review is closed. The offer id
      // still identifies that closure, so do not open another form,
      // and do not ask the model for the options it may omit.
      if (session && liveOffers.length === 1) {
        const closed = await peekHitlDecision({
          session,
          offerId: liveOffers[0],
        });
        if (closed?.ruling === "none" || closed?.ruling === "deny") {
          return errorResult(
            "This review is already closed. Keep the call blocked. Do not ask again.",
          );
        }
      }
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // An offer ID or trajectory alone must not relax ordinary validation.
      // Only a live review supplies the canonical text shown to the user.
      const promptArgs = hitlArgs ?? OrdinaryAskUserSchema.parse(args);
      // SPDX-SnippetEnd
      // A client whose form shows one paragraph gets the short review with
      // Inspect, Allow and Deny. A review that is already ruled on has no
      // such form, and keeps the plain one.
      const inspectable =
        hitlArgs && session && context.inspectableReviewForm
          ? await getHitlInspectableAskUserArguments({
              session,
              offerIds: liveOffers,
              presentation: "form",
            })
          : undefined;
      // A staged HITL review owns its copy and fixed choices. The model can
      // route the offer to ask_user, but it cannot soften or replace the review.
      const effectiveArgs = inspectable?.card ?? promptArgs;
      const labels = effectiveArgs.options.map((option) => option.label);
      if (!hasDistinctLabels(effectiveArgs.options)) {
        return errorResult("Give each option a different label.");
      }
      // A guardrail review is a decision, so only ordinary questions take text.
      const allowText = !hitlArgs;

      // A messaging thread (Slack) can show an ordinary question as buttons,
      // but a guardrail review there keeps its own approval flow.
      const elicitation =
        context.elicitation ??
        (hitlArgs || (args.remedy_offer_ids?.length ?? 0) > 0
          ? undefined
          : context.questionElicitation);
      // A form shown to a background subagent waits for nobody until its
      // transport drops or the question expires, so its review closes now.
      const background =
        hitlArgs !== undefined &&
        session !== undefined &&
        (await OpenAppaSpawnCorrelationModel.isBackgroundChild(session));
      if (!elicitation || background) {
        if (hitlArgs && session) {
          const stored = await sealOrReturnStoredRuling({
            session,
            offerId: hitlArgs.remedy_offer_ids[0],
            closure: "unavailable",
          });
          if (stored) return stored;
        }
        return errorResult(
          background
            ? BACKGROUND_CHILD_REVIEW_MESSAGE
            : hitlArgs
              ? HITL_NO_VIEWER_MESSAGE
              : NO_VIEWER_MESSAGE,
        );
      }

      const outcome = await elicitation.elicit({
        toolName,
        message: effectiveArgs.question,
        requestedSchema: withTextField({
          schema: effectiveArgs.allowMultiple
            ? buildMultiChoiceSchema(effectiveArgs.options)
            : buildSingleChoiceSchema(
                effectiveArgs.options,
                hitlArgs ? "Decision" : "Choice",
                // A form preselects a choice. The short review form starts
                // on Allow when it offers it, so a reviewer who has read the
                // call, or has just inspected it, is not sent to Inspect
                // again; it starts on Inspect while Allow waits for it.
                inspectable
                  ? (["Allow", "Inspect"].find((label) =>
                      labels.includes(label),
                    ) ?? undefined)
                  : undefined,
              ),
          allowText,
        }),
        toolCallId: context.currentToolCallId,
        header: effectiveArgs.header,
      });

      // The gateway also reports a decline no person gave as no viewer.
      if (outcome.status === "no_viewer") {
        if (hitlArgs && session) {
          const stored = await sealOrReturnStoredRuling({
            session,
            offerId: hitlArgs.remedy_offer_ids[0],
            closure: "unavailable",
          });
          if (stored) return stored;
        }
        return errorResult(
          hitlArgs ? HITL_NO_VIEWER_MESSAGE : NO_CHOICE_FORM_MESSAGE,
        );
      }

      // No answer in time reads as a dismissal: nothing was accepted.
      const result =
        outcome.status === "answered"
          ? outcome.result
          : { action: "cancel" as const };
      if (result.action !== "accept") {
        const action = result.action === "decline" ? "decline" : "cancel";
        // A client decline or dismissal is not a human Deny, including when
        // the form carried a staged review.
        if (hitlArgs && session) {
          const stored = await sealOrReturnStoredRuling({
            session,
            offerId: hitlArgs.remedy_offer_ids[0],
            closure:
              outcome.status === "unanswered"
                ? "unanswered"
                : action === "decline"
                  ? "declined"
                  : "cancelled",
          });
          if (stored) return stored;
        }
        return structuredSuccessResult(
          {
            action,
            selected: [],
            ...(outcome.status === "unanswered" ? { timedOut: true } : {}),
          },
          [
            outcome.status === "unanswered"
              ? "The user did not answer the question in time."
              : action === "decline"
                ? "The MCP client declined the choice form. It may not have reached the user."
                : "The user dismissed the question.",
            "No selection was returned. Do not ask again, offer the same options in prose, or end with a follow-up question or invitation. Wait for a new user message before revisiting this question.",
            // Several questions asked in one turn all carry the turn's offers,
            // so a dismissed one only refuses the remedy if it offered it.
            liveOffers.length > 0
              ? "If this question offered the remedy, the user did not accept it: do not retry the blocked call and do not ask again. Briefly state that the action remains blocked, without repeating the offered plan, and stop."
              : "Do not proceed with the question.",
          ].join(" "),
        );
      }

      const selected = selectedLabels({
        content: result.content,
        options: effectiveArgs.options,
        allowMultiple: effectiveArgs.allowMultiple === true,
      });
      const text = allowText ? typedText(result.content) : undefined;
      if (selected.length === 0 && text === undefined) {
        return errorResult(
          allowText
            ? "The user sent the form with no option selected and no text."
            : "The user sent the form with no option selected.",
        );
      }
      if (!effectiveArgs.allowMultiple && selected.length > 1) {
        return errorResult("The user selected more than one option.");
      }
      if (hitlArgs && session && inspectable) {
        return inspectableReviewAnswer({
          session,
          offerId: hitlArgs.remedy_offer_ids[0],
          label: selected[0],
          digest: inspectable.digest,
          // An inspection asked for on an earlier form returned the complete
          // review as that call's result, which this form followed.
          carriedReviewText: inspectable.reviewText !== undefined,
        });
      }
      const hitlRuling = hitlArgs ? hitlRulingFromLabels(selected) : undefined;
      if (hitlArgs && !hitlRuling) {
        return errorResult("The HITL review returned an invalid choice.");
      }
      if (hitlArgs && hitlRuling && session) {
        const recorded = await recordHitlRuling({
          session,
          offerId: hitlArgs.remedy_offer_ids[0],
          ruling: hitlRuling,
        });
        if (!recorded) return errorResult(REVIEW_NO_LONGER_PENDING);
      }

      return structuredSuccessResult(
        { action: "accept", selected, ...(text === undefined ? {} : { text }) },
        [
          selected.length > 0
            ? `The user picked: ${selected.join(", ")}. Act on this choice.`
            : "",
          text === undefined
            ? ""
            : `The user typed: ${JSON.stringify(text)}. Act on this answer.`,
          hitlRuling === "deny"
            ? "The user denied the remedy. Keep the blocked call blocked. Do not ask again and do not call execute_remedy_plan."
            : liveOffers.length > 0
              ? `Live remedy offers: ${liveOffers.join(", ")}. If the user's pick accepts a remedy, apply it with ${archestraMcpBranding.getToolName(
                  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
                )} using the offer_id and plan from the ruling, then retry the blocked call after the plan is authorized. The user already answered, so do not ask about the same plan again.`
              : "",
        ]
          .filter((part) => part.length > 0)
          .join(" "),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;

// === Exports ===

export const tools = registry.tools;

/**
 * Whether model-written ask_user arguments make an ordinary question this
 * tool would show. A proxy that hands the call to a client's own question
 * tool checks it first, so the client never shows one the gateway refuses.
 */
export function isOrdinaryAskUserQuestion(args: unknown): boolean {
  const parsed = OrdinaryAskUserSchema.safeParse(args);
  return parsed.success && hasDistinctLabels(parsed.data.options);
}

function hasDistinctLabels(options: readonly { label: string }[]): boolean {
  return new Set(options.map((option) => option.label)).size === options.length;
}

const REVIEW_NO_LONGER_PENDING =
  "This review is no longer pending. No ruling was recorded. Keep the call blocked and do not reopen the review automatically.";

/**
 * Reads the answer to a short review form. Inspect returns the complete
 * review for the agent to print, and rules nothing; Allow and Deny are
 * recorded against the exact review the form showed.
 */
async function inspectableReviewAnswer(params: {
  session: OpenAppaSession;
  offerId: string;
  label: string | undefined;
  digest: string;
  carriedReviewText: boolean;
}) {
  const { session, offerId } = params;
  const answer = params.label ? hitlReviewCardAnswer(params.label) : undefined;
  if (!answer)
    return errorResult("The HITL review returned an invalid choice.");
  const resolved = await resolveHitlInspectableAnswer({
    session,
    offerId,
    answer,
    carriedReviewText: params.carriedReviewText,
    claimDigest: params.digest,
    presentation: "form",
  });
  if (resolved.status === "closed")
    return errorResult(REVIEW_NO_LONGER_PENDING);
  if (resolved.status === "stale") {
    return errorResult(
      "The review changed while its form was open, so this answer was not recorded. Call this tool again with the same remedy_offer_ids to show the current review.",
    );
  }
  if (resolved.status !== "recorded") {
    const review = await getHitlInspectionResult({ session, offerId });
    if (!review) return errorResult(REVIEW_NO_LONGER_PENDING);
    return structuredSuccessResult(
      { action: "accept" as const, selected: [params.label ?? ""] },
      review,
    );
  }
  return structuredSuccessResult(
    { action: "accept" as const, selected: [params.label ?? ""] },
    resolved.ruling === "deny"
      ? "The user denied the remedy. Keep the blocked call blocked. Do not ask again and do not call execute_remedy_plan."
      : `The user allowed the call. Live remedy offer: ${offerId}. Apply it with ${archestraMcpBranding.getToolName(
          TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
        )} using the offer_id and plan from the ruling, then retry the blocked call after the plan is authorized. The user already answered, so do not ask about the same plan again.`,
  );
}

async function sealOrReturnStoredRuling(params: {
  session: OpenAppaSession;
  offerId: string;
  closure: "declined" | "cancelled" | "unanswered" | "unavailable";
}) {
  const sealed = await sealHitlClosure(params);
  if (sealed !== "approve" && sealed !== "deny") return undefined;
  return structuredSuccessResult(
    {
      action: "accept" as const,
      selected: [sealed === "approve" ? "Approve" : "Deny"],
    },
    sealed === "approve"
      ? "An approval is already recorded for this offer. Retry execute_remedy_plan for the same offer before retrying the blocked call. Do not ask again."
      : "A denial is already recorded for this offer. The original call remains blocked. Do not ask again and do not call execute_remedy_plan.",
  );
}

function buildSingleChoiceSchema(
  options: Array<{ label: string; description?: string }>,
  title = "Choice",
  preselected?: string,
) {
  const enumDescriptions = options.map((option) => option.description);
  return {
    type: "object" as const,
    properties: {
      choice: {
        type: "string" as const,
        title,
        enum: options.map((option) => option.label),
        ...(preselected ? { default: preselected } : {}),
        ...(enumDescriptions.some((description) => description)
          ? { enumDescriptions }
          : {}),
      },
    },
    required: ["choice"],
  };
}

/**
 * Adds an optional "Type something" text field. The pick turns optional too, so a
 * typed answer stands on its own.
 */
function withTextField(params: {
  schema:
    | ReturnType<typeof buildSingleChoiceSchema>
    | ReturnType<typeof buildMultiChoiceSchema>;
  allowText: boolean;
}) {
  const { schema, allowText } = params;
  if (!allowText) return schema;
  return {
    type: "object" as const,
    properties: {
      ...schema.properties,
      [ASK_USER_OTHER_ANSWER_FIELD]: {
        type: "string" as const,
        title: "Type something",
      },
    },
    required: [],
  };
}

function typedText(content: unknown): string | undefined {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return undefined;
  }
  const value = (content as Record<string, unknown>)[
    ASK_USER_OTHER_ANSWER_FIELD
  ];
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > 0 ? text : undefined;
}

function optionKey(index: number) {
  return `option_${index}`;
}

function remedyReviewScope(
  args: {
    remedy_offer_ids?: string[];
    trajectory?: unknown;
  },
  context: ArchestraContext,
): { session: OpenAppaSession; ids: string[] } | undefined {
  const ids = args.remedy_offer_ids;
  if (!ids || ids.length === 0 || !context.organizationId) return undefined;
  const trajectory = parseCurrentTrajectory(args.trajectory);
  if (!trajectory) return undefined;
  const session = reviewSessionFromTrajectory({
    organizationId: context.organizationId,
    trajectory,
    context,
  });
  const callerId = session.caller_id;
  const spender = authenticatedRuntimeSpender({
    userId: context.userId,
    callerId: context.openappaSession?.caller_id,
  });
  if (
    !spender ||
    (parseWorkloadPrincipal(spender) && callerId !== spender) ||
    (parseWorkloadPrincipal(callerId) && callerId !== spender)
  )
    return undefined;
  return {
    session,
    ids,
  };
}

function buildMultiChoiceSchema(
  options: Array<{ label: string; description?: string }>,
) {
  return {
    type: "object" as const,
    properties: Object.fromEntries(
      options.map((option, index) => [
        optionKey(index),
        {
          type: "boolean" as const,
          title: option.label,
          description: option.description,
          default: false,
        },
      ]),
    ),
  };
}

function selectedLabels(params: {
  content: unknown;
  options: Array<{ label: string }>;
  allowMultiple: boolean;
}): string[] {
  const { content, options, allowMultiple } = params;
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return [];
  }
  const record = content as Record<string, unknown>;
  const allowed = new Set(options.map((option) => option.label));

  if (!allowMultiple) {
    const choice = record.choice;
    return typeof choice === "string" && allowed.has(choice) ? [choice] : [];
  }

  return options.flatMap((option, index) =>
    record[optionKey(index)] === true && allowed.has(option.label)
      ? [option.label]
      : [],
  );
}
