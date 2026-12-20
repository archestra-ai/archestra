"use client";

import type { Permissions } from "@archestra/shared";
import {
  Download,
  Fingerprint,
  History,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  RefreshCw,
  Trash2,
  UserRound,
} from "lucide-react";
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isPluginDraftDirty,
  OWN_PLUGIN_NAME_TAKEN,
  type PluginDraft,
  patchNewPluginDraft,
  pluginDraftFromPlugin,
  pluginDraftGap,
  pluginNameTwin,
} from "@/app/plugins/_parts/plugin-draft";
import { PluginVersionHistoryDialog } from "@/app/plugins/_parts/plugin-version-history-dialog";
import { SkillContentEditor } from "@/app/skills/_parts/skill-content-editor";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { creatorLabel } from "@/components/created-by-cell";
import { useDownloadFiles } from "@/components/file-workspace/download-files-button";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Field, Textarea } from "@/components/kit/field";
import { HelpTip } from "@/components/kit/help-tip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  type PluginDetail,
  useCreatePlugin,
  usePlugins,
  useUpdatePlugin,
} from "@/lib/plugins/plugin.query";
import { cn } from "@/lib/utils/tailwind";
import { DeletePluginsDialog } from "./delete-plugins-dialogs";
import { usePluginNeighbours } from "./list-order";
import { ClientChip, PlatformsChip } from "./plugin-chips";
import { PluginGitSourceSection } from "./plugin-git-source-section";
import { PluginInstallDialog } from "./plugin-install-dialog";
import { changedParts, withFileModes } from "./plugin-page-model";
import { PluginUpdatesDialog } from "./plugin-updates-dialog";

/** What the New page hands over: the draft it keeps across its steps. */
export type NewPluginDraft = {
  draft: PluginDraft;
  setDraft: Dispatch<SetStateAction<PluginDraft>>;
  /** The draft differs from a blank plugin. */
  isDirty: boolean;
  /** The plugin was created; the page moves on to it. */
  onCreated: (id: string) => void;
};

/**
 * One page for a plugin, the same while it is created and once it exists.
 * Everything is edited in place; on a saved plugin one bar at the bottom
 * saves every change together. A Git plugin's files and name belong to its
 * repository, so there only its icon and labels change here.
 */
