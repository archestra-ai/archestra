"use client";

import type {
  DreamerInsightSummary,
  DreamerLabel,
} from "@/app/dreamer/_parts/dreamer.query";
import {
  countLabel,
  formatDay,
  INSIGHT_KIND_LABELS,
  ofLabel,
} from "@/app/dreamer/_parts/dreamer.utils";
import { Chip } from "@/components/kit/chip";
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
import { opensRow, type PageProps } from "./table-utils";

/**
 * The insights of the run shown, with the figures to compare them by. A row
 * opens the insight's page.
 */
export function InsightsTable({
  insights,
  query,
  page,
}: {
  insights: DreamerInsightSummary[];
  /** The list's filters, for the links: an insight's page steps over them. */
  query: string;
  page: PageProps;
}) {
  const router = useRouter();
  const shown = insights.slice(
    page.pageIndex * page.pageSize,
    (page.pageIndex + 1) * page.pageSize,
  );
  return (
    <>
      <Table>
        <TableHeader>
          <tr>
            <Th>Insight</Th>
            <Th align="end" className={COLUMN.sessions}>
              Sessions
            </Th>
            <Th align="end" className={COLUMN.pieces}>
              Pieces
            </Th>
            <Th align="end" className={COLUMN.people}>
              People
            </Th>
            <Th align="end" className={COLUMN.proposals}>
              Proposals
            </Th>
            <Th className={COLUMN.firstSeen}>First seen</Th>
            <Th className={COLUMN.rating}>Rating</Th>
          </tr>
        </TableHeader>
        <TableBody>
          {shown.map((insight) => {
            const href = `/dreamer/insights/${insight.id}${query}`;
            return (
              <Tr
                key={insight.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (opensRow(event)) router.push(href);
                }}
              >
                <Td>
                  <div className="flex min-w-0 items-center gap-2">
                    <Chip className="shrink-0">
                      {INSIGHT_KIND_LABELS[insight.kind]}
                    </Chip>
                    <div className="flex min-w-0 flex-col">
                      <Link
                        href={href}
                        className="min-w-0 font-medium text-strong underline-offset-4 hover:underline"
                      >
                        <Truncate>{insight.what}</Truncate>
                      </Link>
                      <span className="min-w-0 text-xs text-muted-foreground">
                        <Truncate>{entryCounts(insight)}</Truncate>
                      </span>
                    </div>
                  </div>
                </Td>
                <Td align="end" className={COLUMN.sessions}>
                  {insight.sessions}
                </Td>
                <Td align="end" className={COLUMN.pieces}>
                  <span className="whitespace-nowrap">
                    {ofLabel(insight.pieces, insight.corpusPieces)}
                  </span>
                </Td>
                <Td align="end" className={COLUMN.people}>
                  {insight.peopleCount}
                </Td>
                <Td align="end" className={COLUMN.proposals}>
                  {insight.proposalCount}
                </Td>
                <Td className={COLUMN.firstSeen}>
                  <span className="whitespace-nowrap">
                    {formatDay(insight.createdAt)}
                  </span>
                </Td>
                <Td className={COLUMN.rating}>
                  <Rating label={insight.label} />
                </Td>
              </Tr>
            );
          })}
        </TableBody>
      </Table>
      <Pagination
        total={insights.length}
        pageIndex={page.pageIndex}
        pageSize={page.pageSize}
        onChange={page.onChange}
        noun="insights"
      />
    </>
  );
}

/** Good or Bad as a status chip; "Not rated" in grey. */
export function Rating({ label }: { label: DreamerLabel | null }) {
  if (!label) return <span className="text-muted-foreground">Not rated</span>;
  return label.label === "bad" ? (
    <Chip tone="destructive" dot>
      Bad
    </Chip>
  ) : (
    <Chip tone="success" dot>
      Good
    </Chip>
  );
}

// === internal ===

/**
 * Columns leave as the card narrows, least useful first: People, First
 * seen, Proposals, Sessions, Pieces; the rating stays.
 */
const COLUMN = {
  sessions: "hidden w-24 @2xl:table-cell",
  pieces: "hidden w-28 @xl:table-cell",
  people: "hidden w-24 @5xl:table-cell",
  proposals: "hidden w-24 @3xl:table-cell",
  firstSeen: "hidden w-28 @4xl:table-cell",
  rating: "w-28",
};

/** "3 problems, 1 task"; a kind with none is left out. */
function entryCounts(insight: DreamerInsightSummary): string {
  return [
    insight.problemCount > 0 &&
      countLabel(insight.problemCount, "problem", "problems"),
    insight.taskCount > 0 && countLabel(insight.taskCount, "task", "tasks"),
  ]
    .filter(Boolean)
    .join(", ");
}
