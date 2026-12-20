"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { MonoChip, RatingCell, TitleCell } from "./dreamer-ui";
import type { DreamerProposal } from "./dreamer.query";
import {
  CHANGE_KIND_LABELS,
  proposalTitle,
  SCOPE_LABELS,
} from "./dreamer.utils";

/** The proposals an insight led to, each a link to its page. */
export const INSIGHT_PROPOSAL_COLUMNS: ColumnDef<DreamerProposal>[] = [
  {
    id: "proposal",
    header: "Proposal",
    cell: ({ row }) => (
      <TitleCell
        title={proposalTitle(row.original)}
        subtitle={`${CHANGE_KIND_LABELS[row.original.changeKind]} · ${SCOPE_LABELS[row.original.scope]}`}
        href={`/dreamer/proposals/${row.original.id}`}
      />
    ),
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
