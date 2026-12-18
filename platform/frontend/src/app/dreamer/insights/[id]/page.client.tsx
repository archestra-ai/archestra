"use client";

import { Lightbulb } from "lucide-react";
import { LoadingState } from "@/components/loading";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/ui/data-table";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import { DreamerCard, DreamerSection } from "../../_parts/dreamer-ui";
import {
  useDreamerInsight,
  useDreamerInsights,
  useDreamerPeople,
  useDreamerRuns,
} from "../../_parts/dreamer.query";
import {
  entrySources,
  INSIGHT_KIND_LABELS,
  SKIP_REASON_LABELS,
} from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { itemHeader } from "../../_parts/item-header";
import {
  goesToColumn,
  proposalColumn,
  ratingColumn,
} from "../../_parts/proposals-tab";
import { RatingCard } from "../../_parts/rating-card";

export function InsightPage({ id }: { id: string }) {
  const router = useRouter();
  const insight = useDreamerInsight(id);
  const runs = useDreamerRuns();
  const people = useDreamerPeople();
  // The list it was opened from; opened from elsewhere, every insight.
  const searchParams = useSearchParams();
  const list = useDreamerInsights({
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
      {...itemHeader({
        kind: "insight",
        scope: data.scope,
        people: sources.people,
        repos: sources.repos,
        run: runs.data?.find((item) => item.id === data.updatedRunId),
        runHint:
          "The Dreamer run that last changed this insight: its number, its day and the version of Dreamer it ran.",
        admin: people.data?.admin === true,
        repo: data.repo,
        sessions: data.sessions,
        pieces: data.pieces,
        corpusPieces: data.corpusPieces,
        ids: list.data?.map((item) => item.id) ?? [],
        currentId: data.id,
        basePath: "/dreamer/insights",
      })}
      documentTitle={data.what}
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Insight">
          <DreamerCard className="flex flex-col gap-2 p-4">
            <p className="flex flex-wrap items-center gap-2">
              {data.kind ? (
                <Badge variant="outline">
                  {INSIGHT_KIND_LABELS[data.kind]}
                </Badge>
              ) : null}
              <span>{data.what}</span>
            </p>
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
          </DreamerCard>
        </DreamerSection>
        {data.quotes.length > 0 ? (
          <DreamerSection label="In their words">
            <DreamerCard className="flex flex-col gap-2 p-4">
              {data.quotes.map((quote) => (
                <blockquote
                  key={`${quote.recordId}:${quote.entryId}`}
                  className="border-l-2 pl-3 text-sm italic text-muted-foreground"
                >
                  {quote.text}
                </blockquote>
              ))}
            </DreamerCard>
          </DreamerSection>
        ) : null}
        <DreamerSection label="Rating">
          <RatingCard
            targetType="insight"
            targetId={data.id}
            label={data.label}
          />
        </DreamerSection>
        <DreamerSection label="Proposals from this insight">
          <DataTable
            columns={PROPOSAL_COLUMNS}
            data={data.proposals}
            flexibleColumnIds={["proposal"]}
            hideSelectedCount
            hidePaginationWhenSinglePage
            resetPageKey={data.id}
            emptyIcon={Lightbulb}
            emptyMessage="No proposals from this insight"
            onRowClick={(proposal) =>
              router.push(`/dreamer/proposals/${proposal.id}`)
            }
          />
        </DreamerSection>
        <DreamerSection label="Tasks and problems">
          <EntriesTable entries={data.entries} showAll />
        </DreamerSection>
      </div>
    </PageLayout>
  );
}

// === internal ===

const PROPOSAL_COLUMNS = [proposalColumn(), goesToColumn, ratingColumn];
