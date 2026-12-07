"use client";

import type { ReactNode } from "react";
import {
  type RunStartedRuns,
  type RunTrace as RunTraceData,
  RunTraceStepBadge,
  StartedRunBadge,
} from "@/components/agent-pages/run-caller-badge";
import { cn } from "@/lib/utils/tailwind";

/**
 * Whether a run's flow says more than the account that started it: a
 * recorded start, an Agent that handed off, or runs it started in turn.
 */
export function hasRunFlow(
  trace: RunTraceData | null | undefined,
  startedRuns: RunStartedRuns | null | undefined,
): boolean {
  return (
    Boolean(trace?.steps.some((step) => step.kind !== "account")) ||
    startedRunCount(startedRuns) > 0
  );
}

/**
 * A run's whole flow, top to bottom: what started the chain, each Agent run
 * that started the next, this run, then the runs it started. Every step
 * links to where it happened.
 */
export function RunTrace({
  trace,
  startedRuns,
  runTitle,
}: {
  trace: RunTraceData | null | undefined;
  startedRuns?: RunStartedRuns | null;
  runTitle: string;
}) {
  const started = startedRuns?.runs ?? [];
  const hiddenCount = startedRuns?.hiddenCount ?? 0;
  const after = started.length + (hiddenCount > 0 ? 1 : 0);
  return (
    <ol aria-label="Run flow" className="text-xs">
      {trace?.truncated && (
        <TraceRow>
          <span className="text-muted-foreground">Earlier steps not shown</span>
        </TraceRow>
      )}
      {trace?.steps.map((step) => (
        // Agent runs are unique by run; the chain has one start at most.
        <TraceRow key={step.kind === "agent" ? step.runId : step.kind}>
          <RunTraceStepBadge step={step} />
          {step.kind === "agent" && (
            <span className="mt-0.5 block truncate text-muted-foreground">
              {step.runTitle}
            </span>
          )}
        </TraceRow>
      ))}
      <TraceRow mark="current" rail={after > 0}>
        <span className="block font-medium text-sm">This run</span>
        <span className="mt-0.5 block truncate text-muted-foreground">
          {runTitle}
        </span>
      </TraceRow>
      {started.map((run, index) => (
        <TraceRow
          key={run.runId}
          mark="started"
          rail={index < after - 1}
          label={index === 0 ? "Started" : undefined}
        >
          <StartedRunBadge run={run} />
          <span className="mt-0.5 block truncate text-muted-foreground">
            {run.runTitle}
          </span>
        </TraceRow>
      ))}
      {hiddenCount > 0 && (
        <TraceRow
          mark="started"
          rail={false}
          label={started.length === 0 ? "Started" : undefined}
        >
          <span className="text-muted-foreground">
            {hiddenCount === 1
              ? "1 run in an Agent you can't open"
              : `${hiddenCount} runs in Agents you can't open`}
          </span>
        </TraceRow>
      )}
      {startedRuns?.truncated && (
        <li className="pl-[21px] text-muted-foreground">More runs not shown</li>
      )}
    </ol>
  );
}

// ===

function startedRunCount(startedRuns: RunStartedRuns | null | undefined) {
  return (startedRuns?.runs.length ?? 0) + (startedRuns?.hiddenCount ?? 0);
}

function TraceRow({
  children,
  mark = "step",
  rail = true,
  label,
}: {
  children: ReactNode;
  mark?: "step" | "current" | "started";
  /** The rail joins this step to the next. */
  rail?: boolean;
  /** A small heading above the step, where a new part of the flow begins. */
  label?: string;
}) {
  return (
    <li className="relative flex min-w-0 gap-2.5 pb-3 last:pb-0">
      {/* A label pushes the dot down; the rail from above reaches it. */}
      {label && (
        <span
          aria-hidden
          className="absolute top-0 left-[5px] h-[22px] w-px bg-border"
        />
      )}
      {rail && (
        <span
          aria-hidden
          className="absolute top-4 bottom-0 left-[5px] w-px bg-border"
        />
      )}
      <span
        aria-hidden
        className={cn(
          "relative shrink-0 rounded-full border-2",
          label ? "mt-[22px]" : "mt-1.5",
          mark === "current"
            ? "size-[11px] border-primary bg-primary"
            : mark === "started"
              ? "ml-[2px] size-[7px] border-muted-foreground/50 bg-muted-foreground/50"
              : "size-[11px] border-muted-foreground/50 bg-background",
        )}
      />
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col items-start",
          mark === "started" && "ml-[2px]",
        )}
      >
        {label && (
          <span className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
            {label}
          </span>
        )}
        {children}
      </div>
    </li>
  );
}
