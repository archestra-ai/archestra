"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { FileText, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useLocalMode } from "@/lib/local-mode.context";
import { useRouter } from "@/lib/navigation";
import { DeleteRecordDialog } from "./delete-record-dialog";
import { MonoChip, TitleCell } from "./nocturne-ui";
import {
  type NocturneRecordSummary,
  useNocturnePeople,
  useNocturneRecords,
} from "./nocturne.query";
import { formatDay } from "./nocturne.utils";

/**
 * The records the person may read, one per session a CLI sent: their own, or
 * everyone's for a nocturne admin.
 */
export function RecordsTab({
  owner,
}: {
  /** The owner filter as the server takes it; undefined for all. */
  owner: string | undefined;
}) {
  const router = useRouter();
  const { pageIndex, pageSize, offset, setPagination } =
    useDataTableQueryParams();
  const records = useNocturneRecords({ limit: pageSize, offset, owner });
  const people = useNocturnePeople();
  const me = people.data?.userId;
  const local = useLocalMode();
  // One person in the local app: whose a record is goes without saying.
  const showPerson = (people.data?.admin ?? false) && !local;
  const [deleting, setDeleting] = useState<string | null>(null);

  const columns = useMemo<ColumnDef<NocturneRecordSummary>[]>(
    () => [
      {
        id: "session",
        header: "Session",
        cell: ({ row }) => (
          <TitleCell
            title={row.original.title || row.original.sessionId}
            subtitle={`${row.original.sessionId} · ${row.original.promptsReviewed} prompts`}
          />
        ),
      },
      ...(showPerson
        ? [
            {
              id: "person",
              header: "Person",
              size: 140,
              cell: ({ row }) => <span>{row.original.userName}</span>,
            } satisfies ColumnDef<NocturneRecordSummary>,
          ]
        : []),
      {
        id: "repo",
        header: "Repo",
        size: 180,
        cell: ({ row }) =>
          row.original.repo ? <MonoChip>{row.original.repo}</MonoChip> : null,
      },
      {
        id: "day",
        header: "Day",
        size: 90,
        cell: ({ row }) => <span>{formatDay(row.original.day)}</span>,
      },
      {
        id: "tasks",
        header: "Tasks",
        size: 80,
        cell: ({ row }) => <span>{row.original.taskCount}</span>,
      },
      {
        id: "problems",
        header: "Problems",
        size: 90,
        cell: ({ row }) => <span>{row.original.problemCount}</span>,
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        size: 56,
        cell: ({ row }) =>
          row.original.userId !== me ? null : (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Delete record"
              onClick={(event) => {
                event.stopPropagation();
                setDeleting(row.original.id);
              }}
            >
              <Trash2 className="size-4" />
            </Button>
          ),
      },
    ],
    [showPerson, me],
  );

  if (records.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load records"
        onRetry={() => records.refetch()}
      />
    );
  }

  return (
    <>
      <DataTable
        columns={columns}
        data={records.data?.data ?? []}
        flexibleColumnIds={["session"]}
        hideSelectedCount
        manualPagination
        pagination={{
          pageIndex,
          pageSize,
          total: records.data?.pagination.total ?? 0,
        }}
        onPaginationChange={setPagination}
        isLoading={records.isPending}
        emptyIcon={FileText}
        emptyMessage="No records yet"
        emptyDescription={
          local
            ? "A run reads your Claude Code sessions."
            : "Send your Claude Code sessions from this machine."
        }
        onRowClick={(record) => router.push(`/nocturne/records/${record.id}`)}
      />
      <DeleteRecordDialog
        recordId={deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      />
    </>
  );
}
