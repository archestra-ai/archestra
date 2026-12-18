"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/ui/data-table";
import { useRouter } from "@/lib/navigation";
import { RatingCell, TitleCell } from "./dreamer-ui";
import {
  type DreamerInsightSummary,
  useDreamerInsights,
} from "./dreamer.query";
import {
  entryCountsLabel,
  formatDay,
  INSIGHT_KIND_LABELS,
  ofLabel,
} from "./dreamer.utils";
import { listQuery } from "./item-stepper";

export function InsightsTab({
  runId,
  owner,
  ready,
  hasActiveFilters,
  onClearFilters,
}: {
  runId: string | undefined;
  /** The owner filter as the server takes it; undefined for all. */
  owner: string | undefined;
  /** False until the run to show is known. */
  ready: boolean;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
}) {
  const router = useRouter();
  const query = listQuery({ runId, owner });
  const columns = useMemo(() => columnsFor(query), [query]);
  const insights = useDreamerInsights({
    runId,
    owner,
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
      data={insights.data ?? []}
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
      onRowClick={(insight) =>
        router.push(`/dreamer/insights/${insight.id}${query}`)
      }
    />
  );
}

// === internal ===

/** The columns; `query` is the list's, for the links to each insight. */
const columnsFor = (query: string): ColumnDef<DreamerInsightSummary>[] => [
  {
    id: "insight",
    header: "Insight",
    cell: ({ row }) => (
      <TitleCell
        title={
          <span className="flex min-w-0 items-center gap-2">
            {row.original.kind ? (
              <Badge variant="outline" className="shrink-0">
                {INSIGHT_KIND_LABELS[row.original.kind]}
              </Badge>
            ) : null}
            <span className="truncate">{row.original.what}</span>
          </span>
        }
        subtitle={entryCountsLabel(row.original)}
        href={`/dreamer/insights/${row.original.id}${query}`}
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
