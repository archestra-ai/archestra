"use client";

import type { NocturneChangeKind } from "@archestra/shared/nocturne";
import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo } from "react";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { DataTable } from "@/components/ui/data-table";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter } from "@/lib/navigation";
import { type NocturneProposal, useNocturneProposals } from "./nocturne.query";
import {
  CHANGE_KIND_LABELS,
  countLabel,
  isDecided,
  listProposals,
  listQuery,
  proposalStatusLabel,
  proposalTitle,
  scopeLabel,
} from "./nocturne.utils";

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
  kind: NocturneChangeKind | undefined;
}) {
  const router = useRouter();
  const local = useLocalMode();
  const query = listQuery({ runId, owner, kind });
  // The local app has one person: a people count says nothing there.
  const columns = useMemo(
    () =>
      columnsFor(query).filter(
        (column) => !local || !LOCAL_HIDDEN.includes(column.id ?? ""),
      ),
    [query, local],
  );
  const proposals = useNocturneProposals({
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
      columnDropOrder={["people", "for"]}
      getRowClassName={(proposal) =>
        isDecided(proposal) ? "text-muted-foreground" : undefined
      }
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
        router.push(`/nocturne/proposals/${proposal.id}${query}`)
      }
    />
  );
}

// === internal ===

/** The columns that keep their size; the proposal takes the rest. */
const FIXED_WIDTH = ["for", "people", "status"];

/** The columns the local app leaves out. */
const LOCAL_HIDDEN = ["people"];

const columnsFor = (query: string): ColumnDef<NocturneProposal>[] => [
  {
    id: "proposal",
    header: "Proposal",
    cell: ({ row: { original: proposal } }) => (
      <div className="flex min-w-0 flex-col gap-1 py-1 wrap-anywhere">
        <Link
          href={`/nocturne/proposals/${proposal.id}${query}`}
          // The row opens the proposal on click too; let the link do it alone.
          onClick={(event) => event.stopPropagation()}
          className="text-pretty underline-offset-4 hover:underline"
        >
          {proposalTitle(proposal)}
        </Link>
        <span className="text-xs text-muted-foreground">
          {CHANGE_KIND_LABELS[proposal.changeKind]} · {proposal.target}
        </span>
      </div>
    ),
  },
  {
    id: "for",
    header: "For",
    size: 120,
    cell: ({ row }) => <ScopeCell item={row.original} />,
  },
  {
    id: "people",
    header: "Seen by",
    size: 120,
    cell: ({ row }) => (
      <span>{countLabel(row.original.peopleCount, "person", "people")}</span>
    ),
  },
  {
    id: "status",
    header: "Status",
    size: 120,
    cell: ({ row }) => <span>{proposalStatusLabel(row.original)}</span>,
  },
];

/** Whom a proposal is for: in the local app, its repository by name. */
function ScopeCell({ item }: { item: NocturneProposal }) {
  return <span>{scopeLabel(item, useLocalMode())}</span>;
}
