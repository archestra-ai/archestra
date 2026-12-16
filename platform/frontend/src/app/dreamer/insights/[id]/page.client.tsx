"use client";

import { Lightbulb } from "lucide-react";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { DataTable } from "@/components/ui/data-table";
import { notFound, useRouter, useSearchParams } from "@/lib/navigation";
import { DreamerCard, DreamerSection } from "../../_parts/dreamer-ui";
import {
  useDreamerInsight,
  useDreamerInsights,
} from "../../_parts/dreamer.query";
import {
  countLabel,
  entrySources,
  formatDay,
  sessionsLabel,
} from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { ItemStepper } from "../../_parts/item-stepper";
import {
  goesToColumn,
  proposalColumn,
  ratingColumn,
} from "../../_parts/proposals-tab";
import { RatingCard } from "../../_parts/rating-card";

export function InsightPage({ id }: { id: string }) {
  const router = useRouter();
  const insight = useDreamerInsight(id);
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
  const meta = [
    data.sessionsM === null
      ? countLabel(data.sessionsN, "session", "sessions")
      : `${sessionsLabel(data.sessionsN, data.sessionsM)} sessions`,
    countLabel(sources.people, "person", "people"),
    countLabel(sources.repos, "repo", "repos"),
    `First seen ${formatDay(data.createdAt)}`,
  ].join(" · ");

  return (
    <PageLayout
      title={null}
      documentTitle={data.what}
      description={meta}
      backLink={<PageBackLink href="/dreamer">Back to Dreamer</PageBackLink>}
      actionButton={
        <ItemStepper
          ids={list.data?.map((item) => item.id) ?? []}
          currentId={data.id}
          basePath="/dreamer/insights"
        />
      }
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Insight">
          <DreamerCard className="p-4">
            <p>{data.what}</p>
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

const PROPOSAL_COLUMNS = [proposalColumn, goesToColumn, ratingColumn];
