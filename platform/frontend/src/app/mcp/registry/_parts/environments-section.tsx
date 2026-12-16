"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import { Layers, Pencil, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { EntityLabelFilter } from "@/components/entity-label-filter";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
  filterControlClass,
  filterSearchClass,
} from "@/components/filter-bar";
import { useSelectedLabels } from "@/components/label-select";
import { LabelTags } from "@/components/label-tags";
import {
  EGRESS_MODE_LABELS,
  NetworkPolicyFields,
} from "@/components/network-policy-fields";
import { ReinstallConfirmDialog } from "@/components/reinstall-confirm-dialog";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { SearchInput } from "@/components/search-input";
import { TabbedDialogShell } from "@/components/tabbed-dialog-shell";
import { TableRowActions } from "@/components/table-row-actions";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useFeature } from "@/lib/config/config.query";
import {
  useEnvironmentLabelKeys,
  useEnvironmentLabelValues,
} from "@/lib/entity-labels.query";
import {
  type EnvironmentWithAssignedCount,
  useBulkDeleteEnvironments,
  useCreateEnvironment,
  useEnvironments,
  useK8sCapabilities,
  useUpdateEnvironment,
} from "@/lib/environment.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  type EnvironmentFoldersPreview,
  useAppaGithubSync,
  useCheckEnvironmentFolders,
} from "@/lib/openappa-github-sync.query";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateDefaultEnvironment,
} from "@/lib/organization.query";
import { DeleteEnvironmentDialog } from "./delete-environment-dialog";
import {
  clearEnvironmentDialogParams,
  ENVIRONMENT_CREATE_PARAM,
  ENVIRONMENT_DEFAULT_VALUE,
  ENVIRONMENT_DEFAULTS_PARAM,
  ENVIRONMENT_EDIT_PARAM,
  ENVIRONMENT_SECTION_PARAM,
  setEnvironmentEditParam,
} from "./environment-edit-link";
import {
  EnvironmentFoldersDialog,
  EnvironmentFoldersProgress,
  type EnvironmentFoldersRun,
} from "./environment-folders-dialog";
import {
  buildEditorNetworkPolicy,
  resolveEditorDraftPolicy,
  resolveNetworkPolicyUpdate,
} from "./environment-policy-draft";
import { EnvironmentResourceDefaultsDialog } from "./environment-resource-defaults-dialog";
import { compileValidationRegex } from "./environment-validation-helpers";

const ENVIRONMENTS_DOCS_URL = getDocsUrl(DocsPage.PlatformEnvironments);
const BUILT_IN_POLICY_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "built-in-default-policy",
);
const NETWORK_ENFORCEMENT_DOCS_URL = getDocsUrl(
  DocsPage.PlatformDeploymentNetworking,
  "enforce-workload-egress",
);

type NetworkPolicy = NonNullable<EnvironmentWithAssignedCount["networkPolicy"]>;

const BUILT_IN_ENVIRONMENT_REASON =
  "This environment runs the built-in SRE agent and cannot be deleted";
type EgressMode = NetworkPolicy["egressMode"];
type EgressModeFilter = EgressMode | "all";
type DomainPreset = NetworkPolicy["domainPreset"];

type EnvironmentTableRow =
  | {
      kind: "default";
      id: "default";
      name: string;
      namespace: string | null;
      description: string | null;
      networkPolicy: NetworkPolicy | null;
      assignedCatalogCount: number;
    }
  | (EnvironmentWithAssignedCount & { kind: "environment" });

