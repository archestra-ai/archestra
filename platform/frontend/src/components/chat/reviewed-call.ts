import type { CompactEntry } from "./compact-tool-call";
import type { ChatMcpElicitationRequest } from "./mcp-elicitation-fields";
import { getReviewCardView } from "./openappa-review-presentation";

/** What a Guardrails approval says beyond the call it is about. */
export type CallReview = {
  /** Each thing approving accepts besides this one call. */
  coverage?: string[];
  /** The review's own text, when it names no tool or no coverage. */
  details?: string;
  /** The call's arguments as sent, for views that parse them themselves. */
  rawArguments?: string;
  /** The answer is on its way. */
  isAnswering: boolean;
};

export function isGuardrailsReview(
  request: ChatMcpElicitationRequest,
): boolean {
  return request.kind === "openappa_review";
}

/**
 * The call a Guardrails review asks about, waiting for approval like any
 * other call that needs one. The agent asks through a call of its own; while
 * the person decides, `asking` stands for the call they decide on.
 */
export function toReviewedCall({
  request,
  asking,
  isAnswering,
}: {
  request: ChatMcpElicitationRequest;
  /** The entry of the call that asks, if the chat has it. */
  asking?: CompactEntry;
  isAnswering: boolean;
}): CompactEntry {
  const view = getReviewCardView(request);
  const toolName = view.toolCard?.title ?? request.toolName;
  return {
    kind: "tool",
    key: asking?.key ?? `review-${request.id}`,
    partIndex: asking?.partIndex,
    toolName,
    part: {
      type: "dynamic-tool",
      toolName,
      toolCallId: request.toolCallId ?? request.id,
      state: "approval-requested",
      input: view.toolCard?.input,
      approval: { id: request.id },
    },
    toolResultPart: null,
    errorText: undefined,
    review: {
      coverage: view.coverage,
      details: view.details,
      rawArguments: request.reviewedArguments,
      isAnswering,
    },
  };
}
