"use client";

import type { DreamerChangeKind } from "@archestra/shared/dreamer";
import type { ColumnDef } from "@tanstack/react-table";
import { Lightbulb } from "lucide-react";
import { useMemo, useState } from "react";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Textarea } from "@/components/ui/textarea";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter } from "@/lib/navigation";
import { ApplyStatus } from "./apply-status";
import { type DreamerProposal, useDreamerProposals } from "./dreamer.query";
import {
  budgetLabel,
  listProposals,
  listQuery,
  ofLabel,
  weightLabel,
} from "./dreamer.utils";
import { goesToColumn, proposalColumn, ratingColumn } from "./proposal-columns";
import { useLabelForm } from "./use-label-form";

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
    cell: ({ row }) => <span>{budgetLabel(row.original.body.budget)}</span>,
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
 * one, Dismiss (labels it Bad, with why); and Open. In the local app a team
 * proposal is view only. A click here does not open the row.
 */
function StatusCell({
  proposal,
  query,
}: {
  proposal: DreamerProposal;
  query: string;
}) {
  const [dismissing, setDismissing] = useState(false);
  const local = useLocalMode();
  if (local && proposal.scope === "team") {
    return (
      <fieldset
        aria-label="Actions"
        className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <span className="text-muted-foreground">View only</span>
        <Button asChild size="sm" variant="ghost">
          <Link href={`/dreamer/proposals/${proposal.id}${query}`}>Open</Link>
        </Button>
      </fieldset>
    );
  }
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
