"use client";

import type { ReactNode } from "react";
import {
  type RunTrace as RunTraceData,
  RunTraceStepBadge,
} from "@/components/agent-pages/run-caller-badge";
import { cn } from "@/lib/utils/tailwind";

/**
 * Everything that led to a run, top to bottom: what started the chain, each
 * Agent run that started the next, then this run. Every step links to where
 * it happened.
 */
export function RunTrace({
  trace,
  runTitle,
}: {
  trace: RunTraceData;
  runTitle: string;
}) {
  return (
    <ol aria-label="How this run started" className="text-xs">
      {trace.truncated && (
        <TraceRow>
          <span className="text-muted-foreground">Earlier steps not shown</span>
        </TraceRow>
      )}
      {trace.steps.map((step) => (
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
      <TraceRow current>
        <span className="block font-medium text-sm">This run</span>
        <span className="mt-0.5 block truncate text-muted-foreground">
          {runTitle}
        </span>
      </TraceRow>
    </ol>
  );
}

function TraceRow({
  children,
  current = false,
}: {
  children: ReactNode;
  current?: boolean;
}) {
  return (
    <li className="relative flex min-w-0 gap-2.5 pb-3 last:pb-0">
      {/* The rail joins each step to the next. */}
      {!current && (
        <span
          aria-hidden
          className="absolute top-4 bottom-0 left-[5px] w-px bg-border"
        />
      )}
      <span
        aria-hidden
        className={cn(
          "relative mt-1.5 size-[11px] shrink-0 rounded-full border-2",
          current
            ? "border-primary bg-primary"
            : "border-muted-foreground/50 bg-background",
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col items-start">{children}</div>
    </li>
  );
}
