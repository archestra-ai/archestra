"use client";

import { Check, CircleAlert, ShieldQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { InlineNoticeDetails } from "@/components/ui/inline-notice-details";
import {
  formatRuntimeDuration,
  useRuntimeClock,
} from "@/lib/agent-runtime-time";
import {
  useAgentRunOpenappaReview,
  useDecideAgentRunOpenappaReview,
} from "@/lib/agent-runtime.query";

/**
 * The approval a run waits on, as one strip above its terminal: the call, a
 * glance at its arguments, and the answer. The full arguments open below.
 */
export function AgentRunOpenappaReview({ taskId }: { taskId: string }) {
  const query = useAgentRunOpenappaReview(taskId);
  const decide = useDecideAgentRunOpenappaReview(taskId);
  const review = query.data;
  const now = useRuntimeClock(Boolean(review));
  if (query.isLoadingError)
    return (
      <InlineNotice
        variant="error"
        className="shrink-0"
        action={
          <Button
            variant="outline"
            size="xs"
            disabled={query.isFetching}
            onClick={() => query.refetch()}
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
  if (!review) return null;

  const args = readArguments(review.arguments);
  const left = new Date(review.expiresAt).getTime() - now;
  const showsText = !args || review.coverage === null;
  const answer = (decision: "approve" | "deny") =>
    decide.mutate({ offerId: review.offerId, digest: review.digest, decision });

  return (
    <InlineNotice
      // A new review never inherits the previous one's opened arguments.
      key={review.offerId}
      role="region"
      aria-label="Approval needed"
      size="sm"
      className="shrink-0"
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
            <Check aria-hidden />
            <span>Approve</span>
          </Button>
        </>
      }
    >
      <ShieldQuestion aria-hidden />
      <span className="font-medium [overflow-wrap:anywhere]">
        <span>Approve </span>
        <code className="font-mono text-[0.92em]">
          {review.tool ?? "this step"}
        </code>
        <span>?</span>
        <span className="ml-2 font-normal opacity-75">
          {left > 0
            ? `${left < 60_000 ? "Under a minute" : formatRuntimeDuration(left)} left`
            : "No longer waiting"}
        </span>
      </span>
      {args ? (
        <InlineNoticeText className="truncate font-mono text-xs">
          {args.preview}
        </InlineNoticeText>
      ) : null}
      {review.coverage?.length ? (
        <InlineNoticeText>
          Also accepts: {review.coverage.join("; ")}
        </InlineNoticeText>
      ) : null}
      {/* Without a known scope, the review's own text says what approving
          accepts, so it is what opens. */}
      <InlineNoticeDetails label={showsText ? "review" : "arguments"}>
        {showsText ? review.text : (args?.full ?? "")}
      </InlineNoticeDetails>
    </InlineNotice>
  );
}

/** The call's arguments as one line to glance at, and in full to read. */
function readArguments(raw: string | null) {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return {
      preview: JSON.stringify(parsed),
      full: JSON.stringify(parsed, null, 2),
    };
  } catch {
    return { preview: raw, full: raw };
  }
}
