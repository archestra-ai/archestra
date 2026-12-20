"use client";

import {
  AGENT_CATALOG_IDS,
  AGENT_CATALOG_NAMES,
  type archestraApiTypes,
  E2eTestId,
  MAX_BULK_IDS,
  hasIacManagedLabel,
} from "@archestra/shared";
import type {
  CellContext,
  ColumnDef,
  RowSelectionState,
  SortingState,
} from "@tanstack/react-table";
import { Bot, Code, Plus, Trash2, Upload } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { A2aRemoteAgentActions } from "@/components/a2a-remote-agent-actions";
import { AgentIcon } from "@/components/agent-icon";
import { AgentNameCell } from "@/components/agent-name-cell";
import {
  CatalogAgentIcon,
  PlatformAgentIcon,
} from "@/components/agent-pages/agent-catalog";
import {
  AGENT_PAGE_CONFIGS,
  agentConfigureHref,
  agentDetailHref,
  agentNewHref,
  resolveLegacyAgentDialogRedirect,
} from "@/components/agent-pages/agent-page-config";
import {
  openRowOnPlainClick,
  RowClickShield,
} from "@/components/agent-pages/row-click-shield";
import { computeCanModifyAgent } from "@/components/agent-pages/use-agent-access";
import { AgentProviderIndicator } from "@/components/agent-provider-indicator";
import { AgentScheduleIndicator } from "@/components/agent-schedules-indicator";
import { AgentVersionHistoryDialog } from "@/components/agent-version-history-dialog";
import { AgentRuntimeBadge } from "@/components/chat/runtime-capable-indicator";
import { CloneAgentDialog } from "@/components/clone-agent-dialog";
import {
  DefaultAgentTag,
  offersDefaultPin,
  resolveDefaultAgentBadge,
} from "@/components/default-agent-tag";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import {
  CollectionFilters,
  FilterBar,
  filterControlClass,
  filterSearchClass,
} from "@/components/filter-bar";
import { ImportAgentDialog } from "@/components/import-agent-dialog";
import { PageLayout } from "@/components/page-layout";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import { PermissionRequirementHint } from "@/components/permission-requirement-hint";
import {
  isProviderApiKeyId,
  ProviderKeyFilterSelect,
} from "@/components/provider-key-filter-select";
import { QueryLoadError } from "@/components/query-load-error";
import { ResourceAccessFilter } from "@/components/resource-access-filter";
import { ResourceListActions } from "@/components/resource-list-actions";
import {
  ActiveFilterBadges,
  ResourceDeletedStatusFilter,
  ResourceScopeFilter,
  useScopeFilterParams,
} from "@/components/resource-scope-filter";
import { SearchInput } from "@/components/search-input";
import { SortableHeader } from "@/components/sortable-header";
import { TableSectionHeading } from "@/components/table-section-heading";
import { Badge } from "@/components/ui/badge";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DEFAULT_AGENT_SORT_BY, DEFAULT_SORT_DIRECTION } from "@/consts";
import { getA2aRemoteAgentDeleteDescription } from "@/lib/a2a-remote-agent-delete";
import { a2aRemoteAgentDetailHref } from "@/lib/a2a-remote-agent-route";
import {
  type A2aRemoteAgent,
  useDeleteA2aRemoteAgent,
  useExternalAgentCapabilities,
} from "@/lib/a2a-remote-agents.query";
import {
  useAgentCatalog,
  useAllMatchingAgentCatalog,
} from "@/lib/agent-catalog.query";
import {
  useBulkDeleteProfiles,
  useDefaultAgentId,
  useDeleteProfile,
  useExportAgent,
  usePermanentlyDeleteProfile,
  usePersonalChatAgentId,
  usePinAgent,
  useRestoreProfile,
  useUpdateDefaultAgentId,
} from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import {
  type BulkOutcome,
  reportBulkOutcome,
  runBulkAction,
} from "@/lib/bulk-action";
import { BulkRangeSelectionScope } from "@/lib/bulk-range-selection-context";
import { FIELD_LABEL } from "@/lib/design/resource-lexicon";
import { useEnvironments } from "@/lib/environment.query";
import { useAppIconLogo, useAppName } from "@/lib/hooks/use-app-name";
import { useControlledRowSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useIacManagedLabel } from "@/lib/hooks/use-iac-managed-lock";
import { useQueryParamsAdapter } from "@/lib/hooks/use-query-params-adapter";
import { useRouter } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useOrganization,
} from "@/lib/organization.query";
import { useMyTeams } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { resolveCatalogEnvironmentLabel } from "../mcp/registry/_parts/catalog-environment-label";
import { AgentActions } from "./agent-actions";
import { AgentPinnedTiles } from "./agent-pinned-tiles";
import {
  AGENTS_PAGE_DESCRIPTION,
  AgentsTableSkeleton,
} from "./agents-skeleton";
import {
  agentListQuery,
  automaticPinIds,
  automaticPinsQuery,
  type CatalogFilters,
  pinnedAgentsQuery,
  pinsForViewer,
} from "./catalog-queries";

type AgentListRow =
  archestraApiTypes.GetAgentCatalogResponses["200"]["data"][number];
type AgentData = Extract<AgentListRow, { type: "agent" }>["value"];
/** What a row's actions hand back: the agent, without the row's counts. */
type AgentActionTarget = Omit<AgentData, "toolsCount" | "subagentsCount">;
type ExternalAgentData = Extract<AgentListRow, { type: "external" }>["value"];

function getAgentListRowId(row: AgentListRow) {
  return `${row.type}:${row.value.id}`;
}

function combineBulkOutcomes(outcomes: readonly BulkOutcome[]): BulkOutcome {
  return {
    succeeded: outcomes.flatMap((outcome) => outcome.succeeded),
    failed: outcomes.flatMap((outcome) => outcome.failed),
  };
}

