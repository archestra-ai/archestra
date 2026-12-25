"use client";

import { GIT_PROVIDER_LABELS } from "@archestra/shared";
import {
  History,
  Info,
  Loader2,
  MoreHorizontal,
  PackagePlus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import { CreatedByCell } from "@/components/created-by-cell";
import { DownloadFilesButton } from "@/components/file-workspace/download-files-button";
import { GitSourceTooltip } from "@/components/git/git-source-card";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  type PluginDetail,
  usePlugin,
  usePlugins,
  useUpdatePlugin,
} from "@/lib/plugins/plugin.query";
import { DeletePluginsDialog } from "../_parts/delete-plugins-dialog";
import {
  getPluginActionModel,
  pluginAction,
} from "../_parts/plugin-actions-model";
import {
  isPluginDraftDirty,
  OWN_PLUGIN_NAME_TAKEN,
  type PluginDraft,
  pluginDraftFromPlugin,
  pluginDraftGap,
  pluginNameTwin,
} from "../_parts/plugin-draft";
import { PluginForm } from "../_parts/plugin-form";
import { PluginGitSourceCard } from "../_parts/plugin-git-source";
import { PluginGithubUpdatesDialog } from "../_parts/plugin-github-updates-dialog";
import { PluginInstallDialog } from "../_parts/plugin-install-dialog";
import {
  CLIENT_LABELS,
  PLUGIN_DESCRIPTION_FALLBACK,
} from "../_parts/plugin-page-config";
import {
  PluginBackLink,
  PluginNotFound,
  PluginPageLoading,
} from "../_parts/plugin-page-shell";
import { PluginSourceGlyph } from "../_parts/plugin-source-icon";
import { PluginVersionHistoryDialog } from "../_parts/plugin-version-history-dialog";

/**
 * `/plugins/[id]` — one plugin's page. Its metadata, payload and access are
 * edited here rather than behind an Edit button that opened a wizard on a
 * second route: the plugin's settings are the page. It sits in the same column
 * as the Plugins list (the layout's default width), so the header, its
 * actions and the content keep their edges when a row is opened.
 */
export default function PluginDetailPage({ id }: { id: string }) {
  const {
    data: plugin,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = usePlugin(id);

  // Hold the last plugin this mount saw. Deleting it in another tab (or any
  // background refetch that answers 404) turns `data` into null, and dropping
  // the page on that would throw away whatever has been typed into the form
  // since. The page stays up on the held copy and says it is gone.
  const heldPluginRef = useRef<PluginDetail | null>(null);
  if (plugin) heldPluginRef.current = plugin;
  const heldPlugin = plugin ?? heldPluginRef.current;
  const isGone = !plugin && !!heldPluginRef.current;

  // Deleting invalidates the plugins queries, and the refetch resolves to null
  // before the navigation back to the list has finished — without the flag the
  // page would flash "Plugin not found" for a delete that just succeeded.
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);
  const router = useRouter();

  if (isPending && !heldPlugin) {
    return <PluginPageLoading />;
  }

  if (isLoadingError) {
    return (
      <PageLayout
        title="Plugin"
        description=""
        backLink={<PluginBackLink href="/plugins" label="Plugins" />}
      >
        <QueryLoadError
          title="Couldn't load this plugin"
          error={error}
          onRetry={() => refetch()}
        />
      </PageLayout>
    );
  }

  if (!heldPlugin || isLeavingAfterDelete) {
    if (isLeavingAfterDelete) return <PluginPageLoading />;
    return <PluginNotFound />;
  }

  return (
    <PluginDetailView
      plugin={heldPlugin}
      isGone={isGone}
      onDeleted={() => {
        setIsLeavingAfterDelete(true);
        router.push("/plugins");
      }}
    />
  );
}

