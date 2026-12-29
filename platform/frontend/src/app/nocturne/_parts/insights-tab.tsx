"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/ui/data-table";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter } from "@/lib/navigation";
import { RatingCell, TitleCell } from "./nocturne-ui";
import {
  type NocturneInsightSummary,
  useNocturneInsights,
} from "./nocturne.query";
import {
  entryCountsLabel,
  formatDay,
  INSIGHT_KIND_LABELS,
  type InsightOutcome,
  insightsWithOutcome,
  listQuery,
  ofLabel,
} from "./nocturne.utils";
import type { RunListProps } from "./proposals-tab";

export function InsightsTab({
  runId,
  owner,
  ready,
  hasActiveFilters,
  onClearFilters,
  outcome,
}: RunListProps & {
  /** What became of the insights to show; undefined for all. */
  outcome: InsightOutcome | undefined;
}) {
  const router = useRouter();
  const local = useLocalMode();
  const query = listQuery({ runId, owner });
  // The local app has one person: a people count says nothing there.
  const columns = useMemo(
    () =>
      columnsFor(query).filter((column) => !local || column.id !== "people"),
    [query, local],
  );
  const insights = useNocturneInsights({
    runId,
    owner,
    enabled: ready,
  });
  const shown = useMemo(
    () => insightsWithOutcome(insights.data ?? [], outcome),
    [insights.data, outcome],
  );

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
      data={shown}
      flexibleColumnIds={["insight"]}
      hideSelectedCount
      urlPagination
      isLoading={!ready || insights.isPending}
      hasActiveFilters={hasActiveFilters}
      onClearFilters={onClearFilters}
      emptyIcon={Lightbulb}
      emptyMessage="No insights yet"
      emptyDescription={
        local
          ? "A run finds them in your Claude Code sessions."
          : "A run finds them in the sessions people sent."
      }
      filteredEmptyMessage="No insights match your filters"
      onRowClick={(insight) =>
        router.push(`/nocturne/insights/${insight.id}${query}`)
      }
    />
  );
}

// === internal ===

/** The columns; `query` is the list's, for the links to each insight. */
const columnsFor = (query: string): ColumnDef<NocturneInsightSummary>[] => [
  {
    id: "insight",
    header: "Insight",
    cell: ({ row }) => (
      <TitleCell
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Badge variant="outline" className="shrink-0">
              {INSIGHT_KIND_LABELS[row.original.kind]}
            </Badge>
            <span className="truncate">{row.original.what}</span>
          </span>
        }
        subtitle={entryCountsLabel(row.original)}
        href={`/nocturne/insights/${row.original.id}${query}`}
      />
    ),
  },
  {
    id: "sessions",
    header: "Sessions",
    size: 100,
    cell: ({ row }) => <span>{row.original.sessions}</span>,
  },
  {
    id: "pieces",
    header: "Pieces",
    size: 110,
    cell: ({ row }) => (
      <span>{ofLabel(row.original.pieces, row.original.corpusPieces)}</span>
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
