"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useLocalMode } from "@/lib/local-mode.context";
import { MonoChip, RatingCell, TitleCell } from "./nocturne-ui";
import type { NocturneProposal } from "./nocturne.query";
import {
  CHANGE_KIND_LABELS,
  proposalTitle,
  scopeLabel,
} from "./nocturne.utils";

/** The proposals an insight led to, each a link to its page. */
export const INSIGHT_PROPOSAL_COLUMNS: ColumnDef<NocturneProposal>[] = [
  {
    id: "proposal",
    header: "Proposal",
    cell: ({ row }) => <ProposalTitle proposal={row.original} />,
  },
  {
    id: "goesTo",
    header: "Goes to",
    size: 240,
    cell: ({ row }) => <MonoChip>{row.original.target}</MonoChip>,
  },
  {
    id: "rating",
    header: "Rating",
    size: 110,
    cell: ({ row }) => <RatingCell label={row.original.label} />,
  },
];

function ProposalTitle({ proposal }: { proposal: NocturneProposal }) {
  const local = useLocalMode();
  return (
    <TitleCell
      title={proposalTitle(proposal)}
      subtitle={`${CHANGE_KIND_LABELS[proposal.changeKind]} · ${scopeLabel(proposal, local)}`}
      href={`/nocturne/proposals/${proposal.id}`}
    />
  );
}
