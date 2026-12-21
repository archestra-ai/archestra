"use client";

import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { useDeleteNocturneRecord } from "./nocturne.query";

/** Delete one of the person's own records, after they confirm it. */
export function DeleteRecordDialog({
  recordId,
  onOpenChange,
  onDeleted,
}: {
  /** The record to delete; null keeps the dialog closed. */
  recordId: string | null;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const deleteRecord = useDeleteNocturneRecord();
  return (
    <DeleteConfirmDialog
      open={recordId !== null}
      onOpenChange={onOpenChange}
      title="Delete this record?"
      description="Its tasks and problems leave every insight and proposal."
      isPending={deleteRecord.isPending}
      onConfirm={() => {
        if (!recordId) return;
        deleteRecord.mutate(recordId, {
          onSuccess: () => {
            onOpenChange(false);
            onDeleted?.();
          },
        });
      }}
    />
  );
}
