"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  isPlaywrightCatalogItem,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, MoreHorizontal, Route, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { resolveCatalogEnvironmentLabel } from "@/app/mcp/registry/_parts/catalog-environment-label";
import {
  computeDeploymentStatusSummary,
  type DeploymentStatusSummary,
} from "@/app/mcp/registry/_parts/deployment-status";
import {
  bulkRemoveCopy,
  bulkRemoveKindOf,
} from "@/app/mcp/registry/_parts/desktop-mcp-install";
import { mcpRegistryInstallPriority } from "@/app/mcp/registry/_parts/mcp-registry-visibility";
import { McpServerAttentionList } from "@/app/mcp/registry/_parts/mcp-server-attention-list";
import type {
  CatalogItem,
  InstalledServer,
  RegistryListItem,
} from "@/app/mcp/registry/_parts/mcp-server-card";
import { runsInEnvironment } from "@/app/mcp/registry/_parts/mcp-server-type";
import {
  FILTER_GROUPS,
  type FilterGroup,
  INSTALLED_STATUS_VALUE,
  ISSUE_OPTIONS,
  NOT_INSTALLED_STATUS_VALUE,
  type RegistryFilters,
  type SortKey,
  STATUS_OPTIONS,
  emptyRegistryFilters,
  selectedAttentionFacet,
  withAttentionFacet,
} from "@/app/mcp/registry/_parts/registry-list-controls";
import {
  buildRegistryListQuery,
  registryPageFromParams,
  registryQueryInputs,
  sameRankTiers,
  sortKeyFromParams,
  sortParamsForKey,
  withoutOrder,
} from "@/app/mcp/registry/_parts/registry-list-query";
import { RegistryPageServersProvider } from "@/app/mcp/registry/_parts/registry-page-servers";
import { useCatalogInstall } from "@/app/mcp/registry/_parts/use-catalog-install";
import { useDesktopInstallState } from "@/app/mcp/registry/_parts/use-desktop-install-state";
import {
  type MyListView,
  useDefaultAccess,
  useMyList,
} from "@/app/next/_parts/my-list";
import { MyListChip } from "@/app/next/_parts/my-list-row";
import { openRowOnPlainClick } from "@/components/agent-pages/row-click-shield";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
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
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SectionTitle } from "@/components/kit/section";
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
import Link from "@/components/link";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { BulkRangeSelectionController } from "@/lib/bulk-range-selection";
import { useEnvironments } from "@/lib/environment.query";
import {
  fetchInternalMcpCatalogItem,
  useMcpRegistryIssueIndex,
  useMcpRegistryMatchingIds,
  useMcpRegistryPage,
  useMcpServersForCatalogs,
} from "@/lib/mcp/mcp-registry.query";
import {
  attentionCatalogIds,
  attentionRankTiers,
  type McpServerAttentionFacet,
} from "@/lib/mcp/mcp-server-issues";
import {
  useBulkUninstallMcpServers,
  useMcpDeploymentStatuses,
  useMcpInstallationStatusCacheSync,
} from "@/lib/mcp/mcp-server.query";
import { useCanReauthenticateInputsReady } from "@/lib/mcp/use-can-reauthenticate";
import { useMcpServerIssues } from "@/lib/mcp/use-mcp-server-issues";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { AvailableSection, useAvailableOpen } from "./_parts/available-section";
import { DeviceServerRow, useDeviceServers } from "./_parts/device-servers";
import { useRememberRegistryOrder } from "./_parts/list-order";
import { NewServerButton } from "./_parts/new-server-button";
import { registryListItem, serverHref } from "./_parts/registry-links";
import { RegistryNameCell } from "./_parts/registry-name-cell";
import { RegistryRowActions } from "./_parts/registry-row-actions";
import { RegistryStatus } from "./_parts/registry-status";
import { useAddProgress } from "./_parts/use-add-progress";
import { useCommonFilters } from "./_parts/use-common-filters";
import { useMissing } from "./_parts/use-install-refusal";
import { useRegistryReinstall } from "./_parts/use-registry-reinstall";
import { useReinstallNeed } from "./_parts/use-reinstall-need";

/**
 * /next: the reader's MCP servers under what they can add, or as the
 * registry all of them.
 */
export default function NextMcpRegistryPage() {
  return (
    <ErrorBoundary>
      <McpRegistry />
    </ErrorBoundary>
  );
}

