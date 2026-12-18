"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { ExternalLink, Lightbulb, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Textarea } from "@/components/ui/textarea";
import { useRouter } from "@/lib/navigation";
import { MonoChip, RatingCell, TitleCell } from "./dreamer-ui";
import {
  type DreamerProposal,
  useApplyDreamerProposal,
  useDreamerProposals,
  useSetDreamerLabel,
  useUndoDreamerProposal,
} from "./dreamer.query";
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
    header: "Status",
    size: 280,
    cell: ({ row }) => <StatusCell proposal={row.original} query={query} />,
  },
  ratingColumn,
];

/**
 * What can be done with the proposal, as on a psylocibin card. Not applied:
 * Apply (a personal change on the person's computer, a shared one as a pull
 * request), Dismiss (labels it Bad,
 * with why) and Open. Applied: where, with Undo for a change on the
 * person's computer. A click here does not open the row.
 */
function StatusCell({
  proposal,
  query,
}: {
  proposal: DreamerProposal;
  query: string;
}) {
  const applyProposal = useApplyDreamerProposal();
  const undoProposal = useUndoDreamerProposal();
  const [dismissing, setDismissing] = useState(false);
  const { apply } = proposal;
  const busy = applyProposal.isPending || undoProposal.isPending;

  const open = (
    <Button asChild size="sm" variant="ghost">
      <Link href={`/dreamer/proposals/${proposal.id}${query}`}>Open</Link>
    </Button>
  );

  return (
    // Only keeps a click on a button or in a dialog from opening the row.
    <fieldset
      aria-label="Actions"
      className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {apply ? (
        <>
          <AppliedStatus proposal={proposal} />
          {apply.sink === "archestra_cli" &&
          apply.state === "done" &&
          proposal.sink ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => undoProposal.mutate(proposal.id)}
            >
              Undo
            </Button>
          ) : null}
          {apply.state === "failed" && proposal.sink ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => applyProposal.mutate(proposal.id)}
            >
              Try again
            </Button>
          ) : null}
        </>
      ) : (
        <>
          {proposal.sink ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => applyProposal.mutate(proposal.id)}
            >
              {applyProposal.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : null}
              <span>Apply</span>
            </Button>
          ) : null}
          {proposal.label?.label !== "bad" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDismissing(true)}
            >
              Dismiss
            </Button>
          ) : null}
        </>
      )}
      {open}
      <DismissDialog
        proposalId={proposal.id}
        open={dismissing}
        onOpenChange={setDismissing}
      />
    </fieldset>
  );
}

/** Where an apply is: waiting, on the computer, its pull request, or failed. */
function AppliedStatus({ proposal }: { proposal: DreamerProposal }) {
  const { apply } = proposal;
  if (!apply) return null;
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
    <>
      <a
        href={apply.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline"
      >
        <span className="truncate">{pullRequestLabel(apply.url)}</span>
        <ExternalLink className="size-3.5 shrink-0" />
      </a>
      {apply.pullRequestState === "merged" ? (
        <span className="text-muted-foreground">Merged</span>
      ) : null}
      {apply.pullRequestState === "closed" ? (
        <span className="text-muted-foreground">Closed</span>
      ) : null}
    </>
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
  const setLabel = useSetDreamerLabel();
  const [feedback, setFeedback] = useState("");
  const close = (next: boolean) => {
    if (!next) setFeedback("");
    onOpenChange(next);
  };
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
          <Button
            disabled={feedback.trim() === "" || setLabel.isPending}
            onClick={() =>
              setLabel.mutate(
                {
                  targetType: "proposal",
                  targetId: proposalId,
                  label: "bad",
                  feedback: feedback.trim(),
                },
                { onSuccess: () => close(false) },
              )
            }
          >
            Dismiss
          </Button>
        </>
      }
    >
      <Textarea
        aria-label="Why not?"
        placeholder="Why not? Dreamer learns from it."
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
      />
    </StandardDialog>
  );
}
