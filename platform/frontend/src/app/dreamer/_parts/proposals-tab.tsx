"use client";

import type { DreamerChangeKind } from "@archestra/shared/dreamer";
import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { DataTable } from "@/components/ui/data-table";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter } from "@/lib/navigation";
import { type DreamerProposal, useDreamerProposals } from "./dreamer.query";
import {
  budgetLabel,
  listProposals,
  listQuery,
  ofLabel,
  proposalStatusLabel,
  weightLabel,
} from "./dreamer.utils";
import { goesToColumn, proposalColumn, ratingColumn } from "./proposal-columns";

/** A run's list of items: proposals or insights. */
export type RunListProps = {
  runId: string | undefined;
  /** The owner filter as the server takes it; undefined for all. */
  owner: string | undefined;
  /** False until the run to show is known. */
  ready: boolean;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
};

export function ProposalsTab({
  runId,
  owner,
  kind,
  ready,
  hasActiveFilters,
  onClearFilters,
}: RunListProps & {
  /** The kind of change to show; undefined for all. */
  kind: DreamerChangeKind | undefined;
}) {
  const router = useRouter();
  const local = useLocalMode();
  const query = listQuery({ runId, owner, kind });
  // The local app has one person: a people count says nothing there. Its
  // table is the short one of its design: no weight or budget either.
  const columns = useMemo(
    () =>
      columnsFor(query).filter(
        (column) => !local || !LOCAL_HIDDEN.includes(column.id ?? ""),
      ),
    [query, local],
  );
  const proposals = useDreamerProposals({
    runId,
    owner,
    enabled: ready,
  });
  // A proposal's page steps through the list in this same order.
  const listed = useMemo(
    () => listProposals(proposals.data ?? [], kind),
    [proposals.data, kind],
  );

  if (proposals.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load proposals"
        onRetry={() => proposals.refetch()}
      />
    );
  }

  return (
    <DataTable
      columns={columns}
      data={listed}
      fixedWidthColumnIds={FIXED_WIDTH}
      flexibleColumnIds={["proposal"]}
      hideSelectedCount
      urlPagination
      isLoading={!ready || proposals.isPending}
      hasActiveFilters={hasActiveFilters}
      onClearFilters={onClearFilters}
      emptyIcon={Lightbulb}
      emptyMessage="No proposals yet"
      emptyDescription={
        local
          ? "A run finds them in your Claude Code sessions."
          : "A run finds them in the sessions people sent."
      }
      filteredEmptyMessage="No proposals match your filters"
      onRowClick={(proposal) =>
        router.push(`/dreamer/proposals/${proposal.id}${query}`)
      }
    />
  );
}

// === internal ===

/** The columns that keep their size; the proposal's title takes the rest. */
const FIXED_WIDTH = [
  "goesTo",
  "weight",
  "budget",
  "pieces",
  "people",
  "status",
  "rating",
];

/** The columns the local app leaves out. */
const LOCAL_HIDDEN = ["weight", "budget", "people"];

const columnsFor = (query: string): ColumnDef<DreamerProposal>[] => [
  proposalColumn(query),
  goesToColumn,
  {
    id: "weight",
    header: "Weight",
    size: 90,
    cell: ({ row }) => <span>{weightLabel(row.original.body.weight)}</span>,
  },
  {
    id: "budget",
    header: "Budget",
    size: 100,
    cell: ({ row }) => (
      <span>{budgetLabel(row.original.body.budget_tokens)}</span>
    ),
  },
  {
    id: "pieces",
    header: "Pieces",
    size: 110,
    cell: ({ row }) => (
      <span>
        {ofLabel(row.original.supportPieces, row.original.corpusPieces)}
      </span>
    ),
  },
  {
    id: "people",
    header: "People",
    size: 80,
    cell: ({ row }) => <span>{row.original.peopleCount}</span>,
  },
  {
    id: "status",
    header: "Status",
    size: 120,
    cell: ({ row }) => <span>{proposalStatusLabel(row.original)}</span>,
  },
  ratingColumn,
];
