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
  useDreamerRuns,
} from "../../_parts/dreamer.query";
import { entrySources, SKIP_REASON_LABELS } from "../../_parts/dreamer.utils";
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
        sessionsN: data.sessionsN,
        sessionsM: data.sessionsM,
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
            <p>{data.what}</p>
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
