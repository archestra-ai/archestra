"use client";

import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { QueryLoadError } from "@/components/query-load-error";
import { useLocalMode } from "@/lib/local-mode.context";
import { notFound, useSearchParams } from "@/lib/navigation";
import { ApplyStatus } from "../../_parts/apply-status";
import { ChangeDiff } from "../../_parts/change-diff";
import {
  DreamerCard,
  DreamerSection,
  Fact,
  FactList,
} from "../../_parts/dreamer-ui";
import {
  type DreamerProposalDetail,
  useDreamerProposal,
  useDreamerPeople,
  useDreamerProposals,
  useDreamerRuns,
} from "../../_parts/dreamer.query";
import {
  budgetLabel,
  CHANGE_KIND_LABELS,
  listProposals,
  netLinesLabel,
  parseKindFilter,
  proposalTitle,
  sizeLabel,
  weightLabel,
} from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { HandoffBrief } from "../../_parts/handoff-brief";
import { ItemPageLayout } from "../../_parts/item-page-layout";
import { RatingCard } from "../../_parts/rating-card";

export function ProposalPage({ id }: { id: string }) {
  const proposal = useDreamerProposal(id);
  const runs = useDreamerRuns();
  const people = useDreamerPeople();
  const local = useLocalMode();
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
    <ItemPageLayout
      kind={CHANGE_KIND_LABELS[data.changeKind].toLowerCase()}
      scope={data.scope}
      people={data.people.map((person) => person.name)}
      repos={data.repos}
      run={run}
      runHint="The Dreamer run that made this proposal: its number, its day and the version of Dreamer it ran."
      admin={people.data?.admin === true}
      repo={data.repo}
      sessions={null}
      pieces={data.supportPieces}
      corpusPieces={data.corpusPieces}
      ids={listProposals(
        list.data ?? [],
        parseKindFilter(searchParams.get("kind")),
      ).map((item) => item.id)}
      currentId={data.id}
      basePath="/dreamer/proposals"
      documentTitle={title}
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Change">
          <BudgetFacts proposal={data} />
          {data.body.handoff ? (
            <HandoffBrief handoff={data.body.handoff} />
          ) : (
            <>
              <ChangeDiff proposal={data} />
              <ApplyStatus proposal={data} variant="detail" />
              {local && data.scope === "team" ? (
                <p className="text-sm text-muted-foreground">
                  A repository change is not applied from here: make it in the
                  repository.
                </p>
              ) : null}
            </>
          )}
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
    </ItemPageLayout>
  );
}

// === internal ===

/** How much the proposal may change, and how its file fits that. */
function BudgetFacts({ proposal }: { proposal: DreamerProposalDetail }) {
  const { weight, budget, fit } = proposal.body;
  return (
    <FactList>
      <Fact
        label="Weight"
        hint="How much the insights it rests on weigh, from 0 to 1. The list shows the heaviest first."
      >
        {weightLabel(weight)}
      </Fact>
      <Fact label="Budget" hint="How many lines it may change.">
        {budgetLabel(budget)}
      </Fact>
      {fit ? (
        <>
          <Fact
            label="Net lines"
            hint="How many lines the file grows by; negative when it shrinks."
          >
            {netLinesLabel(fit)}
          </Fact>
          <Fact
            label="Size"
            hint="The file's lines before the change, of the most an agent loads into its context."
          >
            {sizeLabel(fit)}
          </Fact>
        </>
      ) : null}
    </FactList>
  );
}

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
        <EntriesTable entries={insight.entries} />
      </div>
    </DreamerCard>
  );
}