export function PluginPage({
  plugin,
  isGone = false,
  onDeleted,
  create,
  headerExtra,
}: {
  /** The saved plugin; omitted on the New page. */
  plugin?: PluginDetail;
  /** It was deleted elsewhere; this is the last copy the page holds. */
  isGone?: boolean;
  onDeleted?: () => void;
  /** On the New page: its draft. */
  create?: NewPluginDraft;
  /** More buttons in the top bar, before the page's own. */
  headerExtra?: ReactNode;
}) {
  const isNew = !plugin;
  const isGithubPlugin = plugin?.sourceKind === "github";
  const neighbours = usePluginNeighbours(plugin?.id);
  const nameInput = useRef<HTMLInputElement>(null);
  // Rename moves focus to the name once the menu has closed.
  const renameRequested = useRef(false);
  const { data: session } = useSession();

  // ===== Permissions =====
  const { data: canUpdate, isPending: updatePending } = useHasPermissions(
    { plugin: ["update"] },
    plugin?.id,
  );
  const { data: canDelete } = useHasPermissions(
    { plugin: ["delete"] },
    plugin?.id,
  );
  const { data: canUse } = useHasPermissions(
    // `use` is a grant action, not a role action, so the type lacks it.
    { plugin: ["use"] as string[] } as Permissions,
    plugin?.id,
  );
  const { data: canCreate } = useHasPermissions({ plugin: ["create"] });
  // A plugin managed as code changes only through that code.
  const lockedReason = useIacManagedLockReason(plugin?.labels);
  const readOnly =
    !isNew && ((!updatePending && canUpdate === false) || !!lockedReason);

  // ===== The draft =====
  // Seeded from the plugin and refreshed only while clean: reads land under
  // an open page (a window-focus refetch, a sync, another tab's save), and
  // taking each one would throw away unsaved work.
  const seed = useMemo(
    () => (plugin ? pluginDraftFromPlugin(plugin) : null),
    [plugin],
  );
  const [savedDraft, setSavedDraft] = useState<PluginDraft | null>(seed);
  const [base, setBase] = useState<PluginDraft | null>(seed);
  // The hash of the files the draft builds on; a save sends it, so files
  // written since (another tab, a restore) aren't replaced unseen.
  const [baseContentHash, setBaseContentHash] = useState(plugin?.contentHash);
  const draft = (create?.draft ?? savedDraft) as PluginDraft;
  const savedIsDirty =
    !!savedDraft && !!base && isPluginDraftDirty(savedDraft, base);
  useEffect(() => {
    if (!seed || savedIsDirty) return;
    setSavedDraft(seed);
    setBase(seed);
    setBaseContentHash(plugin?.contentHash);
  }, [savedIsDirty, seed, plugin?.contentHash]);

  const patch = (change: Partial<PluginDraft>) => {
    if (create) create.setDraft((prev) => patchNewPluginDraft(prev, change));
    else setSavedDraft((prev) => (prev ? { ...prev, ...change } : prev));
  };

  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const [labelsOpened, setLabelsOpened] = useState(false);

  // ===== Name =====
  const { data: plugins } = usePlugins();
  const createPlugin = useCreatePlugin();
  const twin = isGithubPlugin
    ? null
    : pluginNameTwin({
        displayName: draft.displayName,
        // A name is unique per client: the client being saved.
        clientType: draft.clientType,
        ownerId: plugin ? plugin.authorId : session?.user?.id,
        // After a create the list holds the new plugin itself.
        pluginId: plugin?.id ?? createPlugin.data?.id,
        plugins: plugins ?? [],
      });
  // On a saved plugin only a rename is refused: one stored under a name its
  // owner already holds twice keeps saving its other fields.
  const renamed =
    !!plugin &&
    draft.displayName.trim().toLowerCase() !==
      plugin.displayName.trim().toLowerCase();
  const nameTaken = plugin && twin === "own" && !renamed ? "other" : twin;

  // ===== What changed and what stops a save =====
  const changes = [
    ...(base && savedDraft ? changedParts(base, savedDraft) : []),
    ...(permissionsDirty ? ["Who can use it"] : []),
  ];
  const gap =
    pluginDraftGap({ draft, isGithubPlugin }) ??
    (nameTaken === "own" ? OWN_PLUGIN_NAME_TAKEN : null);
  const problem = isGone
    ? "This plugin was deleted, so changes can't be saved."
    : isNew && canCreate === false
      ? "You don't have permission to create plugins."
      : gap;

  // ===== Save and create =====
  const updatePlugin = useUpdatePlugin(plugin?.id ?? "");
  const [saving, setSaving] = useState(false);
  const closeEditors = () => {
    setDescriptionOpen(false);
    setLabelsOpened(false);
  };

  const handleSave = async () => {
    if (!plugin || !base) return;
    setTried(true);
    if (problem) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const submitted = { ...draft, labels };
    setSaving(true);
    if (permissionsDirty) await permissionsSave.current?.();
    if (isPluginDraftDirty(submitted, base)) {
      // A Git plugin's source saves from its own dialog; the page owns
      // only what the repository doesn't.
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
      if (!saved) {
        setSaving(false);
        return;
      }
      // The saved files are what the next save builds on.
      setBaseContentHash(saved.contentHash);
      setBase(submitted);
      setSavedDraft(submitted);
    }
    setSaving(false);
    setPermissionsDirty(false);
    setTried(false);
    closeEditors();
    setRevision((value) => value + 1);
  };

  const handleCreate = async () => {
    if (!create) return;
    setTried(true);
    if (problem) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    // A failure keeps the page and the draft as they are, to retry.
    const created = await createPlugin
      .mutateAsync({
        displayName: draft.displayName.trim(),
        icon: draft.icon,
        description: draft.description,
        clientType: draft.clientType,
        supportedPlatforms: draft.supportedPlatforms,
        initialGrants: draft.initialGrants.map(({ subject, actions }) => ({
          subject,
          actions,
        })),
        files: draft.files,
        labels,
      })
      .catch(() => null);
    if (created) create.onCreated(created.id);
  };

  const discard = () => {
    if (base) setSavedDraft(base);
    setPermissionsDirty(false);
    setTried(false);
    closeEditors();
    setRevision((value) => value + 1);
  };

  // ===== Header =====
  usePageTitle(isNew ? "New plugin" : (plugin?.displayName ?? null));
  const download = useDownloadFiles({
    name: plugin?.pluginSlug ?? (draft.displayName || "plugin"),
    files: draft.files,
  });
  const [installOpen, setInstallOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const nameEditable = !readOnly && !isGithubPlugin;
  const updateReason =
    lockedReason ??
    (readOnly ? "Requires Can edit or Full access on this plugin" : null);
  const deleteReason =
    lockedReason ??
    (canDelete === false ? "Requires Full access on this plugin" : null);

  const descriptionEditable = !readOnly && !isGithubPlugin;
  const labelsOpen = labelsOpened || draft.labels.length > 0;

  return (
    <>
      <PageBar
        back={{ label: "Plugins", href: "/next/plugins" }}
        actions={
          plugin ? (
            <>
              {neighbours && <RecordStepper {...neighbours} />}
              <Tooltip
                content={
                  canUse === false
                    ? "Requires Can use on this plugin"
                    : undefined
                }
              >
                <Button
                  type="button"
                  aria-disabled={canUse === false || undefined}
                  onClick={() => {
                    if (canUse !== false) setInstallOpen(true);
                  }}
                >
                  <PackagePlus aria-hidden />
                  Install
                </Button>
              </Tooltip>
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
                    aria-label="More actions"
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent
                  align="end"
                  onCloseAutoFocus={(event) => {
                    if (!renameRequested.current) return;
                    renameRequested.current = false;
                    event.preventDefault();
                    nameInput.current?.focus();
                    nameInput.current?.select();
                  }}
                >
                  {nameEditable && (
                    <MenuItem
                      icon={<Pencil />}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<Download />}
                    reason={
                      download.empty ? "This plugin has no files" : undefined
                    }
                    onSelect={download.download}
                  >
                    {download.pending ? "Downloading…" : "Download files"}
                  </MenuItem>
                  {isGithubPlugin && (
                    <MenuItem
                      icon={<RefreshCw />}
                      reason={updateReason}
                      onSelect={() => setUpdatesOpen(true)}
                    >
                      {plugin.pendingSourceSha ? "Review update" : "Updates"}
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<History />}
                    onSelect={() => setHistoryOpen(true)}
                  >
                    Version history
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={deleteReason}
                    onSelect={() => setDeleteOpen(true)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          ) : (
            <>
              {headerExtra}
              <Button
                type="button"
                variant="ghost"
                disabled={download.empty || download.pending}
                onClick={download.download}
              >
                <Download aria-hidden />
                <span className="max-sm:sr-only">Download files</span>
              </Button>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {create ? (
          <UnsavedPageGuard
            changes={create.isDirty ? ["the new plugin"] : []}
            onSave={() => void handleCreate()}
          />
        ) : (
          <UnsavedPageGuard
            changes={changes}
            onSave={() => void handleSave()}
          />
        )}
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <AgentIconPicker
                value={draft.icon}
                onChange={(icon) => patch({ icon })}
                fallbackType="plugin"
                disabled={readOnly}
                className="size-10 shrink-0 rounded-md"
              />
              <div className="min-w-0 flex-1">
                {nameEditable ? (
                  <TitleInput
                    ref={nameInput}
                    value={draft.displayName}
                    onChange={(displayName) =>
                      patch({ displayName: displayName.slice(0, 120) })
                    }
                    placeholder="e.g. Session attribution"
                    invalid={
                      nameTaken === "own" ||
                      (tried && !draft.displayName.trim())
                    }
                  />
                ) : (
                  <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                    {draft.displayName}
                  </h1>
                )}
              </div>
            </div>
          }
          error={
            nameTaken === "own"
              ? OWN_PLUGIN_NAME_TAKEN
              : tried && !draft.displayName.trim()
                ? "Enter a name."
                : null
          }
          chips={
            <>
              <ClientChip
                value={draft.clientType}
                onChange={
                  readOnly || isGithubPlugin
                    ? undefined
                    : (clientType) => patch({ clientType })
                }
              />
              <PlatformsChip
                value={draft.supportedPlatforms}
                onChange={
                  readOnly || isGithubPlugin
                    ? undefined
                    : (supportedPlatforms) => patch({ supportedPlatforms })
                }
              />
              {plugin && (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1">
                  <Chip icon={<Fingerprint aria-hidden />}>
                    Installs as{" "}
                    <span className="font-mono">{plugin.pluginSlug}</span>
                  </Chip>
                  <HelpTip topic="Plugin identity">
                    Clients install the plugin by this name. Renaming keeps it.
                  </HelpTip>
                </span>
              )}
              {plugin?.createdBy && (
                <Chip icon={<UserRound aria-hidden />}>
                  Created by {creatorLabel(plugin.createdBy)}
                </Chip>
              )}
            </>
          }
        />

        <div className="flex flex-col gap-3 pt-6 empty:hidden">
          {isGone ? (
            <Notice tone="error" title="This plugin is no longer available">
              It was deleted while you were editing it. Your changes can't be
              saved; copy anything you need before leaving.
            </Notice>
          ) : (
            readOnly && (
              <Notice tone="info">
                You can view this plugin but not change it.
                {lockedReason && ` ${lockedReason}.`}
              </Notice>
            )
          )}
          {nameTaken === "other" && (
            <Notice tone="warning" title="Name already in use">
              Another plugin for this client has this name. People won't be able
              to tell the two apart in the list.
            </Notice>
          )}
        </div>

        <div className="pt-12">
          <SectionStack>
            {plugin && isGithubPlugin && (
              <PluginGitSourceSection
                plugin={plugin}
                canEdit={!readOnly}
                onReview={() => setUpdatesOpen(true)}
              />
            )}

            <Section
              title="Description"
              summary={
                <p
                  className={cn(
                    "whitespace-pre-wrap",
                    draft.description && "text-foreground",
                  )}
                >
                  {draft.description || "No description."}
                </p>
              }
              onEdit={
                descriptionEditable ? () => setDescriptionOpen(true) : undefined
              }
              revealEdit={isNew}
              open={descriptionOpen}
            >
              <EditCard
                onCancel={() => {
                  patch({
                    description: base?.description ?? "",
                  });
                  setDescriptionOpen(false);
                }}
              >
                <Field label="Description">
                  <Textarea
                    value={draft.description}
                    onChange={(event) =>
                      patch({ description: event.target.value })
                    }
                    placeholder="What this plugin does."
                    maxLength={1000}
                    rows={3}
                  />
                </Field>
              </EditCard>
            </Section>

            <Section title="Files">
              <SkillContentEditor
                key={`files-${revision}`}
                manifest={null}
                files={draft.files.map(({ path, content, encoding }) => ({
                  path,
                  content,
                  encoding,
                }))}
                onManifestChange={() => {}}
                onFilesChange={(update) =>
                  patch({
                    files: withFileModes(draft.files, update(draft.files)),
                  })
                }
                readOnly={readOnly || isGithubPlugin}
                // The ⋯ menu (or the New page's top row) downloads them.
                showDownload={false}
                className="h-[32rem] bg-card"
              />
            </Section>

            {plugin ? (
              // Draws its own kit Section.
              <div>
                <ResourceAccessSection
                  key={`access-${revision}`}
                  resource="plugin"
                  id={plugin.id}
                  labels={plugin.labels}
                  registerSave={(save) => {
                    permissionsSave.current = save;
                  }}
                  onDirtyChange={setPermissionsDirty}
                  variant="kit"
                />
              </div>
            ) : (
              <ResourceAccessSection
                resource="plugin"
                grants={draft.initialGrants}
                onGrantsChange={(initialGrants) => patch({ initialGrants })}
                variant="kit"
              />
            )}

            {(!readOnly || draft.labels.length > 0) && (
              <Section
                title="Labels"
                action="Add label"
                open={labelsOpen}
                onOpen={() => setLabelsOpened(true)}
              >
                <Card>
                  <fieldset disabled={readOnly} className="min-w-0">
                    <ProfileLabels
                      key={`labels-${revision}`}
                      ref={labelsRef}
                      showLabel={false}
                      labels={draft.labels}
                      onLabelsChange={(labels) => patch({ labels })}
                    />
                  </fieldset>
                </Card>
              </Section>
            )}
          </SectionStack>
        </div>

        {create ? (
          <SaveBar
            create={{ label: "Create plugin", cancelHref: "/next/plugins" }}
            problem={tried || canCreate === false ? problem : null}
            saving={createPlugin.isPending}
            onSave={() => void handleCreate()}
          />
        ) : (
          !readOnly && (
            <SaveBar
              changes={changes}
              problem={isGone || tried ? problem : gapForBar(gap, changes)}
              saving={saving}
              onDiscard={discard}
              onSave={() => void handleSave()}
            />
          )
        )}
      </div>

      {plugin && (
        <>
          <DeletePluginsDialog
            plugins={[plugin]}
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            onDeleted={onDeleted}
          />
          {installOpen && (
            <PluginInstallDialog
              plugins={[plugin]}
              open={installOpen}
              onOpenChange={setInstallOpen}
            />
          )}
          {updatesOpen && (
            <PluginUpdatesDialog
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
        </>
      )}
    </>
  );
}

/**
 * On a saved plugin a change that can't be saved says why at once (an
 * emptied file list, a taken name), since Save would only be refused.
 */
function gapForBar(gap: string | null, changes: string[]) {
  return changes.length > 0 ? gap : null;
}
