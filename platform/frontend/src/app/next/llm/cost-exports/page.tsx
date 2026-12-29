"use client";

import { DocsPage, getDocsUrl, type Permissions } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Pause, Play, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { configureStep } from "@/app/llm/(costs)/cost-exports/_parts/configure-step";
import { CostExportDialog } from "@/app/llm/(costs)/cost-exports/_parts/cost-export-dialog";
import {
  type Health,
  HEALTH_ORDER,
  healthOf,
  isRunning,
} from "@/app/llm/(costs)/cost-exports/_parts/cost-export-health.utils";
import { useNow } from "@/app/llm/(costs)/cost-exports/_parts/use-now";
import { BlobProviderDialog } from "@/app/settings/blob-providers/_parts/blob-provider-dialog";
import { blobProviderLocation } from "@/components/blob-provider-logo";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableSelectAll,
  Th,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { type BlobProvider, useBlobProviders } from "@/lib/blob-provider.query";
import { reportBulkOutcome, runBulkAction } from "@/lib/bulk-action";
import {
  type CostExport,
  costExportKeys,
  deleteCostExport,
  setCostExportEnabled,
  useCostExports,
  useDeleteCostExport,
  useRunCostExport,
} from "@/lib/cost-export.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRouter } from "@/lib/navigation";
import {
  COST_EXPORTS_HREF,
  CostManagementPage,
} from "../_parts/cost-management-page";
import {
  EXPORT_COLUMN,
  ExportRow,
  type ExportRowData,
  HEALTH_LABELS,
} from "./_parts/export-row";
import { ExportSetup } from "./_parts/export-setup";

/**
 * /next: Cost Management's FinOps Export, cost and usage files written to
 * a bucket on a schedule. Failing exports come first. Before the first
 * export the page lists the steps to one.
 */
