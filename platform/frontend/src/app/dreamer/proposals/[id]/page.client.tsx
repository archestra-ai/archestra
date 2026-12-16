"use client";

import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { notFound, useSearchParams } from "@/lib/navigation";
import { ChangeDiff } from "../../_parts/change-diff";
import { DreamerCard, DreamerSection } from "../../_parts/dreamer-ui";
import {
  type DreamerLesson,
  type DreamerProposalDetail,
  useDreamerProposal,
  useDreamerProposals,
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
import { ItemStepper } from "../../_parts/item-stepper";
import { RatingCard } from "../../_parts/rating-card";

export function ProposalPage({ id }: { id: string }) {
  const proposal = useDreamerProposal(id);
  const runs = useDreamerRuns();
  // The list it was opened from; opened from elsewhere, its run's proposals.
  const searchParams = useSearchParams();
  const listRunId = searchParams.get("run") ?? proposal.data?.runId;
  const list = useDreamerProposals({
    runId: listRunId,
    owner: searchParams.get("owner") ?? undefined,
    enabled: listRunId !== undefined,
  });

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
    CHANGE_KIND_LABELS[data.changeKind],
    SCOPE_LABELS[data.scope],
    `${sessionsLabel(data.sessionsN, data.sessionsM)} sessions`,
    run && `Run #${run.seq}`,
    run && shortSha(run.pipelineVersion),
    data.people.length > 0 &&
      `From ${data.people.map((person) => person.name).join(", ")}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PageLayout
      title={null}
      documentTitle={title}
      description={meta}
      backLink={<PageBackLink href="/dreamer">Back to Dreamer</PageBackLink>}
      actionButton={
        <ItemStepper
          ids={list.data?.map((item) => item.id) ?? []}
          currentId={data.id}
          basePath="/dreamer/proposals"
        />
      }
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Change">
          <ChangeDiff proposal={data} />
        </DreamerSection>
        <DreamerSection label="Rating">
          <RatingCard
            targetType="proposal"
            targetId={data.id}
            label={data.label}
          />
        </DreamerSection>
        <DreamerSection label="Where it comes from">
          {lessonChains(data).map(({ lesson, insights }) => (
            <LessonChain key={lesson.id} lesson={lesson} insights={insights} />
          ))}
        </DreamerSection>
      </div>
    </PageLayout>
  );
}

// === internal ===

type ProposalInsight = DreamerProposalDetail["insights"][number];

/**
 * Each lesson of the proposal once, with the insights it came from. The API
 * nests lessons under insights, so a lesson of several insights is in each.
 */
function lessonChains(data: DreamerProposalDetail) {
  const chains = new Map<
    string,
    { lesson: DreamerLesson; insights: ProposalInsight[] }
  >();
  for (const insight of data.insights) {
    for (const lesson of insight.lessons) {
      const chain = chains.get(lesson.id) ?? { lesson, insights: [] };
      chain.insights.push(insight);
      chains.set(lesson.id, chain);
    }
  }
  return [...chains.values()];
}

/** A lesson of the proposal, the insights it came from, and its own cases. */
function LessonChain({
  lesson,
  insights,
}: {
  lesson: DreamerLesson;
  insights: ProposalInsight[];
}) {
  return (
    <DreamerCard className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Lesson</span>
        <p>{lesson.text}</p>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">
          {insights.length === 1 ? "Insight" : `Insights (${insights.length})`}
        </span>
        <ul className="flex flex-col gap-2">
          {insights.map((insight) => (
            <li key={insight.id}>
              <Link
                href={`/dreamer/insights/${insight.id}`}
                className="block rounded-md border bg-muted/30 px-3 py-2 transition-colors hover:bg-muted"
              >
                {insight.what}
              </Link>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs text-muted-foreground">
          Tasks and problems of this lesson
        </span>
        <EntriesTable entries={lesson.entries} showAll />
      </div>
    </DreamerCard>
  );
}
