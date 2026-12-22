"use client";

import {
  RESOURCE_ACCESS_RELATIONS,
  type ResourceAccessRelation,
} from "@archestra/shared";
import {
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  Plus,
  Puzzle,
  Trash2,
  UserPlus,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolvePluginInstallSelection } from "@/app/plugins/_parts/plugin-page-config";
import {
  pluginRepository,
  PluginSourceGlyph,
} from "@/app/plugins/_parts/plugin-source-icon";
import { BulkResourceAccessDialog } from "@/components/bulk-resource-access-dialog";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button, PlainButton } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterMultiChoice,
  FilterSingleChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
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
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useStatusFilterCategory } from "@/components/list-filters/status-filter";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import { serializeAccess } from "@/components/resource-access-params";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import {
  usePluginLabelKeys,
  usePluginLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useRouter } from "@/lib/navigation";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import {
  type PluginListItem,
  usePlugins,
  useRestorePlugins,
} from "@/lib/plugins/plugin.query";
import { repositoryLabel } from "@/lib/skills/skill-source";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  DeletePluginsDialog,
  PermanentlyDeletePluginsDialog,
} from "./_parts/delete-plugins-dialogs";
import { pluginHref, useRememberPluginOrder } from "./_parts/list-order";
import { PluginInstallDialog } from "./_parts/plugin-install-dialog";
import {
  clearedFilterParams,
  filterPlugins,
  pageOf,
  pluginRepositories,
  selectRows,
} from "./_parts/plugin-list-model";
import {
  clientLabel,
  PLUGIN_CLIENTS,
  PluginClientName,
  PluginPlatformMarks,
  PluginSourceCell,
} from "./_parts/plugin-marks";

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * about 200px: the platforms go first, then when it changed, then where it
 * comes from, then the client.
 */
const COLUMN = {
  client: "hidden @lg:table-cell",
  source: "hidden @2xl:table-cell",
  updated: "hidden @[47.75rem]:table-cell",
  platforms: "hidden @4xl:table-cell",
};

type AccessOptionId = "mine" | "shared" | "others";
const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  mine: { label: "Mine", relations: ["mine"] },
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
};
const ACCESS_OPTION_IDS: AccessOptionId[] = ["mine", "shared", "others"];

const PLATFORM_LABELS: Record<string, string> = {
  all: "All platforms",
  posix: "macOS and Linux",
  windows: "Windows",
};
const SOURCE_LABELS: Record<string, string> = {
  all: "All sources",
  github: "Git repository",
  manual: "Written here",
};