function PluginDetailView({
  plugin,
  isGone,
  onDeleted,
}: {
  plugin: PluginDetail;
  /** The plugin has since been deleted; this is the last copy we hold. */
  isGone: boolean;
  onDeleted: () => void;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeSection =
    searchParams.get("tab") === "permissions" ? "permissions" : "general";
  const pluginHref = `/plugins/${plugin.id}`;
  const { data: canDelete } = useHasPermissions(
    { plugin: ["delete"] },
    plugin.id,
  );
  const { data: canUpdate, isPending: isUpdatePermissionPending } =
    useHasPermissions({ plugin: ["update"] }, plugin.id);
  // A plugin managed as code changes only through that code.
  const lockedReason = useIacManagedLockReason(plugin.labels);
  const isReadOnly =
    (!isUpdatePermissionPending && canUpdate === false) || !!lockedReason;
  const deleteAllowed = canDelete === true && !lockedReason;
  const updatePlugin = useUpdatePlugin(plugin.id);

  const isGithubPlugin = plugin.sourceKind === "github";
  const actionModel = getPluginActionModel({
    pluginId: plugin.id,
    hasPendingUpdate: !!plugin.pendingSourceSha,
  });
  const installAction = pluginAction(actionModel, "install");
  const updatesAction = pluginAction(actionModel, "updates");
  const deleteAction = pluginAction(actionModel, "delete");
  const updateReason =
    lockedReason ??
    (isReadOnly
      ? "Requires Can edit or Full access on this plugin"
      : undefined);
  const deleteReason =
    lockedReason ??
    (canDelete === false ? "Requires Full access on this plugin" : undefined);
  const updateReasonId = useId();
  const deleteReasonId = useId();

  // The draft is seeded from the loaded plugin and refreshed only while it is
  // clean: this page is open for as long as someone is editing, and reads land
  // under it unbidden (a window-focus refetch, a sync check, another tab's
  // save), so adopting every read would discard unsaved work.
  const seed = useMemo<PluginDraft>(
    () => pluginDraftFromPlugin(plugin),
    [plugin],
  );
  const [draft, setDraft] = useState<PluginDraft>(seed);
  const [base, setBase] = useState<PluginDraft>(seed);
  // The hash of the files the draft builds on. A save sends it, so files
  // written since (in another tab, by a restore) are not replaced unseen. It
  // moves when the draft is taken from the plugin, and when a save succeeds.
  const [baseContentHash, setBaseContentHash] = useState(plugin.contentHash);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const isDirty = isPluginDraftDirty(draft, base);

  useEffect(() => {
    if (isDirty) return;
    setDraft(seed);
    setBase(seed);
    setBaseContentHash(plugin.contentHash);
  }, [isDirty, seed, plugin.contentHash]);

  const patchDraft = (patch: Partial<PluginDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch }));
  const discardChanges = () => setDraft(base);

  const { data: plugins } = usePlugins();
  const nameTwin = isGithubPlugin
    ? null
    : pluginNameTwin({
        displayName: draft.displayName,
        // The client being saved: a name is unique per client.
        clientType: draft.clientType,
        ownerId: plugin.authorId,
        pluginId: plugin.id,
        plugins: plugins ?? [],
      });
  // Only a rename is refused. A plugin stored under a name its owner already
  // holds twice keeps saving its other fields, so there it is a note.
  const isRenamed =
    draft.displayName.trim().toLowerCase() !==
    plugin.displayName.trim().toLowerCase();
  const nameTaken = nameTwin === "own" && !isRenamed ? "other" : nameTwin;
  const draftGap =
    pluginDraftGap({ draft, isGithubPlugin }) ??
    (nameTaken === "own" ? OWN_PLUGIN_NAME_TAKEN : null);
  const [isSaving, setIsSaving] = useState(false);

  const handleSave = async () => {
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const submitted = { ...draft, labels: finalLabels };
    setIsSaving(true);
    // A Git plugin's source saves from its own dialog; the page only owns
    // what the repository does not.
    const saved = await updatePlugin
      .mutateAsync({
        ...(isGithubPlugin
          ? {}
          : {
              displayName: submitted.displayName.trim(),
              description: submitted.description,
              supportedPlatforms: submitted.supportedPlatforms,
              clientType: submitted.clientType,
              files: submitted.files,
              baseContentHash,
            }),
        labels: submitted.labels,
        icon: submitted.icon,
      })
      .catch(() => null);
    setIsSaving(false);
    if (!saved) return;
    // The saved files are what the draft now builds on, whatever was typed
    // while the save was on its way: such a draft stays dirty, so the effect
    // above does not take the plugin again, and the next save must still be
    // held against the files this one wrote.
    setBaseContentHash(saved.contentHash);
    setBase(submitted);
  };

  // Unsaved edits guard every way off the page that is not a save: the back
  // link, the sidebar, anything else on screen. The pending destination is
  // parked here and taken once the guard lets go.
  useBeforeUnloadWhileDirty(isDirty);
  const pendingHrefRef = useRef<string | null>(null);
  const guard = useUnsavedChangesGuard({
    isDirty,
    onOpenChange: (open) => {
      if (open) return;
      const href = pendingHrefRef.current;
      pendingHrefRef.current = null;
      if (href) router.push(href);
    },
  });
  const requestNavigate = useCallback(
    (href: string) => {
      if (href === pluginHref || href === `${pluginHref}?tab=permissions`) {
        router.replace(href, { scroll: false });
        return;
      }
      pendingHrefRef.current = href;
      guard.requestClose();
    },
    [guard, pluginHref, router],
  );
  useGuardedInAppNavigation({ isDirty, onRequestNavigate: requestNavigate });

  const [deleteRequested, setDeleteRequested] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  return (
    <PageLayout
      icon={
        isGithubPlugin ? (
          <GitSourceTooltip
            label={`${plugin.githubSyncInterval ? "Checked against" : "Imported from"} ${GIT_PROVIDER_LABELS[plugin.sourceProvider ?? "github"]}`}
            detail={plugin.sourceRepo}
          >
            <PluginSourceGlyph plugin={plugin} />
          </GitSourceTooltip>
        ) : (
          <PluginSourceGlyph plugin={plugin} />
        )
      }
      title={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 truncate">{plugin.displayName}</span>
          <Badge variant="secondary" className="font-normal">
            {CLIENT_LABELS[plugin.clientType] ?? plugin.clientType}
          </Badge>
        </div>
      }
      documentTitle={plugin.displayName}
      description={plugin.description || PLUGIN_DESCRIPTION_FALLBACK}
      backLink={<PluginBackLink href="/plugins" label="Plugins" />}
      minWidth="phone"
      contentOverflowX="clip"
      tabs={[
        {
          label: "General",
          href: pluginHref,
          selected: activeSection === "general",
        },
        {
          label: "Permissions",
          href: `${pluginHref}?tab=permissions`,
          selected: activeSection === "permissions",
        },
      ]}
      mobileVisibleCount={2}
      actionButton={
        // Editing is the page itself now, so the header carries only what the
        // page cannot: installing the plugin, and the actions that act on it
        // as a whole.
        <div className="flex shrink-0 items-center gap-2">
          {/* Who to ask about this plugin. The facts row this used to sit in
              is gone — the page is the plugin's own settings, top to bottom.
              Dropped on phones, where the header has no room to spare. */}
          {plugin.createdBy && (
            <p className="mr-1 hidden items-center gap-1.5 text-xs text-muted-foreground md:flex">
              <span className="shrink-0">Created by</span>
              <CreatedByCell createdBy={plugin.createdBy} />
            </p>
          )}
          <DownloadFilesButton name={plugin.pluginSlug} files={draft.files} />
          <PermissionButton
            permissions={installAction.permissions}
            permissionScope={installAction.permissionScope}
            variant="outline"
            size="sm"
            onClick={() => setInstallOpen(true)}
          >
            <PackagePlus className="h-4 w-4" />
            {installAction.label}
          </PermissionButton>
          {/* The actions on the plugin as a whole. Two or more for every
              plugin, so they share a menu. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon-sm">
                <MoreHorizontal className="h-4 w-4" />
                <span className="sr-only">More actions</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {isGithubPlugin && (
                <DropdownMenuItem
                  aria-disabled={isReadOnly || undefined}
                  aria-describedby={updateReason ? updateReasonId : undefined}
                  className={
                    isReadOnly ? "cursor-not-allowed opacity-50" : undefined
                  }
                  onSelect={(event) => {
                    if (isReadOnly) event.preventDefault();
                  }}
                  onClick={(event) => {
                    if (isReadOnly) {
                      event.preventDefault();
                      return;
                    }
                    setUpdatesOpen(true);
                  }}
                >
                  <RefreshCw className="h-4 w-4" />
                  {updatesAction.label}
                  {updateReason && (
                    <span
                      id={updateReasonId}
                      aria-hidden="true"
                      className="sr-only"
                    >
                      {updateReason}
                    </span>
                  )}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setHistoryOpen(true)}>
                <History className="h-4 w-4" />
                <span>Version history</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                aria-disabled={!deleteAllowed || undefined}
                aria-describedby={deleteReason ? deleteReasonId : undefined}
                className={
                  deleteAllowed ? undefined : "cursor-not-allowed opacity-50"
                }
                onSelect={(event) => {
                  if (!deleteAllowed) event.preventDefault();
                }}
                onClick={(event) => {
                  if (!deleteAllowed) {
                    event.preventDefault();
                    return;
                  }
                  setDeleteRequested(true);
                }}
              >
                <Trash2 className="h-4 w-4" />
                {deleteAction.label}
                {deleteReason && (
                  <span
                    id={deleteReasonId}
                    aria-hidden="true"
                    className="sr-only"
                  >
                    {deleteReason}
                  </span>
                )}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {isGone ? (
          <Alert variant="destructive">
            <AlertDescription>
              This plugin is no longer available — it was deleted while you were
              editing it. Your unsaved changes cannot be saved; copy anything
              you need before leaving.
            </AlertDescription>
          </Alert>
        ) : (
          isReadOnly &&
          activeSection === "general" && (
            <Alert>
              <Info className="h-4 w-4" />
              <AlertDescription>
                You can view this plugin&apos;s configuration but not change it.
                {lockedReason && <span> {lockedReason}.</span>}
              </AlertDescription>
            </Alert>
          )
        )}

        {/* Where the files come from comes first: it is why they are locked. */}
        {isGithubPlugin && activeSection === "general" && (
          <PluginGitSourceCard
            plugin={plugin}
            canEdit={!isReadOnly}
            onReview={() => setUpdatesOpen(true)}
          />
        )}

        <PluginForm
          draft={draft}
          onChange={patchDraft}
          labelsRef={labelsRef}
          readOnly={isReadOnly}
          pluginSlug={plugin.pluginSlug}
          pluginId={plugin.id}
          savedLabels={plugin.labels}
          isGithubPlugin={isGithubPlugin}
          activeSection={activeSection}
          nameTaken={nameTaken}
        />

        {activeSection === "general" && !isReadOnly && (
          <WizardFooter>
            <div>
              {isDirty && !isSaving && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={discardChanges}
                >
                  Discard changes
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <PermissionButton
                permissions={{ plugin: ["update"] }}
                permissionScope={plugin.id}
                disabled={!isDirty || draftGap !== null || isGone || isSaving}
                tooltip={
                  isDirty && !isSaving ? (draftGap ?? undefined) : undefined
                }
                onClick={handleSave}
              >
                {isSaving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <span>Save</span>
                )}
              </PermissionButton>
            </div>
          </WizardFooter>
        )}
      </div>

      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={() => {
          pendingHrefRef.current = null;
          guard.keepEditing();
        }}
        onDiscard={guard.discardChanges}
      />
      <DeletePluginsDialog
        plugins={[plugin]}
        open={deleteRequested}
        onOpenChange={setDeleteRequested}
        onDeleted={onDeleted}
      />
      {updatesOpen && (
        <PluginGithubUpdatesDialog
          plugin={plugin}
          open={updatesOpen}
          onOpenChange={setUpdatesOpen}
        />
      )}
      {historyOpen && (
        <PluginVersionHistoryDialog
          pluginId={plugin.id}
          open={historyOpen}
          onOpenChange={setHistoryOpen}
        />
      )}
      {installOpen && (
        <PluginInstallDialog
          plugins={[plugin]}
          open={installOpen}
          onOpenChange={setInstallOpen}
        />
      )}
    </PageLayout>
  );
}
