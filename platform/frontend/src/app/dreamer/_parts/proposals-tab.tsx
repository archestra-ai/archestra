"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo, useState } from "react";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Textarea } from "@/components/ui/textarea";
import { useRouter } from "@/lib/navigation";
import { ApplyStatus } from "./apply-status";
import { type DreamerProposal, useDreamerProposals } from "./dreamer.query";
import { listQuery, ofLabel } from "./dreamer.utils";
import { goesToColumn, proposalColumn, ratingColumn } from "./proposal-columns";
import { useLabelForm } from "./use-label-form";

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
    header: "Status",
    size: 280,
    cell: ({ row }) => <StatusCell proposal={row.original} query={query} />,
  },
  ratingColumn,
];

/**
 * What can be done with the proposal: its apply (see ApplyStatus); before
 * one, Dismiss (labels it Bad, with why); and Open. A click here does not
 * open the row.
 */
function StatusCell({
  proposal,
  query,
}: {
  proposal: DreamerProposal;
  query: string;
}) {
  const [dismissing, setDismissing] = useState(false);
  return (
    // Only keeps a click on a button or in a dialog from opening the row.
    <fieldset
      aria-label="Actions"
      className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <ApplyStatus proposal={proposal} variant="row" />
      {!proposal.apply && proposal.label?.label !== "bad" ? (
        <Button size="sm" variant="outline" onClick={() => setDismissing(true)}>
          Dismiss
        </Button>
      ) : null}
      <Button asChild size="sm" variant="ghost">
        <Link href={`/dreamer/proposals/${proposal.id}${query}`}>Open</Link>
      </Button>
      <DismissDialog
        proposalId={proposal.id}
        open={dismissing}
        onOpenChange={setDismissing}
      />
    </fieldset>
  );
}

/**
 * Dismiss: the proposal is labeled Bad for everyone, which needs why. Then
 * it can no longer be applied.
 */
function DismissDialog({
  proposalId,
  open,
  onOpenChange,
}: {
  proposalId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { form, canSave, submit } = useLabelForm({
    targetType: "proposal",
    targetId: proposalId,
    initial: { label: "bad", feedback: "" },
    onSaved: () => close(false),
  });
  function close(next: boolean) {
    if (!next) form.reset();
    onOpenChange(next);
  }
  return (
    <StandardDialog
      open={open}
      onOpenChange={close}
      title="Dismiss this proposal"
      description="It is labeled Bad for everyone and can no longer be applied."
      footer={
        <>
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button disabled={!canSave} onClick={submit}>
            Dismiss
          </Button>
        </>
      }
    >
      <Textarea
        aria-label="Why not?"
        placeholder="Why not? Dreamer learns from it."
        {...form.register("feedback")}
      />
    </StandardDialog>
  );
}
