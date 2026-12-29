"use client";

import { CircleAlert, ShieldQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { InlineNoticeDetails } from "@/components/ui/inline-notice-details";
import { useRuntimeClock } from "@/lib/agent-runtime-time";
import {
  type AgentRunOpenappaReview as Review,
  useDecideAgentRunOpenappaReview,
} from "@/lib/agent-runtime.query";

/**
 * The approval a run waits on. It takes the place of the run's status strip
 * and reads like it: the call, its arguments in brief and the time left, with
 * the answer beside them. The arguments open in full inside the notice.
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
  const args = readArguments(review.arguments);
  const left = new Date(review.expiresAt).getTime() - now;
  const minutes = Math.floor(left / 60_000);
  const closes =
    left <= 0
      ? "Closing"
      : minutes < 1
        ? "Closes in under a minute"
        : `Closes in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  // The tool's own name, without the server it comes from: room is short
  // on a phone. The full name shows on wider strips and on hover.
  const shortTool = review.tool?.split("__").pop() || "this step";
  const answer = (decision: "approve" | "deny") =>
    decide.mutate({ offerId: review.offerId, digest: review.digest, decision });
  // Without a known scope, the review's own text says what approving
  // accepts, so it is what opens.
  const showsText = !args || review.coverage === null;

  return (
    <InlineNotice
      // A new review never inherits the previous one's opened details.
      key={review.offerId}
      role="region"
      aria-label="Approval needed"
      className="shrink-0"
      actionBeside
      action={
        <>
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
      {/* One line read left to right: the question, the call in brief, and
          when the review closes. A phone keeps the question and the answer
          on one line, so the brief and the closing time drop out there. */}
      <div className="flex min-w-0 items-baseline gap-x-2">
        <span
          title={review.tool ?? undefined}
          className="min-w-0 truncate font-medium @3xl:shrink-0"
        >
          <span>Approve </span>
          <code className="font-mono @3xl:hidden">{shortTool}</code>
          <code className="hidden font-mono @3xl:inline">
            {review.tool ?? "this step"}
          </code>
          <span>?</span>
        </span>
        {args ? (
          <InlineNoticeText className="hidden min-w-0 truncate @3xl:block">
            {args.summary}
          </InlineNoticeText>
        ) : null}
        {args ? (
          <InlineNoticeText aria-hidden className="hidden @3xl:block">
            ·
          </InlineNoticeText>
        ) : null}
        <InlineNoticeText className="hidden shrink-0 @3xl:block">
          {closes}
        </InlineNoticeText>
      </div>
      {review.coverage?.length ? (
        <InlineNoticeText>
          Approving also accepts: {review.coverage.join("; ")}
        </InlineNoticeText>
      ) : null}
      <InlineNoticeDetails label={showsText ? "review" : "arguments"}>
        {args && !showsText ? args.full : review.text}
      </InlineNoticeDetails>
    </InlineNotice>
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

/** The call's arguments as one line to glance at, and in full to check. */
function readArguments(raw: string | null) {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { summary: raw, full: raw };
  }
  return {
    summary: isRecord(parsed)
      ? Object.entries(parsed)
          .map(([key, value]) => `${key}: ${brief(value)}`)
          .join(" · ") || "No arguments"
      : brief(parsed),
    full: JSON.stringify(parsed, null, 2),
  };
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
