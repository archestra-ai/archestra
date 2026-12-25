// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import client from "prom-client";

const hooks = new Set([
  "session_start",
  "prompt",
  "tool_call",
  "tool_result",
  "turn_end",
  "cancel_call",
  "child_address",
  "child_end",
  "child_return",
  "yell",
]);
const decisions = new Set([
  "ack",
  "allow_call",
  "pass_control",
  "deny_call",
  "block",
  "replace_output",
  "deliver_value",
  "child_return",
  "defer_return",
  "context",
  "refuse",
  "mcp_result",
]);

const annotatorKinds = new Set(["annotation", "sanitizer", "authority"]);
const annotatorOutcomes = new Set([
  "answered",
  "unconfigured",
  "throttled",
  "aborted",
  "content_filtered",
  "unparsable_answer",
  "upstream_auth_or_model_rejected",
  "upstream_input_rejected",
  "upstream_timed_out",
  "upstream_failed",
]);

/**
 * Which helpers a consult reached, bounded: the bundled GitHub context
 * provider, the in-process audience, any other helper, or `unknown` when the
 * install or external did not resolve.
 */
export type HelperCohort = "github_context" | "audience" | "other" | "unknown";

/**
 * How a helper consult ended, as the bridge's outcome or `error` when it threw.
 * Spelled out here: this module sits below the OpenAPPA code it measures.
 */
type HelperConsultEnd =
  | { kind: "answered"; answer: Record<string, unknown> }
  | { kind: "failed"; cause: string }
  | { kind: "not_found" | "busy" | "timed_out" | "error" };

/**
 * A settled consult. `null` ran the helper for a null answer; `skipped` is the
 * same null answer given without running it.
 */
type HelperOutcomeLabel =
  | "answered"
  | "null"
  | "skipped"
  | Exclude<HelperConsultEnd["kind"], "answered">;

function helperOutcomeLabel(
  outcome: HelperConsultEnd,
  skipped: boolean,
): HelperOutcomeLabel {
  if (outcome.kind !== "answered") return outcome.kind;
  if (skipped) return "skipped";
  return outcome.answer.answer === null ? "null" : "answered";
}

export function initializeOpenappaMetrics(): void {
  if (client.register.getSingleMetric("openappa_hook_dispatches_total")) return;
  new client.Counter({
    name: "openappa_hook_dispatches_total",
    help: "Completed embedded OpenAPPA hook dispatches, including failures; one observation after policy-move retries",
    labelNames: ["hook", "decision"],
  });
  new client.Histogram({
    name: "openappa_hook_dispatch_duration_seconds",
    help: "Embedded OpenAPPA hook dispatch wall time, including policy resolution inside dispatch, storage, consults and retries",
    labelNames: ["hook", "decision"],
    buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 120, 300],
  });
  new client.Counter({
    name: "openappa_yells_total",
    help: "Committed OpenAPPA yells, as Guardrails -> Yells lists them: one per agent or client-failure report",
  });
  new client.Counter({
    name: "openappa_annotator_outcomes_total",
    help: "Completed built-in OpenAPPA annotator/sanitizer/authority consults by kind and outcome",
    labelNames: ["kind", "outcome"],
  });
  new client.Histogram({
    name: "openappa_helper_consult_duration_seconds",
    help: "Battery helper consults as the helper endpoint settles them, deadline included; route retries count again",
    labelNames: ["cohort", "outcome"],
    buckets: [
      0.005, 0.025, 0.1, 0.25, 0.4, 0.5, 0.6, 0.7, 0.85, 1, 1.25, 1.5, 2, 2.5,
      3, 4, 5, 7.5, 10, 11, 12,
    ],
  });
  new client.Counter({
    name: "openappa_helper_consult_failures_total",
    help: "Battery helper consults that failed, by cause",
    labelNames: ["cohort", "cause"],
  });
  new client.Histogram({
    name: "openappa_helper_slot_wait_seconds",
    help: "Wait for a battery helper sandbox slot, granted or not",
    buckets: [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1],
  });
}

/** Records one settled battery helper consult. */
export function observeOpenappaHelperConsult(params: {
  cohort: HelperCohort;
  outcome: HelperConsultEnd;
  skipped: boolean;
  seconds: number;
}): void {
  try {
    (
      client.register.getSingleMetric(
        "openappa_helper_consult_duration_seconds",
      ) as client.Histogram | undefined
    )?.observe(
      {
        cohort: params.cohort,
        outcome: helperOutcomeLabel(params.outcome, params.skipped),
      },
      params.seconds,
    );
    if (params.outcome.kind === "failed") {
      (
        client.register.getSingleMetric(
          "openappa_helper_consult_failures_total",
        ) as client.Counter | undefined
      )?.inc({ cohort: params.cohort, cause: params.outcome.cause });
    }
  } catch {
    // Instrumentation never changes a consult's answer.
  }
}

export function observeOpenappaHelperSlotWait(seconds: number): void {
  try {
    (
      client.register.getSingleMetric("openappa_helper_slot_wait_seconds") as
        | client.Histogram
        | undefined
    )?.observe(seconds);
  } catch {
    // Instrumentation never changes a consult's answer.
  }
}

/** Counts one Archestra-hosted OpenAPPA annotator consult outcome. */
export function observeOpenappaAnnotatorOutcome(params: {
  kind: string;
  outcome: string;
}): void {
  try {
    (
      client.register.getSingleMetric("openappa_annotator_outcomes_total") as
        | client.Counter
        | undefined
    )?.inc({
      kind: annotatorKinds.has(params.kind) ? params.kind : "other",
      outcome: annotatorOutcomes.has(params.outcome) ? params.outcome : "other",
    });
  } catch {
    // Instrumentation never changes annotator behavior.
  }
}

/** Counts a committed yell. Call it only after the row's insert commits. */
export function observeOpenappaYell(): void {
  try {
    (
      client.register.getSingleMetric("openappa_yells_total") as
        | client.Counter
        | undefined
    )?.inc();
  } catch {
    // Instrumentation never changes how a yell is recorded.
  }
}

/** The host's logical hook boundary, not the engine's tool-proposal decision counter. */
export async function observeOpenappaDispatch<T extends { decision: string }>(
  hook: unknown,
  dispatch: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let decision = "error";
  try {
    const result = await dispatch();
    decision = decisions.has(result.decision) ? result.decision : "other";
    return result;
  } finally {
    // Metric collection must preserve the original result or error, even if disabled.
    try {
      const labels = {
        hook: typeof hook === "string" && hooks.has(hook) ? hook : "other",
        decision,
      };
      (
        client.register.getSingleMetric("openappa_hook_dispatches_total") as
          | client.Counter
          | undefined
      )?.inc(labels);
      (
        client.register.getSingleMetric(
          "openappa_hook_dispatch_duration_seconds",
        ) as client.Histogram | undefined
      )?.observe(labels, (performance.now() - started) / 1000);
    } catch {
      // Instrumentation never changes policy enforcement.
    }
  }
}

let engineCollector: (() => string) | undefined;

/** Attach only after the native runtime initializes; scraping never starts it. */
export function setOpenappaEngineMetricsCollector(
  collector: (() => string) | undefined,
): void {
  engineCollector = collector;
}

export function collectOpenappaEngineMetrics(): string {
  try {
    return engineCollector?.() ?? "";
  } catch {
    // A failed native collection must not hide the rest of the process metrics.
    return "";
  }
}
