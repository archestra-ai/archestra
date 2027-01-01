"use client";

import {
  isBuiltInCatalogId,
  isPlaywrightCatalogItem,
  MCP_CATALOG_CLONE_QUERY_PARAM,
} from "@archestra/shared";
import {
  Cable,
  Copy,
  Download,
  Laptop,
  Lock,
  MessageSquare,
  MoreHorizontal,
  PackageX,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserRound,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { FormProvider } from "react-hook-form";
import { toast } from "sonner";
import {
  CatalogItemDetails,
  type CatalogItemFrameParts,
} from "@/app/mcp/registry/[id]/page.client";
import {
  useCanChangeCatalogRuntime,
  useCanModifyCatalogItem,
} from "@/app/mcp/registry/_parts/catalog-edit-access";
import { CatalogInstructions } from "@/app/mcp/registry/_parts/catalog-instructions";
import {
  catalogUpdateBody,
  showCatalogSaveError,
} from "@/app/mcp/registry/_parts/catalog-item-save";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import {
  type McpCatalogFormState,
  useMcpCatalogForm,
} from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import { listBackLink } from "@/app/next/_parts/my-list";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import { ProfileLabels } from "@/components/agent-labels";
import { ResourcePermissions } from "@/components/kit/access/resource-permissions";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { Textarea } from "@/components/kit/field";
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
import { SetupSteps } from "@/components/kit/setup-steps";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { describeReinstall } from "@/components/reinstall-confirm-bar";
import { SettingsSectionGroup } from "@/components/settings-section";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { creatorLabel } from "@/lib/creator-label";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import {
  useApproveCatalogItemImage,
  useUpdateInternalMcpCatalogItem,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import { useMcpServers } from "@/lib/mcp/mcp-server.query";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { changedParts } from "../_parts/changed-parts";
import { useRegistryNeighbours } from "../_parts/list-order";
import { REGISTRY_HREF } from "../_parts/registry-links";
import { RegistryStatus } from "../_parts/registry-status";
import { ServerConnectionSection } from "../_parts/server-connection-section";
import { ServerSettingsSections } from "../_parts/server-settings-sections";
import { ServerTools } from "../_parts/server-tools";

/** The console, usage and YAML tabs are laid out for a wider column. */
const WIDE_COLUMN_CLASS = cn(PAGE_COLUMN_CLASS, "max-w-[66rem]");

/**
 * /next: one MCP server. The page is its own edit page: the name, icon and
 * description are edited in place, each section edits its own part, and one
 * bar saves. The server's other tabs are still the old page's sections.
 */
export default function NextMcpServerPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { data, isPending } = useInternalMcpCatalogItem(id);
  // An app's backing entry is never listed in the registry.
  const item = data && data.serverType !== "app" ? data : undefined;
  // The refetch after a delete lands before the list opens: wait instead of
  // flashing "not found".
  const [leaving, setLeaving] = useState(false);

  if (item && !leaving) {
    return (
      <CatalogItemDetails
        key={item.id}
        item={item}
        onDeleted={() => {
          setLeaving(true);
          router.push(REGISTRY_HREF);
        }}
        frame={(parts) => <ServerFrame parts={parts} />}
      />
    );
  }
  return (
    <>
      <PageBar back={listBackLink("mcp")} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {isPending || leaving ? (
          <div className="flex flex-col gap-4" aria-busy>
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : (
          <EmptyCard
            icon={PackageX}
            title="Server not found"
            description="This MCP server is not in the registry. It may have been removed."
          />
        )}
      </div>
    </>
  );
}

function ServerFrame({ parts }: { parts: CatalogItemFrameParts }) {
  const { workload } = useOrchestrator();
  const { item, overview } = parts;
  const neighbours = useRegistryNeighbours(item.id);
  const onOverview = parts.activeTab === "overview";
  const onTools = parts.activeTab === "tools";
  const { canChangeRuntime } = useCanChangeCatalogRuntime(item.id);
  const editable = !!parts.edit && !parts.edit.lockedReason;
  // Someone who may not change what the server runs edits its details alone.
  const detailsOnly = !canChangeRuntime;

  // ===== The draft =====
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [labelsOpened, setLabelsOpened] = useState(false);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const updateItem = useUpdateInternalMcpCatalogItem();
  const { data: servers = [] } = useMcpServers({
    includeAssignedAgents: false,
    catalogId: item.id,
  });
  // Starts every part that keeps its own edits over from what is saved.
  const closeEditors = () => {
    setTried(false);
    setConnectionOpen(false);
    setLabelsOpened(false);
    setPermissionsDirty(false);
    setRevision((value) => value + 1);
  };
  const state = useMcpCatalogForm({
    mode: "edit",
    initialValues: item,
    detailsOnly,
    affectedServerCount: servers.length,
    onSubmit: async (values, form) => {
      try {
        if (permissionsDirty) await permissionsSave.current?.();
        await updateItem.mutateAsync({
          id: item.id,
          data: catalogUpdateBody({ values, item, detailsOnly }),
        });
      } catch (error) {
        // The mutation reports what no field can show.
        showCatalogSaveError(error, form);
        if (form.getFieldState("serverUrl").invalid) setConnectionOpen(true);
        return false;
      }
      toast.success("Server saved");
      closeEditors();
    },
  });
  const { form } = state;
  const canRename = editable && !state.isNameLocked;

  // ===== Save =====
  const [savingPermissions, setSavingPermissions] = useState(false);
  const saving =
    savingPermissions || updateItem.isPending || state.isConfirming;
  const settingsChanges = editable
    ? changedParts({
        saved: (form.formState.defaultValues ??
          {}) as Partial<McpCatalogFormValues>,
        values: form.watch(),
        labelsChanged: state.areLabelsChanged,
      })
    : [];
  const changes = permissionsDirty
    ? [...settingsChanges, "Permissions"]
    : settingsChanges;
  const problem = problemOf(state);
  const showFirstProblem = () =>
    requestAnimationFrame(() =>
      document
        .querySelector("[data-field-error],[aria-invalid=true]")
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );
  const save = async () => {
    setTried(true);
    if (saving) return;
    if (state.hasEnvRuleViolations) return showFirstProblem();
    if (settingsChanges.length > 0) {
      await form.handleSubmit(state.handleSubmit, (errors) => {
        if (Object.keys(errors).some((key) => key !== "name")) {
          setConnectionOpen(true);
        }
        showFirstProblem();
      })();
      return;
    }
    setSavingPermissions(true);
    try {
      await permissionsSave.current?.();
      closeEditors();
    } catch {
      // The access list reports its own failure and keeps the draft.
    } finally {
      setSavingPermissions(false);
    }
  };
  const discard = () => {
    state.discard();
    closeEditors();
  };

  // Old links to the edit page land here, on what it edited.
  useEffect(() => {
    if (window.location.hash !== "#settings") return;
    document.getElementById("settings")?.scrollIntoView({ block: "start" });
  }, []);
  const cloneHref = `${REGISTRY_HREF}/new?${MCP_CATALOG_CLONE_QUERY_PARAM}=${encodeURIComponent(item.id)}`;
  const hasMenu =
    canRename ||
    parts.connectClient ||
    !!parts.rulesHref ||
    !!parts.restartPods ||
    parts.clone ||
    !!parts.remove;
  const nameError = form.formState.errors.name?.message;
  const pending = state.pendingSubmit;
  const question =
    pending &&
    describeReinstall({
      mode: pending.mode,
      renamed: pending.renamed,
      newName: pending.values.name,
      isMultitenant: state.isMultitenant,
      affectedServerCount: servers.length,
    });

  return (
    <FormProvider {...form}>
      <PageBar
        back={listBackLink("mcp")}
        tabs={{
          "aria-label": "MCP server",
          value: parts.activeTab,
          items: parts.tabs.map((tab) => ({
            value: tab.id,
            label: tab.label,
            count: tab.count,
            href: tab.href,
          })),
        }}
        actions={
          <>
            {neighbours && <RecordStepper {...neighbours} />}
            {parts.chat && (
              <Button
                type="button"
                variant="secondary"
                disabled={parts.chat.busy}
                onClick={parts.chat.start}
              >
                <MessageSquare />
                <span className="max-sm:sr-only">
                  {parts.chat.busy ? "Creating…" : "Chat"}
                </span>
              </Button>
            )}
            {hasMenu && (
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
                  className="w-64"
                  onCloseAutoFocus={(event) => {
                    if (!renameRequested.current) return;
                    renameRequested.current = false;
                    event.preventDefault();
                    nameInput.current?.focus();
                    nameInput.current?.select();
                  }}
                >
                  {canRename && (
                    <MenuItem
                      icon={<Pencil />}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  {parts.connectClient && (
                    <MenuItem icon={<Cable />} asChild>
                      <Link href="/connection">Connect a client</Link>
                    </MenuItem>
                  )}
                  {parts.rulesHref && (
                    <MenuItem icon={<ShieldCheck />} asChild>
                      <Link href={parts.rulesHref}>Edit Guardrails</Link>
                    </MenuItem>
                  )}
                  {parts.restartPods && (
                    <MenuItem
                      icon={<RefreshCw />}
                      reason={parts.restartPods.pending ? "Restarting…" : null}
                      onSelect={parts.restartPods.run}
                    >
                      Restart {workload}s with a fresh image
                    </MenuItem>
                  )}
                  {parts.clone && (
                    <MenuItem icon={<Copy />} asChild>
                      <Link href={cloneHref}>Clone</Link>
                    </MenuItem>
                  )}
                  {parts.remove && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        destructive
                        icon={<Trash2 />}
                        reason={parts.remove.lockedReason}
                        onSelect={parts.remove.request}
                      >
                        Delete
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            )}
          </>
        }
      />
      <div
        className={cn(
          onOverview || onTools ? PAGE_COLUMN_CLASS : WIDE_COLUMN_CLASS,
          "pt-8 pb-16",
        )}
      >
        <UnsavedPageGuard changes={changes} onSave={() => void save()} />
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <AgentIconPicker
                value={form.watch("icon") ?? null}
                onChange={(icon) =>
                  form.setValue("icon", icon, { shouldDirty: true })
                }
                fallbackType="server"
                showLogos
                disabled={!editable}
                // Framed like the name beside it, and only when it is pointed at.
                className={cn(
                  "-ml-2 size-10 shrink-0 rounded-md border border-solid border-transparent bg-transparent p-0 transition-[border-color] duration-150 [&_img]:size-6 [&_svg]:size-6",
                  editable &&
                    "hover:border-input hover:bg-transparent group-hover/header:border-input",
                )}
              />
              <div className="min-w-0 flex-1">
                {canRename ? (
                  <TitleInput
                    ref={nameInput}
                    value={form.watch("name")}
                    onChange={(name) =>
                      form.setValue("name", name, {
                        shouldDirty: true,
                        shouldValidate: tried,
                      })
                    }
                    placeholder="Name"
                    invalid={!!nameError}
                  />
                ) : (
                  <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                    {item.name}
                  </h1>
                )}
              </div>
            </div>
          }
          description={
            onOverview && (
              <ServerDescription state={state} editable={editable} />
            )
          }
          error={nameError}
          chips={<ServerChips parts={parts} />}
        />
        {!onOverview && (
          <div className="pt-8">
            {onTools && (
              <ServerTools
                item={item}
                rulesHref={parts.rulesHref}
                inspectorHref={parts.inspectorHref}
              />
            )}
          </div>
        )}
        {parts.body}
        {onOverview && (
          <>
            <div className="flex flex-col gap-4 pt-8 empty:hidden">
              <ReadOnlyNotice item={item} />
              {overview.issues}
              {editable && <ImageApproval item={item} />}
              {state.instructions && (
                <CatalogInstructions markdown={state.instructions} />
              )}
            </div>
            <div className="pt-8">
              <SectionStack>
                {parts.install && (
                  <ServerSetup
                    install={parts.install}
                    onDevice={item.serverType === "desktop_mcp"}
                  />
                )}
                {overview.spec.serverType !== "builtin" && (
                  // Old links to the edit page point here.
                  <div id="settings" className="scroll-mt-24">
                    <ServerConnectionSection
                      spec={overview.spec}
                      state={state}
                      editable={editable && !detailsOnly}
                      lockedReason={
                        editable && detailsOnly
                          ? "Changing what a server runs needs the permission to deploy it."
                          : undefined
                      }
                      open={connectionOpen}
                      onOpenChange={setConnectionOpen}
                    />
                  </div>
                )}
                {overview.connections && (
                  <div id="connections" className="scroll-mt-24">
                    <Section title={overview.connections.title}>
                      {overview.connections.content}
                    </Section>
                  </div>
                )}
                {overview.browsers && (
                  <SettingsSectionGroup stacked>
                    {overview.browsers}
                  </SettingsSectionGroup>
                )}
                {overview.access && (
                  <div id="access" className="scroll-mt-24">
                    <ResourcePermissions
                      key={`access-${revision}`}
                      resource="mcpRegistry"
                      scope={item.id}
                      memberView={overview.access.memberView}
                      onDirtyChange={setPermissionsDirty}
                      registerSave={(fn) => {
                        permissionsSave.current = fn;
                      }}
                      lockedReason={
                        parts.edit?.lockedReason
                          ? `${parts.edit.lockedReason}.`
                          : undefined
                      }
                    />
                  </div>
                )}
                {editable && !detailsOnly && (
                  <ServerSettingsSections
                    key={`settings-${revision}`}
                    state={state}
                    spec={overview.spec}
                    catalogId={item.id}
                    hasDeploymentYaml={!!item.deploymentSpecYaml}
                  />
                )}
                {editable && (
                  <Section
                    title="Labels"
                    action="Add label"
                    open={labelsOpened || state.labels.length > 0}
                    onOpen={() => setLabelsOpened(true)}
                  >
                    <Card>
                      <ProfileLabels
                        key={`labels-${revision}`}
                        ref={state.labelsRef}
                        labels={state.labels}
                        onLabelsChange={state.setLabels}
                        showLabel={false}
                        showDescription={false}
                      />
                    </Card>
                  </Section>
                )}
              </SectionStack>
            </div>
          </>
        )}
        <SaveBar
          changes={changes}
          problem={tried ? problem : null}
          saving={saving}
          onDiscard={discard}
          onSave={() => void save()}
        />
      </div>
      <ConfirmDialog
        open={!!question}
        onOpenChange={(open) => {
          if (!open && !state.isConfirming) state.setPendingSubmit(null);
        }}
        title={question?.title ?? ""}
        description={question?.body}
        confirmLabel={question?.confirmLabel}
        pendingLabel="Saving…"
        variant="primary"
        isPending={state.isConfirming}
        onConfirm={() => void state.confirmPendingSubmit()}
      />
    </FormProvider>
  );
}

/** What is left before the server works for the viewer: installing it. */
function ServerSetup({
  install,
  onDevice,
}: {
  install: NonNullable<CatalogItemFrameParts["install"]>;
  /** A desktop server, which runs on the viewer's own computer. */
  onDevice: boolean;
}) {
  return (
    <SetupSteps
      steps={[
        {
          id: "install",
          icon: onDevice ? <Laptop /> : <Download />,
          title: onDevice ? "Connect your device" : "Install it for yourself",
          description: "Your agents and chats can then use its tools.",
          done: false,
          action: (variant) => (
            <Tooltip content={install.reason}>
              <Button
                type="button"
                variant={variant}
                disabled={install.busy}
                aria-disabled={install.reason ? true : undefined}
                className={install.reason ? "opacity-50" : undefined}
                onClick={() => {
                  if (!install.reason) install.start();
                }}
              >
                {install.busy ? "Installing…" : install.label}
              </Button>
            </Tooltip>
          ),
        },
      ]}
    />
  );
}

/** What the page does not show elsewhere: its state and who added it. */
function ServerChips({ parts }: { parts: CatalogItemFrameParts }) {
  const { state, overview, item } = parts;
  const { createdBy, interactiveTools, skillCount } = overview.spec;
  return (
    <>
      {parts.isBeta && <Chip>Beta</Chip>}
      <RegistryStatus
        serverType={item.serverType}
        installed={state.installed}
        installing={state.installing}
        desktopState={state.desktop}
        issues={state.issues}
        deployment={state.deployment}
      />
      {/* "Who can use it" already names the owner. */}
      {createdBy && !overview.access && (
        <Chip icon={<UserRound aria-hidden />}>
          Added by {creatorLabel(createdBy)}
        </Chip>
      )}
      {interactiveTools && <Chip>Interactive tools</Chip>}
      {!!skillCount && (
        <Chip>{skillCount === 1 ? "1 skill" : `${skillCount} skills`}</Chip>
      )}
    </>
  );
}

/** Says up front that the page can't be edited, why, and who can change it. */
function ReadOnlyNotice({ item }: { item: CatalogItemFrameParts["item"] }) {
  const appName = useAppName();
  const { canModify } = useCanModifyCatalogItem(item);
  const managedAsCode = !!useIacManagedLockReason(item.labels);
  const notice =
    isBuiltInCatalogId(item.id) || isPlaywrightCatalogItem(item.id)
      ? {
          title: "This server is built in",
          body: `It comes with ${appName}, so its settings can't be changed.`,
        }
      : managedAsCode
        ? {
            title: "This server is managed as code",
            body: "To change its settings, edit it where it is defined, such as in Terraform.",
          }
        : !canModify
          ? {
              title: "You can view this server but not change it",
              body: "Ask its owner or an admin for access.",
            }
          : null;
  if (!notice) return null;
  return (
    <Notice tone="info" icon={<Lock aria-hidden />} title={notice.title}>
      {notice.body}
    </Notice>
  );
}

/** The description as the line under the name, typed into in place like it. */
function ServerDescription({
  state,
  editable,
}: {
  state: McpCatalogFormState;
  editable: boolean;
}) {
  const description = state.form.watch("description") ?? "";
  if (!editable) {
    return description ? (
      <span className="whitespace-pre-wrap">{description}</span>
    ) : null;
  }
  return (
    // As wide as the line, so pointing anywhere on it shows it can be edited.
    <span className="-mx-2 block">
      <Textarea
        aria-label="Description"
        value={description}
        onChange={(event) =>
          state.form.setValue("description", event.target.value, {
            shouldDirty: true,
          })
        }
        placeholder="What this server is for, so people pick the right one"
        rows={1}
        className="min-h-10 resize-none border-transparent bg-transparent px-2 py-2 shadow-none transition-[border-color] duration-150 hover:border-input group-hover/header:border-input"
      />
    </span>
  );
}

/** An image from outside the trusted registries waits for an admin. */
function ImageApproval({ item }: { item: CatalogItem }): ReactNode {
  const { data: canApprove } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const approve = useApproveCatalogItemImage();
  const [approved, setApproved] = useState(false);
  if (!canApprove || !item.imageApprovalRequired || approved) return null;
  return (
    <Notice
      tone="warning"
      title="This image needs approval"
      action={
        <Button
          type="button"
          size="sm"
          disabled={approve.isPending}
          onClick={() =>
            approve.mutate(item.id, { onSuccess: () => setApproved(true) })
          }
        >
          {approve.isPending ? "Approving…" : "Approve"}
        </Button>
      }
    >
      <span className="font-mono">{item.localConfig?.dockerImage}</span> is not
      from a trusted registry. Nobody can install the server until it is
      approved.
    </Notice>
  );
}

/** Why the page can't be saved as it stands. */
function problemOf(state: McpCatalogFormState): string | null {
  if (state.hasEnvRuleViolations) {
    return `Some values are not allowed in ${state.boundEnvironmentName}.`;
  }
  const { errors } = state.form.formState;
  if (errors.name) return errors.name.message ?? "Enter a name.";
  return Object.keys(errors).length > 0 ? "Fix the fields marked above." : null;
}
