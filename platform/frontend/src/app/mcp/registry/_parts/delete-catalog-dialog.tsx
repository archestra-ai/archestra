import type { archestraApiTypes } from "@archestra/shared";
import { useRef, useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { useFeature } from "@/lib/config/config.query";
import { useDeleteInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpServers } from "@/lib/mcp/mcp-server.query";
import {
  GuardrailsMoveDialog,
  type GuardrailsMoveRun,
} from "./guardrails-move-dialog";

interface DeleteCatalogDialogProps {
  item: archestraApiTypes.GetInternalMcpCatalogResponses["200"][number] | null;
  onClose: () => void;
  /** Called only after a successful deletion (before onClose). */
  onDeleted?: () => void;
  /**
   * Told when the dialog starts following the deletion, and when it stops:
   * the page keeps showing the server meanwhile, though it is gone.
   */
  onFollowing?: (following: boolean) => void;
}

export function DeleteCatalogDialog({
  item,
  onClose,
  onDeleted,
  onFollowing,
}: DeleteCatalogDialogProps) {
  const deleteMutation = useDeleteInternalMcpCatalogItem();
  const guardrails = useFeature("openappaEnabled") === true;
  // Only this item's installs, narrowed on the server.
  const { data: installedServers = [] } = useMcpServers({
    includeAssignedAgents: false,
    catalogId: item?.id,
    enabled: !!item,
  });
  const [run, setRun] = useState<GuardrailsMoveRun>({ state: "idle" });
  // Each opening starts anew; a closing one keeps saying how it ended, so
  // it does not turn back into the question as it fades.
  const [wasOpen, setWasOpen] = useState(false);
  if (!!item !== wasOpen) {
    setWasOpen(!!item);
    if (item) setRun({ state: "idle" });
  }
  // The server as last shown: the dialog keeps naming it while it closes.
  const last = useRef(item);
  if (item) last.current = item;
  const shown = item ?? last.current;

  const handleConfirm = async () => {
    if (!item) return;
    await deleteMutation.mutateAsync({ id: item.id });
    onDeleted?.();
    onClose();
  };

  // Deleting a catalog item uninstalls every server installed from it.
  const installationCount = item
    ? installedServers.filter((s) => s.catalogId === item.id).length
    : 0;
  const installations =
    installationCount > 0 ? (
      <p className="text-sm text-muted-foreground">
        There are currently <strong>{installationCount}</strong>{" "}
        {installationCount === 1 ? "installation" : "installations"} of this
        server. Deleting this catalog item will uninstall all of them.
      </p>
    ) : null;

  // With Guardrails, the dialog shows the rules the deletion comments out
  // before it is confirmed, and follows the pull request that does it.
  if (guardrails) {
    const close = () => {
      onFollowing?.(false);
      onClose();
    };
    const deleted = () => {
      onDeleted?.();
      onClose();
    };
    return (
      <GuardrailsMoveDialog
        open={!!item}
        catalogId={shown?.id ?? ""}
        server={shown?.name ?? ""}
        environmentId={shown?.environmentId ?? null}
        to=""
        deleting={{ details: installations }}
        run={run}
        onCancel={close}
        onConfirm={() => {
          if (!item) return;
          setRun({ state: "moving" });
          onFollowing?.(true);
          deleteMutation.mutate(
            { id: item.id, quietGuardrails: true },
            {
              onSuccess: (result) => {
                const carried = result?.guardrailsRules ?? null;
                // The dialog stays to follow a pull request, or to say what
                // went wrong with the rules; with neither, the page moves on.
                if (
                  carried &&
                  (carried.state === "failed" || carried.pullRequest)
                ) {
                  setRun({ state: "moved", carried });
                  return;
                }
                deleted();
              },
              onError: (error) =>
                setRun({
                  state: "failed",
                  reason:
                    error instanceof Error && error.message
                      ? error.message
                      : "Failed to delete catalog item",
                }),
            },
          );
        }}
        onDone={() => {
          // A refused deletion leaves the server as it was.
          if (run.state === "failed") close();
          else deleted();
        }}
      />
    );
  }

  const question = item ? (
    <p>
      Are you sure you want to delete{" "}
      <span className="font-semibold break-all">"{item.name}"</span>?
    </p>
  ) : null;

  return (
    <DeleteConfirmDialog
      open={!!item}
      onOpenChange={() => onClose()}
      title="Delete Catalog Item"
      description={
        item ? (
          installations ? (
            <div className="space-y-2">
              {question}
              {installations}
            </div>
          ) : (
            question
          )
        ) : (
          ""
        )
      }
      isPending={deleteMutation.isPending}
      onConfirm={handleConfirm}
    />
  );
}
