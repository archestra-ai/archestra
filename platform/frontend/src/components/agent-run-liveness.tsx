"use client";

import { AlertTriangle, Clock3, MessageCircleQuestion } from "lucide-react";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { NO_MODEL_ACTIVITY_WARNING_MS } from "@/lib/agent-run-activity";
import {
  formatRuntimeDuration as formatDuration,
  useRuntimeClock as useCurrentTime,
} from "@/lib/agent-runtime-time";
import type { AgentRun } from "@/lib/agent-runtime.query";
import { cn } from "@/lib/utils/tailwind";

export function AgentRunLiveness({
  run,
  className,
  urgentOnly = false,
}: {
  run: AgentRunLivenessRun;
  className?: string;
  urgentOnly?: boolean;
}) {
  const now = useCurrentTime(run.endedAt === null);
  if (run.endedAt !== null) return null;

  const presentation = getLivenessPresentation(run, now);
  const deadlineAt = new Date(run.hardDeadlineAt).getTime();
  const deadlineSoon =
    deadlineAt >= now && deadlineAt - now <= DEADLINE_WARNING_MS;
  const waitingForInput =
    run.attentionState === "input_required" ||
    run.state === "TASK_STATE_INPUT_REQUIRED";
  const needsAttention =
    presentation.needsAttention || (urgentOnly && waitingForInput);
  if (urgentOnly && !needsAttention && !deadlineSoon) return null;

  const Icon = presentation.icon;
  const deadline = new Date(run.hardDeadlineAt);

  return (
    <InlineNotice
      role="status"
      variant={needsAttention ? "warning" : "neutral"}
      className={cn("shrink-0", className)}
    >
      <Icon aria-hidden />
      {/* One row: the icon, title, explanation and deadline all sit on the
          same line, so the deadline lines up with the rest instead of
          hanging off the first of two lines. On a narrow strip the
          explanation drops out rather than wrapping. */}
      <div className="flex min-w-0 items-center gap-x-3">
        <span className="shrink-0 font-medium">
          {urgentOnly && waitingForInput && !presentation.needsAttention
            ? "Waiting for input"
            : presentation.title}
        </span>
        <InlineNoticeText className="hidden min-w-0 flex-1 truncate @3xl:block">
          {urgentOnly && waitingForInput && !presentation.needsAttention
            ? "The run is waiting for your response."
            : presentation.detail}
        </InlineNoticeText>
        {Number.isNaN(deadline.getTime()) ? (
          <span className="ml-auto shrink-0">{presentation.deadlineLabel}</span>
        ) : (
          <time
            dateTime={deadline.toISOString()}
            title={`Hard deadline: ${deadline.toLocaleString()}`}
            className="ml-auto shrink-0 tabular-nums"
          >
            {presentation.deadlineLabel}
          </time>
        )}
      </div>
    </InlineNotice>
  );
}

export function AgentRunLivenessSummary({ run }: { run: AgentRunLivenessRun }) {
  const now = useCurrentTime(run.endedAt === null);
  if (run.endedAt !== null) return null;

  const presentation = getLivenessPresentation(run, now);
  const waitingForInput =
    (run.attentionState === "input_required" ||
      run.state === "TASK_STATE_INPUT_REQUIRED") &&
    !presentation.needsAttention;
  const Icon = presentation.icon;
  return (
    <span className="block">
      <span className="flex items-start gap-1.5">
        <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span className="font-medium">
          {waitingForInput ? "Waiting for input" : presentation.title}
        </span>
      </span>
      <span className="mt-1 block">
        {waitingForInput
          ? "The run is waiting for your response."
          : presentation.detail}
      </span>
      <span className="mt-1 block tabular-nums">
        {presentation.deadlineLabel}
      </span>
    </span>
  );
}

export function hasNoRecentModelActivity(
  run: Pick<
    AgentRun,
    "endedAt" | "lastModelActivityAt" | "startedAt" | "state"
  >,
  now = Date.now(),
): boolean {
  return (
    run.endedAt === null &&
    (run.state === "TASK_STATE_WORKING" ||
      run.state === "TASK_STATE_SUBMITTED") &&
    now - modelActivityBaseline(run).getTime() >= NO_MODEL_ACTIVITY_WARNING_MS
  );
}

function getLivenessPresentation(
  run: Pick<
    AgentRun,
    | "attentionState"
    | "endedAt"
    | "hardDeadlineAt"
    | "lastModelActivityAt"
    | "startedAt"
    | "state"
  >,
  now: number,
): {
  title: string;
  detail: string;
  deadlineLabel: string;
  icon: typeof Clock3;
  needsAttention: boolean;
} {
  const deadlineAt = new Date(run.hardDeadlineAt).getTime();
  if (deadlineAt <= now) {
    return {
      title: "Cleanup pending",
      detail: "The hard deadline has passed and the runtime is reconciling.",
      deadlineLabel: `Deadline passed ${formatDuration(now - deadlineAt)} ago`,
      icon: AlertTriangle,
      needsAttention: true,
    };
  }

  const deadlineLabel = Number.isNaN(deadlineAt)
    ? "Hard deadline unavailable"
    : `Hard stop in ${formatDuration(deadlineAt - now)}`;
  // A run waiting for input says so in the header's badge. The strip stays
  // calm: a quiet model is what waiting looks like, not an alert.
  const waitingForInput =
    run.attentionState === "input_required" ||
    run.state === "TASK_STATE_INPUT_REQUIRED";
  if (
    run.attentionState === "auth_required" ||
    run.state === "TASK_STATE_AUTH_REQUIRED"
  ) {
    return {
      title: "Authentication required",
      detail: "The agent reported that credentials are needed to continue.",
      deadlineLabel,
      icon: MessageCircleQuestion,
      needsAttention: true,
    };
  }

  const inactivityMs = now - modelActivityBaseline(run).getTime();
  if (!waitingForInput && hasNoRecentModelActivity(run, now)) {
    return {
      title: run.lastModelActivityAt
        ? `No model activity for ${formatDuration(inactivityMs)}`
        : `No model requests after ${formatDuration(inactivityMs)}`,
      detail: run.lastModelActivityAt
        ? "It may be running a long command or waiting at a terminal prompt."
        : "The runtime may be blocked before its first model request.",
      deadlineLabel,
      icon: AlertTriangle,
      needsAttention: true,
    };
  }

  return {
    title: run.lastModelActivityAt
      ? inactivityMs < 60_000
        ? "Model active now"
        : `Model active ${formatDuration(inactivityMs)} ago`
      : "Waiting for first model request",
    detail: run.lastModelActivityAt
      ? inactivityMs < 60_000
        ? "The run is making model requests."
        : "It may be running a command or waiting for a tool."
      : "The runtime is still starting.",
    deadlineLabel,
    icon: Clock3,
    needsAttention: false,
  };
}

export function modelActivityBaseline(
  run: Pick<AgentRun, "lastModelActivityAt" | "startedAt">,
): Date {
  return new Date(run.lastModelActivityAt ?? run.startedAt);
}

const DEADLINE_WARNING_MS = 15 * 60_000;

type AgentRunLivenessRun = Pick<
  AgentRun,
  | "attentionState"
  | "endedAt"
  | "hardDeadlineAt"
  | "lastModelActivityAt"
  | "startedAt"
  | "state"
>;