export default function NextCostExportsPage() {
  const queryClient = useQueryClient();
  const router = useRouter();
  const now = useNow();
  const exportsQuery = useCostExports();
  const exports = exportsQuery.data ?? EMPTY;
  const { data: providers = EMPTY, isSuccess: providersLoaded } =
    useBlobProviders();
  const canCreate = useHasPermissions(CREATE);
  const { data: canUpdate } = useHasPermissions(UPDATE);
  const { data: canDelete } = useHasPermissions(DELETE);
  const canAddProvider = useHasPermissions(ADD_PROVIDER);
  const step = configureStep({
    canSchedule: canCreate.isPending ? undefined : canCreate.data,
    canAddProvider: canAddProvider.isPending ? undefined : canAddProvider.data,
    providerCount: providersLoaded ? providers.length : undefined,
  });
  const remove = useDeleteCostExport();
  const run = useRunCostExport();

  // ===== Dialogs =====
  const [editing, setEditing] = useState<CostExport | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [initialProviderId, setInitialProviderId] = useState<string | null>(
    null,
  );
  const [providerDialogOpen, setProviderDialogOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<BlobProvider | null>(
    null,
  );
  const [deleting, setDeleting] = useState<CostExport | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const openSchedule = (providerId: string | null = null) => {
    setEditing(null);
    setInitialProviderId(providerId);
    setDialogOpen(true);
  };
  const openProvider = (provider: BlobProvider | null) => {
    setEditingProvider(provider);
    setProviderDialogOpen(true);
  };

  // ===== URL =====
  const { searchParams, setFilters, pageIndex, pageSize, setPagination } =
    useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const status = (searchParams.get("status") || ALL) as Health | typeof ALL;
  const destination = searchParams.get("destination") || ALL;
  const filtered =
    Boolean(search.trim()) || status !== ALL || destination !== ALL;
  const clearFilters = () =>
    setFilters({ search: null, status: null, destination: null });

  // `?new=1&blobProviderId=…` (from a blob provider's menu) opens a new
  // export with that destination picked, then leaves the URL.
  useEffect(() => {
    if (searchParams.get("new") !== "1") return;
    setEditing(null);
    setInitialProviderId(searchParams.get("blobProviderId"));
    setDialogOpen(true);
    router.replace(COST_EXPORTS_HREF, { scroll: false });
  }, [searchParams, router]);

  // ===== Rows =====
  const providerById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  );
  // Failing first, paused last, then by name.
  const rows: ExportRowData[] = useMemo(
    () =>
      exports
        .map((costExport) => ({
          costExport,
          health: healthOf(costExport),
          provider: providerById.get(costExport.blobProviderId),
        }))
        .sort(
          (a, b) =>
            HEALTH_ORDER.indexOf(a.health) - HEALTH_ORDER.indexOf(b.health) ||
            a.costExport.name.localeCompare(b.costExport.name),
        ),
    [exports, providerById],
  );
  const term = search.trim().toLowerCase();
  const shown = rows.filter(
    (row) =>
      (status === ALL || row.health === status) &&
      (destination === ALL || row.costExport.blobProviderId === destination) &&
      (!term ||
        [
          row.costExport.name,
          row.costExport.blobProviderName,
          row.costExport.pathPrefix,
          row.provider ? blobProviderLocation(row.provider).uri : "",
        ].some((field) => field.toLowerCase().includes(term))),
  );
  const pageRows = shown.slice(
    pageIndex * pageSize,
    (pageIndex + 1) * pageSize,
  );
  const counts: Record<Health, number> = {
    failing: 0,
    waiting: 0,
    healthy: 0,
    paused: 0,
  };
  for (const row of rows) counts[row.health] += 1;
  // Only destinations some export writes to.
  const destinations = providers.filter((provider) =>
    exports.some((each) => each.blobProviderId === provider.id),
  );
  const categories: FilterCategory[] = [
    {
      id: "status",
      label: "Status",
      summary: status === ALL ? "Any" : HEALTH_LABELS[status],
      active: status !== ALL,
      onClear: () => setFilters({ status: null }),
      panel: (
        <FilterSingleChoice
          value={status}
          onChange={(value) =>
            setFilters({ status: value === ALL ? null : value })
          }
          options={[
            { value: ALL, label: "Any", hint: String(rows.length) },
            ...HEALTH_ORDER.map((health) => ({
              value: health,
              label: HEALTH_LABELS[health],
              hint: String(counts[health]),
            })),
          ]}
        />
      ),
    },
    {
      id: "destination",
      label: "Destination",
      summary:
        destinations.find((provider) => provider.id === destination)?.name ??
        "Any",
      active: destination !== ALL,
      onClear: () => setFilters({ destination: null }),
      panel: (
        <FilterSingleChoice
          value={destination}
          onChange={(value) =>
            setFilters({ destination: value === ALL ? null : value })
          }
          options={[
            { value: ALL, label: "Any" },
            ...destinations.map((provider) => ({
              value: provider.id,
              label: provider.name,
            })),
          ]}
        />
      ),
    },
  ];

  // ===== Selection =====
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const signature = `${search}|${status}|${destination}`;
  const [selectionFor, setSelectionFor] = useState(signature);
  if (selectionFor !== signature) {
    setSelectionFor(signature);
    setChecked(new Set());
  }
  const selected = shown
    .filter((row) => checked.has(row.costExport.id))
    .map((row) => row.costExport);
  const pageIds = pageRows.map((row) => row.costExport.id);
  const pageFullySelected =
    pageIds.length > 0 && pageIds.every((id) => checked.has(id));
  const toggle = (ids: string[], on: boolean) =>
    setChecked((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: costExportKeys.all });
  const setEnabled = async (targets: CostExport[], enabled: boolean) => {
    setBulkBusy(true);
    try {
      const outcome = await runBulkAction({
        items: targets,
        describe: (costExport) => costExport.name,
        run: (costExport) =>
          setCostExportEnabled({ id: costExport.id, enabled }),
      });
      await refresh();
      reportBulkOutcome({
        outcome,
        verb: enabled ? "Resumed" : "Paused",
        failureVerb: enabled ? "resume" : "pause",
        noun: "cost export",
      });
      if (outcome.failed.length === 0) setChecked(new Set());
    } finally {
      setBulkBusy(false);
    }
  };

  const updateReason = canUpdate ? undefined : NO_UPDATE_REASON;
  const removeReason = canDelete ? undefined : NO_DELETE_REASON;
  const loaded = exportsQuery.isSuccess;
  const firstUse = loaded && exports.length === 0;

  const scheduleButton = canCreate.data ? (
    <Button type="button" variant="primary" onClick={() => openSchedule()}>
      <Plus />
      <span>Schedule export</span>
    </Button>
  ) : (
    <Tooltip content="You need permission to schedule exports">
      <Button type="button" variant="primary" aria-disabled>
        <Plus />
        <span>Schedule export</span>
      </Button>
    </Tooltip>
  );

  return (
    <CostManagementPage
      tab="exports"
      actions={
        <>
          <Button type="button" variant="ghost" asChild>
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
              Learn more
            </a>
          </Button>
          {/* Before the first export, the setup steps are the way in. */}
          {loaded && exports.length > 0 && scheduleButton}
        </>
      }
    >
      {exportsQuery.isLoadingError ? (
        <LoadError
          title="Couldn't load cost exports"
          error={exportsQuery.error}
          onRetry={() => void exportsQuery.refetch()}
        />
      ) : !loaded ? (
        <Skeleton className="h-64 w-full rounded-lg" />
      ) : firstUse ? (
        <ExportSetup
          step={step}
          onAddProvider={() => openProvider(null)}
          onSchedule={() =>
            step === "add-provider" ? openProvider(null) : openSchedule()
          }
        />
      ) : (
        <section aria-label="Cost exports" className="flex flex-col gap-3">
          <FilterBar
            search={{
              value: search,
              onChange: (value) => setFilters({ search: value || null }),
              placeholder: "Search cost exports",
            }}
            categories={categories}
            trailing={
              <SelectionBar
                count={selected.length}
                onClear={() => setChecked(new Set())}
                selectAllMatching={{
                  total: shown.length,
                  active: selected.length === shown.length,
                  pageFullySelected,
                  onSelectAll: () =>
                    toggle(
                      shown.map((row) => row.costExport.id),
                      true,
                    ),
                }}
              >
                <BulkAction
                  reason={updateReason}
                  disabled={bulkBusy}
                  onClick={() => void setEnabled(selected, false)}
                >
                  <Pause />
                  <span>Pause</span>
                </BulkAction>
                <BulkAction
                  reason={updateReason}
                  disabled={bulkBusy}
                  onClick={() => void setEnabled(selected, true)}
                >
                  <Play />
                  <span>Resume</span>
                </BulkAction>
                <BulkAction
                  destructive
                  reason={removeReason}
                  disabled={bulkBusy}
                  onClick={() => setBulkDeleting(true)}
                >
                  <Trash2 />
                  <span>Delete</span>
                </BulkAction>
              </SelectionBar>
            }
          />
          <TableCard>
            {pageRows.length > 0 ? (
              <Table>
                <TableHeader>
                  <Th>
                    <div className="flex items-center gap-2">
                      <TableSelectAll
                        label="Select all cost exports on this page"
                        checked={
                          pageFullySelected
                            ? true
                            : pageIds.some((id) => checked.has(id))
                              ? "indeterminate"
                              : false
                        }
                        anySelected={selected.length > 0}
                        onCheckedChange={(on) => toggle(pageIds, on)}
                      />
                      Name
                    </div>
                  </Th>
                  <Th className={EXPORT_COLUMN.destination}>Destination</Th>
                  <Th className={EXPORT_COLUMN.writtenThrough}>
                    Written through
                  </Th>
                  <Th className={EXPORT_COLUMN.nextFile}>Next file</Th>
                  <Th className={EXPORT_COLUMN.actions}>
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHeader>
                <TableBody>
                  {pageRows.map((row) => (
                    <ExportRow
                      key={row.costExport.id}
                      row={row}
                      now={now}
                      running={isRunning(
                        row.costExport,
                        run.isPending ? (run.variables ?? null) : null,
                      )}
                      checked={checked.has(row.costExport.id)}
                      anySelected={selected.length > 0}
                      reasons={{ update: updateReason, remove: removeReason }}
                      onCheck={(on) => toggle([row.costExport.id], on)}
                      onEdit={() => {
                        setEditing(row.costExport);
                        setDialogOpen(true);
                      }}
                      onRun={() => run.mutate(row.costExport.id)}
                      onSetEnabled={(enabled) =>
                        void setEnabled([row.costExport], enabled)
                      }
                      onFixDestination={
                        row.provider
                          ? () => openProvider(row.provider ?? null)
                          : undefined
                      }
                      onDelete={() => setDeleting(row.costExport)}
                    />
                  ))}
                </TableBody>
              </Table>
            ) : (
              filtered && (
                <TableEmpty
                  title="No cost exports match your filters"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              )
            )}
            <Pagination
              total={shown.length}
              pageIndex={pageIndex}
              pageSize={pageSize}
              onChange={setPagination}
              noun="cost exports"
            />
          </TableCard>
        </section>
      )}

      <BlobProviderDialog
        open={providerDialogOpen}
        onOpenChange={setProviderDialogOpen}
        provider={editingProvider}
        // This page only adds a provider when an export has none to write to.
        addHeading={{
          title: "First, add a blob provider",
          description: "Your cost and usage data is exported to it.",
        }}
        onSaved={(saved) => {
          // A fixed destination: the next tick (or Retry) picks it up.
          if (editingProvider) return;
          // Straight on to the export, with the new destination picked.
          openSchedule(saved.id);
        }}
      />
      <CostExportDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        costExport={editing}
        initialBlobProviderId={initialProviderId}
        onAddProvider={() => {
          setDialogOpen(false);
          openProvider(null);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "this export"}?`}
        description="It stops writing files. Files already written stay in the bucket."
        isPending={remove.isPending}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) });
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length} ${
          selected.length === 1 ? "cost export" : "cost exports"
        }?`}
        description="They stop writing files. Files already written stay in the bucket."
        isPending={bulkBusy}
        onConfirm={async () => {
          setBulkBusy(true);
          try {
            const outcome = await runBulkAction({
              items: selected,
              describe: (costExport) => costExport.name,
              run: (costExport) => deleteCostExport(costExport.id),
            });
            await refresh();
            reportBulkOutcome({
              outcome,
              verb: "Deleted",
              failureVerb: "delete",
              noun: "cost export",
            });
            if (outcome.failed.length === 0) setChecked(new Set());
          } finally {
            setBulkBusy(false);
            setBulkDeleting(false);
          }
        }}
      />
    </CostManagementPage>
  );
}

// ===

const ALL = "all";
const EMPTY: never[] = [];
const CREATE: Permissions = { costExport: ["create"], usage: ["read"] };
const UPDATE: Permissions = { costExport: ["update"], usage: ["read"] };
const DELETE: Permissions = { costExport: ["delete"] };
const ADD_PROVIDER: Permissions = { organizationSettings: ["update"] };
const NO_UPDATE_REASON = "You need permission to change cost exports";
const NO_DELETE_REASON = "You need permission to delete cost exports";
const DOCS_URL = getDocsUrl(
  DocsPage.PlatformCostExports,
  "schedule-exports-to-object-storage",
);

/** A bulk action, refused with its reason on hover when not allowed. */
function BulkAction({
  reason,
  destructive,
  disabled,
  onClick,
  children,
}: {
  reason: string | undefined;
  destructive?: boolean;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  if (reason) {
    return (
      <Tooltip content={reason}>
        <SelectionAction destructive={destructive} aria-disabled>
          {children}
        </SelectionAction>
      </Tooltip>
    );
  }
  return (
    <SelectionAction
      destructive={destructive}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </SelectionAction>
  );
}
