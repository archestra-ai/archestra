"use client";

import {
  DocsPage,
  E2eTestId,
  hasIacManagedLabel,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { BookOpen, Plus, Trash2, Waypoints } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { AgentIcon } from "@/components/agent-icon";
import { AGENT_PAGE_CONFIGS } from "@/components/agent-pages/agent-page-config";
import { openRowOnPlainClick } from "@/components/agent-pages/row-click-shield";
import { computeCanModifyAgent } from "@/components/agent-pages/use-agent-access";
import { AgentVersionHistoryDialog } from "@/components/agent-version-history-dialog";
import { CloneAgentDialog } from "@/components/clone-agent-dialog";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterMultiChoice,
  FilterSingleChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  type SortDirection,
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
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { ResourceListActions } from "@/components/resource-list-actions";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { DEFAULT_AGENT_SORT_BY, DEFAULT_SORT_DIRECTION } from "@/consts";
import { describeAgentOwner } from "@/lib/agent-owner-label";
import {
  useAllMatchingProfiles,
  useBulkDeleteProfiles,
  useDeleteProfile,
  useLabelKeys,
  useLabelValues,
  usePermanentlyDeleteProfile,
  usePinAgent,
  useProfilesPaginated,
  useRestoreProfile,
} from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { BulkRangeSelectionController } from "@/lib/bulk-range-selection";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useIacManagedLabel } from "@/lib/hooks/use-iac-managed-lock";
import { useRouter } from "@/lib/navigation";
import { useMyTeams } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { ExposedSetCell } from "./_parts/exposed-set-cell";
import {
  GatewayActions,
  type GatewayActionHandlers,
  type GatewayRow,
} from "./_parts/gateway-actions";
import {
  gatewayHref,
  NEW_GATEWAY_HREF,
  resolveLegacyGatewayRedirect,
} from "./_parts/gateway-links";
import {
  GatewayTiles,
  useGatewaysPinnedForViewer,
} from "./_parts/gateway-tiles";
import {
  type GatewayListFilters,
  useRememberGatewayOrder,
} from "./_parts/list-order";
import { SortHeading } from "./_parts/sort-heading";

/** /next: the MCP gateways, pinned ones as tiles and the rest in one table. */
export default function NextMcpGatewaysPage() {
  return (
    <ErrorBoundary>
      <McpGateways />
    </ErrorBoundary>
  );
}

type SortColumn = "name" | "toolsCount" | "subagentsCount" | "lastUsedAt";

