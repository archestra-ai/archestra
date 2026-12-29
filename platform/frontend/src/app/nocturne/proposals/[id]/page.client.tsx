"use client";

import { useState } from "react";
import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { useLocalMode } from "@/lib/local-mode.context";
import { notFound, useSearchParams } from "@/lib/navigation";
import { ApplyStatus } from "../../_parts/apply-status";
import { ChangeDiff } from "../../_parts/change-diff";
import { EntriesTable } from "../../_parts/entries-table";
import { HandoffBrief } from "../../_parts/handoff-brief";
import { ItemStepper } from "../../_parts/item-stepper";
import {
  NocturneCard,
  Fact,
  FactList,
  ProposalSection,
} from "../../_parts/nocturne-ui";
import {
  type NocturneProposalDetail,
  type NocturneRun,
  useNocturnePeople,
  useNocturneProposal,
  useNocturneProposals,
  useNocturneRuns,
} from "../../_parts/nocturne.query";
import {
  budgetLabel,
  CHANGE_KIND_LABELS,
  changeLabel,
  listProposals,
  ofLabel,
  parseKindFilter,
  piecesHint,
  proposalTitle,
  scopeHint,
  scopeLabel,
  sizeLabel,
  weightLabel,
} from "../../_parts/nocturne.utils";
import { RatingCard } from "../../_parts/rating-card";
import { RunLink } from "../../_parts/run-link";

/**
 * A proposal: why, the change and its rating on the left, what can be done
 * with it and its facts on the right, then the sessions it comes from.
 */
export function ProposalPage({ id }: { id: string }) {
  const proposal = useNocturneProposal(id);
  const runs = useNocturneRuns();
  const people = useNocturnePeople();
  const local = useLocalMode();
  const ids = useListedIds(id);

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
  const { handoff, rationale } = data.body;

  return (
    <PageLayout
      // Only a handoff has a title of its own; the rationale is on the page.
      title={handoff?.title || <span className="sr-only">Proposal</span>}
      documentTitle={proposalTitle(data)}
      backLink={<PageBackLink href="/nocturne">Back to Nocturne</PageBackLink>}
      actionButton={
        <ItemStepper
          ids={ids}
          currentId={data.id}
          basePath="/nocturne/proposals"
        />
      }
    >
      <div className="grid grid-cols-1 gap-x-10 gap-y-8 text-sm xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-8">
          {rationale ? (
            <ProposalSection title="Rationale">
              <p className="max-w-3xl text-pretty">{rationale}</p>
            </ProposalSection>
          ) : null}
          <ProposalSection title="Change">
            {handoff ? (
              <HandoffBrief handoff={handoff} />
            ) : (
              <ChangeDiff proposal={data} />
            )}
          </ProposalSection>
          <RatingCard
            key={data.id}
            targetType="proposal"
            targetId={data.id}
            label={data.label}
          />
        </div>
        <aside className="flex min-w-0 flex-col gap-7">
          {handoff ? null : <ApplyStatus proposal={data} />}
          {local && !handoff && data.scope === "team" ? (
            <p className="text-sm text-muted-foreground">
              Apply writes it to your checkout of{" "}
              {data.repo ?? "the repository"} as changes you have not committed:
              review them there, then commit or drop them.
            </p>
          ) : null}
          <ProposalSection title="Details">
            <ProposalFacts
              proposal={data}
              run={runs.data?.find((item) => item.id === data.runId)}
              admin={people.data?.admin === true}
            />
          </ProposalSection>
        </aside>
        <div className="min-w-0 xl:col-span-2">
          <ProposalSection title="Where it comes from">
            {data.insights.map((insight) => (
              <InsightSource key={insight.id} insight={insight} />
            ))}
          </ProposalSection>
        </div>
      </div>
    </PageLayout>
  );
}

// === internal ===

/**
 * The ids of the list the proposal was opened from (a run's, or without one
 * what is up for review), in its order when the proposal was opened. Rating
 * or applying it moves it in the list; the steps from it stay the same.
 */
function useListedIds(id: string): string[] {
  const searchParams = useSearchParams();
  const list = useNocturneProposals({
    runId: searchParams.get("run") ?? undefined,
    owner: searchParams.get("owner") ?? undefined,
    enabled: true,
  });
  const [opened, setOpened] = useState<{ id: string; ids: string[] }>();
  if (opened?.id === id) return opened.ids;
  if (!list.data) return [];
  const ids = listProposals(
    list.data,
    parseKindFilter(searchParams.get("kind")),
  ).map((item) => item.id);
  setOpened({ id, ids });
  return ids;
}

function ProposalFacts({
  proposal,
  run,
  admin,
}: {
  proposal: NocturneProposalDetail;
  run: NocturneRun | undefined;
  admin: boolean;
}) {
  // The local app has one person: their name on every proposal says nothing.
  const local = useLocalMode();
  const { weight, budget_tokens: budget, fit } = proposal.body;
  return (
    <FactList>
      <Fact label="Type" hint="What it changes.">
        {CHANGE_KIND_LABELS[proposal.changeKind]}
      </Fact>
      <Fact label="For" hint={scopeHint(local)}>
        {scopeLabel(proposal, local)}
      </Fact>
      {local ? null : (
        <Fact
          label="People"
          hint="The people whose sessions it comes from. A nocturne admin sees other people as Person and a code."
        >
          <Lines values={proposal.people.map((person) => person.name)} />
        </Fact>
      )}
      <Fact label="Repo" hint="The repos those sessions were in.">
        <Lines values={proposal.repos} />
      </Fact>
      <Fact
        label="Pieces"
        hint={piecesHint(proposal.supportPieces, proposal.corpusPieces)}
      >
        {ofLabel(proposal.supportPieces, proposal.corpusPieces)}
      </Fact>
      <Fact
        label="Run"
        hint="The Nocturne run that made this proposal: its number, its day and the version of Nocturne it ran."
      >
        <RunLink
          run={run}
          admin={admin}
          scope={proposal.scope}
          repo={proposal.repo}
        />
      </Fact>
      <Fact
        label="Weight"
        hint="How much the insights it rests on weigh, from 0 to 1. The list shows the heaviest new ones first."
      >
        {weightLabel(weight)}
      </Fact>
      <Fact
        label="Budget"
        hint="How many tokens it may change: a token is about four characters. Files no agent loads into its context, such as scripts, have no limit."
      >
        {budgetLabel(budget, fit)}
      </Fact>
      <Fact
        label="Change"
        hint="Tokens it changes of its budget, and how many tokens the file grows by; negative when it shrinks."
      >
        {fit ? changeLabel(fit, budget) : "—"}
      </Fact>
      <Fact
        label="Size"
        hint="The file's tokens before the change, and how many it could gain. The more often agents load a file and the larger it is, the less it may grow."
      >
        {fit ? sizeLabel(fit) : "—"}
      </Fact>
    </FactList>
  );
}

/** Values one under another; a dash when there are none. */
function Lines({ values }: { values: string[] }) {
  if (values.length === 0) return <span>—</span>;
  return (
    <ul>
      {values.map((value) => (
        <li key={value} className="wrap-anywhere">
          {value}
        </li>
      ))}
    </ul>
  );
}

/** An insight the proposal was made from, and the entries of it it cites. */
function InsightSource({
  insight,
}: {
  insight: NocturneProposalDetail["insights"][number];
}) {
  return (
    <NocturneCard className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Insight</span>
        <Link
          href={`/nocturne/insights/${insight.id}`}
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
    </NocturneCard>
  );
}
