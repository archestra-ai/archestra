"use client";

import { DeletedItemsHint } from "@/components/deleted-items-hint";
import { ItemNames } from "@/components/item-names";
import { ConfirmDialog } from "@/components/kit/dialog";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useDeletePlugins,
  usePermanentlyDeletePlugins,
} from "@/lib/plugins/plugin.query";

type NamedPlugin = { id: string; displayName: string };

/**
 * The one question before plugins are deleted, from a row, the selection or
 * a plugin's page. It names them, says installed copies stay, and where a
 * deleted plugin comes back from. A delete that fails for every plugin keeps
 * it open, to retry.
 */
export function DeletePluginsDialog({
  plugins,
  open,
  onOpenChange,
  onDeleted,
}: {
  plugins: readonly NamedPlugin[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called once at least one of the plugins is gone. */
  onDeleted?: () => void;
}) {
  const deletePlugins = useDeletePlugins();
  // The grant the list's Deleted filter asks for.
  const { data: canOpenDeletedView } = useHasPermissions(
    { plugin: ["update"] },
    "*",
  );
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        plugins.length === 1
          ? "Delete plugin?"
          : `Delete ${plugins.length} plugins?`
      }
      description={
        <>
          Installed copies of <ItemNames items={named(plugins)} /> stay on
          developer machines until you uninstall them.{" "}
          <DeletedItemsHint
            nounPlural="plugins"
            listPath="/next/plugins"
            listName="Plugins"
            canOpenDeletedView={canOpenDeletedView === true}
            onNavigate={() => onOpenChange(false)}
          />
        </>
      }
      isPending={deletePlugins.isPending}
      onConfirm={async () => {
        const result = await deletePlugins
          .mutateAsync(named(plugins))
          .catch(() => null);
        if (!result || result.succeeded.length === 0) return;
        onDeleted?.();
        onOpenChange(false);
      }}
    />
  );
}

/**
 * Asks before deleted plugins are destroyed for good, from a row or the
 * selection. Nothing destroyed keeps it open; the toast says why.
 */
export function PermanentlyDeletePluginsDialog({
  plugins,
  onClose,
  onDeleted,
}: {
  plugins: readonly NamedPlugin[];
  onClose: () => void;
  /** Fires once at least one plugin has been destroyed. */
  onDeleted?: () => void;
}) {
  const permanentlyDelete = usePermanentlyDeletePlugins();
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={
        plugins.length === 1
          ? `Delete ${plugins[0]?.displayName ?? "plugin"} permanently?`
          : `Delete ${plugins.length} plugins permanently?`
      }
      description="It can't be restored afterwards."
      confirmLabel={PERMANENT_DELETE_LABEL}
      isPending={permanentlyDelete.isPending}
      onConfirm={async () => {
        const result = await permanentlyDelete
          .mutateAsync(named(plugins))
          .catch(() => null);
        if (!result || result.succeeded.length === 0) return;
        onDeleted?.();
        onClose();
      }}
    />
  );
}

function named(plugins: readonly NamedPlugin[]) {
  return plugins.map((plugin) => ({ id: plugin.id, name: plugin.displayName }));
}
