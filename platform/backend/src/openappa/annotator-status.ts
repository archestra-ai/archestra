/**
 * Shared HTTP status contract between the loopback Archestra annotator route
 * (`/openappa/archestra-annotator`) and the OpenAPPA missing-fact formatters.
 *
 * `appa-runtime` retries `429` and `500..=599` (`RetryHint::Later`) and treats
 * every other `4xx` as non-retryable (`RetryHint::AfterRepair`, single attempt),
 * preserving the HTTP status scalar across its security boundary without
 * forwarding raw upstream prose to the model. Distinct `4xx` codes let
 * Archestra explain the exact failure class accurately.
 */
export const ANNOTATOR_HTTP_STATUS = {
  unconfigured: 409,
  content_filtered: 451,
  upstream_auth_or_model_rejected: 424,
  upstream_input_rejected: 422,
  throttled: 429,
  unparsable_answer: 502,
  upstream_failed: 502,
  upstream_timed_out: 504,
  aborted: 504,
} as const;

/**
 * Why a model call failed, which decides both the HTTP status returned to
 * `appa-runtime` and whether the same consult can pass on a retry.
 */
export type AnnotationFailureCause =
  /** The runtime stopped waiting before the model answered. */
  | "aborted"
  /** The upstream model's safety/content filter refused to evaluate the call. */
  | "content_filtered"
  /** The model answered no JSON object; its next answer may be one. */
  | "unparsable_answer"
  /** The upstream provider rejected the credential, permissions, or model ID. */
  | "upstream_auth_or_model_rejected"
  /** The upstream model rejected the request input (e.g. context length). */
  | "upstream_input_rejected"
  /** The upstream did not answer in time. */
  | "upstream_timed_out"
  /** The upstream failed, or could not be reached. */
  | "upstream_failed";

/**
 * Whether `annotator` is served by Archestra's loopback `builtin = "archestra"`
 * endpoint. When the active composed policy's declared `builtin = "archestra"`
 * set is supplied, it is authoritative (covering custom Archestra-hosted
 * annotators as well); otherwise falls back to the shipped built-in names.
 */
export function isArchestraAnnotator(
  annotator: string,
  archestraAnnotators?: ReadonlySet<string>,
): boolean {
  return archestraAnnotators !== undefined
    ? archestraAnnotators.has(annotator)
    : DEFAULT_ARCHESTRA_ANNOTATORS.has(annotator);
}

/**
 * Plain, model-visible refusal notice for a non-retryable failure from an
 * Archestra-hosted (`builtin = "archestra"`) annotator, keyed strictly by its
 * closed HTTP status code (never quoting untrusted upstream error prose).
 * Returns `null` for transient or unrecognized status codes so callers fall
 * back to generic handling.
 */
export function archestraAnnotatorFailureNotice(params: {
  status: number;
  stage: "proposed" | "executed";
}): { notice: string; retry: "after_repair" } | null {
  const { status, stage } = params;
  const ran =
    stage === "proposed"
      ? "The call did not run."
      : "The call already ran, so its result is withheld.";
  const noRerun = "Do not make the call again: it would run again.";

  switch (status) {
    case ANNOTATOR_HTTP_STATUS.unconfigured:
      return {
        notice: `[appa] Not checked: Guardrails' annotator has no usable model configuration. ${ran} An administrator must configure an Annotator model and provider credential in Settings > Guardrails, or an organization default model and credential. Signing in to the coding client does not configure this separate model. ${stage === "proposed" ? "Retry this call after the configuration is fixed." : noRerun}`,
        retry: "after_repair",
      };
    case ANNOTATOR_HTTP_STATUS.content_filtered:
      return {
        notice: `[appa] Not checked: the Guardrails annotator model's content filter refused to evaluate this call (not a Guardrails configuration outage). ${ran} ${stage === "proposed" ? "Retrying the same call will fail the same way." : noRerun} An administrator can switch the Annotator model in Settings > Guardrails or add an explicit policy rule for this tool. Stop and tell the user.`,
        retry: "after_repair",
      };
    case ANNOTATOR_HTTP_STATUS.upstream_auth_or_model_rejected:
      return {
        notice: `[appa] Not checked: the Guardrails annotator model's provider rejected the request (check API key, permissions, or model ID in Settings > Guardrails). ${ran} ${stage === "proposed" ? "Retrying will not help until an administrator fixes the annotator model or credential." : noRerun} Stop and tell the user.`,
        retry: "after_repair",
      };
    case ANNOTATOR_HTTP_STATUS.upstream_input_rejected:
      return {
        notice: `[appa] Not checked: the Guardrails annotator model rejected this call's input (for example, the tool arguments exceeded the annotator's input limit). ${ran} ${stage === "proposed" ? "Retrying the same call will not help; try a smaller input or tell the user." : `${noRerun} Tell the user that Guardrails could not check this result.`}`,
        retry: "after_repair",
      };
    default:
      return null;
  }
}

// === Internal ===

const DEFAULT_ARCHESTRA_ANNOTATORS: ReadonlySet<string> = new Set([
  "archestra.llm-annotator",
  "archestra.run-command",
  "claude-code.bash-requirements",
  "claude-code.bash-repository-requirements",
  "claude-code.fetch-requirements",
  "claude-code.monitor-requirements",
]);
