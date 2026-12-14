"use client";

import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { notFound } from "@/lib/navigation";
import { DreamerSection } from "../../_parts/dreamer-ui";
import { useDreamerInsight } from "../../_parts/dreamer.query";
import {
  countLabel,
  entrySources,
  formatDay,
} from "../../_parts/dreamer.utils";
import { EntriesTable } from "../../_parts/entries-table";
import { RatingCard } from "../../_parts/rating-card";

export function InsightPage({ id }: { id: string }) {
  const insight = useDreamerInsight(id);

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
    countLabel(sources.sessions, "session", "sessions"),
    countLabel(sources.people, "person", "people"),
    countLabel(sources.repos, "repo", "repos"),
    `First seen ${formatDay(data.createdAt)}`,
  ].join(" · ");

  return (
    <PageLayout
      title={data.what}
      description={meta}
      backLink={<PageBackLink href="/dreamer">Back to Dreamer</PageBackLink>}
      stackHeaderOnMobile
    >
      <div className="flex flex-col gap-6">
        <DreamerSection label="Your rating, seen by everyone">
          <RatingCard
            targetType="insight"
            targetId={data.id}
            label={data.label}
          />
        </DreamerSection>
        <DreamerSection label="Tasks and problems">
          <EntriesTable entries={data.entries} />
        </DreamerSection>
      </div>
    </PageLayout>
  );
}
