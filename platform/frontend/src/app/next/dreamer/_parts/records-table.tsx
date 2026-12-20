"use client";

import { Trash2 } from "lucide-react";
import { useState } from "react";
import {
  type DreamerRecordSummary,
  useDeleteDreamerRecord,
} from "@/app/dreamer/_parts/dreamer.query";
import { countLabel, formatDay } from "@/app/dreamer/_parts/dreamer.utils";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Pagination } from "@/components/kit/pagination";
import {
  TABLE_ROW_ACTION_CLASS,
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
 * The session records the person may read: their own, or everyone's for a
 * dreamer admin (`showPerson`). A row opens the record; the person's own
 * records can be deleted from the row.
 */
export function RecordsTable({
  records,
  total,
  userId,
  showPerson,
  page,
}: {
  records: DreamerRecordSummary[];
  total: number;
  /** The reader: only their own records can be deleted. */
  userId: string | undefined;
  showPerson: boolean;
  page: PageProps;
}) {
  const router = useRouter();
  const [deleting, setDeleting] = useState<string | null>(null);
  const deleteRecord = useDeleteDreamerRecord();
  return (
    <>
      <Table>
        <TableHeader>
          <tr>
            <Th>Session</Th>
            {showPerson && <Th className={COLUMN.person}>Person</Th>}
            <Th className={COLUMN.repo}>Repo</Th>
            <Th className={COLUMN.day}>Day</Th>
            <Th align="end" className={COLUMN.tasks}>
              Tasks
            </Th>
            <Th align="end" className={COLUMN.problems}>
              Problems
            </Th>
            <Th className="w-12">
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </TableHeader>
        <TableBody>
          {records.map((record) => {
            const href = `/dreamer/records/${record.id}`;
            return (
              <Tr
                key={record.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (opensRow(event)) router.push(href);
                }}
              >
                <Td>
                  <div className="flex min-w-0 flex-col">
                    <Link
                      href={href}
                      className="min-w-0 font-medium text-strong underline-offset-4 hover:underline"
                    >
                      <Truncate>{record.title || record.sessionId}</Truncate>
                    </Link>
                    <span className="min-w-0 text-xs text-muted-foreground">
                      <Truncate>
                        {`${countLabel(record.promptsReviewed, "prompt", "prompts")} in session ${record.sessionId}`}
                      </Truncate>
                    </span>
                  </div>
                </Td>
                {showPerson && (
                  <Td className={COLUMN.person}>
                    <Truncate>{record.userName}</Truncate>
                  </Td>
                )}
                <Td className={COLUMN.repo}>
                  {record.repo && (
                    <span className="block min-w-0 font-mono text-xs">
                      <Truncate>{record.repo}</Truncate>
                    </span>
                  )}
                </Td>
                <Td className={COLUMN.day}>
                  <span className="whitespace-nowrap">
                    {formatDay(record.day)}
                  </span>
                </Td>
                <Td align="end" className={COLUMN.tasks}>
                  {record.taskCount}
                </Td>
                <Td align="end" className={COLUMN.problems}>
                  {record.problemCount}
                </Td>
                <Td actions className="w-12">
                  {record.userId === userId && (
                    <Button
                      variant="ghost"
                      size="md"
                      icon
                      aria-label="Delete record"
                      className={TABLE_ROW_ACTION_CLASS}
                      onClick={() => setDeleting(record.id)}
                    >
                      <Trash2 />
                    </Button>
                  )}
                </Td>
              </Tr>
            );
          })}
        </TableBody>
      </Table>
      <Pagination
        total={total}
        pageIndex={page.pageIndex}
        pageSize={page.pageSize}
        onChange={page.onChange}
        noun="records"
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete this record?"
        description="Its tasks and problems leave every insight and proposal."
        confirmLabel="Delete"
        variant="destructive"
        isPending={deleteRecord.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteRecord.mutate(deleting, {
            onSuccess: () => setDeleting(null),
          });
        }}
      />
    </>
  );
}

// === internal ===

/** Columns leave as the card narrows: Problems, Tasks, Person, Repo, Day. */
const COLUMN = {
  person: "hidden w-36 @3xl:table-cell",
  repo: "hidden w-44 @2xl:table-cell",
  day: "hidden w-24 @lg:table-cell",
  tasks: "hidden w-20 @4xl:table-cell",
  problems: "hidden w-24 @4xl:table-cell",
};