export function EnvironmentsSection({
  canEdit,
  canDelete,
}: {
  canEdit: boolean;
  canDelete: boolean;
}) {
  const { data: environmentList, isFetching: isLoading } = useEnvironments();
  const iacManagedLabel = useIacManagedLabel();
  const environments = useMemo(
    () => environmentList?.environments ?? [],
    [environmentList?.environments],
  );
  const defaultAssignedCatalogCount =
    environmentList?.defaultAssignedCatalogCount ?? 0;
  const { data: capabilities } = useK8sCapabilities(canEdit);
  const defaultEnvironment = useDefaultEnvironment();
  const [deleteTarget, setDeleteTarget] =
    useState<EnvironmentWithAssignedCount | null>(null);
  const [search, setSearch] = useState("");
  const [egressModeFilter, setEgressModeFilter] =
    useState<EgressModeFilter>("all");

  // Which editor is open is derived from the URL (`?edit=<id|default>` /
  // `?create`) so the form survives a reload and is shareable. Only admins
  // (canEdit) open one.
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const searchString = searchParams.toString();
  const editId = searchParams.get(ENVIRONMENT_EDIT_PARAM);
  // A link to an environment's egress policy opens the editor on that section.
  const initialSection: EnvironmentDialogSection =
    searchParams.get(ENVIRONMENT_SECTION_PARAM) === "egress"
      ? "egress"
      : "general";
  // An `edit` param wins over `create`, so a hand-crafted `?edit=…&create=1`
  // opens a single editor rather than two stacked dialogs.
  const createOpen =
    canEdit && !editId && searchParams.has(ENVIRONMENT_CREATE_PARAM);
  const editEnvironment = useMemo(
    () =>
      editId && editId !== ENVIRONMENT_DEFAULT_VALUE
        ? (environments.find((environment) => environment.id === editId) ??
          null)
        : null,
    [editId, environments],
  );
  const editDefaultOpen = canEdit && editId === ENVIRONMENT_DEFAULT_VALUE;
  const editTargetOpen = canEdit && editEnvironment !== null;
  // Same gate as the cog that opens it: with no environments to choose from,
  // every kind can only land in Default, so a hand-crafted link opens nothing.
  const resourceDefaultsOpen =
    canEdit &&
    !editId &&
    environments.length > 0 &&
    searchParams.has(ENVIRONMENT_DEFAULTS_PARAM);

  const writeSearch = useCallback(
    (search: string) => {
      router.replace(search ? `${pathname}?${search}` : pathname, {
        scroll: false,
      });
    },
    [router, pathname],
  );
  const openEditor = useCallback(
    (id: string) => writeSearch(setEnvironmentEditParam(searchString, id)),
    [writeSearch, searchString],
  );
  const closeEditor = useCallback(
    () => writeSearch(clearEnvironmentDialogParams(searchString)),
    [writeSearch, searchString],
  );

  // A deep link to an `edit` id that isn't a real environment (deleted, typo)
  // is cleared so it doesn't leave a stuck-open URL. Only act on a loaded,
  // non-empty list: `useEnvironments` returns an empty list on a fetch error
  // (not an error state), and clearing then would erase a valid deep link that
  // a retry could still resolve.
  useEffect(() => {
    if (
      environments.length > 0 &&
      editId &&
      editId !== ENVIRONMENT_DEFAULT_VALUE &&
      !editEnvironment
    ) {
      closeEditor();
    }
  }, [environments.length, editId, editEnvironment, closeEditor]);

  const rows: EnvironmentTableRow[] = useMemo(
    () => [
      {
        kind: "default",
        id: "default",
        name: defaultEnvironment.name,
        namespace: defaultEnvironment.namespace,
        description: defaultEnvironment.description,
        networkPolicy: defaultEnvironment.networkPolicy,
        assignedCatalogCount: defaultAssignedCatalogCount,
      },
      ...environments.map((environment) => ({
        ...environment,
        kind: "environment" as const,
      })),
    ],
    [defaultAssignedCatalogCount, defaultEnvironment, environments],
  );
  const selectedLabels = useSelectedLabels();
  const labelsFilter = searchParams.get("labels") ?? "";
  const normalizedSearch = search.trim().toLowerCase();
  const filteredRows = useMemo(
    () =>
      rows.filter((row) => {
        // The default row is a synthetic sentinel with no database row behind
        // it, so it can carry no labels and drops out whenever one is picked.
        const matchesLabels =
          !selectedLabels ||
          (row.kind === "environment" &&
            Object.entries(selectedLabels).every(([key, values]) =>
              row.labels.some(
                (label) => label.key === key && values.includes(label.value),
              ),
            ));
        if (!matchesLabels) return false;
        const matchesSearch =
          normalizedSearch === "" ||
          row.name.toLowerCase().includes(normalizedSearch) ||
          row.namespace?.toLowerCase().includes(normalizedSearch);
        const effectiveEgressMode =
          row.networkPolicy?.egressMode ??
          defaultEnvironment.networkPolicy?.egressMode ??
          "unrestricted";
        const matchesEgressMode =
          egressModeFilter === "all" ||
          effectiveEgressMode === egressModeFilter;

        return matchesSearch && matchesEgressMode;
      }),
    [
      defaultEnvironment.networkPolicy?.egressMode,
      egressModeFilter,
      normalizedSearch,
      rows,
      selectedLabels,
    ],
  );
  const hasActiveFilters =
    normalizedSearch !== "" ||
    egressModeFilter !== "all" ||
    Boolean(labelsFilter);
  const clearFilters = useCallback(() => {
    setSearch("");
    setEgressModeFilter("all");
    const params = new URLSearchParams(searchString);
    params.delete("labels");
    writeSearch(params.toString());
  }, [searchString, writeSearch]);

  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const bulkDelete = useBulkDeleteEnvironments();

  const {
    rowSelection,
    setRowSelection,
    onPageRowIdsChange,
    clearSelection,
    selected: selectedEnvironments,
    selectAllMatching,
  } = useBulkSelection({
    rows: filteredRows,
    getId: (row) => row.id,
    // The Default row is synthetic — it stands for "no environment" — and the
    // delete route refuses a built-in environment and one that still has
    // catalog items assigned.
    canSelect: (row) =>
      row.kind === "environment" &&
      !row.builtIn &&
      row.assignedCatalogCount === 0,
    filterSignature: `environments:${normalizedSearch}:${egressModeFilter}:${labelsFilter}`,
    matchDescription: "can be deleted",
  });

  const columns: ColumnDef<EnvironmentTableRow>[] = useMemo(
    () => [
      createSelectColumn<EnvironmentTableRow>({
        rowLabel: (row) => `Select ${row.name}`,
        allLabel: "Select all environments on this page",
        // Matches what the row's own Delete allows: the Default row is
        // synthetic, and the backend refuses (409) an environment that still
        // has catalog items assigned. Offering those would build a selection
        // guaranteed to come back as failures.
        canSelect: (row) =>
          row.kind === "environment" &&
          !row.builtIn &&
          row.assignedCatalogCount === 0,
        disabledReason: (row) =>
          row.kind === "default"
            ? "The default environment cannot be deleted"
            : row.builtIn
              ? BUILT_IN_ENVIRONMENT_REASON
              : "Remove assigned MCP servers before deleting",
      }),
      {
        accessorKey: "name",
        header: "Name",
        cell: ({ row }) => (
          <span className="flex items-center gap-2 font-medium">
            {row.original.name}
            {row.original.kind === "environment" && (
              <LabelTags labels={row.original.labels} />
            )}
            {row.original.kind === "default" &&
              row.original.name !== "Default" && (
                <Badge variant="outline" className="text-muted-foreground">
                  Default
                </Badge>
              )}
          </span>
        ),
      },
      {
        accessorKey: "namespace",
        header: "Namespace",
        cell: ({ row }) => <NamespaceCell namespace={row.original.namespace} />,
      },
      {
        accessorKey: "networkPolicy",
        header: "Network Egress",
        cell: ({ row }) => (
          <NetworkPolicyCell policy={row.original.networkPolicy} />
        ),
      },
      {
        id: "actions",
        header: "Actions",
        cell: ({ row }) => {
          const item = row.original;
          // The default row is a sentinel with no labels of its own.
          const lockedReason =
            item.kind === "environment"
              ? iacManagedLockReason(item.labels, iacManagedLabel)
              : undefined;
          return (
            <TableRowActions
              actions={[
                {
                  icon: <Pencil className="h-4 w-4" />,
                  label: `Edit ${item.name}`,
                  disabled: !canEdit || !!lockedReason,
                  disabledTooltip: lockedReason,
                  // item.id is the `"default"` sentinel for the default row.
                  onClick: () => openEditor(item.id),
                },
                ...(item.kind === "environment"
                  ? [
                      {
                        icon: <Trash2 className="h-4 w-4" />,
                        label: `Delete ${item.name}`,
                        variant: "destructive" as const,
                        disabled: !canDelete || item.builtIn || !!lockedReason,
                        disabledTooltip:
                          lockedReason ??
                          (item.builtIn
                            ? BUILT_IN_ENVIRONMENT_REASON
                            : undefined),
                        onClick: () => setDeleteTarget(item),
                      },
                    ]
                  : []),
              ]}
            />
          );
        },
      },
    ],
    [canEdit, canDelete, openEditor, iacManagedLabel],
  );

  return (
    <BulkActionsScope className="space-y-4">
      <EnvironmentFoldersProgress />
      {capabilities?.networkPolicy?.enforcementStatus ===
      "verified-not-enforced" ? (
        <NetworkRulesIgnoredBanner />
      ) : null}
      <CollectionFilters>
        <FilterBar
          leading
          onClearFilters={hasActiveFilters ? clearFilters : undefined}
          search={
            <SearchInput
              placeholder="Search by name or namespace"
              value={search}
              onSearchChange={setSearch}
              syncQueryParams={false}
              className={filterSearchClass}
            />
          }
        >
          <FilterSelect
            value={egressModeFilter}
            onValueChange={(value) =>
              setEgressModeFilter(value as EgressModeFilter)
            }
            placeholder="Filter by network egress"
            items={[
              { value: "all", label: "All network egress" },
              { value: "unrestricted", label: "Public internet" },
              { value: "restricted", label: "Allowlist" },
              { value: "off", label: "Block all" },
            ]}
            inactiveValue="all"
          />
          <EntityLabelFilter
            useLabelKeys={useEnvironmentLabelKeys}
            useLabelValues={useEnvironmentLabelValues}
            className={filterControlClass({
              active: Boolean(selectedLabels),
            })}
          />
        </FilterBar>
      </CollectionFilters>

      <BulkActions
        count={selectedEnvironments.length}
        noun="environment"
        onClear={clearSelection}
        selectAllMatching={selectAllMatching}
        busy={bulkDelete.isPending}
      >
        <PermissionButton
          permissions={{ environment: ["delete"] }}
          variant="destructive"
          size="sm"
          onClick={() => setBulkDeleteOpen(true)}
        >
          <Trash2 className="h-4 w-4" />
          <span>Delete</span>
        </PermissionButton>
      </BulkActions>

      <DataTable
        // The search and filters live in this component, not in the URL.

        resetPageKey={`${search}|${egressModeFilter}`}
        columns={columns}
        data={filteredRows}
        getRowId={(row) => row.id}
        rowSelection={rowSelection}
        onRowSelectionChange={setRowSelection}
        onPageRowIdsChange={onPageRowIdsChange}
        hideSelectedCount
        isLoading={isLoading}
        emptyMessage="No environments"
        hasActiveFilters={hasActiveFilters}
        filteredEmptyMessage="No environments match your filters"
        onClearFilters={clearFilters}
      />

      {bulkDeleteOpen && (
        <DeleteConfirmDialog
          open={bulkDeleteOpen}
          onOpenChange={setBulkDeleteOpen}
          title="Delete environments"
          description={`Delete ${selectedEnvironments.length} ${
            selectedEnvironments.length === 1 ? "environment" : "environments"
          }? Resources in them fall back to Default.`}
          isPending={bulkDelete.isPending}
          onConfirm={() => {
            bulkDelete.mutate(selectedEnvironments, {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "environment",
                });
                setBulkDeleteOpen(false);
                if (outcome.failed.length === 0) clearSelection();
              },
            });
          }}
          confirmLabel="Delete environments"
          pendingLabel="Deleting..."
        />
      )}

      <EnvironmentEditorDialog
        mode="create"
        open={createOpen}
        onOpenChange={(open) => !open && closeEditor()}
        environment={null}
        capabilities={capabilities}
      />

      <EnvironmentEditorDialog
        mode="edit"
        open={editTargetOpen}
        initialSection={initialSection}
        onOpenChange={(open) => !open && closeEditor()}
        environment={editEnvironment}
        defaultEnvironment={defaultEnvironment}
        capabilities={capabilities}
      />

      <EnvironmentEditorDialog
        mode="default"
        open={editDefaultOpen}
        initialSection={initialSection}
        onOpenChange={(open) => !open && closeEditor()}
        environment={null}
        defaultEnvironment={defaultEnvironment}
        capabilities={capabilities}
      />

      {deleteTarget && (
        <DeleteEnvironmentDialog
          key={deleteTarget.id}
          target={deleteTarget}
          onClose={() => setDeleteTarget(null)}
        />
      )}

      <EnvironmentResourceDefaultsDialog
        open={resourceDefaultsOpen}
        onOpenChange={(open) => !open && closeEditor()}
        canEdit={canEdit}
      />
    </BulkActionsScope>
  );
}

