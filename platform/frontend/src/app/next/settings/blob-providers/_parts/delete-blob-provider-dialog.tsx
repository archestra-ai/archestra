"use client";

import { useState } from "react";
import { Button } from "@/components/kit/button";
import { ConfirmDialog, Dialog } from "@/components/kit/dialog";
import { Field } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { Select } from "@/components/kit/select";
import {
  type BlobProvider,
  useDeleteBlobProvider,
} from "@/lib/blob-provider.query";

/**
 * Deletes a blob provider. Cost exports, the log archive and file storage
 * that write to it move to the provider the person picks; with no other
 * provider to move them to, it can't be deleted. A provider that holds
 * uploaded files can't be deleted at all: the files would stay listed but
 * could no longer be opened.
 */
export function DeleteBlobProviderDialog({
  target,
  providers,
  onClose,
  onDeleted,
}: {
  target: BlobProvider | null;
  providers: BlobProvider[];
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const remove = useDeleteBlobProvider();
  const [moveTo, setMoveTo] = useState("");
  const [tried, setTried] = useState(false);
  if (!target) return null;

  const { costExports, logArchive, archivedLogs, fileStorage, storedFiles } =
    target.usedBy;
  const archivedCount = archivedLogs.interactions + archivedLogs.mcpToolCalls;
  const others = providers.filter((provider) => provider.id !== target.id);
  const close = (open: boolean) => {
    if (open || remove.isPending) return;
    setMoveTo("");
    setTried(false);
    onClose();
  };
  const done = () => {
    setMoveTo("");
    setTried(false);
    onClose();
    onDeleted?.();
  };
  const unreadableNote =
    archivedCount > 0
      ? `${archivedCount.toLocaleString()} archived ${archivedCount === 1 ? "log" : "logs"} stored in ${target.name} stay in the bucket, but Logs can no longer open them.`
      : null;

  if (storedFiles > 0) {
    return (
      <Dialog
        open
        onOpenChange={close}
        title={`${target.name} can't be deleted`}
        description={`${storedFiles.toLocaleString()} uploaded, knowledge base or room ${storedFiles === 1 ? "file is" : "files are"} stored in it. Deleting it would leave ${storedFiles === 1 ? "that file" : "those files"} listed but impossible to open. Delete the files first.`}
        hideClose
        footer={
          <Button type="button" onClick={onClose}>
            Close
          </Button>
        }
      />
    );
  }

  // Nothing writes here: the ordinary confirmation.
  if (costExports.length === 0 && !logArchive && !fileStorage) {
    return (
      <ConfirmDialog
        open
        onOpenChange={close}
        title={`Delete ${target.name}?`}
        description={`It and its stored credentials are deleted. Files already written stay in place.${unreadableNote ? ` ${unreadableNote}` : ""}`}
        isPending={remove.isPending}
        onConfirm={() => remove.mutate({ id: target.id }, { onSuccess: done })}
      />
    );
  }

  const writers = [
    ...(costExports.length > 0
      ? [
          `${costExports.length === 1 ? "Cost export" : "Cost exports"} ${costExports.join(", ")}`,
        ]
      : []),
    ...(logArchive ? ["The log archive (new archived logs)"] : []),
    ...(fileStorage ? ["File storage (new uploaded files)"] : []),
  ];
  const moveProblem =
    others.length === 0
      ? "There is no other blob provider to move them to. Add one first, or delete the cost exports, turn off the log archive and set file storage back to the database."
      : tried && !moveTo
        ? "Choose a blob provider."
        : null;

  return (
    <Dialog
      open
      onOpenChange={close}
      title={`Delete ${target.name}?`}
      description="These write to it. Choose where they write instead."
      footer={
        <>
          <Button type="button" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => {
              setTried(true);
              if (!moveTo || others.length === 0) return;
              remove.mutate({ id: target.id, moveTo }, { onSuccess: done });
            }}
          >
            {remove.isPending ? "Moving and deleting…" : "Move and delete"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ul className="list-disc space-y-1 pl-4 text-sm">
          {writers.map((writer) => (
            <li key={writer}>{writer}</li>
          ))}
        </ul>
        <Field label="Move to" error={moveProblem}>
          <Select
            aria-label="Move to"
            options={others.map((provider) => ({
              value: provider.id,
              label: provider.name,
            }))}
            value={moveTo}
            onValueChange={setMoveTo}
            placeholder="Choose a blob provider"
            disabled={others.length === 0 || remove.isPending}
          />
        </Field>
        {unreadableNote && <Notice tone="warning">{unreadableNote}</Notice>}
        {remove.isError && (
          <Notice tone="error">{`${target.name} was not deleted. Try again.`}</Notice>
        )}
      </div>
    </Dialog>
  );
}