function McpGateways() {
  const router = useRouter();
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();

  // The old list opened dialogs from `?create`, `?edit` and `?view`; those
  // links land on the routed pages now.
  useEffect(() => {
    const redirect = resolveLegacyGatewayRedirect(
      new URLSearchParams(searchParams.toString()),
    );
    if (redirect) router.replace(redirect);
  }, [searchParams, router]);

  const nameFilter = searchParams.get("name") || "";
  const sortParam = searchParams.get("sortBy");
  const sortBy: SortColumn = SORT_COLUMNS.includes(sortParam as SortColumn)
    ? (sortParam as SortColumn)
    : DEFAULT_AGENT_SORT_BY;
  const sortDirection: SortDirection =
    searchParams.get("sortDirection") === "asc"
      ? "asc"
      : searchParams.get("sortDirection") === "desc"
        ? "desc"
        : DEFAULT_SORT_DIRECTION;
  const scopeFilter = useScopeFilterParams({ includeBuiltIn: true });
  const labels = searchParams.get("labels") || undefined;
  const isDeletedView = searchParams.get("status") === "deleted";

  // ===== Who may do what =====
  const { data: canReadAgents } = useHasPermissions({ agent: ["read"] });
  const { data: canDeleteAgents } = useHasPermissions({ agent: ["delete"] });
  const { data: canCreate } = useHasPermissions({ mcpGateway: ["create"] });
  const { data: canBulkDelete } = useHasPermissions({ mcpGateway: ["delete"] });
  const { data: readsEveryGateway } = useHasPermissions(
    { mcpGateway: ["read"] },
    "*",
  );
  const { data: isAdmin } = useHasPermissions({ mcpGateway: ["update"] }, "*");
  const { data: isLegacyAdmin } = useHasPermissions({ agent: ["update"] }, "*");
  const { data: canReadTeams } = useHasPermissions({ team: ["read"] });
  const { data: userTeams } = useMyTeams({ enabled: !!canReadTeams });
  const scopedCapabilities = useScopedCapabilities();
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const userTeamIds = new Set((userTeams ?? []).map((team) => team.id));
  const iacManagedLabel = useIacManagedLabel();

  // Legacy profiles behave as gateways and are listed here for people who
  // read agents; the trash shows them only to people who may delete agents.
  const agentTypes: Array<"mcp_gateway" | "profile"> = canReadAgents
    ? isDeletedView && !canDeleteAgents
      ? ["mcp_gateway"]
      : ["mcp_gateway", "profile"]
    : ["mcp_gateway"];

  const listFilters = {
    sortBy,
    sortDirection,
    name: nameFilter || undefined,
    agentTypes,
    scope: scopeFilter.scope,
    teamIds: scopeFilter.teamIds,
    authorIds: scopeFilter.authorIds,
    excludeAuthorIds: scopeFilter.excludeAuthorIds,
    excludeOtherPersonalAgents: scopeFilter.excludeOtherPersonal,
    access: scopeFilter.access,
    sharedWith: scopeFilter.sharedWith,
    owner: scopeFilter.owner,
    labels,
    status: isDeletedView ? ("deleted" as const) : undefined,
    // The rows show counts; a cell's tooltip reads the names on its own.
    includeTools: false,
  } satisfies GatewayListFilters;

  // ===== The pins, then the table of the rest =====
  // Gateways pinned for the viewer are tiles too, so the table leaves them out
  // like the ones they pinned themselves: each gateway shows once. The server
  // leaves them out, so the count, paging and "select all" match.
  const { pins: autoPinned, isLoading: autoPinnedLoading } =
    useGatewaysPinnedForViewer();
  const excludeIds = isDeletedView
    ? undefined
    : autoPinned.map(({ id }) => id).sort();
  const tableFilters: GatewayListFilters = {
    ...listFilters,
    pinned: isDeletedView ? undefined : false,
    ...(excludeIds?.length ? { excludeIds } : {}),
  };
  const automaticPins = useProfilesPaginated({
    limit: 20,
    offset: 0,
    agentTypes,
    ids: excludeIds,
    includeTools: false,
    enabled: !!excludeIds?.length,
    includeTotal: false,
  });
  const list = useProfilesPaginated({
    ...tableFilters,
    limit: pageSize,
    offset,
    // Asked for once the pins are known, so a pinned gateway is never drawn
    // as a row and the first page is not fetched twice.
    enabled: isDeletedView || !autoPinnedLoading,
  });
  const pinnedList = useProfilesPaginated({
    ...listFilters,
    status: undefined,
    limit: 100,
    offset: 0,
    pinned: true,
    enabled: !isDeletedView,
    includeTotal: false,
  });
  const automaticPinRows = automaticPins.data?.data ?? [];
  const pageRows = list.data?.data ?? [];
  const autoPinnedIds = new Set(autoPinned.map(({ id }) => id));
  const rows = isDeletedView
    ? pageRows
    : pageRows.filter((row) => !autoPinnedIds.has(row.id));
  const pinnedRows = isDeletedView ? [] : (pinnedList.data?.data ?? []);
  const total = list.data?.pagination.total ?? 0;

  useRememberGatewayOrder({
    filters: tableFilters,
    offset,
    ids: rows.map((row) => row.id),
    total,
    ready: list.isSuccess,
  });

  // Pinning can take the last row off the table's last page.
  useEffect(() => {
    if (pageIndex > 0 && list.data && offset >= list.data.pagination.total) {
      setPagination({
        pageIndex: Math.max(
          0,
          Math.ceil(list.data.pagination.total / pageSize) - 1,
        ),
        pageSize,
      });
    }
  }, [list.data, pageIndex, offset, pageSize, setPagination]);

  // ===== Filters =====
  const filtered = Boolean(
    nameFilter || scopeFilter.hasActiveScopeFilters || labels || isDeletedView,
  );
  const clearFilters = () =>
    updateQueryParams({
      name: null,
      scope: null,
      teamIds: null,
      authorIds: null,
      excludeAuthorIds: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      labels: null,
      status: null,
      page: "1",
    });
  const accessRelations = scopeFilter.access ?? [];
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryGateway || accessOn("others"),
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "mcpGateway",
    value: scopeFilter.sharedWith ?? [],
    visible: scopeFilter.scope !== "built_in",
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "mcpGateway",
    value: scopeFilter.owner ?? [],
    visible: scopeFilter.scope !== "built_in",
    onChange: (next) =>
      updateQueryParams({
        owner: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys,
    useLabelValues,
    onChange: (next) => updateQueryParams({ labels: next, page: "1" }),
  });
  const statusCategory = useStatusFilterCategory({
    value: isDeletedView ? "deleted" : "active",
    deletePermission: { mcpGateway: ["delete"] },
    onChange: (next) => {
      clearSelection();
      updateQueryParams({
        status: next === "deleted" ? "deleted" : null,
        page: "1",
      });
    },
  });
  const filterCategories: FilterCategory[] = [
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations) !== null,
      visible: scopeFilter.scope !== "built_in",
      onClear: () =>
        updateQueryParams({
          access: null,
          sharedWith: null,
          owner: null,
          page: "1",
        }),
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
            updateQueryParams({ access: serializeAccess(next), page: "1" });
          }}
        />
      ),
    },
    sharedWithCategory,
    ownerCategory,
    labelsCategory,
    statusCategory,
    // Only a link can set it (`?scope=built_in`); listed while set so it can
    // be read and cleared.
    {
      id: "scope",
      label: "Kind",
      summary: "Built-in only",
      active: scopeFilter.scope === "built_in",
      visible: scopeFilter.scope === "built_in",
      onClear: () => updateQueryParams({ scope: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All gateways" },
            { value: "built_in", label: "Built-in only" },
          ]}
          value="built_in"
          onChange={(value) =>
            updateQueryParams({
              scope: value === "built_in" ? "built_in" : null,
              page: "1",
            })
          }
        />
      ),
    },
  ];

  // ===== Selection =====
  const filterSignature = JSON.stringify(tableFilters);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const allMatchingSelected = escalatedFor === filterSignature;
  const rangeSelection = useRef(new BulkRangeSelectionController()).current;
  const shiftHeld = useRef(false);
  function clearSelection() {
    setSelected({});
    setEscalatedFor(null);
  }
  // A gateway managed as code refuses delete, the only bulk action.
  const canSelect = (row: GatewayRow) =>
    !isDeletedView && !hasIacManagedLabel(row.labels, iacManagedLabel);
  const selectableRows = rows.filter(canSelect);
  const selectableIds = selectableRows.map((row) => row.id);
  const effectiveSelected: Record<string, boolean> = allMatchingSelected
    ? Object.fromEntries(selectableIds.map((id) => [id, true]))
    : selected;
  const pageSelection = selectableRows.filter(
    (row) => effectiveSelected[row.id],
  );
  const allMatching = useAllMatchingProfiles(tableFilters, {
    enabled: allMatchingSelected,
  });
  const selectedGateways =
    allMatchingSelected && allMatching.data ? allMatching.data : pageSelection;
  const anySelected = pageSelection.length > 0 || allMatchingSelected;
  const pageFullySelected =
    selectableRows.length > 0 && pageSelection.length === selectableRows.length;
  const toggleRow = (id: string) => {
    setSelected(
      rangeSelection.update({
        current: effectiveSelected,
        orderedIds: selectableIds,
        targetId: id,
        range: shiftHeld.current,
      }),
    );
    setEscalatedFor(null);
  };

  // ===== Actions =====
  const pin = usePinAgent();
  const restore = useRestoreProfile();
  const deleteGateway = useDeleteProfile();
  const permanentlyDelete = usePermanentlyDeleteProfile("MCP Gateway");
  const bulkDelete = useBulkDeleteProfiles();
  const [deleting, setDeleting] = useState<GatewayRow | null>(null);
  const [permanentlyDeleting, setPermanentlyDeleting] =
    useState<GatewayRow | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [cloning, setCloning] = useState<GatewayRow | null>(null);
  const [history, setHistory] = useState<{
    id: string;
    canModify: boolean;
  } | null>(null);
  const handlers: GatewayActionHandlers = {
    onDelete: setDeleting,
    onPermanentlyDelete: setPermanentlyDeleting,
    onClone: setCloning,
    onHistory: (gateway, canModify) =>
      setHistory({ id: gateway.id, canModify }),
    onTogglePin: (gateway) =>
      pin.mutate({ id: gateway.id, pinned: !gateway.pinnedAt }),
    onRestore: (gateway) =>
      restore.mutate(gateway.id, {
        onSuccess: (data) => {
          if (data) toast.success("MCP Gateway restored successfully");
        },
      }),
  };
  const canModify = (gateway: GatewayRow) =>
    computeCanModifyAgent({
      scopedGrants: scopedCapabilities.data ?? [],
      agent: gateway,
      isAdmin: gateway.agentType === "profile" ? !!isLegacyAdmin : !!isAdmin,
      isTeamAdmin: false,
      currentUserId,
      userTeamIds,
    });

  // ===== Render =====
  const loadError =
    list.isLoadingError || (!isDeletedView && pinnedList.isLoadingError);
  const loading =
    (list.isPending ||
      list.isFetching ||
      (!isDeletedView && (pinnedList.isPending || pinnedList.isFetching))) &&
    rows.length === 0;
  const nothingAtAll =
    !loading &&
    !filtered &&
    rows.length === 0 &&
    pinnedRows.length === 0 &&
    autoPinned.length === 0;
  // The automatic pins ignore the filters, so only an unfiltered list can
  // leave its table out for them.
  const showTable =
    isDeletedView ||
    autoPinnedLoading ||
    rows.length > 0 ||
    list.isPending ||
    (pinnedRows.length === 0 &&
      pageRows.length === 0 &&
      (filtered || autoPinned.length === 0));
  const docsUrl = getFrontendDocsUrl(DocsPage.PlatformMcpGateway);
  const sortable = (column: SortColumn) => ({
    direction: sortBy === column ? sortDirection : null,
    onSort: (direction: SortDirection) =>
      updateQueryParams({
        sortBy: column,
        sortDirection: direction,
        page: "1",
      }),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="MCP Gateways"
        actions={
          <>
            {docsUrl && (
              <Tooltip content="Read the docs">
                <Button variant="ghost" icon asChild>
                  <a
                    href={docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="Read the MCP gateway docs"
                  >
                    <BookOpen />
                  </a>
                </Button>
              </Tooltip>
            )}
            <Tooltip
              content={
                canCreate === false
                  ? "Available to roles with the MCP Gateway create permission"
                  : undefined
              }
            >
              {canCreate === false ? (
                <Button
                  variant="primary"
                  type="button"
                  aria-disabled
                  data-testid={E2eTestId.CreateAgentButton}
                >
                  <Plus />
                  <span>Create gateway</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  asChild
                  data-testid={E2eTestId.CreateAgentButton}
                >
                  <Link href={NEW_GATEWAY_HREF}>
                    <Plus />
                    <span>Create gateway</span>
                  </Link>
                </Button>
              )}
            </Tooltip>
            <ResourceListActions resource="mcpGateway" />
          </>
        }
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        <FilterBar
          search={{
            value: nameFilter,
            onChange: (value) =>
              updateQueryParams({ name: value || null, page: "1" }),
            placeholder: "Search by name",
            loading:
              list.isFetching || (!isDeletedView && pinnedList.isFetching),
          }}
          categories={filterCategories}
          trailing={
            <SelectionBar
              count={selectedGateways.length}
              onClear={clearSelection}
              selectAllMatching={{
                total,
                active: allMatchingSelected,
                pageFullySelected,
                onSelectAll: () => setEscalatedFor(filterSignature),
              }}
            >
              {canBulkDelete && (
                <SelectionAction
                  destructive
                  disabled={bulkDelete.isPending || allMatching.isFetching}
                  onClick={() => setBulkDeleting(true)}
                >
                  <Trash2 />
                  <span>Delete</span>
                </SelectionAction>
              )}
            </SelectionBar>
          }
        />

        {loadError ? (
          <LoadError
            title="Couldn't load your MCP gateways"
            error={list.error ?? pinnedList.error}
            onRetry={() => {
              void list.refetch();
              if (!isDeletedView) void pinnedList.refetch();
            }}
          />
        ) : nothingAtAll ? (
          <EmptyCard
            icon={Waypoints}
            title="No MCP gateways found"
            description="A gateway gives your AI clients one MCP endpoint for the tools and agents you pick."
            action={
              canCreate ? (
                <Button variant="primary" asChild>
                  <Link href={NEW_GATEWAY_HREF}>
                    <Plus />
                    <span>Create gateway</span>
                  </Link>
                </Button>
              ) : undefined
            }
            secondaryAction={
              docsUrl ? (
                <Button asChild>
                  <a href={docsUrl} target="_blank" rel="noopener noreferrer">
                    Read the docs
                  </a>
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {!isDeletedView && (
              <GatewayTiles
                pinned={pinnedRows}
                known={[...automaticPinRows, ...pageRows]}
                loading={pinnedList.isPending}
                onUnpin={(gateway) =>
                  pin.mutate({ id: gateway.id, pinned: false })
                }
                renderMenu={(gateway) => (
                  <GatewayActions
                    gateway={gateway}
                    canModify={canModify(gateway)}
                    variant="menu"
                    handlers={handlers}
                  />
                )}
              />
            )}

            <section
              aria-label={isDeletedView ? "Deleted gateways" : "All gateways"}
              className="flex flex-col gap-3"
              data-testid={E2eTestId.AgentsTable}
            >
              <h2 className="text-base font-medium text-strong">
                {isDeletedView ? "Deleted gateways" : "All gateways"}
              </h2>
              {!showTable ? (
                <TableCard>
                  <TableEmpty
                    title={
                      filtered
                        ? "No other gateways match your filters"
                        : "No other gateways yet"
                    }
                    action={
                      filtered ? (
                        <Button type="button" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      ) : undefined
                    }
                  />
                </TableCard>
              ) : (
                <TableCard aria-busy={loading || undefined}>
                  {loading ? (
                    <div className="flex flex-col gap-4 p-4">
                      <Skeleton className="h-5 w-1/2" />
                      <Skeleton className="h-5 w-2/3" />
                      <Skeleton className="h-5 w-1/3" />
                    </div>
                  ) : rows.length === 0 ? (
                    <TableEmpty
                      title={
                        isDeletedView
                          ? "No deleted MCP gateways found."
                          : filtered
                            ? "No MCP gateways match your filters"
                            : "No MCP gateways found"
                      }
                      action={
                        filtered ? (
                          <Button type="button" onClick={clearFilters}>
                            Clear filters
                          </Button>
                        ) : undefined
                      }
                    />
                  ) : (
                    <Table>
                      <TableHeader>
                        <Th>
                          <div className="flex items-center gap-2">
                            {!isDeletedView && (
                              <TableSelectAll
                                label="Select all gateways on this page"
                                checked={
                                  pageFullySelected
                                    ? true
                                    : pageSelection.length > 0
                                      ? "indeterminate"
                                      : false
                                }
                                anySelected={anySelected}
                                onCheckedChange={(on) => {
                                  setEscalatedFor(null);
                                  setSelected(
                                    on
                                      ? Object.fromEntries(
                                          selectableIds.map((id) => [id, true]),
                                        )
                                      : {},
                                  );
                                }}
                              />
                            )}
                            <SortHeading label="Name" {...sortable("name")} />
                          </div>
                        </Th>
                        <Th
                          className={cn("w-[120px]", COLUMN.tools)}
                          sort={sortable("toolsCount")}
                        >
                          Tools
                        </Th>
                        <Th
                          className={cn("w-[120px]", COLUMN.subagents)}
                          sort={sortable("subagentsCount")}
                        >
                          Agents
                        </Th>
                        <Th
                          className={cn("w-[128px]", COLUMN.lastUsed)}
                          sort={sortable("lastUsedAt")}
                        >
                          Last used
                        </Th>
                        <Th
                          className={isDeletedView ? "w-[168px]" : "w-[128px]"}
                        >
                          <span className="sr-only">Actions</span>
                        </Th>
                      </TableHeader>
                      <TableBody>
                        {rows.map((row) => (
                          <GatewayTableRow
                            key={row.id}
                            row={row}
                            trashed={isDeletedView}
                            agentTypes={agentTypes}
                            currentUserId={currentUserId}
                            checked={!!effectiveSelected[row.id]}
                            anySelected={anySelected}
                            selectable={canSelect(row)}
                            iacManaged={hasIacManagedLabel(
                              row.labels,
                              iacManagedLabel,
                            )}
                            onToggle={() => toggleRow(row.id)}
                            onShift={(held) => {
                              shiftHeld.current = held;
                            }}
                            onOpen={() => router.push(gatewayHref(row.id))}
                            actions={
                              <GatewayActions
                                gateway={row}
                                canModify={canModify(row)}
                                handlers={handlers}
                              />
                            }
                          />
                        ))}
                      </TableBody>
                    </Table>
                  )}
                  <Pagination
                    total={total}
                    pageIndex={pageIndex}
                    pageSize={pageSize}
                    onChange={setPagination}
                    noun="gateways"
                  />
                </TableCard>
              )}
            </section>
          </>
        )}
      </div>

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete MCP Gateway"
        description={`Delete ${deleting?.name ?? "this gateway"}? It moves to Deleted, where it can be restored.`}
        confirmLabel="Delete MCP Gateway"
        pendingLabel="Deleting…"
        isPending={deleteGateway.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteGateway.mutate(deleting.id, {
            onSuccess: (result) => {
              if (!result) return;
              toast.success("MCP Gateway deleted successfully");
              setDeleting(null);
            },
          });
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title="Delete gateways"
        description={`Delete ${selectedGateways.length} ${
          selectedGateways.length === 1 ? "gateway" : "gateways"
        }? This cannot be undone.`}
        confirmLabel="Delete gateways"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() => {
          bulkDelete.mutate(selectedGateways, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "gateway",
                plural: "gateways",
              });
              setBulkDeleting(false);
              // Rows that failed stay selected, so the delete can be retried.
              if (outcome.failed.length === 0) clearSelection();
            },
          });
        }}
      />
      <ConfirmDialog
        open={!!permanentlyDeleting}
        onOpenChange={(open) => {
          if (!open) setPermanentlyDeleting(null);
        }}
        title="Delete MCP Gateway permanently"
        description={AGENT_PAGE_CONFIGS.mcp_gateway.permanentDeleteDescription(
          permanentlyDeleting?.name ?? "",
        )}
        confirmLabel={PERMANENT_DELETE_LABEL}
        isPending={permanentlyDelete.isPending}
        onConfirm={() => {
          if (!permanentlyDeleting) return;
          permanentlyDelete.mutate(permanentlyDeleting.id, {
            onSuccess: (ok) => {
              if (ok) setPermanentlyDeleting(null);
            },
          });
        }}
      />
      <CloneAgentDialog
        agent={cloning}
        onOpenChange={(open) => {
          if (!open) setCloning(null);
        }}
        // The clone opens on its own page, where its name is edited in place.
        onCloned={(cloned) => router.push(gatewayHref(cloned.id))}
      />
      <AgentVersionHistoryDialog
        agentId={history?.id ?? null}
        canModify={!!history?.canModify}
        onOpenChange={(open) => {
          if (!open) setHistory(null);
        }}
      />
    </div>
  );
}