/**
 * Renders an environment's namespace. When none is set, pods fall back to the
 * orchestrator's default namespace, so we surface that as a muted hint (only
 * when the K8s runtime is enabled — otherwise namespaces aren't applied).
 */
function NamespaceCell({ namespace }: { namespace: string | null }) {
  const runtimeEnabled = useFeature("orchestratorK8sRuntime");
  const orchestratorNamespace = useFeature("orchestratorK8sNamespace");

  if (namespace) {
    return (
      <span className="font-mono text-xs text-muted-foreground">
        {namespace}
      </span>
    );
  }

  if (runtimeEnabled && orchestratorNamespace) {
    return (
      <span
        className="font-mono text-xs text-muted-foreground/70 italic"
        title="Orchestrator default namespace (no namespace set on this environment)"
      >
        {orchestratorNamespace}
      </span>
    );
  }

  return <span className="text-muted-foreground">—</span>;
}

export function NetworkPolicyCell({
  policy,
}: {
  policy: NetworkPolicy | null;
}) {
  if (!policy) {
    return (
      <ExternalDocsLink
        href={BUILT_IN_POLICY_DOCS_URL}
        className="text-muted-foreground underline decoration-dotted underline-offset-4"
        showIcon={false}
      >
        Built-in
      </ExternalDocsLink>
    );
  }

  return (
    <div className="flex flex-col">
      <span className="text-sm">{formatEgressMode(policy.egressMode)}</span>
      <span className="text-xs text-muted-foreground">
        {formatPolicySummary(policy)}
      </span>
    </div>
  );
}

