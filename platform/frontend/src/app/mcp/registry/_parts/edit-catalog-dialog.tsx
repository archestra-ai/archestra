import type { archestraApiTypes } from "@archestra/shared";
import { Check, Loader2, ShieldAlert, ShieldX } from "lucide-react";
import { useRef, useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { DialogFooter, DialogStickyFooter } from "@/components/ui/dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useEnvironments } from "@/lib/environment.query";
import {
  CATALOG_NAME_CONFLICT_CODE,
  getCatalogMutationErrorCode,
  REMOTE_SERVER_URL_NOT_ALLOWED_CODE,
  useApproveCatalogItemImage,
  useUpdateInternalMcpCatalogItem,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpServers } from "@/lib/mcp/mcp-server.query";
import { useCheckServerRulesChange } from "@/lib/openappa-github-sync.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import {
  useCanChangeCatalogRuntime,
  useCanModifyCatalogItem,
} from "./catalog-edit-access";
import {
  type GuardrailsMoveChoice,
  GuardrailsMoveDialog,
  type GuardrailsMovePreview,
  type GuardrailsMoveRun,
} from "./guardrails-move-dialog";
import { McpCatalogForm } from "./mcp-catalog-form";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import { transformFormToApiData } from "./mcp-catalog-form.utils";