function GatewayTableRow({
  row,
  trashed,
  agentTypes,
  currentUserId,
  checked,
  anySelected,
  selectable,
  iacManaged,
  onToggle,
  onShift,
  onOpen,
  actions,
}: {
  row: GatewayRow;
  trashed: boolean;
  agentTypes: Array<"mcp_gateway" | "profile">;
  currentUserId: string | undefined;
  checked: boolean;
  anySelected: boolean;
  selectable: boolean;
  iacManaged: boolean;
  onToggle: () => void;
  onShift: (held: boolean) => void;
  onOpen: () => void;
  actions: React.ReactNode;
}) {
  const owner = describeAgentOwner(
    {
      scope: row.scope,
      ownerId: row.authorId,
      ownerEmail: row.authorEmail ?? null,
    },
    currentUserId,
  );
  const ownerLabel =
    owner.kind === "self"
      ? "Yours"
      : owner.kind === "user"
        ? `Owned by ${owner.email}`
        : owner.kind === "scope"
          ? null
          : "Owner unavailable";
  const status = trashed ? ("deleted" as const) : undefined;
  return (
    <Tr
      selected={checked}
      className={cn(!trashed && "cursor-pointer")}
      // Shift-click on a row's box selects the range from the last one.
      onPointerDownCapture={(event) => onShift(event.shiftKey)}
      onKeyDownCapture={(event) => onShift(event.shiftKey)}
      onClick={(event) => {
        // A deleted gateway has no page to open. Links, buttons and boxes in
        // the row do their own job.
        if (trashed) return;
        if (
          (event.target as HTMLElement).closest(
            "a,button,input,[role=checkbox],[role=menuitem],[role=dialog]",
          )
        )
          return;
        openRowOnPlainClick(event, onOpen);
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={
              <AgentIcon icon={row.icon} size={14} fallbackType="mcp_gateway" />
            }
            label={`Select ${row.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={selectable ? onToggle : undefined}
            disabledReason={
              iacManaged
                ? "Managed as code, so it can't be deleted here"
                : undefined
            }
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              {trashed ? (
                <span className="truncate font-medium" title={row.name}>
                  {row.name}
                </span>
              ) : (
                <Link
                  href={gatewayHref(row.id)}
                  title={row.name}
                  className="truncate font-medium underline-offset-4 hover:underline"
                >
                  {row.name}
                </Link>
              )}
              {row.builtIn && <Chip>Built-in</Chip>}
              {row.agentType === "profile" && (
                <Tooltip content="This is a legacy profile entity that behaves as an MCP Gateway">
                  <span
                    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable so the tooltip opens from the keyboard
                    tabIndex={0}
                    className="shrink-0 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  >
                    <Chip tone="warning">Profile</Chip>
                  </span>
                </Tooltip>
              )}
              <span className="hidden min-w-0 @md:flex">
                <LabelTags labels={row.labels} />
              </span>
            </div>
            {(ownerLabel || row.description) && (
              <div className="flex min-w-0 gap-2 text-xs text-muted-foreground">
                {ownerLabel && (
                  <span className="max-w-[60%] shrink-0 truncate">
                    {ownerLabel}
                  </span>
                )}
                {row.description && (
                  <span className="min-w-0 truncate" title={row.description}>
                    {row.description}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.tools}>
        <ExposedSetCell
          gatewayId={row.id}
          kind="tool"
          exposesEverything={row.accessAllTools}
          count={row.toolsCount}
          agentTypes={agentTypes}
          status={status}
        />
      </Td>
      <Td className={COLUMN.subagents}>
        <ExposedSetCell
          gatewayId={row.id}
          kind="subagent"
          exposesEverything={row.accessAllSubagents}
          count={row.subagentsCount}
          agentTypes={agentTypes}
          status={status}
        />
      </Td>
      <Td className={COLUMN.lastUsed}>
        <span
          className={cn(
            "block truncate whitespace-nowrap",
            !row.lastUsedAt && "text-muted-foreground",
          )}
          title={
            row.lastUsedAt
              ? new Date(row.lastUsedAt).toLocaleString()
              : undefined
          }
        >
          {formatRelativeTimeFromNow(row.lastUsedAt ?? null)}
        </span>
      </Td>
      <Td>
        <div
          className={cn(
            "flex justify-end",
            !trashed && TABLE_ROW_ACTION_CLASS,
            "has-[[data-state=open]]:opacity-100",
          )}
        >
          {actions}
        </div>
      </Td>
    </Tr>
  );
}

/**
 * Columns leave as the table's card narrows, least useful first, so the
 * table never scrolls sideways and Name keeps at least ~200px.
 */
const COLUMN = {
  tools: "hidden @lg:table-cell",
  subagents: "hidden @2xl:table-cell",
  lastUsed: "hidden @[46rem]:table-cell",
};

const SORT_COLUMNS: readonly SortColumn[] = [
  "name",
  "toolsCount",
  "subagentsCount",
  "lastUsedAt",
];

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
