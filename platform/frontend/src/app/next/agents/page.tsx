"use client";

import {
  AGENT_CATALOG_NAMES,
  hasIacManagedLabel,
  MAX_BULK_IDS,
} from "@archestra/shared";
import {
  Bot,
  ChevronDown,
  MessageCircle,
  Network,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  agentListQuery,
  automaticPinIds,
  automaticPinsQuery,
  type CatalogFilters,
  pinnedAgentsQuery,
  pinsForViewer,
} from "@/app/agents/catalog-queries";
import { resolveCatalogEnvironmentLabel } from "@/app/mcp/registry/_parts/catalog-environment-label";
import { useDefaultAccess, useMyList } from "@/app/next/_parts/my-list";
import {
  MY_LIST_ACTIONS_WIDTH,
  MyListNotice,
  NothingNew,
} from "@/app/next/_parts/my-list-row";
import {
  offersDefaultPin,
  resolveDefaultAgentBadge,
} from "@/components/default-agent-tag";
import { ImportAgentDialog } from "@/components/import-agent-dialog";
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
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import {
  type ListStatus,
  useStatusFilterCategory,
} from "@/components/list-filters/status-filter";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { isProviderApiKeyId } from "@/components/provider-key-filter-select";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { DEFAULT_AGENT_SORT_BY, DEFAULT_SORT_DIRECTION } from "@/consts";
import { getA2aRemoteAgentDeleteDescription } from "@/lib/a2a-remote-agent-delete";
import { a2aRemoteAgentNewHref } from "@/lib/a2a-remote-agent-route";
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
  useLabelKeys,
  useLabelValues,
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
  formatPermissionConstraint,
  holdsItemGrant,
} from "@/lib/auth/auth.utils";
import {
  type BulkOutcome,
  reportBulkOutcome,
  runBulkAction,
} from "@/lib/bulk-action";
import { draftChatHref } from "@/lib/chat/chat-launch";
import { useEnvironments } from "@/lib/environment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useIsGlobalAdmin,
  useOrganization,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { useAgentActionDialogs } from "./_parts/agent-action-dialogs";
import { agentActionReasons } from "./_parts/agent-action-reasons";
import { legacyListRedirect, NEW_AGENT_HREF } from "./_parts/agent-links";
import {
  type AgentListRow,
  type AgentRowData,
  type AgentRowHandlers,
  AgentTableRow,
  COLUMN,
  ExternalTableRow,
} from "./_parts/agent-rows";
import {
  ACCESS_OPTION_IDS,
  ACCESS_OPTIONS,
  type AccessOptionId,
  accessOptionsOn,
  accessParamsFor,
  parseRuntime,
  parseSortField,
  RUNTIME_OPTIONS,
  type RuntimeOption,
  type SortField,
} from "./_parts/list-filters";
import { listEntryId, useRememberAgentOrder } from "./_parts/list-order";
import { PinnedAgentTiles } from "./_parts/pinned-tiles";

/**
 * /next: the agents in the reader's list, pinned ones first. As the registry
 * it lists every agent they can open.
 */