function partitionAgentRows(rows: readonly AgentListRow[]) {
  const agents: AgentData[] = [];
  const externalAgents: ExternalAgentData[] = [];
  for (const row of rows) {
    if (row.type === "agent") agents.push(row.value);
    else externalAgents.push(row.value);
  }
  return { agents, externalAgents };
}

export default function AgentsPage() {
  return (
    <div className="w-full h-full">
      <ErrorBoundary>
        <Agents />
      </ErrorBoundary>
    </div>
  );
}

function Agents() {
  const queryParamsAdapter = useQueryParamsAdapter();
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ queryParamsAdapter });
  const router = useRouter();
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const { data: canCreateAgent } = useHasPermissions({ agent: ["create"] });
  const externalAgentCapabilities = useExternalAgentCapabilities();

  // Get pagination/filter params from URL
  const nameFilter = searchParams.get("name") || "";
  const appName = useAppName();
  const appIconLogo = useAppIconLogo();
  const runtimeFromUrl = searchParams.get("runtime");
  const runtimeFilter = runtimeOptions.find((id) => id === runtimeFromUrl);
  const sortByFromUrl = searchParams.get("sortBy") as
    | "name"
    | "createdAt"
    | "team"
    | "toolsCount"
    | "subagentsCount"
    | "lastUsedAt"
    | null;
  const sortDirectionFromUrl = searchParams.get("sortDirection") as
    | "asc"
    | "desc"
    | null;
  const scopeFilter = useScopeFilterParams({
    includeBuiltIn: true,
    queryParamsAdapter,
  });
  const labelsFromUrl = searchParams.get("labels");
  const includeBuiltIn = searchParams.get("builtIn") === "true";
  const statusFromUrl = searchParams.get("status") as
    | "active"
    | "deleted"
    | null;
  const providerApiKeyIdFromUrl = searchParams.get("providerApiKeyId");
  const providerApiKeyIdFilter =
    providerApiKeyIdFromUrl === "organization-default" ||
    isProviderApiKeyId(providerApiKeyIdFromUrl)
      ? providerApiKeyIdFromUrl
      : undefined;

  // Default sorting
  const sortBy = sortByFromUrl || DEFAULT_AGENT_SORT_BY;
  const sortDirection = sortDirectionFromUrl || DEFAULT_SORT_DIRECTION;
  const isDeletedView = statusFromUrl === "deleted";

  const catalogFilters = {
    sortBy,
    sortDirection,
    name: nameFilter || undefined,
    scope: scopeFilter.scope,
    teamIds: scopeFilter.teamIds,
    authorIds: scopeFilter.authorIds,
    excludeAuthorIds: scopeFilter.excludeAuthorIds,
    excludeOtherPersonalAgents: scopeFilter.excludeOtherPersonal,
    access: scopeFilter.access,
    sharedWith: scopeFilter.sharedWith,
    owner: scopeFilter.owner,
    includeBuiltIn: includeBuiltIn || !!nameFilter || undefined,
    labels: labelsFromUrl || undefined,
    status: statusFromUrl || undefined,
    providerApiKeyId: providerApiKeyIdFilter,
    runtime: runtimeFilter,
  } satisfies CatalogFilters;

  const { data: personalDefaultAgentId, isLoading: isDefaultAgentLoading } =
    useDefaultAgentId();
  const { data: organization, isLoading: isOrganizationLoading } =
    useOrganization();
  // Exactly one agent starts this viewer's new chats, so exactly one row is
  // badged — badging a personal pin AND the organization default would put two
  // answers on screen to a question that has one.
  const effectiveDefault = resolveDefaultAgentBadge({
    personalDefaultAgentId,
    organizationDefaultAgentId: organization?.defaultAgentId,
  });
  const { data: personalChatAgentId, isLoading: isPersonalChatAgentLoading } =
    usePersonalChatAgentId();
  // Until all three are known an automatic pin would show as a row first, and
  // the list (which leaves them out) would fetch a page replaced the moment
  // they arrive, so the list's queries wait for them too.
  const isPinnedForViewerLoading =
    isDefaultAgentLoading ||
    isOrganizationLoading ||
    isPersonalChatAgentLoading;
  // Pinned for the viewer without their pinning them: what starts their
  // chats, the assistant made for them, and the organization's default.
  const pinnedForViewer = pinsForViewer({
    personalDefaultAgentId,
    personalChatAgentId,
    organizationDefaultAgentId: organization?.defaultAgentId,
  });
  // The table leaves out what the viewer sees as automatic pins on the
  // server, so its count, paging and "select all" match the rows it shows.
  const excludeIds = isDeletedView
    ? undefined
    : automaticPinIds(pinnedForViewer);
  // The same pins as list rows, which carry everything the tile's menu acts on.
  const { data: automaticPinsResponse } = useAgentCatalog({
    ...automaticPinsQuery(excludeIds),
    enabled: !isPinnedForViewerLoading && !!excludeIds?.length,
  });

  const {
    data: currentCatalog,
    isPending,
    isFetching,
    isLoadingError: isAgentsLoadError,
    refetch: refetchAgents,
  } = useAgentCatalog({
    ...agentListQuery({
      filters: catalogFilters,
      pageIndex,
      pageSize,
      isDeletedView,
      excludeIds,
    }),
    enabled: isDeletedView || !isPinnedForViewerLoading,
  });
  const {
    data: pinnedAgentsResponse,
    isPending: isPinnedPending,
    isFetching: isPinnedFetching,
    isLoadingError: isPinnedAgentsLoadError,
    refetch: refetchPinnedAgents,
  } = useAgentCatalog({
    ...pinnedAgentsQuery(catalogFilters),
    enabled: !isDeletedView,
  });
  // Table rows already at hand when the page mounts (restored, or streamed
  // before its code loaded) render in the task after the first frame: the
  // shell, header and pinned tiles paint first, instead of waiting on one long
  // render of every row. An effect alone would not do: when the page mounts
  // in a synchronous update, React runs it, and renders its update, before
  // the browser paints.
  const [rowsReady, setRowsReady] = useState(false);
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timeout = setTimeout(() => setRowsReady(true), 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
    };
  }, []);
  const catalogResponse = rowsReady ? currentCatalog : undefined;
  // True only from mount to the deferred render: for that one frame the list
  // shows its placeholder even though its rows are at hand.
  const areRowsDeferred = !rowsReady && currentCatalog !== undefined;
  const automaticPinRows: AgentListRow[] = automaticPinsResponse?.data ?? [];
  const scopedCapabilities = useScopedCapabilities();
  const { data: canReadTeams } = useHasPermissions({ team: ["read"] });

  const { data: userTeams } = useMyTeams({
    enabled: !!canReadTeams,
  });

  const { data: isAgentAdmin } = useHasPermissions({ agent: ["update"] }, "*");
  const userTeamIdSet = new Set((userTeams ?? []).map((t) => t.id));

  const { data: environmentList } = useEnvironments();
  const environments = useMemo(
    () => environmentList?.environments ?? [],
    [environmentList],
  );
  const defaultEnvironment = useDefaultEnvironment();
  // Every agent sits in the default environment until someone defines another,
  // so the column would be a wall of one repeated value.
  const showEnvironmentColumn = environments.length > 0;

  // Users can always create personal agents, no team requirement needed

  const [sorting, setSorting] = useState<SortingState>([
    { id: sortBy, desc: sortDirection === "desc" },
  ]);

  // Sync sorting state with URL params
  useEffect(() => {
    setSorting([{ id: sortBy, desc: sortDirection === "desc" }]);
  }, [sortBy, sortDirection]);

  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);
  const [deletingExternalAgent, setDeletingExternalAgent] =
    useState<A2aRemoteAgent | null>(null);
  const [permanentlyDeletingAgent, setPermanentlyDeletingAgent] =
    useState<AgentActionTarget | null>(null);

  const [cloningAgent, setCloningAgent] = useState<AgentActionTarget | null>(
    null,
  );
  const [isImportDialogOpen, setIsImportDialogOpen] = useState(false);
  const exportAgent = useExportAgent();
  const restoreAgent = useRestoreProfile();
  const updateDefaultAgentId = useUpdateDefaultAgentId();
  const permanentlyDeleteAgent = usePermanentlyDeleteProfile();

  // The row's scope check travels with the id: it is computed per row, and the
  // dialog's restore is an update that has to answer to it.
  const [history, setHistory] = useState<{
    id: string;
    canModify: boolean;
  } | null>(null);

  // Create/edit/view used to be dialogs on this page, opened from
  // `?create=true`, `?edit=<id>` and `?view=<id>`; those links still arrive
  // (bookmarks, other pages) and now land on the routed pages.
  useEffect(() => {
    const redirect = resolveLegacyAgentDialogRedirect("agent", searchParams);
    if (redirect) router.replace(redirect);
  }, [searchParams, router]);

  // Update URL when sorting changes
  const handleSortingChange = useCallback(
    (updater: SortingState | ((old: SortingState) => SortingState)) => {
      const newSorting =
        typeof updater === "function" ? updater(sorting) : updater;
      setSorting(newSorting);

      if (newSorting.length > 0) {
        updateQueryParams({
          page: "1",
          sortBy: newSorting[0].id,
          sortDirection: newSorting[0].desc ? "desc" : "asc",
        });
      } else {
        updateQueryParams({
          page: "1",
          sortBy: null,
          sortDirection: null,
        });
      }
    },
    [sorting, updateQueryParams],
  );

  // Update URL when pagination changes
  const handlePaginationChange = useCallback(
    (newPagination: { pageIndex: number; pageSize: number }) => {
      setPagination(newPagination);
    },
    [setPagination],
  );

  const pinnedRows: AgentListRow[] = isDeletedView
    ? []
    : (pinnedAgentsResponse?.data ?? []).filter(
        (row): row is Extract<AgentListRow, { type: "agent" }> =>
          row.type === "agent",
      );
  const pageRows: AgentListRow[] = catalogResponse?.data ?? [];
  // Agents pinned for the viewer are tiles too, so the table leaves them out
  // like the ones they pinned themselves: each agent shows once.
  const autoPinnedIds = new Set(pinnedForViewer.map(({ id }) => id));
  const unpinnedRows = isDeletedView
    ? pageRows
    : pageRows.filter((row) => !autoPinnedIds.has(row.value.id));
  // The table's rows: pinned agents are tiles above it with no checkbox, so
  // selection and "page fully selected" count the table alone.
  const rows = unpinnedRows;
  const regularTotal = catalogResponse?.totals.agents ?? 0;
  const pagination = {
    pageIndex,
    pageSize,
    total: catalogResponse?.pagination.total ?? 0,
  };
  const showLoading =
    (isPending ||
      isFetching ||
      areRowsDeferred ||
      (!isDeletedView && (isPinnedPending || isPinnedFetching))) &&
    rows.length === 0;
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const bulkDeleteAgents = useBulkDeleteProfiles();
  const deleteExternalAgent = useDeleteA2aRemoteAgent();
  const bulkDeleteExternalAgents = useDeleteA2aRemoteAgent({ notify: false });
  const pinAgent = usePinAgent();
  // Derived from what is on screen rather than read straight out of
  // `rowSelection`: the table is server-paginated, so ids left behind by
  // another page drop out of both the count and the request. The trash view
  // renders no checkbox column, so it never surfaces a bar either.
  const filterSignature = JSON.stringify(catalogFilters);
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const allMatchingSelected = escalatedFor === filterSignature;
  const iacManagedLabel = useIacManagedLabel();
  const allMatchingContextRef = useRef({
    filterSignature,
    selected: allMatchingSelected,
  });
  allMatchingContextRef.current = {
    filterSignature,
    selected: allMatchingSelected,
  };
  // Delete is the only bulk action, so an external agent is selectable only
  // where its own grants allow deleting it, and an agent managed as code not
  // at all.
  const canSelectRow = (row: AgentListRow) =>
    row.type === "agent"
      ? !hasIacManagedLabel(row.value.labels, iacManagedLabel)
      : externalAgentCapabilities.can(row.value.id, "delete");
  const { effectiveRowSelection, onRowSelectionChange, rangeSelection } =
    useControlledRowSelection({
      rowSelection,
      setRowSelection,
      rows,
      getRowId: getAgentListRowId,
      allMatchingSelected,
      clearEscalation: () => setEscalatedFor(null),
      canSelect: canSelectRow,
    });
  const {
    data: allMatching,
    isFetching: isFetchingAllMatching,
    isError: isAllMatchingError,
    refetch: refetchAllMatching,
  } = useAllMatchingAgentCatalog(
    // The rows "select all" means are the table's: pinned agents are tiles.
    {
      ...catalogFilters,
      pinned: isDeletedView ? undefined : false,
      ...(excludeIds?.length ? { excludeIds } : {}),
    },
    {
      enabled: allMatchingSelected,
    },
  );

  useEffect(() => {
    if (!allMatchingSelected || !isAllMatchingError) return;
    toast.error("Couldn't select all matching agents", {
      id: "agents-all-matching-error",
      action: {
        label: "Retry",
        onClick: () => void refetchAllMatching(),
      },
    });
  }, [allMatchingSelected, isAllMatchingError, refetchAllMatching]);

  const pageSelection = isDeletedView
    ? []
    : rows.filter(
        (row) =>
          canSelectRow(row) &&
          effectiveRowSelection[getAgentListRowId(row)] === true,
      );
  const selectedRows =
    allMatchingSelected && allMatching
      ? allMatching.filter(canSelectRow)
      : pageSelection;
  const {
    agents: selectedRegularAgents,
    externalAgents: selectedExternalAgents,
  } = partitionAgentRows(selectedRows);
  const selectedCount = selectedRows.length;
  const bulkSelectionOverLimit = selectedCount > MAX_BULK_IDS;
  const allMatchingSelectionUnavailable =
    allMatchingSelected &&
    (isFetchingAllMatching || isAllMatchingError || bulkSelectionOverLimit);
  const openBulkDelete = () => {
    setBulkDeleteOpen(true);
    if (allMatchingSelected) void refetchAllMatching();
  };

  const selectablePageCount = rows.filter(canSelectRow).length;
  // The total counts every visible external agent. Only a viewer who may
  // delete all of them can select all of them.
  const totalSelectableCount =
    regularTotal +
    (externalAgentCapabilities.canEvery("delete")
      ? (catalogResponse?.totals.externalAgents ?? 0)
      : 0);
  const bulkDeletePermissions = {
    ...(selectedRegularAgents.length > 0 ? { agent: ["delete" as const] } : {}),
  };
  const bulkBusy =
    bulkDeleteAgents.isPending ||
    bulkDeleteExternalAgents.isPending ||
    isFetchingAllMatching;
  const bulkDeleteDescription = (() => {
    const noun = selectedCount === 1 ? "agent" : "agents";
    if (selectedExternalAgents.length === 0) {
      return `Delete ${selectedCount} ${noun}? ${selectedCount === 1 ? "It moves" : "They move"} to Deleted, where ${selectedCount === 1 ? "it" : "they"} can be restored.`;
    }

    const externalCount = selectedExternalAgents.length;
    const assignmentCount = selectedExternalAgents.reduce(
      (total, agent) => total + agent.assignmentCount,
      0,
    );
    const assignmentConsequence =
      assignmentCount > 0
        ? ` Their ${assignmentCount} subagent ${assignmentCount === 1 ? "assignment" : "assignments"} will also be removed.`
        : "";
    return `Delete ${selectedCount} ${noun}? This includes ${externalCount} external A2A ${externalCount === 1 ? "agent" : "agents"} and removes their stored connection ${externalCount === 1 ? "credential" : "credentials"}.${assignmentConsequence} This cannot be undone.`;
  })();
  const clearSelection = useCallback(() => {
    setRowSelection({});
    setEscalatedFor(null);
  }, []);
  const hasActiveFilters = !!(
    nameFilter ||
    scopeFilter.hasActiveScopeFilters ||
    includeBuiltIn ||
    labelsFromUrl ||
    isDeletedView ||
    providerApiKeyIdFilter ||
    runtimeFilter
  );
  // Left out when every agent the viewer has, or every one matching the
  // filters, is a pinned tile: an empty section would only say there is
  // nothing else. With neither pins nor rows it stays, as the empty state.
  const showAllAgentsSection =
    unpinnedRows.length > 0 ||
    isPending ||
    areRowsDeferred ||
    // A later page keeps its table, so its pagination can lead back.
    pageIndex > 0 ||
    (pinnedRows.length === 0 &&
      pageRows.length === 0 &&
      // The automatic pins ignore the filters, so only an unfiltered list
      // can leave its table out for them.
      (hasActiveFilters || pinnedForViewer.length === 0));

  const clearFilters = useCallback(() => {
    updateQueryParams({
      page: "1",
      name: null,
      scope: null,
      teamIds: null,
      authorIds: null,
      excludeAuthorIds: null,
      access: null,
      sharedWith: null,
      owner: null,
      builtIn: null,
      labels: null,
      status: null,
      providerApiKeyId: null,
      runtime: null,
    });
  }, [updateQueryParams]);

  const renderAgentActions = (
    agent: AgentData,
    variant: "row" | "menu" = "row",
  ) => {
    const canModify = computeCanModifyAgent({
      scopedGrants: scopedCapabilities.data ?? [],
      agent,
      isAdmin: !!isAgentAdmin,
      isTeamAdmin: false,
      currentUserId,
      userTeamIds: userTeamIdSet,
    });
    return (
      <AgentActions
        agent={agent}
        canModify={canModify}
        variant={variant}
        onEdit={(target) => router.push(agentConfigureHref("agent", target.id))}
        onView={(target) => router.push(agentDetailHref("agent", target.id))}
        onDelete={setDeletingAgentId}
        onRestore={(agentId) => {
          restoreAgent.mutate(agentId, {
            onSuccess: (data) => {
              if (!data) return;
              toast.success("Agent restored successfully");
            },
          });
        }}
        onPermanentlyDelete={setPermanentlyDeletingAgent}
        onClone={setCloningAgent}
        onTogglePin={(target) =>
          pinAgent.mutate({ id: target.id, pinned: !target.pinnedAt })
        }
        personalDefault={
          agent.agentType === "agent" &&
          !agent.builtIn &&
          offersDefaultPin({ agentId: agent.id, badge: effectiveDefault })
            ? {
                isDefault: agent.id === personalDefaultAgentId,
                onToggle: (target, makeDefault) => {
                  updateDefaultAgentId.mutate(makeDefault ? target.id : null, {
                    onSuccess: (data) => {
                      if (!data) return;
                      toast.success(
                        makeDefault
                          ? `${target.name} is now your default agent`
                          : `${target.name} is no longer your default agent`,
                      );
                    },
                  });
                },
              }
            : undefined
        }
        onHistory={(id, historyCanModify) =>
          setHistory({ id, canModify: historyCanModify })
        }
        onExport={(agentData) => {
          exportAgent.mutate(agentData.id, {
            onSuccess: (data) => {
              if (!data) return;
              const blob = new Blob([JSON.stringify(data, null, 2)], {
                type: "application/json",
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `${agentData.name.replace(/\s+/g, "-").toLowerCase()}-agent.json`;
              a.click();
              URL.revokeObjectURL(url);
            },
          });
        }}
      />
    );
  };

  const openExternalAgent = (agent: A2aRemoteAgent) =>
    router.push(a2aRemoteAgentDetailHref(agent.id));

  const renderExternalAgentActions = (agent: A2aRemoteAgent) => (
    <A2aRemoteAgentActions
      agent={agent}
      canEdit={externalAgentCapabilities.can(agent.id, "update")}
      canDelete={externalAgentCapabilities.can(agent.id, "delete")}
      onOpen={() => openExternalAgent(agent)}
      onDelete={() => setDeletingExternalAgent(agent)}
    />
  );

  const columns: ColumnDef<AgentListRow>[] = [
    // A deleted row can only be restored or purged, neither of which this
    // selection drives, so the trash view keeps its rows unselectable.
    ...(isDeletedView
      ? []
      : [
          createSelectColumn<AgentListRow>({
            rowLabel: (row) => `Select ${row.value.name}`,
            allLabel: "Select all agents on this page",
            canSelect: canSelectRow,
            disabledReason: (row) =>
              row.type === "agent"
                ? "Managed as code: delete it in its source"
                : "Requires permission to delete external A2A agents",
          }),
        ]),
    {
      id: "name",
      accessorFn: (row) => row.value.name,
      size: 240,
      header: ({ column }) => <SortableHeader column={column} label="Name" />,
      cell: ({ row }) => {
        const item = row.original;
        if (item.type === "external") {
          const agent = item.value;
          return (
            <AgentNameCell
              name={agent.name}
              icon={<AgentIcon size={20} />}
              href={a2aRemoteAgentDetailHref(agent.id)}
              description={agent.description || "External A2A agent"}
              extraBadges={<Badge variant="secondary">A2A</Badge>}
            />
          );
        }

        const agent = item.value;
        return (
          <AgentNameCell
            name={agent.name}
            icon={<AgentIcon icon={agent.icon} size={20} />}
            // A trashed agent has no detail page: `GET /api/agents/:id`
            // filters deleted rows, so the link would land on "not found".
            href={
              agent.deletedAt ? undefined : agentDetailHref("agent", agent.id)
            }
            builtIn={agent.builtIn ?? undefined}
            description={agent.description}
            owner={{ resource: agent, currentUserId }}
            labels={agent.labels}
            nameIndicator={
              !agent.deletedAt && (
                <AgentScheduleIndicator
                  agentId={agent.id}
                  agentName={agent.name}
                />
              )
            }
            extraBadges={
              <>
                {agent.runtime != null && (
                  // Named, and linked to its settings, for the people who
                  // administer runtimes; the plain mark for everyone else.
                  <AgentRuntimeBadge runtime={agent.runtime} fallback="pill" />
                )}
                {effectiveDefault?.agentId === agent.id ? (
                  <DefaultAgentTag source={effectiveDefault.source} />
                ) : null}
              </>
            }
          />
        );
      },
    },
    {
      id: "toolsCount",
      header: ({ column }) => <SortableHeader column={column} label="Tools" />,
      size: 90,
      // The same counts the card shows. Access used to sit here, as the word
      // "Permissions" linking to the tab that owns it, which is a link and
      // not a value: every internal row read the same and sorted on nothing.
      cell: ({ row }) =>
        row.original.type === "external" ? (
          <span className="text-sm text-muted-foreground">-</span>
        ) : (
          <span className="text-sm text-muted-foreground">
            {row.original.value.accessAllTools
              ? "All"
              : row.original.value.toolsCount}
          </span>
        ),
    },
    {
      id: "subagentsCount",
      header: ({ column }) => (
        <SortableHeader column={column} label="Subagents" />
      ),
      size: 100,
      cell: ({ row }) =>
        row.original.type === "external" ? (
          <span className="text-sm text-muted-foreground">-</span>
        ) : (
          <span className="text-sm text-muted-foreground">
            {row.original.value.accessAllSubagents
              ? "All"
              : row.original.value.subagentsCount}
          </span>
        ),
    },
    {
      id: "lastUsedAt",
      header: ({ column }) => (
        <SortableHeader column={column} label="Last used" />
      ),
      // Fits the longest relative time, "less than a minute ago", with room
      // before the Provider icon.
      size: 180,
      cell: ({ row }) => (
        <span className="whitespace-nowrap text-sm text-muted-foreground">
          {formatRelativeTimeFromNow(row.original.value.lastUsedAt ?? null, {
            neverLabel: "Never",
          })}
        </span>
      ),
    },
    {
      id: "provider",
      header: () => <span className="whitespace-nowrap">Provider</span>,
      enableSorting: false,
      size: 96,
      cell: ({ row }) =>
        row.original.type === "external" ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <AgentProviderIndicator
            usesOrganizationDefault={
              !row.original.value.resolvedLlmPersonalSubscription &&
              !row.original.value.llmApiKeyId &&
              !row.original.value.modelId
            }
            personalSubscription={
              row.original.value.resolvedLlmPersonalSubscription === true
            }
            provider={row.original.value.resolvedLlmProvider}
            keyName={row.original.value.resolvedLlmProviderKeyName}
            modelName={row.original.value.resolvedLlmModelName}
          />
        ),
    },
    ...(showEnvironmentColumn
      ? [
          {
            id: "environment",
            header: FIELD_LABEL.environment,
            enableSorting: false,
            size: 120,
            cell: ({ row }) => {
              if (row.original.type === "external") {
                return <span className="text-muted-foreground">—</span>;
              }
              const label =
                resolveCatalogEnvironmentLabel({
                  environmentId: row.original.value.environmentId ?? null,
                  environments,
                  defaultEnvironmentName: defaultEnvironment.name,
                }) ?? defaultEnvironment.name;
              return (
                // A plain badge with nothing to activate: the click may reach
                // the row and open the agent, like the rest of the cell.
                <Badge variant="outline" className="text-muted-foreground">
                  <span className="max-w-32 truncate">{label}</span>
                </Badge>
              );
            },
          } satisfies ColumnDef<AgentListRow>,
        ]
      : []),
    {
      id: "actions",
      header: "Actions",
      enableHiding: false,
      // Pin, then Edit, Chat and the menu as one group.
      size: 156,
      cell: AgentRowActionsCell,
    },
  ];

  const bulkActions = (
    <BulkActions
      count={selectedCount}
      noun="agent"
      onClear={clearSelection}
      busy={bulkBusy}
      selectAllMatching={{
        total: allMatchingSelected ? selectedCount : totalSelectableCount,
        pageFullySelected:
          selectablePageCount > 0 &&
          pageSelection.length === selectablePageCount,
        active: allMatchingSelected,
        onSelectAll: () => setEscalatedFor(filterSignature),
        matchDescription: nameFilter
          ? "match this search query"
          : "match the current filters",
      }}
    >
      <PermissionButton
        permissions={bulkDeletePermissions}
        disabled={allMatchingSelectionUnavailable}
        variant="destructive"
        size="sm"
        onClick={openBulkDelete}
      >
        <Trash2 className="h-4 w-4" />
        <span>Delete</span>
      </PermissionButton>
    </BulkActions>
  );

  const renderLoadingSection = (title: string) => (
    <section className="space-y-3">
      <TableSectionHeading title={title} bulkActions={bulkActions} />
      <AgentsTableSkeleton showEnvironment={showEnvironmentColumn} />
    </section>
  );

  const renderAgentSection = ({
    title,
    sectionRows,
    sectionPagination,
  }: {
    title: string;
    sectionRows: AgentListRow[];
    sectionPagination?: { pageIndex: number; pageSize: number; total: number };
  }) =>
    // The first page draws as the route's skeleton did until it arrives, so
    // the rows replace placeholders of their own size.
    showLoading && sectionRows.length === 0 ? (
      renderLoadingSection(title)
    ) : (
      <section className="space-y-3">
        <TableSectionHeading title={title} bulkActions={bulkActions} />
        <AgentRowActionsContext.Provider
          value={(row) =>
            row.type === "external"
              ? renderExternalAgentActions(row.value)
              : renderAgentActions(row.value)
          }
        >
          <DataTable
            columns={columns}
            tableClassName="table-fixed"
            fixedWidthColumnIds={[
              "toolsCount",
              "subagentsCount",
              "lastUsedAt",
              "team",
              "provider",
              "environment",
            ]}
            flexibleColumnIds={["name"]}
            columnDropOrder={[
              "environment",
              "provider",
              "lastUsedAt",
              "subagentsCount",
              "toolsCount",
            ]}
            data={sectionRows}
            isLoading={showLoading}
            getRowId={getAgentListRowId}
            rowSelection={effectiveRowSelection}
            onRowSelectionChange={onRowSelectionChange}
            rangeSelection={rangeSelection}
            hideSelectedCount
            sorting={sorting}
            onSortingChange={handleSortingChange}
            manualSorting
            manualPagination
            pagination={sectionPagination}
            onPaginationChange={
              sectionPagination ? handlePaginationChange : undefined
            }
            onRowClick={
              isDeletedView
                ? undefined
                : (row, event) =>
                    openRowOnPlainClick(event, () => {
                      if (row.type === "external") {
                        openExternalAgent(row.value);
                      } else {
                        router.push(agentDetailHref("agent", row.value.id));
                      }
                    })
            }
            emptyIcon={Bot}
            emptyMessage="No agents found"
            hasActiveFilters={hasActiveFilters}
            filteredEmptyMessage={
              isDeletedView
                ? "No deleted agents found."
                : "No agents match your filters"
            }
            onClearFilters={clearFilters}
          />
        </AgentRowActionsContext.Provider>
      </section>
    );

  return (
    <PageLayout
      title="Agents"
      description={
        <p className="text-sm text-muted-foreground">
          {AGENTS_PAGE_DESCRIPTION}
        </p>
      }
      actionButton={
        <div className="flex items-center gap-2">
          {canCreateAgent && (
            <Button
              size="sm"
              onClick={() => router.push(agentNewHref("agent"))}
              data-testid={E2eTestId.CreateAgentButton}
            >
              <Plus className="h-4 w-4" />
              Add Agent
            </Button>
          )}
          <ResourceListActions resource="agent">
            {canCreateAgent && (
              <DropdownMenuItem onSelect={() => setIsImportDialogOpen(true)}>
                <Upload className="h-4 w-4" />
                <span>Import Agent</span>
              </DropdownMenuItem>
            )}
          </ResourceListActions>
        </div>
      }
    >
      {isAgentsLoadError || (!isDeletedView && isPinnedAgentsLoadError) ? (
        <QueryLoadError
          title="Couldn't load your agents"
          onRetry={() => {
            void refetchAgents();
            if (!isDeletedView) void refetchPinnedAgents();
          }}
        />
      ) : (
        <BulkRangeSelectionScope>
          <div>
            <div>
              <CollectionFilters>
                <FilterBar
                  leading
                  onClearFilters={hasActiveFilters ? clearFilters : undefined}
                  search={
                    <SearchInput
                      isLoading={isFetching || isPinnedFetching}
                      objectNamePlural="agents"
                      searchFields={["name"]}
                      paramName="name"
                      className={filterSearchClass}
                      queryParamsAdapter={queryParamsAdapter}
                    />
                  }
                >
                  <ResourceAccessFilter
                    resource="agent"
                    noun="agents"
                    offerBuiltIn
                    queryParamsAdapter={queryParamsAdapter}
                  />
                  <ResourceScopeFilter
                    showLabels
                    queryParamsAdapter={queryParamsAdapter}
                  />
                  <Select
                    value={runtimeFilter ?? "all"}
                    onValueChange={(runtime) =>
                      updateQueryParams({
                        page: "1",
                        runtime: runtime === "all" ? null : runtime,
                      })
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="Filter by agent runtime"
                      className={filterControlClass({
                        active: !!runtimeFilter,
                      })}
                    >
                      <SelectValue placeholder="All runtimes" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All runtimes</SelectItem>
                      <SelectItem value="chat">
                        <span className="flex items-center gap-2">
                          <span aria-hidden="true">
                            <PlatformAgentIcon
                              appIconLogo={appIconLogo}
                              size={16}
                            />
                          </span>
                          <span>{appName}</span>
                        </span>
                      </SelectItem>
                      {AGENT_CATALOG_IDS.map((id) => (
                        <SelectItem key={id} value={id}>
                          <span className="flex items-center gap-2">
                            <span aria-hidden="true">
                              <CatalogAgentIcon id={id} size={16} />
                            </span>
                            <span>{AGENT_CATALOG_NAMES[id]}</span>
                          </span>
                        </SelectItem>
                      ))}
                      <SelectItem value="custom">
                        <span className="flex items-center gap-2">
                          <Code aria-hidden="true" className="size-4" />
                          <span>Custom image</span>
                        </span>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <ProviderKeyFilterSelect
                    allowOrganizationDefault
                    value={providerApiKeyIdFilter}
                    onValueChange={(providerApiKeyId) =>
                      updateQueryParams({ page: "1", providerApiKeyId })
                    }
                  />
                  <ResourceDeletedStatusFilter
                    deletePermission={{ agent: ["delete"] }}
                    queryParamsAdapter={queryParamsAdapter}
                  />
                </FilterBar>
                {!canReadTeams && (
                  <PermissionRequirementHint
                    message="Team-based filters and sharing details are unavailable without"
                    permissions={[{ resource: "team", action: "read" }]}
                  />
                )}
                <ActiveFilterBadges queryParamsAdapter={queryParamsAdapter} />
              </CollectionFilters>

              <div data-testid={E2eTestId.AgentsTable} className="space-y-6">
                {!isDeletedView && (
                  <AgentPinnedTiles
                    pinned={pinnedRows.flatMap((row) =>
                      row.type === "agent" ? [row.value] : [],
                    )}
                    inView={[...automaticPinRows, ...pageRows].flatMap((row) =>
                      row.type === "agent" ? [row.value] : [],
                    )}
                    pinnedFor={pinnedForViewer}
                    renderMenu={(id) => {
                      // The full row, which every action needs.
                      const row = [
                        ...automaticPinRows,
                        ...pinnedRows,
                        ...pageRows,
                      ].find((candidate) => candidate.value.id === id);
                      return row?.type === "agent"
                        ? renderAgentActions(row.value, "menu")
                        : null;
                    }}
                    isLoading={isPinnedPending || isPinnedForViewerLoading}
                    onUnpin={(agent) =>
                      pinAgent.mutate({ id: agent.id, pinned: false })
                    }
                  />
                )}
                {isDeletedView
                  ? renderAgentSection({
                      title: "Deleted agents",
                      sectionRows: unpinnedRows,
                      sectionPagination: {
                        pageIndex,
                        pageSize,
                        total: pagination.total,
                      },
                    })
                  : isPinnedForViewerLoading
                    ? // Held until the automatic pins are known, so none shows
                      // as a row first; drawn as the loading table it becomes.
                      renderLoadingSection("All agents")
                    : showAllAgentsSection
                      ? renderAgentSection({
                          title: "All agents",
                          sectionRows: unpinnedRows,
                          sectionPagination: {
                            pageIndex,
                            pageSize,
                            total: pagination.total,
                          },
                        })
                      : null}
              </div>

              {bulkDeleteOpen && (
                <DeleteConfirmDialog
                  open={bulkDeleteOpen}
                  onOpenChange={setBulkDeleteOpen}
                  title="Delete agents"
                  description={bulkDeleteDescription}
                  isPending={
                    bulkDeleteAgents.isPending ||
                    bulkDeleteExternalAgents.isPending
                  }
                  confirmDisabled={allMatchingSelectionUnavailable}
                  onConfirm={async () => {
                    if (allMatchingSelectionUnavailable) return;
                    const outcomes: BulkOutcome[] = [];
                    if (selectedRegularAgents.length > 0) {
                      outcomes.push(
                        await bulkDeleteAgents.mutateAsync(
                          selectedRegularAgents,
                        ),
                      );
                    }
                    if (selectedExternalAgents.length > 0) {
                      outcomes.push(
                        await runBulkAction({
                          items: selectedExternalAgents,
                          describe: (agent) => agent.name,
                          run: (agent) =>
                            bulkDeleteExternalAgents.mutateAsync(agent.id),
                        }),
                      );
                    }
                    const outcome = combineBulkOutcomes(outcomes);
                    reportBulkOutcome({
                      outcome,
                      verb: "Deleted",
                      failureVerb: "delete",
                      noun: "agent",
                    });
                    setBulkDeleteOpen(false);
                    // Rows that failed stay ticked so the selection can be
                    // retried rather than rebuilt.
                    if (outcome.failed.length === 0) clearSelection();
                  }}
                  confirmLabel="Delete agents"
                  pendingLabel="Deleting..."
                />
              )}

              {deletingAgentId && (
                <DeleteAgentDialog
                  agentId={deletingAgentId}
                  open={!!deletingAgentId}
                  onOpenChange={(open) => !open && setDeletingAgentId(null)}
                />
              )}

              <DeleteConfirmDialog
                open={deletingExternalAgent !== null}
                onOpenChange={(open) => !open && setDeletingExternalAgent(null)}
                title="Remove external A2A agent?"
                description={
                  deletingExternalAgent
                    ? getA2aRemoteAgentDeleteDescription(deletingExternalAgent)
                    : ""
                }
                isPending={deleteExternalAgent.isPending}
                onConfirm={() => {
                  if (!deletingExternalAgent) return;
                  deleteExternalAgent.mutate(deletingExternalAgent.id, {
                    onSuccess: () => setDeletingExternalAgent(null),
                  });
                }}
              />

              {permanentlyDeletingAgent && (
                <DeleteConfirmDialog
                  open={!!permanentlyDeletingAgent}
                  onOpenChange={(open) =>
                    !open && setPermanentlyDeletingAgent(null)
                  }
                  title="Delete agent permanently"
                  description={AGENT_PAGE_CONFIGS.agent.permanentDeleteDescription(
                    permanentlyDeletingAgent.name,
                  )}
                  isPending={permanentlyDeleteAgent.isPending}
                  onConfirm={() => {
                    permanentlyDeleteAgent.mutate(permanentlyDeletingAgent.id, {
                      onSuccess: (ok) => {
                        if (ok) setPermanentlyDeletingAgent(null);
                      },
                    });
                  }}
                  confirmLabel={PERMANENT_DELETE_LABEL}
                />
              )}

              <ImportAgentDialog
                open={isImportDialogOpen}
                onOpenChange={setIsImportDialogOpen}
                onSuccess={() => {}}
              />

              <CloneAgentDialog
                agent={cloningAgent}
                onOpenChange={(open) => {
                  if (!open) setCloningAgent(null);
                }}
                onCloned={(cloned) => {
                  // Land on the clone's Configuration step so it can be renamed
                  // straight away.
                  router.push(
                    agentConfigureHref("agent", cloned.id, "configuration"),
                  );
                }}
              />

              <AgentVersionHistoryDialog
                agentId={history?.id ?? null}
                canModify={!!history?.canModify}
                onOpenChange={(open) => {
                  if (!open) setHistory(null);
                }}
              />
            </div>
          </div>
        </BulkRangeSelectionScope>
      )}
    </PageLayout>
  );
}

function DeleteAgentDialog({
  agentId,
  open,
  onOpenChange,
}: {
  agentId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const deleteAgent = useDeleteProfile();

  // `mutate` with callbacks rather than an awaited `mutateAsync`: the query
  // layer rejects on failure (and toasts), and an unhandled rejection here
  // would take the page down instead.
  const handleDelete = useCallback(() => {
    deleteAgent.mutate(agentId, {
      onSuccess: (result) => {
        if (!result) return;
        toast.success("Agent deleted successfully");
        onOpenChange(false);
      },
    });
  }, [agentId, deleteAgent, onOpenChange]);

  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Delete Agent"
      description="Are you sure you want to delete this agent? It moves to Deleted, where it can be restored."
      isPending={deleteAgent.isPending}
      onConfirm={handleDelete}
      confirmLabel="Delete Agent"
      pendingLabel="Deleting..."
    />
  );
}

// TanStack renders cells as components. Keep this type stable across list
// refreshes while context supplies the latest permissions and action handlers.
const AgentRowActionsContext = createContext<
  ((row: AgentListRow) => ReactNode) | null
>(null);

function AgentRowActionsCell({ row }: CellContext<AgentListRow, unknown>) {
  const renderActions = useContext(AgentRowActionsContext);
  // Shield the whole cell, including disabled actions' tooltip wrappers.
  // Right-aligned so rows with fewer actions (external A2A agents, which have
  // no pin or chat) still end flush with the others.
  return (
    <RowClickShield className="flex justify-end">
      {renderActions?.(row.original)}
    </RowClickShield>
  );
}

const runtimeOptions = ["chat", "custom", ...AGENT_CATALOG_IDS] as const;
