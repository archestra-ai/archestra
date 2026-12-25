import type { archestraApiTypes } from "@archestra/shared";
import { Check, Loader2, ShieldAlert, ShieldX } from "lucide-react";
import { useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { DialogFooter, DialogStickyFooter } from "@/components/ui/dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  CATALOG_NAME_CONFLICT_CODE,
  getCatalogMutationErrorCode,
  REMOTE_SERVER_URL_NOT_ALLOWED_CODE,
  useApproveCatalogItemImage,
  useUpdateInternalMcpCatalogItem,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpServers } from "@/lib/mcp/mcp-server.query";
import {
  useCanChangeCatalogRuntime,
  useCanModifyCatalogItem,
} from "./catalog-edit-access";
import { McpCatalogForm } from "./mcp-catalog-form";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import { transformFormToApiData } from "./mcp-catalog-form.utils";

interface EditCatalogDialogProps {
  item: archestraApiTypes.GetInternalMcpCatalogResponses["200"][number] | null;
  onClose: () => void;
}

/** Centered spinner while the edit-permission check resolves. */
function CatalogEditLoading() {
  return (
    <div className="flex flex-1 items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
}

/**
 * Access-denied body shown in place of the edit form. Plain content (no
 * DialogHeader) so it can be dropped inside any dialog that already provides a
 * title — the settings dialog's Configuration page, or the standalone
 * deep-link dialog on the catalog card.
 */
export function CatalogEditNoAccess() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-muted-foreground">
      <ShieldX className="h-10 w-10" />
      <p className="text-sm">
        You don't have access to edit this catalog item.
      </p>
    </div>
  );
}

interface EditCatalogContentProps {
  item: NonNullable<EditCatalogDialogProps["item"]>;
  onClose: () => void;
  /** When true, save does not close the dialog */
  keepOpenOnSave?: boolean;
  /**
   * Called once the update has landed. The setup wizard uses it to advance to
   * the next step.
   */
  onSaved?: () => void;
  /** Called when form dirty state changes */
  onDirtyChange?: (isDirty: boolean) => void;
  /** Ref to imperatively trigger form submission */
  submitRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  /**
   * Replaces the default Discard/Save footer. Rendered inside the form, so a
   * `type="submit"` button triggers the save. Used by the setup wizard to keep
   * a single primary CTA per step.
   */
  footer?: (ctx: {
    isDirty: boolean;
    isSaving: boolean;
    hasBlockingErrors: boolean;
    detailsOnly: boolean;
    onReset: () => void;
  }) => React.ReactNode;
}