export default function NextAgentsPage() {
  const router = useRouter();
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();

  // Create, edit and view were dialogs on the old list; their links land
  // on the /next pages.
  useEffect(() => {
    const redirect = legacyListRedirect(new URLSearchParams(searchParams));
    if (redirect) router.replace(redirect);
  }, [searchParams, router]);

  const myList = useMyList("agents", { registryParams: REGISTRY_PARAMS });

  // ===== Filters, from the URL =====
  const name = searchParams.get("name") || "";
  const runtime = parseRuntime(searchParams.get("runtime"));
  const sortBy: SortField =
    parseSortField(searchParams.get("sortBy")) ?? DEFAULT_AGENT_SORT_BY;
  const sortDirection =
    searchParams.get("sortDirection") === "asc" ||
    searchParams.get("sortDirection") === "desc"
      ? (searchParams.get("sortDirection") as "asc" | "desc")
      : DEFAULT_SORT_DIRECTION;
  const defaultAccess = useDefaultAccess("agents");
  const scopeFilter = useScopeFilterParams({
    includeBuiltIn: true,
    defaultAccess,
  });
  const builtInOnly = scopeFilter.scope === "built_in";
  const includeBuiltIn = searchParams.get("builtIn") === "true";
  const labels = searchParams.get("labels") || undefined;
  const status: ListStatus =
    searchParams.get("status") === "deleted" ? "deleted" : "active";
  const isDeletedView = status === "deleted";
  // Only the reader's own list has tiles: elsewhere every agent is a row.
  const hasTiles = myList.view === "mine";
  const providerParam = searchParams.get("providerApiKeyId");
  const providerApiKeyId =
    providerParam === "organization-default" ||
    isProviderApiKeyId(providerParam)
      ? providerParam
      : undefined;

  const catalogFilters = {
    sortBy,
    sortDirection,
    name: name || undefined,
    scope: scopeFilter.scope,
    teamIds: scopeFilter.teamIds,
    authorIds: scopeFilter.authorIds,
    excludeAuthorIds: scopeFilter.excludeAuthorIds,
    excludeOtherPersonalAgents: scopeFilter.excludeOtherPersonal,
    access: myList.onRegistry ? scopeFilter.access : undefined,
    list: myList.list,
    sharedWith: scopeFilter.sharedWith,
    owner: scopeFilter.owner,
    includeBuiltIn: includeBuiltIn || !!name || undefined,
    labels,
    status: isDeletedView ? "deleted" : undefined,
    providerApiKeyId,
    runtime,
  } satisfies CatalogFilters;
  const filtered = Boolean(
    name ||
    scopeFilter.hasActiveScopeFilters ||
    includeBuiltIn ||
    labels ||
    isDeletedView ||
    providerApiKeyId ||
    runtime,
  );
  const clearFilters = () =>
    updateQueryParams({
      page: "1",
      name: null,
      scope: null,
      builtIn: null,
      labels: null,
      status: null,
      providerApiKeyId: null,
      runtime: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  // ===== Pins =====
  const { data: personalDefaultAgentId, isLoading: defaultLoading } =
    useDefaultAgentId();
  const { data: organization, isLoading: organizationLoading } =
    useOrganization();
  const { data: personalChatAgentId, isLoading: personalLoading } =
    usePersonalChatAgentId();
  const pinsLoading = defaultLoading || organizationLoading || personalLoading;
  // One agent starts the reader's new chats, so one row is badged.
  const effectiveDefault = resolveDefaultAgentBadge({
    personalDefaultAgentId,
    organizationDefaultAgentId: organization?.defaultAgentId,
  });
  const pinnedForViewer = pinsForViewer({
    personalDefaultAgentId,
    personalChatAgentId,
    organizationDefaultAgentId: organization?.defaultAgentId,
  });
  // The table leaves out the agents pinned for the reader, so its count,
  // paging and "select all" match the rows it shows.
  const excludeIds = hasTiles ? automaticPinIds(pinnedForViewer) : undefined;

  // ===== Data =====
  const listQueryParams = {
    ...agentListQuery({
      filters: catalogFilters,
      pageIndex,
      pageSize,
      isDeletedView,
      excludeIds,
    }),
    ...(hasTiles ? {} : { pinned: undefined }),
  };
  const list = useAgentCatalog({
    ...listQueryParams,
    enabled: !myList.redirecting && (!hasTiles || !pinsLoading),
  });
  const pinned = useAgentCatalog({
    // Pinning one is reason enough to show it.
    ...pinnedAgentsQuery({ ...catalogFilters, list: undefined }),
    enabled: hasTiles,
  });
  const automaticPins = useAgentCatalog({
    ...automaticPinsQuery(excludeIds),
    enabled: hasTiles && !pinsLoading && !!excludeIds?.length,
  });
  const autoPinnedIds = new Set(pinnedForViewer.map(({ id }) => id));
  const pageRows: AgentListRow[] = list.data?.data ?? [];
  const rows = hasTiles
    ? pageRows.filter((row) => !autoPinnedIds.has(row.value.id))
    : pageRows;
  const total = list.data?.pagination.total ?? 0;
  useRememberAgentOrder({
    filters: withoutPage(listQueryParams),
    offset: listQueryParams.offset ?? 0,
    ids: rows.map(listEntryId),
    total,
    ready: list.isSuccess,
  });
  const pinnedAgents: AgentRowData[] = !hasTiles
    ? []
    : [
        ...(pinned.data?.data ?? []),
        ...(automaticPins.data?.data ?? []),
        ...pageRows,
      ].flatMap((row) => (row.type === "agent" ? [row.value] : []));

  // ===== Access =====
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const { data: scopedGrants } = useScopedCapabilities();
  const { data: canCreate } = useHasPermissions({ agent: ["create"] });
  const { data: canReadTeams } = useHasPermissions({ team: ["read"] });
  const { data: readsEveryAgent } = useHasPermissions({ agent: ["read"] }, "*");
  const iacLabel = useIacManagedLabel();
  const externalCapabilities = useExternalAgentCapabilities();
  const admin = useIsGlobalAdmin();
  const permanentDeleteReason = admin.isGlobalAdmin
    ? undefined
    : admin.isLoading
      ? "Checking your role…"
      : "Only an Admin or Platform Admin can permanently delete";
  const reasonsFor = (agent: AgentRowData) => {
    const can = (action: "update" | "delete" | "read") =>
      holdsItemGrant({
        grants: scopedGrants,
        resource: "agent",
        action,
        id: agent.id,
      });
    return agentActionReasons({
      builtIn: !!agent.builtIn,
      agentType: agent.agentType,
      scope: agent.scope,
      lockedReason: iacManagedLockReason(agent.labels, iacLabel),
      canUpdate: can("update"),
      canDelete: can("delete"),
      canRead: can("read"),
      canCreate: !!canCreate,
    });
  };

  // ===== Actions =====
  const pinAgent = usePinAgent();
  const restoreAgent = useRestoreProfile();
  const updateDefault = useUpdateDefaultAgentId();
  const actions = useAgentActionDialogs();
  const [importOpen, setImportOpen] = useState(false);
  const [removingExternal, setRemovingExternal] =
    useState<A2aRemoteAgent | null>(null);
  const deleteExternal = useDeleteA2aRemoteAgent();
  const handlers: AgentRowHandlers = {
    onTogglePin: (agent) =>
      pinAgent.mutate({ id: agent.id, pinned: !agent.pinnedAt }),
    onClone: (agent) => actions.requestClone(agent),
    onExport: (agent) => actions.exportAgent(agent),
    onHistory: (agent, canModify) =>
      actions.requestHistory(agent.id, canModify),
    onDelete: (agent) => actions.requestDelete(agent),
    onPermanentDelete: (agent) => actions.requestPermanentDelete(agent),
    onRestore: (agent) =>
      restoreAgent.mutate(agent.id, {
        onSuccess: (data) => {
          if (data) toast.success("Agent restored");
        },
      }),
  };
  const personalDefaultFor = (agent: AgentRowData) =>
    agent.agentType === "agent" &&
    !agent.builtIn &&
    offersDefaultPin({ agentId: agent.id, badge: effectiveDefault })
      ? {
          isDefault: agent.id === personalDefaultAgentId,
          onToggle: (makeDefault: boolean) =>
            updateDefault.mutate(makeDefault ? agent.id : null, {
              onSuccess: (data) => {
                if (!data) return;
                toast.success(
                  makeDefault
                    ? `${agent.name} is now your default agent`
                    : `${agent.name} is no longer your default agent`,
                );
              },
            }),
        }
      : undefined;

  // ===== Selection =====
  // Delete is the only bulk action: an external agent is selectable where
  // the reader may delete it, an agent managed as code not at all.
  const canSelect = (row: AgentListRow) =>
    !isDeletedView &&
    (row.type === "agent"
      ? !hasIacManagedLabel(row.value.labels, iacLabel)
      : externalCapabilities.can(row.value.id, "delete"));
  const filterSignature = JSON.stringify(catalogFilters);
  // A new search or filter starts a new selection.
  const [selection, setSelection] = useState<{
    signature: string;
    ids: Record<string, boolean>;
  }>({ signature: filterSignature, ids: {} });
  const selected = selection.signature === filterSignature ? selection.ids : {};
  const setSelected = (
    update:
      | Record<string, boolean>
      | ((prev: Record<string, boolean>) => Record<string, boolean>),
  ) =>
    setSelection((prev) => {
      const base = prev.signature === filterSignature ? prev.ids : {};
      return {
        signature: filterSignature,
        ids: typeof update === "function" ? update(base) : update,
      };
    });
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const allMatchingSelected = escalatedFor === filterSignature;
  const allMatching = useAllMatchingAgentCatalog(
    {
      ...catalogFilters,
      pinned: hasTiles ? false : undefined,
      ...(excludeIds?.length ? { excludeIds } : {}),
    },
    { enabled: allMatchingSelected },
  );
  const { isError: allMatchingFailed, refetch: refetchAllMatching } =
    allMatching;
  useEffect(() => {
    if (!allMatchingSelected || !allMatchingFailed) return;
    toast.error("Couldn't select all matching agents", {
      id: "next-agents-all-matching-error",
      action: { label: "Retry", onClick: () => void refetchAllMatching() },
    });
  }, [allMatchingSelected, allMatchingFailed, refetchAllMatching]);
  const selectableRows = rows.filter(canSelect);
  const pageSelection = selectableRows.filter(
    (row) => allMatchingSelected || selected[listEntryId(row)],
  );
  const selectedRows =
    allMatchingSelected && allMatching.data
      ? allMatching.data.filter(canSelect)
      : pageSelection;
  const selectedAgents = selectedRows.flatMap((row) =>
    row.type === "agent" ? [row.value] : [],
  );
  const selectedExternal = selectedRows.flatMap((row) =>
    row.type === "external" ? [row.value] : [],
  );
  const anySelected = selectedRows.length > 0;
  const allSelectionUnavailable =
    allMatchingSelected &&
    (allMatching.isFetching ||
      allMatching.isError ||
      selectedRows.length > MAX_BULK_IDS);
  const clearSelection = () => {
    setSelected({});
    setEscalatedFor(null);
  };
  const totalSelectable =
    (list.data?.totals.agents ?? 0) +
    (externalCapabilities.canEvery("delete")
      ? (list.data?.totals.externalAgents ?? 0)
      : 0);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const bulkDelete = useBulkDeleteProfiles();
  const bulkDeleteExternal = useDeleteA2aRemoteAgent({ notify: false });
  const bulkDescription = bulkDeleteDescription({
    count: selectedRows.length,
    external: selectedExternal,
  });

  // ===== Columns and options =====
  const { data: environmentList } = useEnvironments();
  const environments = useMemo(
    () => environmentList?.environments ?? [],
    [environmentList],
  );
  const defaultEnvironment = useDefaultEnvironment();
  // Every agent sits in the default environment until another exists.
  const showEnvironment = environments.length > 0;
  const appName = useAppName();
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys({
    toastOnError: false,
  });

  // ===== Filter categories =====
  const accessOn = accessOptionsOn({
    access: scopeFilter.access ?? [],
    builtIn: includeBuiltIn,
    builtInOnly,
  });
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryAgent || accessOn.includes("others"),
  );
  const adminScopeShown = accessOn.includes("others");
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "agent",
    value: scopeFilter.sharedWith ?? [],
    visible: adminScopeShown || !!scopeFilter.sharedWith,
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "agent",
    value: scopeFilter.owner ?? [],
    visible: adminScopeShown || !!scopeFilter.owner,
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
    value: status,
    deletePermission: { agent: ["delete"] },
    onChange: (next) =>
      updateQueryParams({
        status: next === "deleted" ? "deleted" : null,
        page: "1",
      }),
  });
  const runtimeName = (option: RuntimeOption) =>
    option === "chat"
      ? appName
      : option === "custom"
        ? "Custom image"
        : AGENT_CATALOG_NAMES[option];
  const providerName = (id: string) =>
    id === "organization-default"
      ? "Organization default"
      : (providerApiKeys.find((key) => key.id === id)?.name ??
        "Unknown provider key");
  const categories: FilterCategory[] = [
    myList.category,
    {
      id: "access",
      label: "Access",
      visible: myList.onRegistry,
      summary: summarizeSelection(
        accessOptions
          .filter((id) => accessOn.includes(id))
          .map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: scopeFilter.hasActiveScopeFilters || includeBuiltIn,
      onClear: () =>
        updateQueryParams({
          access: null,
          sharedWith: null,
          owner: null,
          builtIn: null,
          scope: null,
          page: "1",
        }),
      panel: (
        <FilterMultiChoice
          options={accessOptions.map((id) => ({
            value: id,
            label: ACCESS_OPTIONS[id].label,
          }))}
          values={accessOptions.filter((id) => accessOn.includes(id))}
          onChange={(ids) => {
            const next = accessParamsFor(
              ids as AccessOptionId[],
              defaultAccess,
            );
            // One kind of access stays on: none would list nothing.
            if (!next) return;
            updateQueryParams({ ...next, page: "1" });
          }}
        />
      ),
    },
    {
      ...sharedWithCategory,
      visible: myList.onRegistry && sharedWithCategory.visible,
    },
    { ...ownerCategory, visible: myList.onRegistry && ownerCategory.visible },
    labelsCategory,
    {
      id: "runtime",
      label: "Runtime",
      summary: runtime ? runtimeName(runtime) : "All runtimes",
      active: !!runtime,
      onClear: () => updateQueryParams({ runtime: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All runtimes" },
            ...RUNTIME_OPTIONS.map((option) => ({
              value: option,
              label: runtimeName(option),
            })),
          ]}
          value={runtime ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              runtime: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
    {
      id: "provider",
      label: "Provider key",
      summary: providerApiKeyId
        ? providerName(providerApiKeyId)
        : "All provider keys",
      active: !!providerApiKeyId,
      onClear: () => updateQueryParams({ providerApiKeyId: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All provider keys" },
            { value: "organization-default", label: "Organization default" },
            ...providerApiKeys.map((key) => ({
              value: key.id,
              label: key.name,
            })),
          ]}
          value={providerApiKeyId ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              providerApiKeyId: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
    { ...statusCategory, visible: myList.onRegistry && statusCategory.visible },
  ];

  // ===== Render =====
  const loadError = list.isLoadingError || (hasTiles && pinned.isLoadingError);
  const loading =
    (list.isPending || (hasTiles && pinsLoading)) && rows.length === 0;
  const hasPins = pinnedAgents.some((a) => a.pinnedAt);
  const nothingAtAll =
    !loading &&
    myList.view !== "new" &&
    !filtered &&
    rows.length === 0 &&
    pageIndex === 0 &&
    !hasPins &&
    pinnedForViewer.length === 0;
  const tableShown =
    loading ||
    rows.length > 0 ||
    pageIndex > 0 ||
    (filtered && !hasPins) ||
    !hasTiles;
  const selectablePageCount = selectableRows.length;
  const sort = (field: SortField) => ({
    direction: sortBy === field ? sortDirection : null,
    onSort: (direction: "asc" | "desc") =>
      updateQueryParams({ sortBy: field, sortDirection: direction, page: "1" }),
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={myList.title}
        actions={
          <>
            {!myList.onRegistry && (
              <Button variant="ghost" asChild>
                <Link href={myList.registry.href}>
                  <span>{myList.registry.title}</span>
                </Link>
              </Button>
            )}
            {canCreate && (
              <>
                {!myList.onRegistry && (
                  <Button variant="ghost" asChild>
                    <Link href={draftChatHref("Create an agent that ")}>
                      <MessageCircle />
                      <span>Create in chat</span>
                    </Link>
                  </Button>
                )}
                <CreateAgentMenu onImport={() => setImportOpen(true)} />
              </>
            )}
            {myList.onRegistry && <ResourceListActions resource="agent" />}
          </>
        }
      />
      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {loadError ? (
          <LoadError
            title="Couldn't load your agents"
            error={list.error ?? pinned.error}
            onRetry={() => {
              void list.refetch();
              if (hasTiles) void pinned.refetch();
            }}
          />
        ) : nothingAtAll ? (
          <EmptyCard
            icon={Bot}
            title="Create your first agent"
            description="An agent answers in chat, works in your channels and takes tasks from other agents."
            action={
              canCreate && (
                <Button variant="primary" asChild>
                  <Link href={NEW_AGENT_HREF}>
                    <Plus />
                    <span>Add agent</span>
                  </Link>
                </Button>
              )
            }
          />
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <MyListNotice
                count={myList.newCount}
                view={myList.view}
                one="agent"
                many="agents"
                reviewHref={myList.newHref}
              />
              <FilterBar
                search={{
                  value: name,
                  onChange: (value) =>
                    updateQueryParams({ name: value || null, page: "1" }),
                  placeholder: "Search by name",
                  loading: list.isFetching,
                }}
                categories={categories}
                trailing={
                  <SelectionBar
                    count={selectedRows.length}
                    onClear={clearSelection}
                    selectAllMatching={{
                      total: allMatchingSelected
                        ? selectedRows.length
                        : totalSelectable,
                      active: allMatchingSelected,
                      pageFullySelected:
                        selectablePageCount > 0 &&
                        pageSelection.length === selectablePageCount,
                      onSelectAll: () => setEscalatedFor(filterSignature),
                    }}
                  >
                    <SelectionAction
                      destructive
                      aria-disabled={allSelectionUnavailable || undefined}
                      onClick={() => {
                        if (allSelectionUnavailable) return;
                        setBulkDeleting(true);
                        if (allMatchingSelected) void allMatching.refetch();
                      }}
                    >
                      <Trash2 />
                      <span>Delete</span>
                    </SelectionAction>
                  </SelectionBar>
                }
              />
              {canReadTeams === false && (
                <p className="text-xs text-muted-foreground">
                  Team filters and sharing details are hidden.{" "}
                  {formatPermissionConstraint({ team: ["read"] })}.
                </p>
              )}
            </div>

            {hasTiles && (
              <PinnedAgentTiles
                agents={pinnedAgents}
                pinnedFor={pinnedForViewer}
                isLoading={pinned.isPending || pinsLoading}
                reasonsFor={reasonsFor}
                personalDefaultFor={personalDefaultFor}
                handlers={handlers}
              />
            )}

            {tableShown && (
              <section
                aria-label={
                  isDeletedView
                    ? "Deleted agents"
                    : myList.view === "new"
                      ? "New agents"
                      : hasTiles
                        ? "My agents"
                        : "All agents"
                }
                className="flex flex-col gap-3"
              >
                <TableCard>
                  <Table>
                    <TableHeader>
                      <Th
                        sort={sort("name")}
                        leading={
                          !isDeletedView && (
                            <TableSelectAll
                              checked={
                                selectablePageCount > 0 &&
                                pageSelection.length === selectablePageCount
                              }
                              anySelected={anySelected}
                              label="Select all agents on this page"
                              onCheckedChange={(on) => {
                                setEscalatedFor(null);
                                setSelected(
                                  on
                                    ? Object.fromEntries(
                                        selectableRows.map((row) => [
                                          listEntryId(row),
                                          true,
                                        ]),
                                      )
                                    : {},
                                );
                              }}
                            />
                          )
                        }
                      >
                        Name
                      </Th>
                      <Th
                        className={cn("w-[72px]", COLUMN.tools)}
                        sort={sort("toolsCount")}
                      >
                        Tools
                      </Th>
                      <Th
                        className={cn("w-[104px]", COLUMN.subagents)}
                        sort={sort("subagentsCount")}
                      >
                        Subagents
                      </Th>
                      <Th
                        className={cn("w-[120px]", COLUMN.lastUsed)}
                        sort={sort("lastUsedAt")}
                      >
                        Last used
                      </Th>
                      <Th className={cn("w-[80px]", COLUMN.provider)}>
                        Provider
                      </Th>
                      {showEnvironment && (
                        <Th className={cn("w-[128px]", COLUMN.environment)}>
                          Environment
                        </Th>
                      )}
                      <Th
                        className={cn(
                          "w-[120px] pr-4",
                          MY_LIST_ACTIONS_WIDTH[myList.view],
                        )}
                      >
                        <span className="sr-only">Actions</span>
                      </Th>
                    </TableHeader>
                    <TableBody>
                      {loading
                        ? [0, 1, 2].map((index) => (
                            <Tr key={index}>
                              <Td colSpan={7}>
                                <Skeleton className="h-5 w-1/2" />
                              </Td>
                            </Tr>
                          ))
                        : rows.map((row) => {
                            const entry = listEntryId(row);
                            const checked =
                              canSelect(row) &&
                              (allMatchingSelected || !!selected[entry]);
                            const onCheck = (on: boolean) => {
                              setEscalatedFor(null);
                              setSelected((prev) => ({ ...prev, [entry]: on }));
                            };
                            if (row.type === "external") {
                              return (
                                <ExternalTableRow
                                  key={entry}
                                  agent={row.value}
                                  checked={checked}
                                  anySelected={anySelected}
                                  selectable={canSelect(row)}
                                  onCheck={onCheck}
                                  canDelete={externalCapabilities.can(
                                    row.value.id,
                                    "delete",
                                  )}
                                  onDelete={() =>
                                    setRemovingExternal(row.value)
                                  }
                                  showEnvironment={showEnvironment}
                                  listView={myList.view}
                                />
                              );
                            }
                            const agent = row.value;
                            return (
                              <AgentTableRow
                                key={entry}
                                agent={agent}
                                reasons={reasonsFor(agent)}
                                currentUserId={currentUserId}
                                checked={checked}
                                anySelected={anySelected}
                                selectable={canSelect(row)}
                                selectReason={
                                  isDeletedView
                                    ? undefined
                                    : "Managed as code: delete it in its source"
                                }
                                onCheck={onCheck}
                                defaultBadge={
                                  effectiveDefault?.agentId === agent.id
                                    ? effectiveDefault.source
                                    : null
                                }
                                personalDefault={personalDefaultFor(agent)}
                                environmentLabel={
                                  resolveCatalogEnvironmentLabel({
                                    environmentId: agent.environmentId ?? null,
                                    environments,
                                  }) ?? defaultEnvironment.name
                                }
                                showEnvironment={showEnvironment}
                                handlers={handlers}
                                permanentDeleteReason={permanentDeleteReason}
                                listView={myList.view}
                              />
                            );
                          })}
                    </TableBody>
                  </Table>
                  {!loading &&
                    rows.length === 0 &&
                    (myList.view === "new" && !filtered ? (
                      <NothingNew onBack={myList.showMine} />
                    ) : (
                      <TableEmpty
                        title={
                          isDeletedView
                            ? "No deleted agents"
                            : filtered
                              ? "No agents match"
                              : "No other agents"
                        }
                        description={
                          filtered ? "Try another search or filter." : undefined
                        }
                        action={
                          filtered && (
                            <Button type="button" onClick={clearFilters}>
                              Clear filters
                            </Button>
                          )
                        }
                      />
                    ))}
                  <Pagination
                    total={total}
                    pageIndex={pageIndex}
                    pageSize={pageSize}
                    onChange={setPagination}
                    noun="agents"
                  />
                </TableCard>
              </section>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedRows.length} ${selectedRows.length === 1 ? "agent" : "agents"}?`}
        description={bulkDescription}
        confirmLabel="Delete agents"
        pendingLabel="Deleting…"
        confirmDisabled={allSelectionUnavailable}
        isPending={bulkDelete.isPending || bulkDeleteExternal.isPending}
        onConfirm={async () => {
          if (allSelectionUnavailable) return;
          const outcomes: BulkOutcome[] = [];
          if (selectedAgents.length > 0) {
            outcomes.push(await bulkDelete.mutateAsync(selectedAgents));
          }
          if (selectedExternal.length > 0) {
            outcomes.push(
              await runBulkAction({
                items: selectedExternal,
                describe: (agent) => agent.name,
                run: (agent) => bulkDeleteExternal.mutateAsync(agent.id),
              }),
            );
          }
          const outcome = {
            succeeded: outcomes.flatMap((each) => each.succeeded),
            failed: outcomes.flatMap((each) => each.failed),
          };
          reportBulkOutcome({
            outcome,
            verb: "Deleted",
            failureVerb: "delete",
            noun: "agent",
          });
          setBulkDeleting(false);
          // Rows that failed stay selected, to try again.
          if (outcome.failed.length === 0) clearSelection();
        }}
      />
      <ConfirmDialog
        open={removingExternal !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingExternal(null);
        }}
        title={`Remove ${removingExternal?.name ?? "external agent"}?`}
        description={
          removingExternal
            ? getA2aRemoteAgentDeleteDescription(removingExternal)
            : undefined
        }
        confirmLabel="Remove"
        isPending={deleteExternal.isPending}
        onConfirm={() => {
          if (!removingExternal) return;
          deleteExternal.mutate(removingExternal.id, {
            onSuccess: () => setRemovingExternal(null),
          });
        }}
      />
      <ImportAgentDialog open={importOpen} onOpenChange={setImportOpen} />
      {actions.dialogs}
    </div>
  );
}

/** What only the registry lists: others' agents, built-in and deleted ones. */
const REGISTRY_PARAMS = ["scope", "builtIn", "status"];

/** Add agent, with Import and Connect an external agent beside it. */
function CreateAgentMenu({ onImport }: { onImport: () => void }) {
  return (
    <div className="flex">
      <Button variant="primary" className="rounded-r-none" asChild>
        <Link href={NEW_AGENT_HREF}>
          <Plus />
          <span>Add agent</span>
        </Link>
      </Button>
      <Menu>
        <MenuTrigger asChild>
          <Button
            variant="primary"
            icon
            aria-label="More ways to add an agent"
            className="rounded-l-none border-l border-l-primary-foreground/20"
          >
            <ChevronDown />
          </Button>
        </MenuTrigger>
        <MenuContent align="end" className="w-64">
          <MenuItem icon={<Upload />} onSelect={onImport}>
            Import agent
          </MenuItem>
          <MenuItem icon={<Network />} asChild>
            <Link href={a2aRemoteAgentNewHref()}>
              Connect an external agent
            </Link>
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

/** The list's query without its page, for the stepper's memory. */
function withoutPage<T extends { limit?: number; offset?: number }>(
  query: T,
): Omit<T, "limit" | "offset"> {
  const { limit, offset, ...rest } = query;
  void limit;
  void offset;
  return rest;
}

/** What deleting the selection does, as the old list says it. */
function bulkDeleteDescription({
  count,
  external,
}: {
  count: number;
  external: Array<{ assignmentCount: number }>;
}): string {
  if (external.length === 0) {
    return count === 1
      ? "It moves to Deleted, where it can be restored."
      : "They move to Deleted, where they can be restored.";
  }
  const assignments = external.reduce(
    (sum, agent) => sum + agent.assignmentCount,
    0,
  );
  const extra =
    assignments > 0
      ? ` Their ${assignments} subagent ${assignments === 1 ? "assignment" : "assignments"} are removed too.`
      : "";
  return `This includes ${external.length} external A2A ${external.length === 1 ? "agent" : "agents"} and removes their stored connection ${external.length === 1 ? "credential" : "credentials"}.${extra} This cannot be undone.`;
}