type UpdateData = archestraApiTypes.UpdateInternalMcpCatalogItemData["body"];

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

  // A save that moves the server to another environment, or renames it
  // where its Guardrails rules follow the new name, waits for the dialog
  // that says what the change does with those rules: the save it holds, and
  // how far the change has come once it is confirmed.
  const guardrails = useFeature("openappaEnabled") === true;
  const [move, setMove] = useState<{
    data: UpdateData;
    form: UseFormReturn<McpCatalogFormValues>;
    run: GuardrailsMoveRun;
    /** The server's name as the dialog opened, before any rename. */
    server: string;
    /** The name it takes, when the save renames it. */
    renamed?: string;
    /** Renamed where it is, as read once the dialog opened. */
    checked?: GuardrailsMovePreview;
    /** The rename is still being read: the dialog waits for it. */
    checking?: boolean;
    /**
     * A rename whose rules follow the new name, and a move, asked for in one
     * save: renamed first, then moved here, each step in its own turn.
     */
    moveAfter?: { environmentId: string | null };
  } | null>(null);
  const checkChange = useCheckServerRulesChange();
  // The rename being read: an answer for one cancelled since is dropped.
  const asking = useRef(0);
  // The move as last shown: the dialog keeps saying it while it closes.
  const lastMove = useRef(move);
  if (move) lastMove.current = move;
  const shownMove = move ?? lastMove.current;
  const { data: environmentList } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();
  const environmentName = (id: string | null | undefined) =>
    id
      ? (environmentList?.environments.find(
          (environment) => environment.id === id,
        )?.name ?? "its environment")
      : defaultEnvironment.name;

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
    // Someone who edits the details alone cannot move it.
    const goesTo = "environmentId" in data ? data.environmentId : undefined;
    const moves =
      goesTo !== undefined && (goesTo ?? null) !== (item.environmentId ?? null);
    const newName = data.name?.trim();
    const renamed =
      newName && newName !== item.name ? { renamed: newName } : {};
    const asked = {
      form,
      run: { state: "idle" } as GuardrailsMoveRun,
      server: item.name,
    };
    if (guardrails && moves && !renamed.renamed) {
      setMove({ ...asked, data });
      return;
    }
    if (!guardrails || !renamed.renamed) {
      save(data, form);
      return;
    }
    // The dialog opens at once and says what the new name does with the
    // rules once it is read. A move asked for with a rename the rules
    // follow waits for that rename: it plans from the policy the rename
    // leaves.
    const turn = ++asking.current;
    setMove({ ...asked, data, ...renamed, checking: true });
    const answer = (next: NonNullable<typeof move>) => {
      if (asking.current === turn) setMove(next);
    };
    checkChange({
      catalogId: item.id,
      environmentId: item.environmentId ?? null,
      name: renamed.renamed,
    }).then(
      (checked) => {
        // A name taken is also marked on the field, for when it is closed.
        if (checked?.outcome === "refused" && checked.nameConflict)
          form.setError("name", {
            type: "server",
            message: checked.reason ?? "Choose another name.",
          });
        if (!checked) answer({ ...asked, data, ...renamed });
        else if (checked.outcome === "none" && moves)
          // The rename changes no rules: the dialog reads the move with it.
          answer({ ...asked, data, ...renamed });
        else if (checked.outcome === "none")
          answer({ ...asked, data, ...renamed, checked });
        else
          answer({
            ...asked,
            ...renamed,
            checked,
            // The first step saves everything but the move.
            data: moves
              ? { ...data, environmentId: item.environmentId ?? null }
              : data,
            ...(moves ? { moveAfter: { environmentId: goesTo ?? null } } : {}),
          });
      },
      // The dialog reads it again, and says what went wrong.
      () => answer({ ...asked, data, ...renamed }),
    );
  };

  /** The save is done: the form moves on. */
  const finish = () => {
    setMove(null);
    onSaved?.();
    if (!keepOpenOnSave) {
      onClose();
    }
  };

  const save = (
    data: UpdateData,
    form: UseFormReturn<McpCatalogFormValues>,
    /** The move's dialog is open: it says what became of the rules, not a toast. */
    inDialog = false,
    /** A step another one follows: the dialog stays open for it. */
    stepOfTwo = false,
  ) => {
    // The dialog keeps what it was opened for while the save runs.
    const ran = (run: GuardrailsMoveRun) =>
      setMove((current) => ({
        server: item.name,
        ...current,
        data,
        form,
        run,
      }));
    if (inDialog) ran({ state: "moving" });
    // Callback form so the dialog only closes on success; on a validation
    // error it stays open for correction.
    updateMutation.mutate(
      {
        id: item.id,
        data,
        environmentBefore: item.environmentId ?? null,
        ...(inDialog ? { quietGuardrails: true } : {}),
      },
      {
        onSuccess: (updated) => {
          const carried = updated?.guardrailsRules ?? null;
          // The dialog stays to follow a pull request, or to say what went
          // wrong with the rules; with neither, the form moves on.
          if (
            inDialog &&
            (stepOfTwo ||
              (carried && (carried.state === "failed" || carried.pullRequest)))
          ) {
            ran({ state: "moved", carried });
            return;
          }
          finish();
        },
        onError: (error) => {
          // Refused: the move's dialog says why, and the form is back as it
          // was once it closes.
          if (inDialog)
            ran({
              state: "failed",
              reason:
                error instanceof Error
                  ? error.message
                  : "Failed to update catalog item",
            });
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
      <GuardrailsMoveDialog
        // Each step of a rename and a move asks anew.
        key={shownMove?.moveAfter ? "rename" : "change"}
        open={move !== null}
        catalogId={item.id}
        server={shownMove?.server ?? item.name}
        environmentId={
          shownMove && "environmentId" in shownMove.data
            ? (shownMove.data.environmentId ?? null)
            : (item.environmentId ?? null)
        }
        to={environmentName(
          shownMove && "environmentId" in shownMove.data
            ? shownMove.data.environmentId
            : item.environmentId,
        )}
        {...(shownMove?.renamed !== undefined
          ? { renamed: shownMove.renamed }
          : {})}
        rename={
          shownMove !== null &&
          (!("environmentId" in shownMove.data) ||
            (shownMove.data.environmentId ?? null) ===
              (item.environmentId ?? null))
        }
        {...(shownMove?.checked ? { checked: shownMove.checked } : {})}
        checking={shownMove?.checking === true}
        {...(shownMove?.moveAfter
          ? {
              next: {
                to: environmentName(shownMove.moveAfter.environmentId),
                onNext: () => {
                  const { moveAfter, form, renamed } = shownMove;
                  if (!moveAfter) return;
                  // The server has its new name: the move is read anew.
                  setMove({
                    data: { environmentId: moveAfter.environmentId },
                    form,
                    run: { state: "idle" },
                    server: renamed ?? shownMove.server,
                  });
                },
              },
            }
          : {})}
        run={shownMove?.run ?? { state: "idle" }}
        onCancel={() => {
          asking.current += 1;
          setMove(null);
        }}
        onConfirm={(choice?: GuardrailsMoveChoice, batteries?: "bring") => {
          if (move)
            save(
              {
                ...move.data,
                ...(choice ? { guardrailsOnMove: choice } : {}),
                ...(batteries ? { batteriesOnMove: batteries } : {}),
              },
              move.form,
              true,
              move.moveAfter !== undefined,
            );
        }}
        onDone={() => {
          // A move that was refused leaves the form as it was.
          if (move?.run.state === "failed") setMove(null);
          else finish();
        }}
      />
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