// Sentinel for the "use default" namespace option (maps to a null namespace —
// the environment inherits the org default). shadcn Select can't use "".
const NAMESPACE_DEFAULT_VALUE = "__default_namespace__";

function EnvironmentEditorDialog({
  mode,
  open,
  initialSection = "general",
  onOpenChange,
  environment,
  defaultEnvironment,
  capabilities,
}: {
  // "default" edits the org-level default environment; "create"/"edit" manage
  // real environments. Name, description and namespace are editable in every
  // mode.
  mode: "create" | "edit" | "default";
  open: boolean;
  initialSection?: EnvironmentDialogSection;
  onOpenChange: (open: boolean) => void;
  environment: EnvironmentWithAssignedCount | null;
  defaultEnvironment?: {
    name: string;
    namespace: string | null;
    description: string | null;
    networkPolicy: NetworkPolicy | null;
    validationRegex: string | null;
    trustedImageRegistries: string[] | null;
  };
  capabilities: ReturnType<typeof useK8sCapabilities>["data"];
}) {
  const createMutation = useCreateEnvironment();
  const updateMutation = useUpdateEnvironment();
  const updateDefaultMutation = useUpdateDefaultEnvironment(
    "Default environment updated",
    "Failed to update default environment",
  );
  const runtimeEnabled = useFeature("orchestratorK8sRuntime");
  const orchestratorNamespace = useFeature("orchestratorK8sNamespace");
  // Namespaces the platform has RBAC for (Helm rbac.environmentNamespaces).
  // These populate the namespace dropdown so an admin can't pick a namespace the
  // platform can't deploy to.
  const environmentNamespaces = useFeature("environmentNamespaces");

  const [name, setName] = useState("");
  const [namespace, setNamespace] = useState("");
  const [description, setDescription] = useState("");
  const [egressMode, setEgressMode] = useState<EgressMode>("restricted");
  const [domainPreset, setDomainPreset] = useState<DomainPreset>("none");
  const [allowedDomainsText, setAllowedDomainsText] = useState("");
  const [allowedCidrsText, setAllowedCidrsText] = useState("");
  // Whether the user changed any egress control since the dialog opened. Only a
  // touched policy is persisted — see resolveNetworkPolicyUpdate — so seeding the
  // controls for display never lets a passive save rewrite the stored policy.
  const [egressDirty, setEgressDirty] = useState(false);
  const [validationRegex, setValidationRegex] = useState("");
  const [trustedImageRegistries, setTrustedImageRegistries] = useState<
    string[]
  >([]);
  const [registryDraft, setRegistryDraft] = useState("");
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [activeSection, setActiveSection] =
    useState<EnvironmentDialogSection>("general");
  // The permissions section keeps its edits in its own form. This dialog's
  // Save is the only Save on screen, so it commits them too.
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );
  const syncNetworkPolicyDraft = useCallback((policy: NetworkPolicy) => {
    setEgressMode(policy.egressMode);
    setDomainPreset(policy.domainPreset);
    setAllowedDomainsText(policy.allowedDomains.join("\n"));
    setAllowedCidrsText(policy.allowedCidrs.join("\n"));
  }, []);

  // Whether the org query has resolved — so a null org default policy can be
  // trusted as genuinely absent (→ unrestricted floor) rather than still-loading.
  const { isSuccess: orgLoaded } = useOrganization();

  // Sync drafts whenever the dialog (re)opens for a target.
  useEffect(() => {
    if (open) {
      setShowConfirm(false);
      setActiveSection(initialSection);
      setRegistryDraft("");
      setRegistryError(null);
      setEgressDirty(false);
      // The org default a null-policy env falls through to. Only trustworthy once
      // the org query has resolved (orgLoaded), so the seed gates on it.
      const orgDefaultPolicy = defaultEnvironment?.networkPolicy ?? null;
      if (mode === "default") {
        setLabels([]);
        setName(defaultEnvironment?.name ?? "");
        setNamespace(defaultEnvironment?.namespace ?? "");
        setDescription(defaultEnvironment?.description ?? "");
        syncNetworkPolicyDraft(
          resolveEditorDraftPolicy({
            mode: "default",
            policy: orgDefaultPolicy,
            orgDefaultPolicy,
            policyLoaded: orgLoaded,
          }),
        );
        setValidationRegex(defaultEnvironment?.validationRegex ?? "");
        setTrustedImageRegistries(
          defaultEnvironment?.trustedImageRegistries ?? [],
        );
      } else {
        setLabels(environment?.labels ?? []);
        setName(environment?.name ?? "");
        setNamespace(environment?.namespace ?? "");
        setDescription(environment?.description ?? "");
        syncNetworkPolicyDraft(
          resolveEditorDraftPolicy({
            mode,
            policy: environment?.networkPolicy ?? null,
            orgDefaultPolicy,
            policyLoaded: orgLoaded,
          }),
        );
        setValidationRegex(environment?.validationRegex ?? "");
        setTrustedImageRegistries(environment?.trustedImageRegistries ?? []);
      }
    }
  }, [
    open,
    mode,
    initialSection,
    environment,
    defaultEnvironment,
    orgLoaded,
    syncNetworkPolicyDraft,
  ]);

  // Under Git sync, a new environment or a new name changes the
  // environments' folders on the policy repository: the save waits for the
  // dialog that shows that pull request, and follows it once confirmed.
  const guardrails = useFeature("openappaEnabled") === true;
  const checkFolders = useCheckEnvironmentFolders();
  const [checkingFolders, setCheckingFolders] = useState(false);
  const [folders, setFolders] = useState<{
    /** Absent while it is read, the dialog open. */
    preview: EnvironmentFoldersPreview | undefined;
    run: EnvironmentFoldersRun;
  } | null>(null);
  // What the restart confirmation saves once it is confirmed.
  const afterSave = useRef<SaveFollowUp | undefined>(undefined);
  // Whether Git sync is on, so its dialog opens at once; read again once
  // the save is made, for when the folders were looked at.
  const sync = useAppaGithubSync({ enabled: guardrails });
  // The folders being read: an answer for a save cancelled since is dropped.
  const asking = useRef(0);
  const ranFolders = (run: EnvironmentFoldersRun) =>
    setFolders((current) => (current ? { ...current, run } : current));

  const isPending =
    createMutation.isPending ||
    updateMutation.isPending ||
    updateDefaultMutation.isPending ||
    checkingFolders;
  const trimmedName = name.trim();
  const trimmedNamespace = namespace.trim();
  const trimmedDescription = description.trim();
  const validationRegexValue =
    validationRegex.trim() === "" ? null : validationRegex;
  const trustedImageRegistriesValue =
    trustedImageRegistries.length > 0 ? trustedImageRegistries : null;

  const addTrustedRegistry = () => {
    const value = registryDraft.trim();
    if (!value) return;
    // Mirror the backend TrustedImageRegistryEntrySchema so an invalid entry is
    // rejected here instead of failing the whole save.
    if (!/^[a-z0-9._:/-]+$/i.test(value) || value.length > 255) {
      setRegistryError(
        "Use only letters, numbers and . _ : / - (e.g. ghcr.io/acme).",
      );
      return;
    }
    if (!trustedImageRegistries.includes(value)) {
      setTrustedImageRegistries([...trustedImageRegistries, value]);
    }
    setRegistryDraft("");
    setRegistryError(null);
  };

  const removeTrustedRegistry = (value: string) => {
    setTrustedImageRegistries(
      trustedImageRegistries.filter((r) => r !== value),
    );
  };
  const validationRegexError =
    validationRegexValue !== null &&
    compileValidationRegex(validationRegexValue) === null
      ? "Not a valid regular expression"
      : null;
  const canSave = trimmedName.length > 0 && validationRegexError === null;
  const supportsFqdn = capabilities?.networkPolicy.supportsFqdn === true;
  // Only a measured "nothing enforces" freezes the policy. A cluster we merely
  // failed to measure keeps its editor: locking it there breaks every cluster
  // that enforces without advertising a CRD.
  const enforcementUnavailable =
    capabilities?.networkPolicy.enforcementStatus === "verified-not-enforced";
  const originalNetworkPolicy =
    mode === "default"
      ? (defaultEnvironment?.networkPolicy ?? null)
      : (environment?.networkPolicy ?? null);
  // A null-policy target is seeded from the org default, so its egress can't be
  // edited until that query resolves — otherwise a change would be seeded off the
  // locked-down fallback and dropped on save (see resolveNetworkPolicyUpdate),
  // acknowledged as saved but never applied. An explicit policy is its own
  // baseline and stays editable regardless. Create needs no baseline.
  const egressBaselineLoaded =
    mode === "create" || originalNetworkPolicy !== null || orgLoaded;
  const networkPolicy = buildEditorNetworkPolicy({
    enforcementUnavailable,
    egressMode,
    domainPreset,
    allowedDomainsText,
    allowedCidrsText,
    originalPolicy: originalNetworkPolicy,
  });

  // The current value is included so editing an environment whose namespace
  // predates the configured list never silently drops it.
  const namespaceOptions = Array.from(
    new Set(
      [...(environmentNamespaces ?? []), trimmedNamespace].filter(Boolean),
    ),
  );

  const willRestart =
    mode === "edit" &&
    environment !== null &&
    environment.assignedCatalogCount > 0 &&
    trimmedNamespace !== (environment.namespace ?? "");

  const doSave = async (after?: SaveFollowUp) => {
    // Saved: the dialog that follows the save says so, or the editor closes.
    const saved = () => (after ? after.onSaved() : onOpenChange(false));
    const failed = (error: unknown) =>
      after?.onFailed(
        error instanceof Error && error.message
          ? error.message
          : "The environment could not be saved",
      );
    try {
      await permissionsSave.current?.();
    } catch (error) {
      // The permissions mutation already reported the failure.
      failed(error);
      return;
    }
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    const namespaceValue = trimmedNamespace === "" ? null : trimmedNamespace;
    const descriptionValue =
      trimmedDescription === "" ? null : trimmedDescription;
    const policyPatch = resolveNetworkPolicyUpdate({
      mode,
      egressDirty,
      originalPolicy: originalNetworkPolicy,
      orgLoaded,
      networkPolicy,
    });
    if (mode === "create") {
      createMutation.mutate(
        {
          name: trimmedName,
          namespace: namespaceValue,
          description: descriptionValue,
          ...policyPatch,
          validationRegex: validationRegexValue,
          trustedImageRegistries: trustedImageRegistriesValue,
          labels: finalLabels,
          // Followed in the folders' dialog, which says how it went.
          ...(after ? { quiet: true } : {}),
        },
        { onSuccess: (created) => created && saved(), onError: failed },
      );
    } else if (mode === "default") {
      updateDefaultMutation.mutate(
        {
          name: trimmedName,
          namespace: namespaceValue,
          description: descriptionValue,
          ...policyPatch,
          validationRegex: validationRegexValue,
          trustedImageRegistries: trustedImageRegistriesValue,
        },
        { onSuccess: (updated) => updated && onOpenChange(false) },
      );
    } else if (environment) {
      updateMutation.mutate(
        {
          id: environment.id,
          body: {
            name: trimmedName,
            namespace: namespaceValue,
            description: descriptionValue,
            ...policyPatch,
            validationRegex: validationRegexValue,
            trustedImageRegistries: trustedImageRegistriesValue,
            labels: finalLabels,
          },
          // Followed in the folders' dialog, which says how it went.
          ...(after ? { quiet: true } : {}),
        },
        { onSuccess: (updated) => updated && saved(), onError: failed },
      );
    }
  };

  const proceed = (after?: SaveFollowUp) => {
    if (willRestart) {
      afterSave.current = after;
      setShowConfirm(true);
    } else {
      void doSave(after);
    }
  };

  /** Saves, with the folders' dialog following the save. */
  const saveFollowed = () => {
    ranFolders({ state: "saving" });
    proceed({
      onSaved: async () => {
        // The folders are looked at a moment after the save: what the
        // status says now is from before it.
        const known = await sync.refetch();
        ranFolders({
          state: "saved",
          before: known.data?.environmentFolders?.checkedAt ?? null,
        });
      },
      onFailed: (reason) => ranFolders({ state: "failed", reason }),
    });
  };

  const handleSave = () => {
    const renaming =
      mode === "edit" &&
      environment !== null &&
      trimmedName !== environment.name;
    if (!guardrails || !(mode === "create" || renaming)) {
      proceed();
      return;
    }
    const status = sync.data;
    const syncing = !!status?.enabled && !!status.source;
    // A new environment's folder is the same starter files for every one:
    // under Git sync its save starts at once, and the dialog follows it.
    if (mode === "create") {
      if (!syncing) {
        proceed();
        return;
      }
      setFolders({ preview: undefined, run: { state: "saving" } });
      saveFollowed();
      return;
    }
    // What a rename writes on the policy repository is shown before it.
    // Under Git sync the dialog opens at once and says it once it is read;
    // where it is not known to be on, the save is held until it is read,
    // and one that writes nothing there is saved straight away.
    const turn = ++asking.current;
    if (syncing) setFolders({ preview: undefined, run: { state: "idle" } });
    else setCheckingFolders(true);
    checkFolders({
      environmentId: mode === "edit" && environment ? environment.id : null,
      name: trimmedName,
    })
      .then(
        (preview) => {
          if (asking.current !== turn) return;
          if (preview && (syncing || preview.outcome === "moves"))
            setFolders({ preview, run: { state: "idle" } });
          else {
            setFolders(null);
            proceed();
          }
        },
        () => {
          if (asking.current !== turn) return;
          setFolders(null);
          proceed();
        },
      )
      .finally(() => setCheckingFolders(false));
  };

  const title =
    mode === "create"
      ? "Add environment"
      : mode === "default"
        ? "Edit default environment"
        : "Edit environment";
  const dialogDescriptionText =
    mode === "create"
      ? "Create an org-level deployment environment."
      : mode === "default"
        ? "Update the default environment."
        : "Update this environment.";

  const navItems: Array<{ id: EnvironmentDialogSection; label: string }> = [
    { id: "general", label: "General" },
    { id: "egress", label: "Network Egress Policy" },
  ];

  return (
    <>
      <TabbedDialogShell
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        description={dialogDescriptionText}
        headerExtra={
          <ExternalDocsLink
            href={ENVIRONMENTS_DOCS_URL}
            className="text-sm underline"
            showIcon={false}
          >
            Learn more
          </ExternalDocsLink>
        }
        sidebarLabel={name.trim() || title}
        sidebarDescription={
          mode === "default" ? "Default environment" : "Environment"
        }
        sidebarIcon={<Layers className="h-4 w-4 text-muted-foreground" />}
        activeSection={activeSection}
        navItems={navItems}
        onActiveSectionChange={setActiveSection}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave && !isPending) handleSave();
        }}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave || isPending}>
              {isPending ? "Saving…" : "Save"}
            </Button>
          </>
        }
      >
        <div hidden={activeSection !== "general"} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="environment-name">
              Name <span className="text-destructive">*</span>
            </Label>
            <Input
              id="environment-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Production"
              maxLength={50}
              disabled={isPending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="environment-description">Description</Label>
            <Textarea
              id="environment-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={500}
              className="min-h-20"
              disabled={isPending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="environment-namespace">Namespace</Label>
            <Select
              value={
                trimmedNamespace === ""
                  ? NAMESPACE_DEFAULT_VALUE
                  : trimmedNamespace
              }
              onValueChange={(value) => {
                setNamespace(value === NAMESPACE_DEFAULT_VALUE ? "" : value);
                setShowConfirm(false);
              }}
              disabled={isPending}
            >
              <SelectTrigger id="environment-namespace" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NAMESPACE_DEFAULT_VALUE}>
                  {runtimeEnabled && orchestratorNamespace
                    ? `Use default (${orchestratorNamespace})`
                    : "Use default"}
                </SelectItem>
                {namespaceOptions.map((ns) => (
                  <SelectItem key={ns} value={ns}>
                    {ns}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Accordion type="single" collapsible className="border-t">
            <AccordionItem value="advanced">
              <AccordionTrigger className="hover:no-underline">
                Advanced
              </AccordionTrigger>
              <AccordionContent className="space-y-4 pb-4">
                <div className="space-y-2">
                  <Label htmlFor="environment-validation-regex">
                    Validation rule
                  </Label>
                  <FieldDescription>
                    Allowlist regular expression: config values entered when
                    installing into this environment are accepted only if they
                    match. Leave empty to disable. To block a substring (e.g.{" "}
                    <code>prod</code>), use a negative lookahead like{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">
                      ^(?!.*(prod|production)).*$
                    </code>
                    .
                  </FieldDescription>
                  <Input
                    id="environment-validation-regex"
                    value={validationRegex}
                    onChange={(e) => setValidationRegex(e.target.value)}
                    placeholder="^(?!.*(prod|production)).*$"
                    className="font-mono"
                    disabled={isPending}
                    aria-invalid={validationRegexError ? true : undefined}
                  />
                  {validationRegexError && (
                    <p className="text-xs text-destructive">
                      {validationRegexError}
                    </p>
                  )}
                </div>
                {runtimeEnabled && (
                  <div className="space-y-2">
                    <Label htmlFor="environment-trusted-registries">
                      Trusted image registries
                    </Label>
                    <FieldDescription>
                      List of trusted Docker image registries. Any MCP server
                      whose image isn't on this list is held for admin approval
                      before it can be installed. Leave empty to allow any
                      image.
                    </FieldDescription>
                    <div className="flex gap-2">
                      <Input
                        id="environment-trusted-registries"
                        value={registryDraft}
                        onChange={(e) => {
                          setRegistryDraft(e.target.value);
                          setRegistryError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addTrustedRegistry();
                          }
                        }}
                        placeholder="ghcr.io/acme"
                        className="font-mono"
                        disabled={isPending}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={addTrustedRegistry}
                        disabled={isPending || registryDraft.trim() === ""}
                      >
                        <Plus className="h-4 w-4" />
                        Add
                      </Button>
                    </div>
                    {registryError && (
                      <p className="text-xs text-destructive">
                        {registryError}
                      </p>
                    )}
                    {trustedImageRegistries.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {trustedImageRegistries.map((registry) => (
                          <Badge
                            key={registry}
                            variant="secondary"
                            className="gap-1 font-mono"
                          >
                            {registry}
                            <UnstyledButton
                              type="button"
                              onClick={() => removeTrustedRegistry(registry)}
                              disabled={isPending}
                              aria-label={`Remove ${registry}`}
                              className="rounded-full text-muted-foreground hover:text-foreground"
                            >
                              <X className="h-3 w-3" />
                            </UnstyledButton>
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {mode !== "default" && (
                  <ProfileLabels
                    ref={labelsRef}
                    labels={labels}
                    onLabelsChange={setLabels}
                  />
                )}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          {/* Only a saved environment has an id to hang grants on. The Default
              environment is org configuration rather than a row, and is open to
              all. */}
          {mode === "edit" && environment && (
            <ResourceAccessSection
              resource="environment"
              id={environment.id}
              labels={environment.labels}
              registerSave={registerPermissionsSave}
            />
          )}
        </div>
        <div hidden={activeSection !== "egress"} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Configure outbound network access for workloads in this environment.
          </p>
          <NetworkPolicyFields
            egressMode={egressMode}
            setEgressMode={(value) => {
              setEgressMode(value);
              setEgressDirty(true);
            }}
            domainPreset={domainPreset}
            setDomainPreset={(value) => {
              setDomainPreset(value);
              setEgressDirty(true);
            }}
            allowedDomainsText={allowedDomainsText}
            setAllowedDomainsText={(value) => {
              setAllowedDomainsText(value);
              setEgressDirty(true);
            }}
            allowedCidrsText={allowedCidrsText}
            setAllowedCidrsText={(value) => {
              setAllowedCidrsText(value);
              setEgressDirty(true);
            }}
            supportsFqdn={supportsFqdn}
            enforcementStatus={
              capabilities?.networkPolicy.enforcementStatus ?? null
            }
            baselineLoaded={egressBaselineLoaded}
            disabled={isPending || !egressBaselineLoaded}
          />
        </div>
      </TabbedDialogShell>
      {showConfirm ? (
        <ReinstallConfirmDialog
          mode="auto"
          affectedServerCount={environment?.assignedCatalogCount ?? 0}
          isSubmitting={isPending}
          onCancel={() => {
            setShowConfirm(false);
            // The folders' dialog waits again for its own confirmation.
            if (afterSave.current) ranFolders({ state: "idle" });
            afterSave.current = undefined;
          }}
          onConfirm={() => {
            const after = afterSave.current;
            afterSave.current = undefined;
            void doSave(after);
          }}
        />
      ) : null}
      {folders ? (
        <EnvironmentFoldersDialog
          open
          {...(mode === "edit" && environment
            ? { from: environment.name }
            : {})}
          name={trimmedName}
          preview={folders.preview}
          run={folders.run}
          onCancel={() => {
            asking.current += 1;
            setFolders(null);
          }}
          onConfirm={saveFollowed}
          onDone={() => {
            const done = folders.run.state !== "failed";
            setFolders(null);
            if (done) onOpenChange(false);
          }}
        />
      ) : null}
    </>
  );
}

type EnvironmentDialogSection = "general" | "egress";

/** What a save the folders' dialog follows reports to it. */
type SaveFollowUp = {
  onSaved: () => void | Promise<void>;
  onFailed: (reason: string) => void;
};

function formatEgressMode(mode: EgressMode) {
  return EGRESS_MODE_LABELS[mode];
}

function formatPolicySummary(policy: NetworkPolicy) {
  if (policy.egressMode === "off") return "No outbound egress";
  if (policy.egressMode === "unrestricted")
    return policy.allowedCidrs.length > 0
      ? `${policy.allowedCidrs.length} CIDR exception${policy.allowedCidrs.length === 1 ? "" : "s"}`
      : "Private ranges blocked in-cluster";

  const parts: string[] = [];
  if (policy.domainPreset !== "none") {
    parts.push(
      policy.domainPreset === "common_dependencies"
        ? "Common dependencies"
        : "Package managers",
    );
  }
  if (policy.allowedDomains.length > 0) {
    parts.push(`${policy.allowedDomains.length} domain rules`);
  }
  if (policy.allowedCidrs.length > 0) {
    parts.push(`${policy.allowedCidrs.length} CIDR rules`);
  }
  return parts.length > 0 ? parts.join(", ") : "No egress rules";
}

// The sidebar warning links here. The probe that runs after each Helm install
// and upgrade saw a pod under a deny-all policy still reach the cluster, so
// every NetworkPolicy, including the built-in egress rules that apply with
// nothing configured, is created and then ignored.
function NetworkRulesIgnoredBanner() {
  return (
    <Alert variant="warning">
      <TriangleAlert className="h-4 w-4" />
      <AlertTitle>Environments network policy not enforced</AlertTitle>
      <AlertDescription className="block leading-6">
        Your Kubernetes cluster doesn't enforce NetworkPolicy, so MCP servers,
        agents and code sandboxes can reach any address. The{" "}
        <ExternalDocsLink
          href={BUILT_IN_POLICY_DOCS_URL}
          className="underline"
          showIcon={false}
        >
          built-in default policy
        </ExternalDocsLink>{" "}
        doesn't apply either.{" "}
        <ExternalDocsLink
          href={NETWORK_ENFORCEMENT_DOCS_URL}
          className="underline"
          showIcon={false}
        >
          How to turn it on
        </ExternalDocsLink>
      </AlertDescription>
    </Alert>
  );
}
