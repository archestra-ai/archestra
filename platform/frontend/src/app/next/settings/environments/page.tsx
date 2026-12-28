"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import {
  Boxes,
  Lock,
  MoreHorizontal,
  Plus,
  Server,
  Settings2,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { DeleteEnvironmentDialog } from "@/app/mcp/registry/_parts/delete-environment-dialog";
import {
  ENVIRONMENT_CREATE_PARAM,
  ENVIRONMENT_DEFAULT_VALUE,
  ENVIRONMENT_DEFAULTS_PARAM,
  ENVIRONMENT_EDIT_PARAM,
  ENVIRONMENT_SECTION_PARAM,
} from "@/app/mcp/registry/_parts/environment-edit-link";
import { formatPolicySummary } from "@/app/mcp/registry/_parts/environment-policy-summary";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { EGRESS_MODE_LABELS } from "@/components/network-policy-fields";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useFeature } from "@/lib/config/config.query";
import {
  useEnvironmentLabelKeys,
  useEnvironmentLabelValues,
} from "@/lib/entity-labels.query";
import {
  type EnvironmentWithAssignedCount,
  useBulkDeleteEnvironments,
  useEnvironments,
  useK8sCapabilities,
} from "@/lib/environment.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { parseLabelsParam } from "@/lib/labels-param";
import { useRouter } from "@/lib/navigation";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { ENVIRONMENTS_HREF, environmentHref } from "./_parts/links";
import { ResourceDefaultsDialog } from "./_parts/resource-defaults-dialog";
import { WorkloadPlacementDialog } from "./_parts/workload-placement-dialog";

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  placement: "hidden @[46rem]:table-cell w-[152px]",
  namespace: "hidden @[39rem]:table-cell w-[144px]",
  egress: "hidden @[30rem]:table-cell w-[176px]",
};

type EgressFilter = NetworkPolicy["egressMode"] | "all";

const EGRESS_OPTIONS: { value: EgressFilter; label: string }[] = [
  { value: "all", label: "Any egress" },
  { value: "unrestricted", label: EGRESS_MODE_LABELS.unrestricted },
  { value: "restricted", label: EGRESS_MODE_LABELS.restricted },
  { value: "off", label: EGRESS_MODE_LABELS.off },
];

/**
 * Environments: where MCP servers, agents and gateways run, with their
 * namespace, network egress and who may deploy there. The organization's
 * Default environment leads the list. Each row opens the environment's
 * page, where it is edited in place.
 */