function McpRegistry() {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const defaultAccess = useDefaultAccess("mcp");
  const scopeFilter = useScopeFilterParams({ defaultAccess });
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;

  // ===== URL state =====
  // The list keeps its state in the URL, written with the browser's own
  // history call as the old list did: Next keeps `useSearchParams` in step,
  // and nothing asks the server for the route again.
  const writeParams = useCallback(
    (change: (params: URLSearchParams) => void) => {
      const params = new URLSearchParams(searchParams.toString());
      change(params);
      params.delete("page");
      const qs = params.toString();
      window.history.replaceState(
        null,
        "",
        qs ? `${pathname}?${qs}` : pathname,
      );
    },
    [searchParams, pathname],
  );
  const search = searchParams.get("search") ?? "";
  const labels = searchParams.get("labels") ?? undefined;
  const { pageIndex, pageSize } = registryPageFromParams(searchParams);
  const sort = sortKeyFromParams(searchParams);
  const filters = useMemo<RegistryFilters>(() => {
    const next = emptyRegistryFilters();
    for (const group of FILTER_GROUPS) {
      next[group] = new Set(searchParams.getAll(group));
    }
    return next;
  }, [searchParams]);
  const setGroup = (group: FilterGroup, values: Iterable<string>) =>
    writeParams((params) => {
      params.delete(group);
      for (const value of values) params.append(group, value);
    });
  const setSort = (key: SortKey) =>
    writeParams((params) => {
      const { sortBy, sortDirection } = sortParamsForKey(key);
      params.set("sortBy", sortBy);
      params.set("sortDirection", sortDirection);
    });
  const setPagination = (next: { pageIndex: number; pageSize: number }) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("page", String(next.pageIndex + 1));
    params.set("pageSize", String(next.pageSize));
    window.history.replaceState(null, "", `${pathname}?${params.toString()}`);
  };

  // ===== Data =====
  const { data: issueIndex, isError: isIssueIndexError } =
    useMcpRegistryIssueIndex();
  useMcpInstallationStatusCacheSync();
  const install = useCatalogInstall();
  const { installingItemId, installingServerIds } = install;
  const { statuses: deploymentStatuses, state: deploymentFeedState } =
    useMcpDeploymentStatuses();
  const { data: environmentList } = useEnvironments();
  const environments = environmentList?.environments;
  const { issuesByCatalog, facetCounts } =
    useMcpServerIssues(deploymentStatuses);
  const { data: isRegistryAdmin } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const { data: canCreate } = useHasPermissions({ mcpRegistry: ["create"] });
  const installRefusal = useMissing({ mcpServerInstallation: ["create"] });
  const { data: canBulkUninstall } = useHasPermissions({
    mcpServerInstallation: ["delete"],
  });

  const facet = selectedAttentionFacet(filters.status);
  // The alerts are about every server.
  const myList = useMyList("mcp", {
    registryParams: ["issue"],
    needsRegistry: facet !== null,
  });
  const setFacet = (next: McpServerAttentionFacet | null) =>
    writeParams((params) => {
      params.delete("status");
      for (const value of withAttentionFacet(filters.status, next)) {
        params.append("status", value);
      }
      if (!next) params.delete("issue");
    });
  // An admin answers for every server, so "waiting on someone else" is theirs.
  useEffect(() => {
    if (isRegistryAdmin && facet === "others") setFacet("you");
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- react to the role and the facet only
  }, [isRegistryAdmin, facet]);
  // ===== What the reader has, and what they can add =====
  const progress = useAddProgress();
  const availableOpen = useAvailableOpen();
  // One search finds both, until the available ones have a search of their own.
  const searchesBoth =
    !myList.onRegistry && !availableOpen && search.trim() !== "";
  // The alerts view keeps every server of theirs: one they created can need
  // them while it is installed for somebody else only.
  const list = searchesBoth
    ? "reachable"
    : myList.onRegistry
      ? undefined
      : facet
        ? "mine"
        : "installed";
  const deviceServers = useDeviceServers({ enabled: !myList.onRegistry });
  const deviceOnly =
    deviceServers.length > 0 && searchParams.get(DEVICE_PARAM) === "1";

  const facetCatalogIds = useMemo(
    () =>
      facet
        ? new Set(attentionCatalogIds(issuesByCatalog, { audience: facet }))
        : null,
    [issuesByCatalog, facet],
  );

  // The server ranks "action required" itself; once the browser holds the
  // live feed and finds the server's ranking stale, it sends its own.
  const liveAttentionTiers = useMemo(
    () => attentionRankTiers(issuesByCatalog),
    [issuesByCatalog],
  );
  const reauthInputsReady = useCanReauthenticateInputsReady();
  const liveTiersReady =
    !!issueIndex && deploymentFeedState === "ready" && reauthInputsReady;
  const [sendLiveTiers, setSendLiveTiers] = useState(false);

  const listQuery = useMemo(
    () =>
      buildRegistryListQuery({
        searchParams,
        access: {
          access: myList.onRegistry ? scopeFilter.access : undefined,
          list,
          sharedWith: scopeFilter.sharedWith,
          owner: scopeFilter.owner,
        },
        environments: environments ?? [],
        authors: issueIndex?.catalogItems ?? [],
        issuesByCatalog,
        // What was just added comes first, where the reader looks for it.
        attentionTiers:
          !myList.onRegistry && progress.addedIds.length > 0
            ? [
                progress.addedIds,
                ...liveAttentionTiers.map((tier) =>
                  tier.filter((id) => !progress.addedIds.includes(id)),
                ),
              ]
            : sendLiveTiers
              ? liveAttentionTiers
              : undefined,
      }),
    [
      searchParams,
      myList.onRegistry,
      list,
      progress.addedIds,
      scopeFilter.access,
      scopeFilter.sharedWith,
      scopeFilter.owner,
      environments,
      issueIndex,
      issuesByCatalog,
      sendLiveTiers,
      liveAttentionTiers,
    ],
  );
  const { needsEnvironments, needsIssueIndex, needsIssues } =
    registryQueryInputs(searchParams);
  const queryInputsReady =
    (!needsIssueIndex || !!issueIndex || isIssueIndexError) &&
    (!needsEnvironments || environmentList !== undefined) &&
    (!needsIssues || deploymentFeedState !== "loading");
  const offset = pageIndex * pageSize;
  const page = useMcpRegistryPage(
    { ...listQuery, limit: pageSize, offset },
    {
      enabled: queryInputsReady && !myList.redirecting,
      placeholderScope: facet ?? myList.view,
    },
  );
  const serverTiers = page.data?.attentionTiers;
  useEffect(() => {
    if (
      !sendLiveTiers &&
      liveTiersReady &&
      serverTiers &&
      !sameRankTiers(serverTiers, liveAttentionTiers)
    ) {
      setSendLiveTiers(true);
    }
  }, [sendLiveTiers, liveTiersReady, serverTiers, liveAttentionTiers]);
  const rows = useMemo(
    () => (deviceOnly ? [] : (page.data?.data ?? [])),
    [deviceOnly, page.data?.data],
  );
  const total = deviceOnly ? 0 : (page.data?.pagination.total ?? 0);

  useRememberRegistryOrder({
    filters: listQuery,
    offset,
    ids: rows.map((row) => row.id),
    total,
    ready: page.isSuccess && !page.isPlaceholderData,
  });

  // A filter, an uninstall or another session can shrink the list under a
  // later page: land on the last page that still exists.
  useEffect(() => {
    if (deviceOnly || !page.data || page.isPlaceholderData || !queryInputsReady)
      return;
    const last = Math.max(0, Math.ceil(total / pageSize) - 1);
    if (pageIndex > last) setPagination({ pageIndex: last, pageSize });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- setPagination reads the current URL
  }, [page.data, page.isPlaceholderData, queryInputsReady, total, pageIndex]);

  // ===== The installs of the rows on the page =====
  const { data: installedServers } = useMcpServersForCatalogs(
    rows.map((row) => row.id),
  );
  const serversByCatalog = useMemo(() => {
    const map = new Map<string, InstalledServer[]>();
    for (const server of installedServers ?? []) {
      if (!server.catalogId) continue;
      map.set(server.catalogId, [...(map.get(server.catalogId) ?? []), server]);
    }
    return map;
  }, [installedServers]);
  const installedServerOf = (id: string) => {
    const servers = serversByCatalog.get(id);
    return servers?.length
      ? aggregateInstallations(servers, currentUserId)
      : undefined;
  };
  const desktopStateOf = useDesktopInstallState({
    items: rows,
    servers: installedServers,
  });
  const deploymentOf = (
    row: RegistryListItem,
  ): DeploymentStatusSummary | null => {
    const installed = installedServerOf(row.id);
    if (
      row.serverType !== "local" ||
      !installed ||
      (deploymentFeedState !== "ready" &&
        deploymentFeedState !== "reconnecting")
    ) {
      return null;
    }
    return computeDeploymentStatusSummary([installed.id], deploymentStatuses);
  };
  const environmentLabelOf = (row: RegistryListItem) =>
    runsInEnvironment(row.serverType)
      ? (resolveCatalogEnvironmentLabel({
          environmentId: row.environmentId,
          environments: environments ?? [],
        }) ?? null)
      : null;
  const isRowInstalling = (row: RegistryListItem) => {
    const installed = installedServerOf(row.id);
    return (
      installingItemId === row.id ||
      (!!installed && installingServerIds.has(installed.id))
    );
  };

  // ===== Row flows =====
  const { onReinstall, dialogs: reinstallDialogs } = useRegistryReinstall({
    install,
    installedServers,
    issueIndex,
    isIssueIndexError,
  });
  // A flow a row starts loads the full item (its configuration) first.
  const withFullItem =
    <Args extends unknown[]>(
      action: (item: CatalogItem, ...args: Args) => unknown,
    ) =>
    async (row: RegistryListItem, ...args: Args) => {
      const item = await fetchInternalMcpCatalogItem(queryClient, row.id);
      if (item) await action(item, ...args);
    };
  const installItem = (item: CatalogItem) => {
    if (item.serverType === "remote") return install.installRemote(item);
    if (isPlaywrightCatalogItem(item.id)) return;
    if (item.serverType === "desktop_mcp") return install.installDesktop(item);
    return install.installLocal(item);
  };
  const handleInstall = withFullItem(installItem);
  const installById = async (id: string) => {
    const item = await fetchInternalMcpCatalogItem(queryClient, id);
    if (item) await installItem(item);
  };
  const handleReinstall = withFullItem(onReinstall);
  useEffect(() => {
    install.installFromSearchParams();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only on a URL change; installFromSearchParams is stable
  }, [searchParams]);

  // ===== Filters =====
  const common = useCommonFilters({
    params: searchParams,
    write: writeParams,
  });

  const accessRelations = scopeFilter.access ?? [];
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || isRegistryAdmin || accessOn("others"),
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "mcpRegistry",
    visible: true,
    value: scopeFilter.sharedWith ?? [],
    onChange: (next) =>
      writeParams((params) =>
        setOrDelete(params, "sharedWith", next.join(",")),
      ),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "mcpRegistry",
    visible: true,
    value: scopeFilter.owner ?? [],
    onChange: (next) =>
      writeParams((params) => setOrDelete(params, "owner", next.join(","))),
  });
  const installValues: string[] = [...filters.status].filter(
    (value) =>
      value === INSTALLED_STATUS_VALUE || value === NOT_INSTALLED_STATUS_VALUE,
  );
  const labelOf = (
    options: { value: string; label: string }[],
    value: string,
  ) => options.find((option) => option.value === value)?.label ?? value;
  const alertOptions = [
    { value: "all", label: "All servers" },
    { value: "you", label: "Needs my action" },
    ...(!isRegistryAdmin || facet === "others"
      ? [{ value: "others", label: "Waiting on someone else" }]
      : []),
    ...(facetCounts.muted > 0 || facet === "muted"
      ? [{ value: "muted", label: "Dismissed alerts" }]
      : []),
  ];
  const filterCategories: FilterCategory[] = [
    {
      id: "device",
      label: "On this device",
      summary: deviceOnly ? "Only these" : "",
      visible: deviceServers.length > 0,
      active: deviceOnly,
      onClear: () => writeParams((params) => params.delete(DEVICE_PARAM)),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All" },
            { value: "only", label: "Only on this device" },
          ]}
          value={deviceOnly ? "only" : "all"}
          onChange={(value) =>
            writeParams((params) =>
              setOrDelete(params, DEVICE_PARAM, value === "only" ? "1" : ""),
            )
          }
        />
      ),
    },
    {
      id: "access",
      label: "Access",
      visible: myList.onRegistry,
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations, defaultAccess) !== null,
      onClear: () =>
        writeParams((params) => {
          params.delete("access");
          params.delete("sharedWith");
          params.delete("owner");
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
            writeParams((params) =>
              setOrDelete(
                params,
                "access",
                serializeAccess(next, defaultAccess) ?? "",
              ),
            );
          }}
        />
      ),
    },
    { ...sharedWithCategory, visible: myList.onRegistry },
    { ...ownerCategory, visible: myList.onRegistry },
    common.labels,
    {
      id: "attention",
      label: "Alerts",
      visible: myList.onRegistry,
      summary: facet === null ? "" : labelOf(alertOptions, facet),
      active: facet !== null,
      onClear: () => setFacet(null),
      panel: (
        <FilterSingleChoice
          options={alertOptions}
          value={facet ?? "all"}
          onChange={(value) =>
            setFacet(
              value === "all" ? null : (value as McpServerAttentionFacet),
            )
          }
        />
      ),
    },
    {
      id: "issue",
      label: "Issue",
      summary: summarizeSelection(
        [...filters.issue].map((value) => labelOf(ISSUE_OPTIONS, value)),
      ),
      active: filters.issue.size > 0,
      visible: facet !== null || filters.issue.size > 0,
      onClear: () => setGroup("issue", []),
      panel: (
        <FilterMultiChoice
          options={ISSUE_OPTIONS}
          values={[...filters.issue]}
          onChange={(values) => setGroup("issue", values)}
        />
      ),
    },
    {
      id: "installed",
      label: "Installed",
      summary: summarizeSelection(
        installValues.map((value) => labelOf(STATUS_OPTIONS, value)),
      ),
      active: installValues.length > 0,
      // The reader's own page is split by it already.
      visible:
        (facet === null && (myList.onRegistry || searchesBoth)) ||
        installValues.length > 0,
      onClear: () =>
        setGroup(
          "status",
          [...filters.status].filter((value) => !installValues.includes(value)),
        ),
      panel: (
        <FilterMultiChoice
          options={STATUS_OPTIONS}
          values={installValues}
          onChange={(values) =>
            setGroup("status", [
              ...[...filters.status].filter(
                (value) => !installValues.includes(value),
              ),
              ...values,
            ])
          }
        />
      ),
    },
    common.environment,
    common.author,
    common.order,
  ];
  const narrowed = Boolean(
    labels ||
    scopeFilter.hasActiveScopeFilters ||
    FILTER_GROUPS.some((group) =>
      group !== "status" ? filters[group].size > 0 : installValues.length,
    ),
  );
  const filtered = narrowed || deviceOnly || search.trim() !== "";
  // They aren't in the registry, so only a search can tell them apart. Shown
  // once, under the first page.
  const shownDeviceServers =
    deviceOnly || (pageIndex === 0 && !narrowed && !facet)
      ? deviceServers.filter((server) =>
          server.name.toLowerCase().includes(search.trim().toLowerCase()),
        )
      : [];
  // "Reinstall" is a button in words: its column makes room for it.
  const reinstalls = rows.some(
    (row) =>
      row.catalogReinstallRequired ||
      serversByCatalog.get(row.id)?.some((server) => server.reinstallRequired),
  );
  const empty = rows.length === 0 && shownDeviceServers.length === 0;
  // Clearing keeps the alerts view: it is the question being asked, and the
  // filters are what narrowed its answer.
  const clearFilters = () =>
    writeParams((params) => {
      for (const param of [
        "search",
        "labels",
        DEVICE_PARAM,
        ...FILTER_GROUPS,
        ...RESOURCE_ACCESS_FILTER_PARAMS,
      ]) {
        params.delete(param);
      }
      for (const value of withAttentionFacet(new Set(), facet)) {
        params.append("status", value);
      }
    });

  // ===== Selection (uninstall) =====
  const matchQuery = withoutOrder(listQuery);
  const filterSignature = JSON.stringify(matchQuery);
  const [selected, setSelected] = useState<
    ReadonlyMap<string, { id: string; name: string; serverId: string | null }>
  >(new Map());
  const [selectionSignature, setSelectionSignature] = useState(filterSignature);
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  if (selectionSignature !== filterSignature) {
    setSelectionSignature(filterSignature);
    setSelected(new Map());
  }
  const allMatchingSelected = escalatedFor === filterSignature;
  const allMatching = useMcpRegistryMatchingIds(matchQuery, {
    enabled: allMatchingSelected,
  });
  const rangeSelection = useRef(new BulkRangeSelectionController()).current;
  const shiftHeld = useRef(false);
  const clearSelection = () => {
    setSelected(new Map());
    setEscalatedFor(null);
  };
  const canSelect = (row: RegistryListItem) =>
    !isPlaywrightCatalogItem(row.id) &&
    row.install.visibleCount > 0 &&
    !isRowInstalling(row);
  const selectableRows = rows.filter(canSelect);
  const selectableIds = selectableRows.map((row) => row.id);
  const isSelected = (id: string) =>
    allMatchingSelected ? selectableIds.includes(id) : selected.has(id);
  const pageSelected = selectableRows.filter((row) => isSelected(row.id));
  const pageFullySelected =
    selectableRows.length > 0 && pageSelected.length === selectableRows.length;
  const anySelected = selected.size > 0 || allMatchingSelected;
  const entryOf = (row: RegistryListItem) => ({
    id: row.id,
    name: row.name,
    serverId: installedServerOf(row.id)?.id ?? row.install.primaryServerId,
  });
  const toggleRow = (row: RegistryListItem) => {
    const current = Object.fromEntries(
      [...(allMatchingSelected ? selectableIds : selected.keys())].map((id) => [
        id,
        true,
      ]),
    );
    const next = rangeSelection.update({
      current,
      orderedIds: selectableIds,
      targetId: row.id,
      range: shiftHeld.current,
    });
    setSelected((previous) => {
      const map = new Map<
        string,
        { id: string; name: string; serverId: string | null }
      >();
      for (const [id, on] of Object.entries(next)) {
        if (!on) continue;
        const kept = previous.get(id);
        const onPage = rows.find((each) => each.id === id);
        if (kept) map.set(id, kept);
        else if (onPage) map.set(id, entryOf(onPage));
      }
      return map;
    });
    setEscalatedFor(null);
  };
  const toggleAll = (on: boolean) => {
    setEscalatedFor(null);
    setSelected((previous) => {
      const map = new Map(previous);
      for (const row of selectableRows) {
        if (on) map.set(row.id, entryOf(row));
        else map.delete(row.id);
      }
      return map;
    });
  };
  const toUninstall = allMatchingSelected
    ? (allMatching.data?.data ?? [])
        .filter((row) => !isPlaywrightCatalogItem(row.id))
        .map((row) => ({ id: row.primaryServerId, name: row.name }))
    : [...selected.values()].flatMap((row) =>
        row.serverId && !isPlaywrightCatalogItem(row.id)
          ? [{ id: row.serverId, name: row.name }]
          : [],
      );
  const selectedCount = allMatchingSelected
    ? (allMatching.data?.data.length ?? page.data?.selectableTotal ?? 0)
    : selected.size;
  const removeCopy = bulkRemoveCopy(
    toUninstall.map((server) =>
      bulkRemoveKindOf({
        serverId: server.id,
        servers: issueIndex?.servers,
        catalogItems: issueIndex?.catalogItems,
        viewerId: currentUserId,
      }),
    ),
  );
  const bulkUninstall = useBulkUninstallMcpServers();
  const [bulkUninstalling, setBulkUninstalling] = useState(false);

  // ===== Render =====
  const loading = (!page.data || page.isPending) && !page.isError;
  const installedCatalogCount = new Set(
    (issueIndex?.servers ?? [])
      .map((server) => server.catalogId)
      .filter((id): id is string => !!id && id !== ARCHESTRA_MCP_CATALOG_ID),
  ).size;
  const nameSort =
    sort === "name-asc" ? "asc" : sort === "name-desc" ? "desc" : null;
  const toolsSort = sort === "most-tools" ? "desc" : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={myList.title}
        actions={
          <>
            {!myList.onRegistry && isRegistryAdmin && (
              <ManageAllLink href={myList.registry.href} />
            )}
            {myList.onRegistry && (
              <ResourceListActions resource="mcpRegistry" />
            )}
          </>
        }
        primaryAction={<NewServerButton />}
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {!myList.onRegistry && (
          <AvailableSection
            progress={progress}
            listHidden={searchesBoth}
            environmentLabelOf={environmentLabelOf}
            onAdd={handleInstall}
          />
        )}
        <section
          aria-label={myList.onRegistry ? myList.title : "Installed"}
          className={cn("flex flex-col", myList.onRegistry ? "gap-8" : "gap-3")}
        >
          {!myList.onRegistry && (
            <div className="flex min-h-8 items-center">
              <SectionTitle>
                {searchesBoth ? "Results" : "Installed"}
              </SectionTitle>
            </div>
          )}
          <FilterBar
            search={{
              value: search,
              onChange: (value) =>
                writeParams((params) =>
                  setOrDelete(params, "search", value.trim() ? value : ""),
                ),
              placeholder:
                availableOpen && !myList.onRegistry
                  ? "Search installed"
                  : "Search by name",
              loading: page.isFetching,
            }}
            categories={filterCategories}
            trailing={
              facet ? undefined : (
                <SelectionBar
                  count={selectedCount}
                  onClear={clearSelection}
                  selectAllMatching={{
                    total: page.data?.selectableTotal ?? 0,
                    active: allMatchingSelected,
                    pageFullySelected,
                    onSelectAll: () => setEscalatedFor(filterSignature),
                  }}
                >
                  {canBulkUninstall && (
                    <SelectionAction
                      destructive
                      disabled={
                        toUninstall.length === 0 ||
                        bulkUninstall.isPending ||
                        allMatching.isFetching
                      }
                      onClick={() => setBulkUninstalling(true)}
                    >
                      <Trash2 />
                      <span>{removeCopy.action}</span>
                    </SelectionAction>
                  )}
                </SelectionBar>
              )
            }
          />

          <RegistryPageServersProvider servers={installedServers}>
            {page.isError && !page.data ? (
              <LoadError
                title="Couldn't load MCP servers"
                error={page.error}
                onRetry={() => void page.refetch()}
              />
            ) : facet ? (
              rows.length === 0 && !loading ? (
                facetCatalogIds?.size === 0 ? (
                  <EmptyCard
                    icon={CheckCircle2}
                    title={
                      facet === "muted"
                        ? "You have not dismissed any alerts"
                        : facet === "others"
                          ? "No alerts need action by another user"
                          : installedCatalogCount === 1
                            ? "Your installed MCP server is healthy"
                            : `All ${installedCatalogCount} installed MCP servers are healthy`
                    }
                    description={
                      facet === "muted"
                        ? "Alerts you dismiss stay listed here, so a dismissed problem is never invisible."
                        : facet === "others"
                          ? "This view contains unresolved issues owned by someone you can identify only when your role permits it."
                          : "Servers that fail to start, stop running, or need re-authentication show up here."
                    }
                  />
                ) : (
                  <TableCard>
                    <TableEmpty
                      title="No MCP servers match your filters"
                      action={
                        <Button type="button" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      }
                    />
                  </TableCard>
                )
              ) : (
                // The alerts view keeps the old per-alert list for now: its rows
                // are alerts (one per connection), not servers.
                <McpServerAttentionList
                  key={attentionListKey(searchParams)}
                  items={rows}
                  issuesByCatalog={issuesByCatalog}
                  servers={installedServers ?? []}
                  facet={facet}
                  pagination={{ pageIndex, pageSize, total }}
                  onPaginationChange={setPagination}
                  tableContext={{
                    getServerInfo: (item) => {
                      const installed = installedServerOf(item.id);
                      return {
                        installedServer: installed,
                        isInstallInProgress:
                          !!installed && installingServerIds.has(installed.id),
                        currentUserHasPersonalInstallation: false,
                      };
                    },
                    envLabelByCatalog: new Map(
                      rows.map((row) => [row.id, environmentLabelOf(row)]),
                    ),
                    deploymentFeedState,
                    deploymentStatuses,
                    installingItemId,
                    onInstall: handleInstall,
                    onCancelInstallation: install.cancelInstallation,
                  }}
                  onReinstall={handleReinstall}
                />
              )
            ) : !loading && empty && !filtered ? (
              <EmptyCard
                icon={Route}
                title={
                  myList.onRegistry
                    ? "No MCP servers yet"
                    : "No MCP servers installed yet"
                }
                description="Add an MCP server to give your agents its tools."
                action={<NewServerButton />}
              />
            ) : (
              <TableCard aria-busy={loading || undefined}>
                {loading ? (
                  <div className="flex flex-col gap-4 p-4">
                    <Skeleton className="h-5 w-1/2" />
                    <Skeleton className="h-5 w-2/3" />
                    <Skeleton className="h-5 w-1/3" />
                  </div>
                ) : empty ? (
                  <TableEmpty
                    title="No MCP servers match your filters"
                    action={
                      <Button type="button" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : (
                  <Table>
                    <TableHeader>
                      <Th
                        leading={
                          <TableSelectAll
                            label="Select all MCP servers on this page"
                            checked={
                              pageFullySelected
                                ? true
                                : pageSelected.length > 0
                                  ? "indeterminate"
                                  : false
                            }
                            anySelected={anySelected}
                            onCheckedChange={(on) => toggleAll(on === true)}
                          />
                        }
                        sort={{
                          direction: nameSort,
                          onSort: (direction: SortDirection) =>
                            setSort(
                              direction === "asc" ? "name-asc" : "name-desc",
                            ),
                        }}
                      >
                        Name
                      </Th>
                      <Th className={cn("w-[184px]", COLUMN.status)}>Status</Th>
                      <Th
                        className={cn("w-[96px]", COLUMN.tools)}
                        sort={{
                          direction: toolsSort,
                          // The API orders tools most-first only.
                          onSort: () => setSort("most-tools"),
                        }}
                      >
                        Tools
                      </Th>
                      <Th
                        className={cn(
                          reinstalls ? "w-[144px]" : "w-[112px]",
                          shownDeviceServers.length > 0 && "@md:w-[176px]",
                        )}
                      >
                        <span className="sr-only">Actions</span>
                      </Th>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const installed = installedServerOf(row.id);
                        const installing = isRowInstalling(row);
                        const desktopState = desktopStateOf(row);
                        return (
                          <RegistryRow
                            key={row.id}
                            row={row}
                            listView={myList.view}
                            checked={isSelected(row.id)}
                            anySelected={anySelected}
                            selectable={canSelect(row)}
                            disabledReason={
                              row.install.visibleCount === 0
                                ? row.serverType === "desktop_mcp"
                                  ? "Connect it from your device before selecting it"
                                  : "Install this server before selecting it"
                                : "Wait for installation to finish"
                            }
                            environmentLabel={environmentLabelOf(row)}
                            onToggle={() => toggleRow(row)}
                            onShift={(held) => {
                              shiftHeld.current = held;
                            }}
                            problem={issuesByCatalog
                              .get(row.id)
                              ?.some((issue) => !issue.muted)}
                            servers={serversByCatalog.get(row.id) ?? []}
                            onOpen={() => router.push(serverHref(row.id))}
                            status={(needsReinstall) => (
                              <RegistryStatus
                                needsReinstall={needsReinstall}
                                serverType={row.serverType}
                                installed={
                                  !!installed && row.install.installedForViewer
                                }
                                installing={
                                  installingItemId === row.id ||
                                  (installing && !desktopState)
                                }
                                desktopState={desktopState}
                                issues={issuesByCatalog.get(row.id)}
                                deployment={deploymentOf(row)}
                              />
                            )}
                            actions={
                              <RegistryRowActions
                                item={row}
                                servers={serversByCatalog.get(row.id) ?? []}
                                issues={issuesByCatalog.get(row.id) ?? []}
                                isInstalling={
                                  installingItemId === row.id ||
                                  (!desktopState && installing)
                                }
                                desktopState={desktopState}
                                onInstall={handleInstall}
                                onReinstall={handleReinstall}
                                onCancelInstallation={
                                  install.cancelInstallation
                                }
                              />
                            }
                          />
                        );
                      })}
                      {shownDeviceServers.map((server) => (
                        <DeviceServerRow
                          key={server.id}
                          server={server}
                          progress={
                            server.registry
                              ? progress.of(server.registry.id)
                              : null
                          }
                          refusal={installRefusal}
                          canCreate={!!canCreate}
                          statusClassName={COLUMN.status}
                          toolsClassName={COLUMN.tools}
                          onAdd={(id) => void installById(id)}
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
                  noun="MCP servers"
                />
              </TableCard>
            )}

            {install.dialogs}
            {reinstallDialogs}
          </RegistryPageServersProvider>
        </section>
      </div>

      <ConfirmDialog
        open={bulkUninstalling}
        onOpenChange={setBulkUninstalling}
        title={removeCopy.title}
        description={removeCopy.description}
        confirmLabel={removeCopy.confirm}
        pendingLabel={removeCopy.confirming}
        isPending={bulkUninstall.isPending}
        onConfirm={() => {
          bulkUninstall.mutate(toUninstall, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: removeCopy.verb,
                failureVerb: removeCopy.failureVerb,
                noun: "server",
              });
              setBulkUninstalling(false);
              // Rows that failed stay selected, so it can be retried.
              if (outcome.failed.length === 0) clearSelection();
            },
          });
        }}
      />
    </div>
  );
}

