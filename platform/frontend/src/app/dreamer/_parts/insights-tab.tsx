"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { QueryLoadError } from "@/components/query-load-error";
import { DataTable } from "@/components/ui/data-table";
import { useRouter } from "@/lib/navigation";
import { RatingCell, TitleCell } from "./dreamer-ui";
import {
  type DreamerInsightSummary,
  useDreamerInsights,
} from "./dreamer.query";
import {
  type DreamerScopeFilter,
  entryCountsLabel,
  formatDay,
  matchesScopeFilter,
  sessionsLabel,
} from "./dreamer.utils";

export function InsightsTab({
  runId,
  scopes,
  ready,
  hasActiveFilters,
  onClearFilters,
}: {
  runId: string | undefined;
  scopes: DreamerScopeFilter;
  /** False until the run to show is known. */
  ready: boolean;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
}) {
  const router = useRouter();
  const insights = useDreamerInsights({
    runId,
    enabled: ready,
  });

  if (insights.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load insights"
        onRetry={() => insights.refetch()}
      />
    );
  }

  return (
    <DataTable
      columns={columns}
      data={(insights.data ?? []).filter((item) =>
        matchesScopeFilter(item, scopes),
      )}
      flexibleColumnIds={["insight"]}
      hideSelectedCount
      urlPagination
      isLoading={!ready || insights.isPending}
      hasActiveFilters={hasActiveFilters}
      onClearFilters={onClearFilters}
      emptyIcon={Lightbulb}
      emptyMessage="No insights yet"
      emptyDescription="A run finds them in the sessions people sent."
      filteredEmptyMessage="No insights match your filters"
      onRowClick={(insight) => router.push(`/dreamer/insights/${insight.id}`)}
    />
  );
}

// === internal ===

const columns: ColumnDef<DreamerInsightSummary>[] = [
  {
    id: "insight",
    header: "Insight",
    cell: ({ row }) => (
      <TitleCell
        title={row.original.what}
        subtitle={entryCountsLabel(row.original)}
      />
    ),
  },
  {
    id: "sessions",
    header: "Sessions",
    size: 110,
    cell: ({ row }) => (
      <span>
        {sessionsLabel(row.original.sessionsN, row.original.sessionsM)}
      </span>
    ),
  },
  {
    id: "people",
    header: "People",
    size: 110,
    cell: ({ row }) => <span>{row.original.peopleCount}</span>,
  },
  {
    id: "proposals",
    header: "Proposals",
    size: 100,
    cell: ({ row }) => <span>{row.original.proposalCount}</span>,
  },
  {
    id: "firstSeen",
    header: "First seen",
    size: 110,
    cell: ({ row }) => <span>{formatDay(row.original.createdAt)}</span>,
  },
  {
    id: "rating",
    header: "Rating",
    size: 110,
    cell: ({ row }) => <RatingCell label={row.original.label} />,
  },
];
