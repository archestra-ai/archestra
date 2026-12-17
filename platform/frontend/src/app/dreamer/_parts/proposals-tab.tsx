"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { ExternalLink, Lightbulb } from "lucide-react";
import { useMemo } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { DataTable } from "@/components/ui/data-table";
import { useRouter } from "@/lib/navigation";
import { MonoChip, RatingCell, TitleCell } from "./dreamer-ui";
import { type DreamerProposal, useDreamerProposals } from "./dreamer.query";
import {
  CHANGE_KIND_LABELS,
  proposalTitle,
  pullRequestLabel,
  SCOPE_LABELS,
  ofLabel,
} from "./dreamer.utils";
import { listQuery } from "./item-stepper";

export function ProposalsTab({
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
  const proposals = useDreamerProposals({
    runId,
    owner,
    enabled: ready,
  });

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
      data={proposals.data ?? []}
      flexibleColumnIds={["proposal"]}
      hideSelectedCount
      urlPagination
      isLoading={!ready || proposals.isPending}
      hasActiveFilters={hasActiveFilters}
      onClearFilters={onClearFilters}
      emptyIcon={Lightbulb}
      emptyMessage="No proposals yet"
      emptyDescription="A run finds them in the sessions people sent."
      filteredEmptyMessage="No proposals match your filters"
      onRowClick={(proposal) =>
        router.push(`/dreamer/proposals/${proposal.id}${query}`)
      }
    />
  );
}

// === internal ===

/**
 * A proposal's name wherever proposals are listed, as a link to its page;
 * `query` is the list's, so the page steps through the same list.
 */
export function proposalColumn(query = ""): ColumnDef<DreamerProposal> {
  return {
    id: "proposal",
    header: "Proposal",
    cell: ({ row }) => (
      <TitleCell
        title={proposalTitle(row.original)}
        subtitle={`${CHANGE_KIND_LABELS[row.original.changeKind]} · ${SCOPE_LABELS[row.original.scope]}`}
        href={`/dreamer/proposals/${row.original.id}${query}`}
      />
    ),
  };
}

export const goesToColumn: ColumnDef<DreamerProposal> = {
  id: "goesTo",
  header: "Goes to",
  size: 240,
  cell: ({ row }) => <MonoChip>{row.original.target}</MonoChip>,
};

export const ratingColumn: ColumnDef<DreamerProposal> = {
  id: "rating",
  header: "Rating",
  size: 110,
  cell: ({ row }) => <RatingCell label={row.original.label} />,
};

const columnsFor = (query: string): ColumnDef<DreamerProposal>[] => [
  proposalColumn(query),
  goesToColumn,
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
    size: 110,
    cell: ({ row }) => <span>{row.original.peopleCount}</span>,
  },
  {
    id: "applied",
    header: "Applied",
    size: 200,
    cell: ({ row }) => <AppliedCell proposal={row.original} />,
  },
  ratingColumn,
];

/**
 * Where the proposal was applied: its pull request's link, or the person's
 * computer for a personal one.
 */
function AppliedCell({ proposal }: { proposal: DreamerProposal }) {
  const { apply } = proposal;
  if (!apply) return <span className="text-muted-foreground">—</span>;
  if (apply.state === "running" || apply.state === "undoing") {
    return (
      <span className="text-muted-foreground">
        {apply.sink === "archestra_cli"
          ? "Waiting for your computer"
          : "Opening…"}
      </span>
    );
  }
  if (apply.sink === "archestra_cli") {
    return apply.state === "done" ? (
      <span>On your computer</span>
    ) : (
      <span className="text-destructive">Failed</span>
    );
  }
  if (apply.state === "failed" || !apply.url) {
    return <span className="text-destructive">Failed</span>;
  }
  return (
    <a
      href={apply.url}
      target="_blank"
      rel="noopener noreferrer"
      // The row opens the proposal on click; let the link open the pull request.
      onClick={(event) => event.stopPropagation()}
      className="inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline"
    >
      <span className="truncate">{pullRequestLabel(apply.url)}</span>
      <ExternalLink className="size-3.5 shrink-0" />
    </a>
  );
}