export default function NextEnvironmentsPage() {
  const router = useRouter();
  const { data: canEdit } = useHasPermissions({ environment: ["update"] });
  const { data: canCreate } = useHasPermissions({ environment: ["create"] });
  const { data: canDelete } = useHasPermissions({ environment: ["delete"] });
  const query = useEnvironments();
  const environments = useMemo(
    () => query.data?.environments ?? [],
    [query.data?.environments],
  );
  const defaultEnvironment = useDefaultEnvironment();
  const nodePlacements = useFeature("nodePlacements") ?? [];
  const showPlacement =
    nodePlacements.length > 0 ||
    environments.some((environment) => environment.placement);
  const { data: capabilities } = useK8sCapabilities(canEdit === true);
  const iacManagedLabel = useIacManagedLabel();

  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });

  // Links to the old dialogs (`?edit=<id>`, `?create`) open the pages that
  // replaced them.
  const editParam = searchParams.get(ENVIRONMENT_EDIT_PARAM);
  const createParam = searchParams.has(ENVIRONMENT_CREATE_PARAM);
  const sectionParam = searchParams.get(ENVIRONMENT_SECTION_PARAM);
  useEffect(() => {
    if (editParam)
      router.replace(
        environmentHref(
          editParam,
          sectionParam === "egress" ? "egress" : undefined,
        ),
      );
    else if (createParam) router.replace(`${ENVIRONMENTS_HREF}/new`);
  }, [editParam, createParam, sectionParam, router]);

  const search = searchParams.get("search") ?? "";
  const egressParam = searchParams.get("egress");
  const egress: EgressFilter = EGRESS_OPTIONS.some(
    (option) => option.value === egressParam,
  )
    ? (egressParam as EgressFilter)
    : "all";
  const labels = searchParams.get("labels") || undefined;
  const filtered = Boolean(search.trim() || egress !== "all" || labels);

  const rows: Row[] = useMemo(() => {
    const all: Row[] = [
      {
        kind: "default",
        id: ENVIRONMENT_DEFAULT_VALUE,
        name: defaultEnvironment.name,
        description: defaultEnvironment.description,
        namespace: defaultEnvironment.namespace,
        networkPolicy: defaultEnvironment.networkPolicy,
      },
      ...environments.map((environment) => ({
        ...environment,
        kind: "environment" as const,
      })),
    ];
    const term = search.trim().toLowerCase();
    const picked = parseLabelsParam(labels ?? null);
    return all.filter((row) => {
      // The Default environment has no labels, so a label filter drops it.
      if (
        picked &&
        !(
          row.kind === "environment" &&
          Object.entries(picked).every(([key, values]) =>
            row.labels.some(
              (label) => label.key === key && values.includes(label.value),
            ),
          )
        )
      )
        return false;
      if (
        term &&
        !row.name.toLowerCase().includes(term) &&
        !row.namespace?.toLowerCase().includes(term)
      )
        return false;
      // An environment without its own policy follows the Default's.
      const mode =
        row.networkPolicy?.egressMode ??
        defaultEnvironment.networkPolicy?.egressMode ??
        "unrestricted";
      return egress === "all" || mode === egress;
    });
  }, [defaultEnvironment, environments, search, labels, egress]);

  const deletable = (row: Row) =>
    row.kind === "environment" &&
    !row.builtIn &&
    row.assignedCatalogCount === 0 &&
    !iacManagedLockReason(row.labels, iacManagedLabel);
  const selection = useBulkSelection({
    rows,
    getId: (row) => row.id,
    canSelect: deletable,
    filterSignature: `${search}|${egress}|${labels ?? ""}`,
    matchDescription: "can be deleted",
  });
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const anySelected = selection.selected.length > 0;
  const selectablePage = pageRows.filter(deletable);
  const pageAllSelected =
    selectablePage.length > 0 &&
    selectablePage.every((row) => selection.rowSelection[row.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  const selected = selection.selected.filter(
    (row): row is EnvironmentRow => row.kind === "environment",
  );

  const bulkDelete = useBulkDeleteEnvironments();
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [deleting, setDeleting] = useState<EnvironmentRow | null>(null);
  const resourceDefaultsOpen =
    canEdit === true &&
    environments.length > 0 &&
    searchParams.has(ENVIRONMENT_DEFAULTS_PARAM);
  const setResourceDefaultsOpen = (open: boolean) =>
    updateQueryParams({ [ENVIRONMENT_DEFAULTS_PARAM]: open ? "1" : null });
  // Shown when the deployment gives a choice: a node pool, or a second
  // namespace besides the platform's own.
  const workloadNamespaces = useFeature("workloadNamespaces") ?? [];
  const offersWorkloadPlacement =
    nodePlacements.length > 0 || workloadNamespaces.length > 1;
  const [workloadPlacementOpen, setWorkloadPlacementOpen] = useState(false);

  const egressCategory: FilterCategory = {
    id: "egress",
    label: "Network egress",
    summary:
      EGRESS_OPTIONS.find((option) => option.value === egress)?.label ??
      "Any egress",
    active: egress !== "all",
    onClear: () => updateQueryParams({ egress: null, page: null }),
    panel: (
      <FilterSingleChoice
        options={EGRESS_OPTIONS}
        value={egress}
        onChange={(value) =>
          updateQueryParams({
            egress: value === "all" ? null : value,
            page: null,
          })
        }
      />
    ),
  };
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    onChange: (value) => updateQueryParams({ labels: value, page: null }),
    useLabelKeys: useEnvironmentLabelKeys,
    useLabelValues: useEnvironmentLabelValues,
  });
  const clearFilters = () =>
    updateQueryParams({ search: null, egress: null, labels: null, page: null });

  const loading = query.isPending && query.fetchStatus !== "idle";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Environments"
        actions={
          <>
            {/* With no environment to choose, everything lands in Default. */}
            {environments.length > 0 && (
              <Tooltip content="Where new resources land">
                <Button
                  type="button"
                  icon
                  aria-label="Where new resources land"
                  aria-disabled={canEdit !== true || undefined}
                  onClick={() => {
                    if (canEdit === true) setResourceDefaultsOpen(true);
                  }}
                >
                  <Settings2 />
                </Button>
              </Tooltip>
            )}
            {offersWorkloadPlacement && (
              <Tooltip content="Where pods run">
                <Button
                  type="button"
                  icon
                  aria-label="Where pods run"
                  aria-disabled={canEdit !== true || undefined}
                  onClick={() => {
                    if (canEdit === true) setWorkloadPlacementOpen(true);
                  }}
                >
                  <Server />
                </Button>
              </Tooltip>
            )}
            <ResourceListActions resource="environment" />
            <Tooltip
              content={
                canCreate === false
                  ? "You don't have permission to add environments"
                  : null
              }
            >
              <Button
                type="button"
                variant="primary"
                aria-disabled={canCreate === false || undefined}
                onClick={() => {
                  if (canCreate !== false)
                    router.push(`${ENVIRONMENTS_HREF}/new`);
                }}
              >
                <Plus aria-hidden />
                Add environment
              </Button>
            </Tooltip>
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {capabilities?.networkPolicy?.enforcementStatus ===
          "verified-not-enforced" && (
          <Notice tone="warning" title="Network rules aren't enforced">
            Your cluster doesn't enforce NetworkPolicy, so MCP servers, agents
            and code sandboxes can reach any address, whatever the{" "}
            <DocsLink href={BUILT_IN_POLICY_DOCS_URL}>default policy</DocsLink>{" "}
            says.{" "}
            <DocsLink href={NETWORK_ENFORCEMENT_DOCS_URL}>
              How to turn it on
            </DocsLink>
          </Notice>
        )}
        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load environments"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search by name or namespace",
              }}
              categories={[egressCategory, labelsCategory]}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    destructive
                    disabled={canDelete !== true || bulkDelete.isPending}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Delete</span>
                  </SelectionAction>
                </SelectionBar>
              }
            />
            <TableCard aria-busy={loading || undefined}>
              {!loading && rows.length === 0 ? (
                <TableEmpty
                  title="No environments match your filters"
                  description="Try another search or filter."
                  action={
                    filtered && (
                      <Button type="button" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    )
                  }
                />
              ) : (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all environments on this page"
                          checked={pageAllSelected}
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            select(
                              selectablePage.map((row) => row.id),
                              on,
                            )
                          }
                        />
                        <span>Name</span>
                      </div>
                    </Th>
                    <Th className={COLUMN.namespace}>Namespace</Th>
                    {showPlacement && (
                      <Th className={COLUMN.placement}>Node pool</Th>
                    )}
                    <Th className={COLUMN.egress}>Network egress</Th>
                    <Th className="w-[56px]">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {loading
                      ? [0, 1, 2].map((index) => (
                          <Tr key={index}>
                            <Td>
                              <div className="flex items-center gap-2">
                                <Skeleton className="size-7" />
                                <Skeleton className="h-4 w-40" />
                              </div>
                            </Td>
                            <Td className={COLUMN.namespace} />
                            {showPlacement && (
                              <Td className={COLUMN.placement} />
                            )}
                            <Td className={COLUMN.egress} />
                            <Td />
                          </Tr>
                        ))
                      : pageRows.map((row) => (
                          <EnvironmentTableRow
                            key={row.id}
                            row={row}
                            showPlacement={showPlacement}
                            checked={!!selection.rowSelection[row.id]}
                            anySelected={anySelected}
                            onCheck={
                              deletable(row)
                                ? (on) => select([row.id], on)
                                : undefined
                            }
                            canDelete={canDelete === true}
                            lockedReason={
                              row.kind === "environment"
                                ? iacManagedLockReason(
                                    row.labels,
                                    iacManagedLabel,
                                  )
                                : undefined
                            }
                            onDelete={() =>
                              row.kind === "environment" && setDeleting(row)
                            }
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
              <Pagination
                total={rows.length}
                pageIndex={shownPage}
                pageSize={pageSize}
                noun="environments"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      <WorkloadPlacementDialog
        open={workloadPlacementOpen}
        onOpenChange={setWorkloadPlacementOpen}
      />
      <ResourceDefaultsDialog
        open={resourceDefaultsOpen}
        onOpenChange={setResourceDefaultsOpen}
        canEdit={canEdit === true}
      />
      {deleting && (
        <DeleteEnvironmentDialog
          key={deleting.id}
          target={deleting}
          onClose={() => setDeleting(null)}
        />
      )}
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 environment" : `${selected.length} environments`}?`}
        description={`Resources in them move to ${defaultEnvironment.name}.`}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "environment",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      />
    </div>
  );
}

// === Internal helpers

type NetworkPolicy = NonNullable<EnvironmentWithAssignedCount["networkPolicy"]>;

type EnvironmentRow = EnvironmentWithAssignedCount & { kind: "environment" };

/** The Default environment is the organization's, not a row of its own. */
type Row =
  | {
      kind: "default";
      id: string;
      name: string;
      description: string | null;
      namespace: string | null;
      networkPolicy: NetworkPolicy | null;
    }
  | EnvironmentRow;

function EnvironmentTableRow({
  row,
  showPlacement,
  checked,
  anySelected,
  onCheck,
  canDelete,
  lockedReason,
  onDelete,
}: {
  row: Row;
  /** The Node pool column, shown once any pool is declared or in use. */
  showPlacement: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck?: (on: boolean) => void;
  canDelete: boolean;
  lockedReason: string | undefined;
  onDelete: () => void;
}) {
  const labels =
    row.kind === "environment"
      ? row.labels.map((label) => `${label.key}: ${label.value}`).join(", ")
      : "";
  const deleteReason =
    lockedReason ??
    (row.kind === "environment" && row.builtIn
      ? "Runs the built-in SRE agent, so it can't be deleted"
      : canDelete
        ? null
        : "Your role can't delete environments");
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={
              <Boxes aria-hidden className="size-4 text-muted-foreground" />
            }
            label={`Select ${row.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
            disabledReason={
              row.kind === "default"
                ? "The Default environment can't be deleted"
                : row.builtIn
                  ? "Runs the built-in SRE agent, so it can't be deleted"
                  : lockedReason
                    ? lockedReason
                    : "Move its MCP servers out before deleting it"
            }
          />
          <Link
            href={environmentHref(row.id)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Truncate className="font-medium text-strong">{row.name}</Truncate>
            {(labels || row.description) && (
              <Truncate className="text-xs text-muted-foreground">
                {labels || row.description}
              </Truncate>
            )}
          </Link>
          {row.kind === "default" && row.name !== "Default" && (
            <Chip>Default</Chip>
          )}
          {row.kind === "environment" && row.builtIn && <Chip>Built in</Chip>}
          {lockedReason && (
            <Tooltip content={lockedReason}>
              <Lock
                aria-label="Managed as code"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            </Tooltip>
          )}
        </div>
      </Td>
      <Td className={COLUMN.namespace}>
        <NamespaceCell namespace={row.namespace} />
      </Td>
      {showPlacement && (
        <Td className={COLUMN.placement}>
          <PlacementCell
            placement={row.kind === "environment" ? row.placement : null}
          />
        </Td>
      )}
      <Td className={COLUMN.egress}>
        <EgressCell policy={row.networkPolicy} />
      </Td>
      <Td actions className="pr-4">
        {row.kind === "environment" && (
          <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label={`Actions for ${row.name}`}
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={deleteReason}
                  onSelect={onDelete}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        )}
      </Td>
    </Tr>
  );
}

/**
 * The environment's namespace. Without one, pods run in the orchestrator's
 * namespace, shown muted when the Kubernetes runtime is on.
 */
function NamespaceCell({ namespace }: { namespace: string | null }) {
  const runtimeEnabled = useFeature("orchestratorK8sRuntime");
  const orchestratorNamespace = useFeature("orchestratorK8sNamespace");
  if (namespace)
    return <Truncate className="font-mono text-xs">{namespace}</Truncate>;
  if (runtimeEnabled && orchestratorNamespace)
    return (
      <Truncate className="font-mono text-xs text-muted-foreground">
        {orchestratorNamespace}
      </Truncate>
    );
  return <span className="text-muted-foreground">None</span>;
}

/**
 * The environment's node pool. One the deployment no longer declares is
 * marked: runs and MCP servers there are refused until it is changed.
 */
function PlacementCell({ placement }: { placement: string | null }) {
  const nodePlacements = useFeature("nodePlacements") ?? [];
  if (!placement)
    return <span className="text-muted-foreground">Organization default</span>;
  const available = nodePlacements.some(({ name }) => name === placement);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Truncate className="font-mono text-xs">{placement}</Truncate>
      {!available && (
        <Tooltip content="Not available: this deployment no longer has this node pool. Agent runs and MCP servers here are refused until you choose another.">
          <TriangleAlert
            aria-label="Not available"
            className="size-3.5 shrink-0 text-warning-icon"
          />
        </Tooltip>
      )}
    </div>
  );
}

function EgressCell({ policy }: { policy: NetworkPolicy | null }) {
  if (!policy)
    return (
      <DocsLink href={BUILT_IN_POLICY_DOCS_URL} muted>
        Built-in policy
      </DocsLink>
    );
  return (
    <div className="min-w-0">
      <Truncate>{EGRESS_MODE_LABELS[policy.egressMode]}</Truncate>
      <Truncate className="text-xs text-muted-foreground">
        {formatPolicySummary(policy)}
      </Truncate>
    </div>
  );
}

function DocsLink({
  href,
  muted = false,
  children,
}: {
  href: string;
  muted?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "underline underline-offset-2",
        muted && "text-muted-foreground decoration-dotted",
      )}
    >
      {children}
    </Link>
  );
}

const BUILT_IN_POLICY_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "built-in-default-policy",
);
const NETWORK_ENFORCEMENT_DOCS_URL = getDocsUrl(
  DocsPage.PlatformDeploymentNetworking,
  "enforce-workload-egress",
);