export function EditCatalogContent({
  item,
  onClose,
  keepOpenOnSave = false,
  onSaved,
  onDirtyChange,
  submitRef,
  footer,
}: EditCatalogContentProps) {
  // Authorization gate for the edit form itself — covers every entry point
  // (the settings dialog's Configuration page, a shared `?edit=<id>` deep link,
  // or the legacy EditCatalogDialog). Mirrors the backend item-modify rule: an
  // admin, a team-admin member of the item's teams, or the author of a personal
  // item.
  const { canModify: canEdit, isLoading: canEditLoading } =
    useCanModifyCatalogItem(item);
  const { canChangeRuntime, isLoading: runtimeAccessLoading } =
    useCanChangeCatalogRuntime(item.id);
  const detailsOnly = !canChangeRuntime;
  const updateMutation = useUpdateInternalMcpCatalogItem();

  // Image-approval banner: an admin reviews this config and approves the
  // untrusted image here (the registry card sends them here via "Review config").
  const { data: isInstallAdmin } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const approveImage = useApproveCatalogItemImage();
  const [approvedNow, setApprovedNow] = useState(false);
  const showApproveBanner =
    !!isInstallAdmin && item.imageApprovalRequired === true && !approvedNow;

  // Only this item's installs, narrowed on the server.
  const { data: servers = [] } = useMcpServers({
    includeAssignedAgents: false,
    catalogId: item.id,
  });
  const affectedServerCount = servers.filter(
    (s) => s.catalogId === item.id,
  ).length;

  const onSubmit = (
    values: McpCatalogFormValues,
    form: UseFormReturn<McpCatalogFormValues>,
  ) => {
    const { multitenant: _multitenant, ...updateData } = transformFormToApiData(
      values,
      item.authFields,
    );
    // Someone who may not change what the server runs sends its details
    // alone, so nothing the form fills in reads as a change to the rest.
    const data = detailsOnly
      ? {
          name: updateData.name,
          description: updateData.description,
          icon: updateData.icon,
          labels: updateData.labels,
        }
      : updateData;

    // Callback form so the dialog only closes on success; on a validation
    // error it stays open for correction.
    updateMutation.mutate(
      { id: item.id, data },
      {
        onSuccess: () => {
          onSaved?.();
          if (!keepOpenOnSave) {
            onClose();
          }
        },
        onError: (error) => {
          // Network-policy rejections point at the Server URL — show them
          // inline on that field rather than as a toast.
          if (
            getCatalogMutationErrorCode(error) ===
            REMOTE_SERVER_URL_NOT_ALLOWED_CODE
          ) {
            form.setError("serverUrl", {
              type: "server",
              message:
                error instanceof Error
                  ? error.message
                  : "Server URL is not allowed by the environment's network policy.",
            });
          }
          // Rename 409s point at the Name field — same inline treatment.
          if (
            getCatalogMutationErrorCode(error) === CATALOG_NAME_CONFLICT_CODE
          ) {
            form.setError("name", {
              type: "server",
              message:
                error instanceof Error
                  ? error.message
                  : "An MCP server with this name already exists in this environment. Rename it first.",
            });
          }
        },
      },
    );
  };

  if (canEditLoading || runtimeAccessLoading) {
    return <CatalogEditLoading />;
  }
  if (!canEdit) {
    return <CatalogEditNoAccess />;
  }

  return (
    <>
      {showApproveBanner && (
        <div className="px-6 pt-6 pb-2">
          <InlineNotice
            action={
              <Button
                size="sm"
                onClick={() =>
                  approveImage.mutate(item.id, {
                    onSuccess: () => setApprovedNow(true),
                  })
                }
                disabled={approveImage.isPending}
              >
                <Check className="h-4 w-4" />
                {approveImage.isPending ? "Approving..." : "Approve"}
              </Button>
            }
          >
            <ShieldAlert />
            <span className="font-medium">This image needs approval</span>
            <InlineNoticeText>
              <span className="font-mono">{item.localConfig?.dockerImage}</span>{" "}
              is not in the trusted image registries for this environment.
              Review the configuration below, then approve to allow installs.
            </InlineNoticeText>
          </InlineNotice>
        </div>
      )}
      <McpCatalogForm
        mode="edit"
        initialValues={item}
        onSubmit={onSubmit}
        embedded={keepOpenOnSave}
        wizardPanel={keepOpenOnSave && !!footer}
        onDirtyChange={onDirtyChange}
        submitRef={submitRef}
        affectedServerCount={affectedServerCount}
        detailsOnly={detailsOnly}
        footer={({ isDirty, onReset, hasBlockingErrors }) => {
          if (footer) {
            return footer({
              isDirty,
              isSaving: updateMutation.isPending,
              hasBlockingErrors,
              detailsOnly,
              onReset,
            });
          }
          if (keepOpenOnSave && !isDirty) return null;
          const Footer = keepOpenOnSave ? DialogStickyFooter : DialogFooter;
          return (
            <Footer className={keepOpenOnSave ? "mt-0" : undefined}>
              {keepOpenOnSave ? (
                <Button variant="outline" onClick={onReset} type="button">
                  Discard changes
                </Button>
              ) : (
                <Button variant="outline" onClick={onClose} type="button">
                  Cancel
                </Button>
              )}
              <Button
                type="submit"
                disabled={
                  updateMutation.isPending || !isDirty || hasBlockingErrors
                }
              >
                {updateMutation.isPending ? "Saving..." : "Save Changes"}
              </Button>
            </Footer>
          );
        }}
      />
    </>
  );
}
