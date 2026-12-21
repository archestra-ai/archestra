"use client";

import {
  NOCTURNE_LOCAL_OWNER,
  type NocturneEntry,
} from "@archestra/shared/nocturne";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";
import Link from "@/components/link";
import { DataTable } from "@/components/ui/data-table";
import { useSession } from "@/lib/auth/auth.query";
import { useLocalMode } from "@/lib/local-mode.context";
import { MonoChip } from "./nocturne-ui";
import { formatDay } from "./nocturne.utils";

/**
 * The tasks and problems an insight or a proposal cites, every row on one page. A session
 * links to its record when the record is the reader's.
 */
export function EntriesTable({ entries }: { entries: NocturneEntry[] }) {
  // The local app has no sign-in: its one person owns every record.
  return useLocalMode() ? (
    <EntriesTableOf entries={entries} userId={NOCTURNE_LOCAL_OWNER} />
  ) : (
    <SignedInEntriesTable entries={entries} />
  );
}

// === internal ===

function SignedInEntriesTable({ entries }: { entries: NocturneEntry[] }) {
  const { data: session } = useSession();
  return <EntriesTableOf entries={entries} userId={session?.user.id} />;
}

function EntriesTableOf({
  entries,
  userId,
}: {
  entries: NocturneEntry[];
  /** The reader: their sessions link to their records. */
  userId: string | undefined;
}) {
  const columns = useMemo<ColumnDef<NocturneEntry>[]>(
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
              href={`/nocturne/records/${entry.recordId}`}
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
      fixedWidthColumnIds={["kind", "session", "repo", "day"]}
      flexibleColumnIds={["what"]}
      hideSelectedCount
      hidePaginationWhenSinglePage
      pagination={{
        pageIndex: 0,
        pageSize: Math.max(entries.length, 1),
        total: entries.length,
      }}
      emptyMessage="No tasks or problems"
    />
  );
}
