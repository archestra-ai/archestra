"use client";

import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { notFound } from "@/lib/navigation";
import { ChangeDiff } from "../../_parts/change-diff";
import { DreamerCard, DreamerSection } from "../../_parts/dreamer-ui";
import {
  type DreamerProposalDetail,
  useDreamerProposal,
  useDreamerRuns,
} from "../../_parts/dreamer.query";
import {
  CHANGE_KIND_LABELS,
  proposalTitle,
  SCOPE_LABELS,
  sessionsLabel,
  shortSha,
} from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { RatingCard } from "../../_parts/rating-card";

export function ProposalPage({ id }: { id: string }) {
  const proposal = useDreamerProposal(id);
  const runs = useDreamerRuns();

  if (proposal.isPending) return <LoadingState />;
  if (proposal.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the proposal"
        onRetry={() => proposal.refetch()}
      />
    );
  }
  if (!proposal.data) notFound();

  const data = proposal.data;
  const title = proposalTitle(data);
  const run = runs.data?.find((item) => item.id === data.runId);
  const meta = [
    SCOPE_LABELS[data.scope],
    `${sessionsLabel(data.sessionsN, data.sessionsM)} sessions`,
    run && `Run #${run.seq}`,
    run && shortSha(run.pipelineVersion),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PageLayout
      title={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0">{title}</span>
          <Badge variant="outline" className="font-normal">
            {CHANGE_KIND_LABELS[data.changeKind]}
          </Badge>
        </div>
      }
      documentTitle={title}
      description={meta}
      backLink={<PageBackLink href="/dreamer">Back to Dreamer</PageBackLink>}
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Change">
          <ChangeDiff proposal={data} />
        </DreamerSection>
        <DreamerSection label="Your rating, seen by everyone">
          <RatingCard
            targetType="proposal"
            targetId={data.id}
            label={data.label}
          />
        </DreamerSection>
        <DreamerSection label="Where it comes from">
          {data.insights.map((insight) => (
            <InsightChain key={insight.id} insight={insight} />
          ))}
        </DreamerSection>
      </div>
    </PageLayout>
  );
}

// === internal ===

/** An insight behind the proposal, and under it each lesson that came from it. */
function InsightChain({
  insight,
}: {
  insight: DreamerProposalDetail["insights"][number];
}) {
  return (
    <DreamerCard className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Insight</span>
        <Link
          href={`/dreamer/insights/${insight.id}`}
          className="font-medium underline-offset-4 hover:underline"
        >
          {insight.what}
        </Link>
      </div>
      {insight.lessons.map((lesson) => (
        <div key={lesson.id} className="ml-1 flex flex-col gap-3 border-l pl-4">
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Lesson</span>
            <p>{lesson.text}</p>
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs text-muted-foreground">
              Tasks and problems of this lesson
            </span>
            <EntriesTable entries={lesson.entries} />
          </div>
        </div>
      ))}
    </DreamerCard>
  );
}