function RegistryRow({
  row,
  listView,
  checked,
  anySelected,
  selectable,
  disabledReason,
  environmentLabel,
  onToggle,
  onShift,
  onOpen,
  servers,
  status: statusFor,
  problem,
  actions,
}: {
  row: RegistryListItem;
  listView: MyListView;
  checked: boolean;
  anySelected: boolean;
  selectable: boolean;
  disabledReason: string;
  environmentLabel: string | null;
  onToggle: () => void;
  onShift: (held: boolean) => void;
  onOpen: () => void;
  servers: InstalledServer[];
  status: (needsReinstall: boolean) => React.ReactNode;
  /** The status is trouble, so a card too narrow for its column shows it too. */
  problem: boolean | undefined;
  actions: React.ReactNode;
}) {
  const { needed } = useReinstallNeed({ item: row, servers });
  const status = statusFor(needed);
  return (
    <Tr
      selected={checked}
      className="cursor-pointer"
      // Shift-click on a row's box selects the range from the last one.
      onPointerDownCapture={(event) => onShift(event.shiftKey)}
      onKeyDownCapture={(event) => onShift(event.shiftKey)}
      onClick={(event) => {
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
        <RegistryNameCell
          row={row}
          environmentLabel={environmentLabel}
          leading={
            <TableRowSelect
              icon={
                <McpCatalogIcon
                  icon={row.iconUrl ?? row.icon}
                  catalogId={row.id}
                  size={14}
                />
              }
              label={`Select ${row.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={selectable ? onToggle : undefined}
              disabledReason={selectable ? undefined : disabledReason}
            />
          }
        >
          <MyListChip item={registryListItem(row)} view={listView} />
          {problem && <span className="shrink-0 @xl:hidden">{status}</span>}
        </RegistryNameCell>
      </Td>
      <Td className={COLUMN.status}>{status}</Td>
      <Td muted className={COLUMN.tools}>
        {row.toolCount ?? 0}
      </Td>
      <Td actions>
        <div
          className={cn(
            "flex justify-end",
            // A reinstall is work that waits: its button doesn't hide.
            !needed && TABLE_ROW_ACTION_CLASS,
            "has-[[data-state=open]]:opacity-100",
          )}
        >
          {actions}
        </div>
      </Td>
    </Tr>
  );
}

/** The way to the whole registry; a phone has it in a menu. */
function ManageAllLink({ href }: { href: string }) {
  const label = "Manage all MCP servers in your organization";
  return (
    <>
      <span className="hidden sm:contents">
        <Tooltip content={label} side="bottom">
          <Button asChild>
            <Link href={href} aria-label={label}>
              Manage all
            </Link>
          </Button>
        </Tooltip>
      </span>
      <span className="contents sm:hidden">
        <Menu>
          <MenuTrigger asChild>
            <Button type="button" variant="ghost" icon aria-label="More">
              <MoreHorizontal />
            </Button>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem asChild>
              <Link href={href}>Manage all</Link>
            </MenuItem>
          </MenuContent>
        </Menu>
      </span>
    </>
  );
}

/** Its installs folded into one: the viewer's first, with every user of any. */
function aggregateInstallations(
  servers: InstalledServer[],
  currentUserId: string | undefined,
): InstalledServer {
  if (servers.length === 1) return servers[0];
  const base = [...servers].sort(
    (a, b) =>
      mcpRegistryInstallPriority(a, currentUserId) -
      mcpRegistryInstallPriority(b, currentUserId),
  )[0];
  const users = new Set<string>();
  const userDetails: Array<
    NonNullable<InstalledServer["userDetails"]>[number] & { serverId: string }
  > = [];
  for (const server of servers) {
    for (const userId of server.users ?? []) users.add(userId);
    for (const detail of server.userDetails ?? []) {
      if (!userDetails.some((each) => each.userId === detail.userId)) {
        userDetails.push({ ...detail, serverId: server.id });
      }
    }
  }
  return { ...base, users: [...users], userDetails };
}

/** Changing a filter remounts the alerts list, which clears its selection. */
function attentionListKey(searchParams: { toString(): string }) {
  const params = new URLSearchParams(searchParams.toString());
  params.delete("page");
  params.delete("pageSize");
  return params.toString();
}

function setOrDelete(params: URLSearchParams, key: string, value: string) {
  if (value) params.set(key, value);
  else params.delete(key);
}

/**
 * Columns leave as the table's card narrows, Tools first, so the table never
 * scrolls sideways and Name keeps at least 240px.
 */
const COLUMN = {
  status: "hidden @xl:table-cell",
  tools: "hidden @2xl:table-cell",
};

const DEVICE_PARAM = "device";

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
