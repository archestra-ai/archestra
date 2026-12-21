"use client";

import { Lightbulb } from "lucide-react";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/ui/data-table";
import { useLocalMode } from "@/lib/local-mode.context";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import {
  NocturneCard,
  NocturneSection,
  Fact,
  FactList,
  SourceChips,
} from "../../_parts/nocturne-ui";
import {
  useNocturneInsight,
  useNocturneInsights,
  useNocturnePeople,
  useNocturneRuns,
} from "../../_parts/nocturne.query";
import {
  entrySources,
  INSIGHT_KIND_LABELS,
  ofLabel,
  piecesHint,
  SCOPE_LABELS,
  SKIP_REASON_LABELS,
} from "../../_parts/nocturne.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { ItemStepper } from "../../_parts/item-stepper";
import { INSIGHT_PROPOSAL_COLUMNS } from "../../_parts/proposal-columns";
import { RatingCard } from "../../_parts/rating-card";
import { RunLink } from "../../_parts/run-link";

export function InsightPage({ id }: { id: string }) {
  const router = useRouter();
  const insight = useNocturneInsight(id);
  const runs = useNocturneRuns();
  const people = useNocturnePeople();
  // The local app has one person: their name on every insight says nothing.
  const local = useLocalMode();
  // The list it was opened from; opened from elsewhere, every insight.
  const searchParams = useSearchParams();
  const list = useNocturneInsights({
    runId: searchParams.get("run") ?? undefined,
    owner: searchParams.get("owner") ?? undefined,
    enabled: true,
  });

  if (insight.isPending) return <LoadingState />;
  if (insight.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the insight"
        onRetry={() => insight.refetch()}
      />
    );
  }
  if (!insight.data) notFound();

  const data = insight.data;
  const sources = entrySources(data.entries);

  return (
    <PageLayout
      title={data.what}
      backLink={<PageBackLink href="/nocturne">Back to Nocturne</PageBackLink>}
      actionButton={
        <ItemStepper
          ids={list.data?.map((item) => item.id) ?? []}
          currentId={data.id}
          basePath="/nocturne/insights"
        />
      }
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <FactList>
          <Fact
            label="Type"
            hint="Team: enough people back it for a change to a repository. Personal: for one person's own setup."
          >
            {SCOPE_LABELS[data.scope]} insight
          </Fact>
          {local ? null : (
            <Fact
              label="People"
              hint="The people whose sessions it comes from. A nocturne admin sees other people as Person and a code."
            >
              <SourceChips people={sources.people} />
            </Fact>
          )}
          <Fact label="Repos" hint="The repos those sessions were in.">
            <SourceChips repos={sources.repos} />
          </Fact>
          <Fact
            label="Run"
            hint="The Nocturne run that last changed this insight: its number, its day and the version of Nocturne it ran."
          >
            <RunLink
              run={runs.data?.find((item) => item.id === data.updatedRunId)}
              admin={people.data?.admin === true}
              scope={data.scope}
              repo={data.repo}
            />
          </Fact>
          <Fact
            label="Sessions"
            hint="The sessions it comes from. A session cut at its compactions is one session of several pieces."
          >
            {data.sessions}
          </Fact>
          <Fact
            label="Pieces"
            hint={piecesHint(data.pieces, data.corpusPieces)}
          >
            {ofLabel(data.pieces, data.corpusPieces)}
          </Fact>
        </FactList>
        <NocturneSection label="Insight">
          <NocturneCard className="flex flex-col gap-2 p-4">
            <Badge variant="outline">{INSIGHT_KIND_LABELS[data.kind]}</Badge>
            {data.description ? (
              <p className="text-sm text-muted-foreground">
                {data.description}
              </p>
            ) : null}
            {data.noChange ? (
              <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                {data.noChange.category ? (
                  <Badge variant="secondary">
                    {SKIP_REASON_LABELS[data.noChange.category]}
                  </Badge>
                ) : null}
                <span>{data.noChange.reason}</span>
              </p>
            ) : null}
          </NocturneCard>
        </NocturneSection>
        {data.quotes.length > 0 ? (
          <NocturneSection label="In their words">
            <NocturneCard className="flex flex-col gap-2 p-4">
              {data.quotes.map((quote) => (
                <blockquote
                  key={`${quote.recordId}:${quote.entryId}`}
                  className="border-l-2 pl-3 text-sm italic text-muted-foreground"
                >
                  {quote.text}
                </blockquote>
              ))}
            </NocturneCard>
          </NocturneSection>
        ) : null}
        <RatingCard
          key={data.id}
          targetType="insight"
          targetId={data.id}
          label={data.label}
        />
        <NocturneSection label="Proposals from this insight">
          <DataTable
            columns={INSIGHT_PROPOSAL_COLUMNS}
            data={data.proposals}
            flexibleColumnIds={["proposal"]}
            hideSelectedCount
            hidePaginationWhenSinglePage
            resetPageKey={data.id}
            emptyIcon={Lightbulb}
            emptyMessage="No proposals from this insight"
            onRowClick={(proposal) =>
              router.push(`/nocturne/proposals/${proposal.id}`)
            }
          />
        </NocturneSection>
        <NocturneSection label="Tasks and problems">
          <EntriesTable entries={data.entries} />
        </NocturneSection>
      </div>
    </PageLayout>
  );
}