/** /next: every plugin the reader can see, in one table. */
export default function NextPluginsPage() {
  const router = useRouter();
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const searchValue = searchParams.get("search") ?? "";
  const search = searchValue.trim().toLowerCase();
  const client = searchParams.get("client") ?? "all";
  const platform = searchParams.get("platform") ?? "all";
  const source = searchParams.get("source") ?? "all";
  const sourceRepo = searchParams.get("sourceRepo") ?? "";
  const labels = searchParams.get("labels") || undefined;
  const scope = useScopeFilterParams();
  const accessRelations = scope.access ?? [];
  // A filter change starts the list from its first page.
  const setFilters = (params: Record<string, string | null>) =>
    updateQueryParams({ ...params, page: null });

  // The deleted view lists the trash, for a reader who manages every plugin
  // (`plugin:update` at `*`, the grant the API asks for). No list is asked
  // for until it is known which one this reader gets.
  const isDeletedRequested = searchParams.get("status") === "deleted";
  const manageAll = useHasPermissions({ plugin: ["update"] }, "*");
  const isDeletedView = isDeletedRequested && manageAll.data === true;
  const isDeletedViewUndecided = isDeletedRequested && manageAll.isPending;

  const query = usePlugins(!isDeletedViewUndecided, {
    labels,
    // The trash is every deleted plugin: "Mine, Shared with me" would leave
    // out the ones other people deleted.
    ...(isDeletedView
      ? {}
      : {
          access: scope.access,
          sharedWith: scope.sharedWith,
          owner: scope.owner,
        }),
    status: isDeletedView ? "deleted" : undefined,
  });
  const plugins = query.data ?? [];

  // ===== Search, filters and sort =====
  const [descending, setDescending] = useState(false);
  const visible = filterPlugins({
    plugins,
    filters: { search, client, platform, source, sourceRepo },
    descending,
  });
  const page = pageOf({ rows: visible, pageIndex, pageSize });
  const rows = page.rows;
  const repositories = pluginRepositories(plugins, sourceRepo);
  const filterSignature = JSON.stringify({
    search,
    client,
    platform,
    source,
    sourceRepo,
    labels,
    access: scope.access,
    sharedWith: scope.sharedWith,
    owner: scope.owner,
    deleted: isDeletedView,
  });
  useRememberPluginOrder({
    filters: filterSignature,
    ids: isDeletedView ? [] : visible.map((plugin) => plugin.id),
    ready: query.isSuccess && !isDeletedView,
  });
  const filtered = Boolean(
    search ||
    client !== "all" ||
    platform !== "all" ||
    source !== "all" ||
    sourceRepo ||
    labels ||
    scope.hasActiveScopeFilters ||
    // An empty trash is not "no plugins yet".
    isDeletedRequested,
  );
  const clearFilters = () => updateQueryParams(clearedFilterParams());

  // ===== Who can do what =====
  const { data: grants } = useScopedCapabilities();
  const can = (
    action: "use" | "update" | "delete" | "manage-permissions",
    id: string,
  ) => holdsItemGrant({ grants, resource: "plugin", action, id });
  const iacLabel = useIacManagedLabel();
  const admin = useIsGlobalAdmin();
  const { data: readsEveryPlugin } = useHasPermissions(
    { plugin: ["read"] },
    "*",
  );
  const createPermission = useHasPermissions({ plugin: ["create"] });
  const canCreate = createPermission.isPending
    ? undefined
    : createPermission.data;

  // ===== Empty: the default view leaves out plugins only Admin access reaches =====
  const listIsEmpty =
    query.isSuccess && !query.isFetching && plugins.length === 0 && !filtered;
  const everyPlugin = usePlugins(listIsEmpty);
  const isCheckingForAnyPlugin =
    listIsEmpty && everyPlugin.isPending && everyPlugin.isFetching;
  const hasNoPlugins = listIsEmpty && everyPlugin.data?.length === 0;
  const adminOnlyCount = listIsEmpty ? (everyPlugin.data?.length ?? 0) : 0;
  // With no plugins there is nothing to list: the page that adds the first
  // one opens in its place. Replaced, so Back doesn't bounce forward again.
  const opensAddPage = hasNoPlugins && canCreate === true;
  useEffect(() => {
    if (opensAddPage) router.replace("/next/plugins/new");
  }, [opensAddPage, router]);

  // ===== Selection =====
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const anchor = useRef<string | null>(null);
  const shift = useRef(false);
  // A new filter or view starts with nothing selected.
  const [selectionSignature, setSelectionSignature] = useState(filterSignature);
  if (selectionSignature !== filterSignature) {
    setSelectionSignature(filterSignature);
    setSelected({});
    anchor.current = null;
  }
  const selectedPlugins = visible.filter((plugin) => selected[plugin.id]);
  const anySelected = selectedPlugins.length > 0;
  const pageIds = rows.map((plugin) => plugin.id);
  const pageFullySelected =
    pageIds.length > 0 && pageIds.every((id) => selected[id]);
  const pageSomeSelected = pageIds.some((id) => selected[id]);
  const check = (id: string, on: boolean) => {
    setSelected((prev) =>
      selectRows({
        ids: visible.map((plugin) => plugin.id),
        selected: prev,
        id,
        on,
        anchor: anchor.current,
        shift: shift.current,
      }),
    );
    anchor.current = id;
    shift.current = false;
  };
  const clearSelection = () => {
    setSelected({});
    anchor.current = null;
  };
  const allSelectedAllow = (action: "use" | "manage-permissions" | "delete") =>
    selectedPlugins.length > 0 &&
    selectedPlugins.every((plugin) => can(action, plugin.id));
  const bulkInstall = resolvePluginInstallSelection(selectedPlugins);

  // ===== Dialogs =====
  const [installing, setInstalling] = useState<readonly PluginListItem[]>([]);
  const [deleting, setDeleting] = useState<{
    plugins: readonly PluginListItem[];
    fromSelection: boolean;
  } | null>(null);
  const [permanentlyDeleting, setPermanentlyDeleting] = useState<{
    plugins: readonly PluginListItem[];
    fromSelection: boolean;
  } | null>(null);
  const [sharing, setSharing] = useState(false);
  const restorePlugins = useRestorePlugins();
  const named = (list: readonly PluginListItem[]) =>
    list.map((plugin) => ({ id: plugin.id, name: plugin.displayName }));
  const restoreSelected = async () => {
    const result = await restorePlugins
      .mutateAsync(named(selectedPlugins))
      .catch(() => null);
    if (result && result.succeeded.length > 0) clearSelection();
  };

  // ===== Filters =====
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) =>
      id !== "others" ||
      readsEveryPlugin ||
      admin.isGlobalAdmin ||
      accessOn("others"),
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "plugin",
    value: scope.sharedWith ?? [],
    visible: !isDeletedView,
    onChange: (next) =>
      setFilters({ sharedWith: next.length > 0 ? next.join(",") : null }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "plugin",
    value: scope.owner ?? [],
    visible: !isDeletedView,
    onChange: (next) =>
      setFilters({ owner: next.length > 0 ? next.join(",") : null }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: usePluginLabelKeys,
    useLabelValues: usePluginLabelValues,
    onChange: (next) => setFilters({ labels: next }),
  });
  const statusCategory = useStatusFilterCategory({
    value: isDeletedRequested ? "deleted" : "active",
    onChange: (next) =>
      setFilters({ status: next === "deleted" ? "deleted" : null }),
    deletePermission: { plugin: ["update"] },
    deletePermissionScope: "*",
  });
  const categories: FilterCategory[] = [
    {
      id: "client",
      label: "Client",
      summary: client === "all" ? "All clients" : clientLabel(client),
      active: client !== "all",
      onClear: () => setFilters({ client: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All clients" },
            ...PLUGIN_CLIENTS.map((value) => ({
              value,
              label: clientLabel(value),
            })),
          ]}
          value={client}
          onChange={(value) =>
            setFilters({ client: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      id: "platform",
      label: "Platform",
      summary: PLATFORM_LABELS[platform] ?? platform,
      active: platform !== "all",
      onClear: () => setFilters({ platform: null }),
      panel: (
        <FilterSingleChoice
          options={["all", "posix", "windows"].map((value) => ({
            value,
            label: PLATFORM_LABELS[value],
          }))}
          value={platform}
          onChange={(value) =>
            setFilters({ platform: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      id: "source",
      label: "Source",
      summary: SOURCE_LABELS[source] ?? source,
      active: source !== "all",
      onClear: () => setFilters({ source: null }),
      panel: (
        <FilterSingleChoice
          options={["all", "github", "manual"].map((value) => ({
            value,
            label: SOURCE_LABELS[value],
          }))}
          value={source}
          onChange={(value) =>
            setFilters({ source: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      // Only imported plugins have a repository.
      id: "repository",
      label: "Repository",
      summary: sourceRepo ? repositoryLabel(sourceRepo) : "All repositories",
      active: !!sourceRepo,
      visible: repositories.length > 0,
      onClear: () => setFilters({ sourceRepo: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All repositories" },
            ...repositories.map((repo) => ({
              value: repo,
              label: repositoryLabel(repo),
            })),
          ]}
          value={sourceRepo || "all"}
          onChange={(value) =>
            setFilters({ sourceRepo: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations) !== null,
      // The trash lists every deleted plugin, whoever's it was.
      visible: !isDeletedView,
      onClear: () =>
        setFilters({ access: null, sharedWith: null, owner: null }),
      panel: (
        <FilterMultiChoice
          options={accessOptions.map((id) => ({
            value: id,
            label: ACCESS_OPTIONS[id].label,
          }))}
          values={accessOptions.filter(accessOn)}
          onChange={(ids) => {
            const next = ids.flatMap(
              (id) => ACCESS_OPTIONS[id as AccessOptionId].relations,
            );
            // At least one kind of access stays on: none would list nothing.
            if (next.length === 0) return;
            setFilters({ access: serializeAccess(next) });
          }}
        />
      ),
    },
    sharedWithCategory,
    ownerCategory,
    labelsCategory,
    statusCategory,
  ];

  // Nothing is drawn until it is known whether this is a list or an empty
  // state, so the filter bar and table don't flash in and out.
  const isInitialLoad =
    isDeletedViewUndecided || (query.isPending && query.isFetching);
  const showCreate = !hasNoPlugins && !query.isLoadingError;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Plugins"
        actions={
          <>
            {showCreate && <CreatePluginButton canCreate={canCreate} />}
            <ResourceListActions resource="plugin" />
          </>
        }
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-3 pt-8",
        )}
      >
        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load your plugins"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : isInitialLoad ||
          isCheckingForAnyPlugin ||
          (hasNoPlugins && canCreate !== false) ? null : hasNoPlugins ? (
          <EmptyCard
            icon={Puzzle}
            title="No plugins yet"
            description="Your admins haven't shared a plugin yet."
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: searchValue,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search plugins",
                loading: query.isFetching && !query.isPending,
              }}
              categories={categories}
              trailing={
                <SelectionBar
                  count={selectedPlugins.length}
                  onClear={clearSelection}
                  selectAllMatching={{
                    total: visible.length,
                    active:
                      visible.length > 0 &&
                      selectedPlugins.length === visible.length,
                    pageFullySelected,
                    onSelectAll: () =>
                      setSelected(
                        Object.fromEntries(
                          visible.map((plugin) => [plugin.id, true]),
                        ),
                      ),
                  }}
                >
                  {isDeletedView ? (
                    <>
                      <BulkAction
                        reason={
                          allSelectedAllow("delete")
                            ? null
                            : "You can't restore every selected plugin"
                        }
                        pending={restorePlugins.isPending}
                        onClick={() => void restoreSelected()}
                      >
                        <ArchiveRestore />
                        <span>
                          {restorePlugins.isPending
                            ? "Restoring..."
                            : "Restore"}
                        </span>
                      </BulkAction>
                      {/* A role, not a permission: only admins see it. */}
                      {admin.isGlobalAdmin && (
                        <SelectionAction
                          destructive
                          onClick={() =>
                            setPermanentlyDeleting({
                              plugins: selectedPlugins,
                              fromSelection: true,
                            })
                          }
                        >
                          <Trash2 />
                          <span>{PERMANENT_DELETE_LABEL}</span>
                        </SelectionAction>
                      )}
                    </>
                  ) : (
                    <>
                      <BulkAction
                        reason={
                          !allSelectedAllow("use")
                            ? "You can't install every selected plugin"
                            : bulkInstall.error
                        }
                        onClick={() => setInstalling(selectedPlugins)}
                      >
                        <PackagePlus />
                        <span>Install</span>
                      </BulkAction>
                      <BulkAction
                        reason={
                          allSelectedAllow("manage-permissions")
                            ? null
                            : "You can't manage access to every selected plugin"
                        }
                        onClick={() => setSharing(true)}
                      >
                        <UserPlus />
                        <span>Add access</span>
                      </BulkAction>
                      <BulkAction
                        destructive
                        reason={
                          allSelectedAllow("delete")
                            ? null
                            : "You can't delete every selected plugin"
                        }
                        onClick={() =>
                          setDeleting({
                            plugins: selectedPlugins,
                            fromSelection: true,
                          })
                        }
                      >
                        <Trash2 />
                        <span>Delete</span>
                      </BulkAction>
                    </>
                  )}
                </SelectionBar>
              }
            />
            <TableCard>
              {rows.length > 0 && (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all plugins on this page"
                          checked={
                            pageFullySelected
                              ? true
                              : pageSomeSelected
                                ? "indeterminate"
                                : false
                          }
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            setSelected((prev) => ({
                              ...prev,
                              ...Object.fromEntries(
                                pageIds.map((id) => [id, on]),
                              ),
                            }))
                          }
                        />
                        <SortHeader
                          descending={descending}
                          onSort={setDescending}
                        />
                      </div>
                    </Th>
                    <Th className={cn("w-[128px]", COLUMN.client)}>Client</Th>
                    <Th className={cn("w-[112px]", COLUMN.platforms)}>
                      Platforms
                    </Th>
                    <Th className={cn("w-[176px]", COLUMN.source)}>Source</Th>
                    <Th className={cn("w-[112px]", COLUMN.updated)}>Updated</Th>
                    <Th className="w-[104px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((plugin) => (
                      <PluginRow
                        key={plugin.id}
                        plugin={plugin}
                        deleted={isDeletedView}
                        checked={!!selected[plugin.id]}
                        anySelected={anySelected}
                        lockedReason={iacManagedLockReason(
                          plugin.labels,
                          iacLabel,
                        )}
                        can={(action) => can(action, plugin.id)}
                        isGlobalAdmin={admin.isGlobalAdmin}
                        onShiftClick={(held) => {
                          shift.current = held;
                        }}
                        onCheck={(on) => check(plugin.id, on)}
                        onInstall={() => setInstalling([plugin])}
                        onDelete={() =>
                          setDeleting({
                            plugins: [plugin],
                            fromSelection: false,
                          })
                        }
                        onRestore={() => restorePlugins.mutate(named([plugin]))}
                        onPermanentlyDelete={() =>
                          setPermanentlyDeleting({
                            plugins: [plugin],
                            fromSelection: false,
                          })
                        }
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              {rows.length === 0 && query.isSuccess && (
                <ListEmpty
                  filtered={filtered}
                  deleted={isDeletedView}
                  adminOnlyCount={adminOnlyCount}
                  onClearFilters={clearFilters}
                  onShowAdminAccess={() =>
                    setFilters({
                      access: RESOURCE_ACCESS_RELATIONS.join(","),
                    })
                  }
                />
              )}
              <Pagination
                total={visible.length}
                pageIndex={page.pageIndex}
                pageSize={pageSize}
                onChange={setPagination}
                noun="plugins"
              />
            </TableCard>
          </>
        )}
      </div>

      {deleting && (
        <DeletePluginsDialog
          plugins={deleting.plugins}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          onDeleted={() => {
            if (deleting.fromSelection) clearSelection();
          }}
        />
      )}
      {permanentlyDeleting && (
        <PermanentlyDeletePluginsDialog
          plugins={permanentlyDeleting.plugins}
          onClose={() => setPermanentlyDeleting(null)}
          onDeleted={() => {
            if (permanentlyDeleting.fromSelection) clearSelection();
          }}
        />
      )}
      {installing.length > 0 && (
        <PluginInstallDialog
          plugins={installing}
          open
          onOpenChange={(open) => {
            if (!open) setInstalling([]);
          }}
        />
      )}
      {sharing && (
        <BulkResourceAccessDialog
          resource="plugin"
          items={named(selectedPlugins)}
          open={sharing}
          onOpenChange={setSharing}
          onApplied={clearSelection}
        />
      )}
    </div>
  );
}

function CreatePluginButton({ canCreate }: { canCreate: boolean | undefined }) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to add plugins">
        <Button variant="primary" type="button" aria-disabled>
          <Plus />
          <span>Add plugin</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant="primary" asChild>
      <Link href="/next/plugins/new">
        <Plus />
        <span>Add plugin</span>
      </Link>
    </Button>
  );
}

/** The Name header, which sorts the list by name. */
function SortHeader({
  descending,
  onSort,
}: {
  descending: boolean;
  onSort: (descending: boolean) => void;
}) {
  return (
    <PlainButton
      className="inline-flex items-center gap-1 rounded-sm font-medium outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      aria-label={`Name, sorted ${descending ? "Z to A" : "A to Z"}`}
      onClick={() => onSort(!descending)}
    >
      Name
      {descending ? (
        <ArrowDown aria-hidden className="size-3.5" />
      ) : (
        <ArrowUp aria-hidden className="size-3.5" />
      )}
    </PlainButton>
  );
}

/**
 * A bulk action that some selections can't take: it stays in place, says
 * why on hover, and does nothing when clicked.
 */
function BulkAction({
  reason,
  pending = false,
  destructive = false,
  onClick,
  children,
}: {
  reason: string | null;
  pending?: boolean;
  destructive?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const blocked = !!reason || pending;
  return (
    <Tooltip content={reason ?? undefined}>
      <SelectionAction
        destructive={destructive}
        aria-disabled={blocked || undefined}
        className={cn(blocked && "opacity-60")}
        onClick={() => {
          if (!blocked) onClick();
        }}
      >
        {children}
      </SelectionAction>
    </Tooltip>
  );
}

function ListEmpty({
  filtered,
  deleted,
  adminOnlyCount,
  onClearFilters,
  onShowAdminAccess,
}: {
  filtered: boolean;
  deleted: boolean;
  adminOnlyCount: number;
  onClearFilters: () => void;
  onShowAdminAccess: () => void;
}) {
  if (deleted && filtered) {
    return (
      <TableEmpty
        title="No deleted plugins found."
        action={
          <Button type="button" onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      />
    );
  }
  if (filtered) {
    return (
      <TableEmpty
        title="No plugins match the current filters."
        action={
          <Button type="button" onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      />
    );
  }
  if (adminOnlyCount > 0) {
    return (
      <TableEmpty
        title="No plugins are yours or shared with you."
        description={
          adminOnlyCount === 1
            ? "1 plugin is visible to you with Admin access."
            : `${adminOnlyCount} plugins are visible to you with Admin access.`
        }
        action={
          <Button type="button" onClick={onShowAdminAccess}>
            Show with Admin access
          </Button>
        }
      />
    );
  }
  return <TableEmpty title="No plugins yet." />;
}

function PluginRow({
  plugin,
  deleted,
  checked,
  anySelected,
  lockedReason,
  can,
  isGlobalAdmin,
  onShiftClick,
  onCheck,
  onInstall,
  onDelete,
  onRestore,
  onPermanentlyDelete,
}: {
  plugin: PluginListItem;
  deleted: boolean;
  checked: boolean;
  anySelected: boolean;
  lockedReason: string | undefined;
  can: (action: "use" | "update" | "delete") => boolean;
  isGlobalAdmin: boolean;
  /** Whether Shift is held as the row's box is clicked. */
  onShiftClick: (held: boolean) => void;
  onCheck: (on: boolean) => void;
  onInstall: () => void;
  onDelete: () => void;
  onRestore: () => void;
  onPermanentlyDelete: () => void;
}) {
  const href = pluginHref(plugin.id);
  const canUse = can("use");
  const editReason =
    lockedReason ??
    (can("update") ? undefined : "Requires Can edit on this plugin");
  const deleteReason =
    lockedReason ??
    (can("delete") ? undefined : "Requires Full access on this plugin");
  const repo = pluginRepository(plugin);
  return (
    // The name's link covers the whole row, so a click anywhere opens the
    // plugin; the box and actions sit above it. A deleted plugin has no page.
    <Tr selected={checked} className="relative">
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="relative z-10"
            onClickCapture={(event) => onShiftClick(event.shiftKey)}
          >
            <TableRowSelect
              icon={
                <span className="flex size-4 items-center justify-center overflow-hidden [&_img]:size-4 [&_svg]:size-4">
                  <PluginSourceGlyph plugin={plugin} />
                </span>
              }
              label={`Select ${plugin.displayName}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={onCheck}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              {deleted ? (
                <span className="truncate font-medium text-strong">
                  {plugin.displayName}
                </span>
              ) : (
                <Link
                  href={href}
                  title={plugin.displayName}
                  className="truncate font-medium text-strong underline-offset-4 after:absolute after:inset-0 hover:underline"
                >
                  {plugin.displayName}
                </Link>
              )}
              <span className="relative z-10 hidden shrink-0 sm:inline-flex">
                <LabelTags labels={plugin.labels ?? []} />
              </span>
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {plugin.description ||
                (repo ? repositoryLabel(repo) : clientLabel(plugin.clientType))}
            </div>
          </div>
        </div>
      </Td>
      <Td className={COLUMN.client}>
        <PluginClientName clientType={plugin.clientType} />
      </Td>
      <Td className={COLUMN.platforms}>
        <PluginPlatformMarks platforms={plugin.supportedPlatforms} />
      </Td>
      <Td className={cn("relative z-10", COLUMN.source)}>
        <PluginSourceCell plugin={plugin} />
      </Td>
      <Td
        className={cn(
          "whitespace-nowrap text-muted-foreground tabular-nums",
          COLUMN.updated,
        )}
      >
        {formatRelativeTimeFromNow(plugin.updatedAt, { strict: true })}
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "relative z-10 flex items-center justify-end gap-1",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          {deleted ? (
            <>
              <Tooltip
                content={
                  can("delete")
                    ? undefined
                    : "Requires Full access on this plugin"
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-disabled={!can("delete") || undefined}
                  onClick={() => {
                    if (can("delete")) onRestore();
                  }}
                >
                  <ArchiveRestore />
                  <span>Restore</span>
                </Button>
              </Tooltip>
              {isGlobalAdmin && (
                <Menu>
                  <MenuTrigger asChild>
                    <Button
                      variant="ghost"
                      icon
                      type="button"
                      aria-label={`More actions for ${plugin.displayName}`}
                    >
                      <MoreHorizontal />
                    </Button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    <MenuItem
                      destructive
                      icon={<Trash2 />}
                      onSelect={onPermanentlyDelete}
                    >
                      {PERMANENT_DELETE_LABEL}
                    </MenuItem>
                  </MenuContent>
                </Menu>
              )}
            </>
          ) : (
            <>
              <Tooltip
                content={canUse ? undefined : "Requires Can use on this plugin"}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-disabled={!canUse || undefined}
                  aria-label={`Install ${plugin.displayName}`}
                  onClick={() => {
                    if (canUse) onInstall();
                  }}
                >
                  <PackagePlus />
                  <span className="hidden @lg:inline">Install</span>
                </Button>
              </Tooltip>
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
                    aria-label={`More actions for ${plugin.displayName}`}
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuItem icon={<Pencil />} reason={editReason} asChild>
                    <Link href={href}>Edit</Link>
                  </MenuItem>
                  <MenuSeparator />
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
            </>
          )}
        </div>
      </Td>
    </Tr>
  );
}
