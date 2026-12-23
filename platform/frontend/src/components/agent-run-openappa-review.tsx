"use client";

import { CircleAlert } from "lucide-react";
import { OpenappaReviewToolCard } from "@/components/chat/openappa-review-tool-card";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  useAgentRunOpenappaReview,
  useDecideAgentRunOpenappaReview,
} from "@/lib/agent-runtime.query";

/** The approval a run waits on, for the people who may answer it. */
export function AgentRunOpenappaReview({ taskId }: { taskId: string }) {
  const query = useAgentRunOpenappaReview(taskId);
  const decide = useDecideAgentRunOpenappaReview(taskId);
  const review = query.data;
  if (query.isLoadingError)
    return (
      <InlineNotice
        role="alert"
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
  return (
    // The terminal keeps part of the page: a long call scrolls in its own box.
    <section
      aria-label="Approval needed"
      className="max-h-[70%] shrink-0 overflow-y-auto"
    >
      <OpenappaReviewToolCard
        // A new review never inherits the previous one's opened arguments.
        key={review.offerId}
        message={review.text}
        reviewedTool={review.tool ?? undefined}
        reviewedArguments={review.arguments ?? undefined}
        reviewedCoverage={review.coverage ?? undefined}
        reviewedText={review.text}
        disabled={decide.isPending}
        onDecide={(decision) =>
          decide.mutate({
            offerId: review.offerId,
            digest: review.digest,
            decision,
          })
        }
      />
    </section>
  );
}
