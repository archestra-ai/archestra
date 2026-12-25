"use client";

import { Archive, FileSpreadsheet, Files } from "lucide-react";
import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import {
  ReassignDialog,
  type ReassignGroup,
} from "@/components/reassign-dialog";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type BlobProvider,
  useDeleteBlobProvider,
} from "@/lib/blob-provider.query";

/**
 * Confirms deleting a blob provider. Cost exports, the log archive and file
 * storage that write to it move to the provider the person picks; with no
 * other provider to move them to, it can't be deleted. A provider that holds
 * uploaded files can't be deleted at all: the files would stay listed but
 * could no longer be opened.
 */
export function DeleteBlobProviderDialog({
  target,
  providers,
  onClose,
}: {
  target: BlobProvider;
  providers: BlobProvider[];
  onClose: () => void;
}) {
  const remove = useDeleteBlobProvider();
  const [moveTo, setMoveTo] = useState("");
  const { costExports, logArchive, archivedLogs, fileStorage, storedFiles } =
    target.usedBy;
  const archivedCount = archivedLogs.interactions + archivedLogs.mcpToolCalls;
  const others = providers.filter((provider) => provider.id !== target.id);
  const destination = others.find((provider) => provider.id === moveTo);
  const close = (open: boolean) => !open && !remove.isPending && onClose();
  const unreadableNote =
    archivedCount > 0
      ? `${archivedCount.toLocaleString()} archived log${archivedCount === 1 ? "" : "s"} stored in ${target.name} stay in the bucket, but Logs can no longer open them.`
      : null;

  if (storedFiles > 0) {
    return (
      <StandardDialog
        open
        onOpenChange={close}
        title={`${target.name} can't be deleted`}
        description={`${storedFiles.toLocaleString()} file${storedFiles === 1 ? " is" : "s are"} stored in ${target.name}: uploaded, knowledge base, or room files.`}
        footer={
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        }
      >
        <p className="text-sm text-muted-foreground">
          Deleting it would leave{" "}
          {storedFiles === 1 ? "that file" : "those files"} listed but
          impossible to open. Delete the files first.
        </p>
      </StandardDialog>
    );
  }

  // Nothing writes here: the ordinary confirmation.
  if (costExports.length === 0 && !logArchive && !fileStorage) {
    return (
      <DeleteConfirmDialog
        open
        onOpenChange={close}
        title={`Delete ${target.name}?`}
        description={`This deletes ${target.name} and its stored credentials. Files already written stay in place.${unreadableNote ? ` ${unreadableNote}` : ""}`}
        isPending={remove.isPending}
        onConfirm={() =>
          remove.mutate({ id: target.id }, { onSuccess: () => onClose() })
        }
      />
    );
  }

  const groups: ReassignGroup[] = [
    ...(costExports.length > 0
      ? [
          {
            key: "cost-exports",
            label: "Cost exports",
            icon: FileSpreadsheet,
            items: costExports.map((name) => ({ id: name, name })),
          },
        ]
      : []),
    ...(logArchive
      ? [
          {
            key: "log-archive",
            label: "Log archive",
            icon: Archive,
            items: [
              {
                id: "log-archive",
                name: "Archive old logs",
                note: "New archived log content is written to the new provider. Content archived before stays where it is.",
              },
            ],
          },
        ]
      : []),
    ...(fileStorage
      ? [
          {
            key: "file-storage",
            label: "File storage",
            icon: Files,
            items: [
              {
                id: "file-storage",
                name: "Uploaded files",
                note: "New uploaded files are written to the new provider.",
              },
            ],
          },
        ]
      : []),
  ];

  return (
    <ReassignDialog
      onOpenChange={close}
      title={`Delete ${target.name}`}
      description="Cost exports, the log archive or file storage write to this blob provider. Choose which provider to move them to before deleting it."
      picker={{
        label: "Move to",
        htmlFor: "delete-blob-provider-target",
        control: (
          <Select
            value={moveTo}
            onValueChange={setMoveTo}
            disabled={others.length === 0 || remove.isPending}
          >
            <SelectTrigger id="delete-blob-provider-target" className="w-full">
              <SelectValue placeholder="Choose a blob provider" />
            </SelectTrigger>
            <SelectContent>
              {others.map((provider) => (
                <SelectItem key={provider.id} value={provider.id}>
                  {provider.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ),
        error:
          others.length === 0 ? (
            <span>
              There is no other blob provider to move them to. Add one first, or
              delete the cost exports, turn off the log archive and set file
              storage back to the database.
            </span>
          ) : undefined,
      }}
      moving={{
        title: (
          <span>
            Moves to{" "}
            <span className="text-foreground">
              {destination?.name ?? "the new provider"}
            </span>
          </span>
        ),
        groups,
      }}
      deleted={{
        counts:
          archivedCount > 0
            ? [
                {
                  key: "archived-logs",
                  label: "Archived logs no longer readable",
                  icon: Archive,
                  count: archivedCount,
                },
              ]
            : [],
        note: <span>{unreadableNote}</span>,
      }}
      footerNote={
        remove.isError ? (
          <p className="text-destructive text-xs">
            {target.name} was not deleted. Try again.
          </p>
        ) : null
      }
      confirm={{
        label: remove.isPending ? "Moving and deleting…" : "Move and delete",
        disabled: remove.isPending || !moveTo,
        onConfirm: () =>
          remove.mutate(
            { id: target.id, moveTo },
            { onSuccess: () => onClose() },
          ),
      }}
    />
  );
}
