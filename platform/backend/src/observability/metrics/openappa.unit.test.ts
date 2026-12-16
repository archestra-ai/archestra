// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import client from "prom-client";
import { afterEach, expect, test, vi } from "vitest";
import {
  initializeOpenappaMetrics,
  observeOpenappaHelperConsult,
  observeOpenappaAnnotatorOutcome,
  observeOpenappaDispatch,
  observeOpenappaYell,
} from "./openappa";

afterEach(() => {
  client.register.clear();
  vi.restoreAllMocks();
});

test("counts one logical dispatch after retries settle, with bounded labels and full duration", async () => {
  initializeOpenappaMetrics();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const result = { decision: "deny_call", feedback: "private tool arguments" };
  const value = await observeOpenappaDispatch("tool_call", async () => {
    now += 25;
    await Promise.resolve();
    now += 75;
    return result;
  });
  expect(value).toBe(result);
  const count = await client.register
    .getSingleMetric("openappa_hook_dispatches_total")
    ?.get();
  expect(count?.values).toEqual([
    { value: 1, labels: { hook: "tool_call", decision: "deny_call" } },
  ]);
  expect(await client.register.metrics()).toContain(
    'openappa_hook_dispatch_duration_seconds_sum{hook="tool_call",decision="deny_call"} 0.1',
  );
  expect(await client.register.metrics()).not.toContain(
    "private tool arguments",
  );
});

test("preserves rejection and records error separately from policy denials", async () => {
  initializeOpenappaMetrics();
  const error = new Error("private backend address");
  await expect(
    observeOpenappaDispatch("tool_call", async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  const count = await client.register
    .getSingleMetric("openappa_hook_dispatches_total")
    ?.get();
  expect(count?.values).toEqual([
    { value: 1, labels: { hook: "tool_call", decision: "error" } },
  ]);
  expect(await client.register.metrics()).not.toContain(
    "private backend address",
  );
});

test("unknown hook and decision values cannot create unbounded metric dimensions", async () => {
  initializeOpenappaMetrics();
  for (let i = 0; i < 20; i++)
    await observeOpenappaDispatch(`private-${i}`, async () => ({
      decision: `private-${i}`,
    }));
  const count = await client.register
    .getSingleMetric("openappa_hook_dispatches_total")
    ?.get();
  expect(count?.values).toEqual([
    { value: 20, labels: { hook: "other", decision: "other" } },
  ]);
});

test("disabled or failing telemetry cannot alter enforcement", async () => {
  const result = { decision: "allow_call" };
  expect(await observeOpenappaDispatch("tool_call", async () => result)).toBe(
    result,
  );
  initializeOpenappaMetrics();
  const metric = client.register.getSingleMetric(
    "openappa_hook_dispatches_total",
  ) as client.Counter;
  vi.spyOn(metric, "inc").mockImplementation(() => {
    throw new Error("collection unavailable");
  });
  expect(await observeOpenappaDispatch("tool_call", async () => result)).toBe(
    result,
  );
});

test("native collection failure leaves the existing metrics available", async () => {
  const { collectOpenappaEngineMetrics, setOpenappaEngineMetricsCollector } =
    await import("./openappa");
  setOpenappaEngineMetricsCollector(() => {
    throw new Error("native unavailable");
  });
  expect(collectOpenappaEngineMetrics()).toBe("");
  setOpenappaEngineMetricsCollector(undefined);
  expect(collectOpenappaEngineMetrics()).toBe("");
});

test("yells count once each, and only once the metric is registered", async () => {
  observeOpenappaYell();
  initializeOpenappaMetrics();
  observeOpenappaYell();
  observeOpenappaYell();
  const count = await client.register
    .getSingleMetric("openappa_yells_total")
    ?.get();
  expect(count?.values).toEqual([{ value: 2, labels: {} }]);
});

test("annotator outcomes count with bounded kind and outcome labels", async () => {
  observeOpenappaAnnotatorOutcome({ kind: "annotation", outcome: "answered" });
  initializeOpenappaMetrics();
  observeOpenappaAnnotatorOutcome({
    kind: "annotation",
    outcome: "content_filtered",
  });
  observeOpenappaAnnotatorOutcome({
    kind: "unknown-kind",
    outcome: "unknown-outcome",
  });
  const count = await client.register
    .getSingleMetric("openappa_annotator_outcomes_total")
    ?.get();
  expect(count?.values).toEqual([
    {
      value: 1,
      labels: { kind: "annotation", outcome: "content_filtered" },
    },
    {
      value: 1,
      labels: { kind: "other", outcome: "other" },
    },
  ]);
});

const nullAnswer = {
  kind: "answered",
  answer: { version: 1, answer: null },
} as const;

test.each([
  { outcome: nullAnswer, skipped: true, label: "skipped" },
  { outcome: nullAnswer, skipped: false, label: "null" },
  {
    outcome: { kind: "answered", answer: { version: 1, answer: false } },
    skipped: false,
    label: "answered",
  },
  {
    outcome: { kind: "answered", answer: { version: 1 } },
    skipped: false,
    label: "answered",
  },
  { outcome: { kind: "busy" }, skipped: false, label: "busy" },
  { outcome: { kind: "timed_out" }, skipped: false, label: "timed_out" },
  { outcome: { kind: "error" }, skipped: false, label: "error" },
] as const)(
  "a consult settled as $outcome.kind (skipped: $skipped) is $label",
  async ({ outcome, skipped, label }) => {
    initializeOpenappaMetrics();
    observeOpenappaHelperConsult({
      cohort: "github_context",
      outcome,
      skipped,
      seconds: 0.5,
    });
    expect(await client.register.metrics()).toContain(
      `openappa_helper_consult_duration_seconds_count{cohort="github_context",outcome="${label}"} 1`,
    );
  },
);

test("a failed helper consult counts its cause; other outcomes count no failure", async () => {
  initializeOpenappaMetrics();
  // The bridge's outcome carries its reason too; none of it may reach a label.
  const failed = {
    kind: "failed",
    cause: "helper_exited",
    reason: "private helper output",
    exitStatus: 1,
  } as const;
  observeOpenappaHelperConsult({
    cohort: "github_context",
    outcome: failed,
    skipped: false,
    seconds: 0.7,
  });
  observeOpenappaHelperConsult({
    cohort: "github_context",
    outcome: nullAnswer,
    skipped: true,
    seconds: 0.002,
  });
  const failures = await client.register
    .getSingleMetric("openappa_helper_consult_failures_total")
    ?.get();
  expect(failures?.values).toEqual([
    { value: 1, labels: { cohort: "github_context", cause: "helper_exited" } },
  ]);
  const metrics = await client.register.metrics();
  expect(metrics).toContain(
    'openappa_helper_consult_duration_seconds_count{cohort="github_context",outcome="failed"} 1',
  );
  expect(metrics).toContain(
    'openappa_helper_consult_duration_seconds_count{cohort="github_context",outcome="skipped"} 1',
  );
  expect(metrics).not.toContain("private helper output");
});
