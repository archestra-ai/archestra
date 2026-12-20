"use client";

import type { DreamerProposal } from "@/app/dreamer/_parts/dreamer.query";
import {
  CHANGE_KIND_LABELS,
  countLabel,
  isDecided,
  proposalStatusLabel,
  proposalTitle,
  SCOPE_LABELS,
} from "@/app/dreamer/_parts/dreamer.utils";
import { Pagination } from "@/components/kit/pagination";
import {
  Table,
  TableBody,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { opensRow, type PageProps } from "./table-utils";

/**
 * The proposals of the run shown, those still to decide on first. A row
 * opens the proposal's page, which steps through this same list (`query`).
 */
export function ProposalsTable({
  proposals,
  query,
  page,
}: {
  proposals: DreamerProposal[];
  /** The list's filters, for the links: a proposal's page steps over them. */
  query: string;
  page: PageProps;
}) {
  const router = useRouter();
  const shown = proposals.slice(
    page.pageIndex * page.pageSize,
    (page.pageIndex + 1) * page.pageSize,
  );
  return (
    <>
      <Table>
        <TableHeader>
          <tr>
            <Th>Proposal</Th>
            <Th className={COLUMN.type}>Type</Th>
            <Th className={COLUMN.scope}>For</Th>
            <Th className={COLUMN.people}>Seen by</Th>
            <Th className={COLUMN.status}>Status</Th>
          </tr>
        </TableHeader>
        <TableBody>
          {shown.map((proposal) => {
            const href = `/dreamer/proposals/${proposal.id}${query}`;
            const decided = isDecided(proposal);
            return (
              <Tr
                key={proposal.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (opensRow(event)) router.push(href);
                }}
              >
                <Td>
                  <div className="flex min-w-0 flex-col">
                    <Link
                      href={href}
                      className={cn(
                        "min-w-0 font-medium underline-offset-4 hover:underline",
                        decided ? "text-muted-foreground" : "text-strong",
                      )}
                    >
                      <Truncate>{proposalTitle(proposal)}</Truncate>
                    </Link>
                    <span className="min-w-0 font-mono text-xs text-muted-foreground">
                      <Truncate>{proposal.target}</Truncate>
                    </span>
                  </div>
                </Td>
                <Td className={COLUMN.type}>
                  <span className="whitespace-nowrap">
                    {CHANGE_KIND_LABELS[proposal.changeKind]}
                  </span>
                </Td>
                <Td className={COLUMN.scope}>{SCOPE_LABELS[proposal.scope]}</Td>
                <Td className={COLUMN.people}>
                  <span className="whitespace-nowrap">
                    {countLabel(proposal.peopleCount, "person", "people")}
                  </span>
                </Td>
                <Td className={COLUMN.status}>
                  <span
                    className={cn(
                      "whitespace-nowrap",
                      decided && "text-muted-foreground",
                    )}
                  >
                    {proposalStatusLabel(proposal)}
                  </span>
                </Td>
              </Tr>
            );
          })}
        </TableBody>
      </Table>
      <Pagination
        total={proposals.length}
        pageIndex={page.pageIndex}
        pageSize={page.pageSize}
        onChange={page.onChange}
        noun="proposals"
      />
    </>
  );
}

// === internal ===

/** Columns leave as the card narrows: Seen by, then For, then Type. */
const COLUMN = {
  type: "hidden w-32 @lg:table-cell",
  scope: "hidden w-28 @2xl:table-cell",
  people: "hidden w-28 @3xl:table-cell",
  status: "w-28",
};
