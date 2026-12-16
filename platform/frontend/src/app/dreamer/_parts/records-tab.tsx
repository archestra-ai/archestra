"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { FileText, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRouter } from "@/lib/navigation";
import { DeleteRecordDialog } from "./delete-record-dialog";
import { HowToSendButton } from "./dreamer-help-dialog";
import { MonoChip, TitleCell } from "./dreamer-ui";
import {
  type DreamerRecordSummary,
  useDreamerPeople,
  useDreamerRecords,
} from "./dreamer.query";
import { formatDay } from "./dreamer.utils";

/**
 * The records the person may read, one per session a CLI sent: their own, or
 * everyone's for a dreamer admin.
 */
export function RecordsTab({
  owner,
  onHowToSend,
}: {
  /** The owner filter as the server takes it; undefined for all. */
  owner: string | undefined;
  onHowToSend: () => void;
}) {
  const router = useRouter();
  const { pageIndex, pageSize, offset, setPagination } =
    useDataTableQueryParams();
  const records = useDreamerRecords({ limit: pageSize, offset, owner });
  const people = useDreamerPeople();
  const me = people.data?.userId;
  const admin = people.data?.admin ?? false;
  const [deleting, setDeleting] = useState<string | null>(null);

  const columns = useMemo<ColumnDef<DreamerRecordSummary>[]>(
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
      ...(admin
        ? [
            {
              id: "person",
              header: "Person",
              size: 140,
              cell: ({ row }) => <span>{row.original.userName}</span>,
            } satisfies ColumnDef<DreamerRecordSummary>,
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
    [admin, me],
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
        emptyDescription="Send your Claude Code sessions from this machine."
        emptyAction={<HowToSendButton onClick={onHowToSend} />}
        onRowClick={(record) => router.push(`/dreamer/records/${record.id}`)}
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
