"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { MonoChip, RatingCell, TitleCell } from "./dreamer-ui";
import type { DreamerProposal } from "./dreamer.query";
import {
  CHANGE_KIND_LABELS,
  proposalTitle,
  SCOPE_LABELS,
} from "./dreamer.utils";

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
