"use client";

import { ChevronDown, CircleAlert, ShieldQuestion } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  formatRuntimeDuration,
  useRuntimeClock,
} from "@/lib/agent-runtime-time";
import {
  type AgentRunOpenappaReview as Review,
  useDecideAgentRunOpenappaReview,
} from "@/lib/agent-runtime.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * The approval a run waits on. It takes the place of the run's status strip
 * and reads like it: one row with the call, its arguments in brief and the
 * time left, and the answer beside it. Details opens the arguments in full.
 */
export function AgentRunOpenappaReview({
  taskId,
  review,
}: {
  taskId: string;
  review: Review;
}) {
  const decide = useDecideAgentRunOpenappaReview(taskId);
  const now = useRuntimeClock(true);
  // A new review never inherits the previous one's opened details.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === review.offerId;
  const args = readArguments(review.arguments);
  const left = new Date(review.expiresAt).getTime() - now;
  const timeLeft =
    left <= 0
      ? "Closing"
      : left < 60_000
        ? "Under a minute left"
        : `${formatRuntimeDuration(left)} left`;
  const answer = (decision: "approve" | "deny") =>
    decide.mutate({ offerId: review.offerId, digest: review.digest, decision });

  return (
    <>
      <InlineNotice
        role="region"
        aria-label="Approval needed"
        className="shrink-0"
        action={
          <>
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={open}
              onClick={() => setOpenFor(open ? null : review.offerId)}
            >
              <span>Details</span>
              <ChevronDown
                aria-hidden
                className={cn("transition-transform", open && "rotate-180")}
              />
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={decide.isPending}
              onClick={() => answer("deny")}
            >
              <span>Deny</span>
            </Button>
            <Button
              size="xs"
              disabled={decide.isPending}
              onClick={() => answer("approve")}
            >
              <span>Approve</span>
            </Button>
          </>
        }
      >
        <ShieldQuestion aria-hidden />
        <div className="flex min-w-0 flex-col gap-0.5 @3xl:flex-row @3xl:items-center @3xl:gap-x-3">
          <div className="flex min-w-0 items-center gap-x-3">
            <span className="min-w-0 truncate font-medium">
              <span>Approve </span>
              <code className="font-mono">{review.tool ?? "this step"}</code>
              <span>?</span>
            </span>
            <span className="ml-auto shrink-0 tabular-nums @3xl:hidden">
              {timeLeft}
            </span>
          </div>
          {args ? (
            <InlineNoticeText className="min-w-0 truncate @3xl:flex-1">
              {args.summary}
            </InlineNoticeText>
          ) : null}
          <span className="hidden shrink-0 tabular-nums @3xl:ml-auto @3xl:inline">
            {timeLeft}
          </span>
        </div>
      </InlineNotice>
      {open ? <ReviewDetails review={review} args={args} /> : null}
    </>
  );
}

/** Shown when the run's approvals cannot be read, so none goes unseen. */
export function AgentRunOpenappaReviewError({
  retrying,
  onRetry,
}: {
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <InlineNotice
      variant="error"
      className="shrink-0"
      action={
        <Button
          variant="outline"
          size="xs"
          disabled={retrying}
          onClick={onRetry}
        >
          <span>Try again</span>
        </Button>
      }
    >
      <CircleAlert aria-hidden />
      <span className="font-medium">Couldn't check for approvals</span>
      <InlineNoticeText>
        The run may be waiting for your approval.
      </InlineNoticeText>
    </InlineNotice>
  );
}

/** The arguments in full, under the strip, for reading before answering. */
function ReviewDetails({
  review,
  args,
}: {
  review: Review;
  args: Arguments | null;
}) {
  // Without a known scope, the review's own text says what approving
  // accepts, so it is what opens.
  const fields = args?.fields ?? null;
  const showsText = fields === null || review.coverage === null;
  return (
    <section
      aria-label="Approval details"
      className="max-h-72 shrink-0 overflow-auto rounded-md border bg-card px-4 py-3 text-sm"
    >
      {showsText ? (
        <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
          {review.text}
        </pre>
      ) : (
        <div className="flex flex-col gap-3">
          {fields.length === 0 ? (
            <p className="text-muted-foreground">No arguments</p>
          ) : (
            <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-6 gap-y-2">
              {fields.map(([key, value]) => (
                <div key={key} className="contents">
                  <dt className="text-muted-foreground">{key}</dt>
                  <dd className="whitespace-pre-wrap break-words">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {review.coverage?.length ? (
            <p className="border-t pt-2 text-muted-foreground">
              <span>Approving also accepts: </span>
              <span>{review.coverage.join("; ")}</span>
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

type Arguments = {
  /** One line to glance at. */
  summary: string;
  /** Each top-level argument in full, or null when they are not an object. */
  fields: [string, string][] | null;
};

function readArguments(raw: string | null): Arguments | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { summary: raw, fields: null };
  }
  if (!isRecord(parsed)) return { summary: brief(parsed), fields: null };
  const entries = Object.entries(parsed);
  return {
    summary: entries.length
      ? entries.map(([key, value]) => `${key}: ${brief(value)}`).join(" · ")
      : "No arguments",
    fields: entries.map(([key, value]) => [key, readable(value)]),
  };
}

/** A value in full, as indented `key: value` lines a person reads easily. */
function readable(value: unknown, depth = 0): string {
  const pad = "  ".repeat(depth);
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value)) {
    if (value.length === 0) return "none";
    return value
      .map((item) => {
        const text = readable(item, depth + 1);
        return isRecord(item) || Array.isArray(item)
          ? `${pad}- ${text.trimStart()}`
          : `${pad}- ${text}`;
      })
      .join("\n");
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return "none";
    return entries
      .map(([key, item]) =>
        isRecord(item) || (Array.isArray(item) && item.length > 0)
          ? `${pad}${key}:\n${readable(item, depth + 1)}`
          : `${pad}${key}: ${readable(item, depth + 1)}`,
      )
      .join("\n");
  }
  return String(value);
}

/** What a value says, in a few words: a list by its items, a record by its name. */
function brief(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value))
    return value.length ? value.map(brief).join(", ") : "none";
  if (isRecord(value)) {
    const named = NAME_KEYS.map((key) => value[key]).find(
      (candidate) => typeof candidate === "string" && candidate,
    );
    if (typeof named === "string") return named;
    const first = Object.values(value).find(
      (candidate) => typeof candidate !== "object",
    );
    return first === undefined ? "{…}" : String(first);
  }
  return String(value);
}

const NAME_KEYS = [
  "title",
  "name",
  "content",
  "path",
  "command",
  "query",
  "url",
  "text",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
