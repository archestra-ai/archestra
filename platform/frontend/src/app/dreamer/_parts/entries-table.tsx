"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";
import Link from "@/components/link";
import { DataTable } from "@/components/ui/data-table";
import { useSession } from "@/lib/auth/auth.query";
import { MonoChip } from "./dreamer-ui";
import type { DreamerEntry } from "./dreamer.query";
import { formatDay } from "./dreamer.utils";

/**
 * The tasks and problems an insight or a proposal cites. A session links to its
 * record when the record is the reader's. `showAll` lists every row on one
 * page, with no pagination.
 */
export function EntriesTable({
  entries,
  showAll = false,
}: {
  entries: DreamerEntry[];
  showAll?: boolean;
}) {
  const { data: session } = useSession();
  const userId = session?.user.id;

  const columns = useMemo<ColumnDef<DreamerEntry>[]>(
    () => [
      {
        id: "kind",
        header: "Kind",
        size: 96,
        cell: ({ row }) => (
          <span>{row.original.kind === "task" ? "Task" : "Problem"}</span>
        ),
      },
      {
        id: "what",
        header: "What happened",
        cell: ({ row }) => {
          const entry = row.original;
          const detail = entry.kind === "task" ? entry.steps : entry.quote;
          return (
            <div className="flex min-w-0 flex-col gap-0.5 whitespace-normal">
              <span>{entry.text}</span>
              {detail && (
                <span className="line-clamp-3 text-xs text-muted-foreground">
                  {detail}
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: "session",
        header: "Session",
        size: 220,
        cell: ({ row }) => {
          const entry = row.original;
          const name = entry.title || entry.sessionId;
          return entry.userId === userId ? (
            <Link
              href={`/dreamer/records/${entry.recordId}`}
              className="block truncate underline-offset-4 hover:underline"
            >
              {name}
            </Link>
          ) : (
            <span className="block truncate">{name}</span>
          );
        },
      },
      {
        id: "repo",
        header: "Repo",
        size: 160,
        cell: ({ row }) =>
          row.original.repo ? <MonoChip>{row.original.repo}</MonoChip> : null,
      },
      {
        id: "day",
        header: "Day",
        size: 80,
        cell: ({ row }) => <span>{formatDay(row.original.day)}</span>,
      },
    ],
    [userId],
  );

  return (
    <DataTable
      columns={columns}
      data={entries}
      flexibleColumnIds={["what"]}
      hideSelectedCount
      hidePaginationWhenSinglePage
      pagination={
        showAll
          ? {
              pageIndex: 0,
              pageSize: Math.max(entries.length, 1),
              total: entries.length,
            }
          : undefined
      }
      resetPageKey={entries.length}
      emptyMessage="No tasks or problems"
    />
  );
}
