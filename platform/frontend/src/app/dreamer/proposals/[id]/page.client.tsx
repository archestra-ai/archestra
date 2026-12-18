"use client";

import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { notFound, useSearchParams } from "@/lib/navigation";
import { ApplyProposal } from "../../_parts/apply-proposal";
import { ChangeDiff } from "../../_parts/change-diff";
import { DreamerCard, DreamerSection } from "../../_parts/dreamer-ui";
import {
  type DreamerProposalDetail,
  useDreamerProposal,
  useDreamerProposals,
  useDreamerPeople,
  useDreamerRuns,
} from "../../_parts/dreamer.query";
import { CHANGE_KIND_LABELS, proposalTitle } from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { itemHeader } from "../../_parts/item-header";
import { RatingCard } from "../../_parts/rating-card";

export function ProposalPage({ id }: { id: string }) {
  const proposal = useDreamerProposal(id);
  const runs = useDreamerRuns();
  const people = useDreamerPeople();
  // The list it was opened from: a run's, or (without one) what is up for
  // review.
  const searchParams = useSearchParams();
  const list = useDreamerProposals({
    runId: searchParams.get("run") ?? undefined,
    owner: searchParams.get("owner") ?? undefined,
    enabled: true,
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

  return (
    <PageLayout
      {...itemHeader({
        kind: CHANGE_KIND_LABELS[data.changeKind].toLowerCase(),
        scope: data.scope,
        people: data.people.map((person) => person.name),
        repos: data.repos,
        run,
        runHint:
          "The Dreamer run that made this proposal: its number, its day and the version of Dreamer it ran.",
        admin: people.data?.admin === true,
        repo: data.repo,
        sessions: null,
        pieces: data.supportPieces,
        corpusPieces: data.corpusPieces,
        ids: list.data?.map((item) => item.id) ?? [],
        currentId: data.id,
        basePath: "/dreamer/proposals",
      })}
      documentTitle={title}
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Change">
          <ChangeDiff proposal={data} />
          <ApplyProposal proposal={data} />
        </DreamerSection>
        <DreamerSection label="Rating">
          <RatingCard
            targetType="proposal"
            targetId={data.id}
            label={data.label}
          />
        </DreamerSection>
        <DreamerSection label="Where it comes from">
          {data.insights.map((insight) => (
            <InsightSource key={insight.id} insight={insight} />
          ))}
        </DreamerSection>
      </div>
    </PageLayout>
  );
}

// === internal ===

/** An insight the proposal was made from, and the entries of it it cites. */
function InsightSource({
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
          className="block rounded-md border bg-muted/30 px-3 py-2 transition-colors hover:bg-muted"
        >
          {insight.title}
        </Link>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs text-muted-foreground">
          Tasks and problems it cites
        </span>
        <EntriesTable entries={insight.entries} showAll />
      </div>
    </DreamerCard>
  );
}
