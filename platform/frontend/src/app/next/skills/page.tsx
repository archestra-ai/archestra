"use client";

import type { ResourceAccessRelation } from "@archestra/shared";
import {
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  Braces,
  ChartColumn,
  History,
  Info,
  MessageCircle,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Puzzle,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type MyListView,
  useDefaultAccess,
  useMyList,
} from "@/app/next/_parts/my-list";
import {
  MY_LIST_ACTIONS_WIDTH,
  MyListActions,
  MyListChip,
  MyListMenuItem,
  MyListNotice,
  type MyListRowItem,
  NothingNew,
} from "@/app/next/_parts/my-list-row";
import { SkillVersionHistoryDialog } from "@/app/skills/_parts/skill-version-history-dialog";
import { useSingleFlight } from "@/app/skills/_parts/use-single-flight";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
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
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import {
  formatPermissionConstraint,
  holdsItemGrant,
} from "@/lib/auth/auth.utils";
import { draftChatHref } from "@/lib/chat/chat-launch";
import { notYoursToChange } from "@/lib/design/resource-lexicon";
import {
  useSkillLabelKeys,
  useSkillLabelValues,
} from "@/lib/entity-labels.query";
import { useAppIconLogo } from "@/lib/hooks/use-app-name";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useRouter } from "@/lib/navigation";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import { repositoryLabel } from "@/lib/skills/skill-source";
import {
  type SkillUsageReference,
  useAllMatchingSkills,
  useBulkRestoreSkills,
  useExternalMcpSkills,
  usePluginSkills,
  useRestoreSkill,
  useSkillSourceRepos,
  useSkillsList,
  useSkillsPaginated,
} from "@/lib/skills/skill.query";
import { computeCanModifySkill } from "@/lib/skills/use-skill-access";
import { useMyTeams } from "@/lib/teams/team.query";
import { cn } from "@/lib/utils/tailwind";
import {
  DeleteSkillsDialog,
  PermanentlyDeleteSkillsDialog,
} from "./_parts/delete-skill-dialogs";
import { useRememberSkillOrder } from "./_parts/list-order";
import { ListedSkillGlyph } from "./_parts/listed-skill-glyph";
import {
  BUILT_IN_PURGE_REFUSAL,
  bulkRefusal,
  canBulkActOnSkill,
  type ExternalSkill,
  externalSkillChatHref,
  filterExternalSkills,
  filterPluginSkills,
  type ListedSkill,
  listedSkillFileCount,
  listedSkillHref,
  listedSkillSource,
  type PluginSkill,
  rangeKeys,
  SKILL_KIND_LABELS,
  type SkillItem,
  type SkillKind,
  type SkillSortBy,
  skillPageHref,
  sortListedSkills,
  standaloneChatHref,
  syncDescription,
  toListedSkills,
  usageDescription,
} from "./_parts/skill-list-model";
import { SkillUsageDialog } from "./_parts/skill-usage-dialog";

/**
 * /next: every skill the reader can see in one table: their own and shared
 * ones, ones an MCP server serves, and ones that came with a plugin.
 */
export default function NextSkillsPage() {
  const router = useRouter();
  const appIconLogo = useAppIconLogo();
  const {
    searchParams,
    pathname,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();

  const myList = useMyList("skills", { registryParams: REGISTRY_PARAMS });

  // ===== What the URL asks for =====
  const search = searchParams.get("search") || "";
  const sourceRepo = searchParams.get("sourceRepo") || "";
  const labels = searchParams.get("labels") || undefined;
  const importedIds = searchParams.get("imported")?.split(",").filter(Boolean);
  const hasImportFilter = Boolean(importedIds?.length);
  const openEdit = searchParams.get("openEdit");
  const sortBy: SkillSortBy =
    searchParams.get("sortBy") === "name" ? "name" : "usageCount";
  const sortDirection =
    searchParams.get("sortDirection") === "asc" ? "asc" : "desc";
  const defaultAccess = useDefaultAccess("skills");
  const scopeFilter = useScopeFilterParams({ defaultAccess });
  const accessRelations = scopeFilter.access ?? [];

  // The deleted view answers only to someone who manages every skill; a
  // `?status=deleted` anyone else arrives with is dropped from the URL.
  const isDeletedRequested = searchParams.get("status") === "deleted";
  const { data: isSkillAdmin, isPending: isSkillAdminPending } =
    useHasPermissions({ skill: ["update"] }, "*");
  const isDeletedView = isDeletedRequested && isSkillAdmin === true;
  const isDeletedViewUndecided = isDeletedRequested && isSkillAdminPending;
  useEffect(() => {
    if (!isDeletedRequested || isSkillAdminPending || isSkillAdmin) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete("status");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [
    isDeletedRequested,
    isSkillAdminPending,
    isSkillAdmin,
    searchParams,
    router,
    pathname,
  ]);

  // Plugin skills show only to someone who can read plugins, and the list
  // waits until that is known.
  const scopedCapabilities = useScopedCapabilities();
  const pluginReadPermission = useHasPermissions({ plugin: ["read"] });
  const pluginSkillsEnabled =
    pluginReadPermission.data === true ||
    (scopedCapabilities.data?.some(
      (grant) => grant.resource === "plugin" && grant.action === "read",
    ) ??
      false);
  const isPluginSkillsUndecided =
    !pluginSkillsEnabled &&
    (pluginReadPermission.isPending || scopedCapabilities.isPending);

  const kindParam = searchParams.get("kind");
  const requestedKind: SkillKind = hasImportFilter
    ? "standalone"
    : kindParam === "standalone" ||
        kindParam === "mcp" ||
        kindParam === "plugin"
      ? kindParam
      : "all";
  // A server's or a plugin's skills come with it: nobody lists them.
  const kind: SkillKind =
    isDeletedView || !myList.onRegistry
      ? "standalone"
      : requestedKind === "plugin" && !pluginSkillsEnabled
        ? "all"
        : requestedKind;
  const showStandalone = kind === "all" || kind === "standalone";
  const showMcp =
    !isDeletedView &&
    !isDeletedViewUndecided &&
    (kind === "all" || kind === "mcp");
  const showPlugin =
    pluginSkillsEnabled &&
    !isDeletedView &&
    !isDeletedViewUndecided &&
    (kind === "all" || kind === "plugin");
  // Standalone skills alone page on the server; a mixed list pages here. A
  // name-based `?openEdit=` needs the whole standalone list to resolve.
  const isStandalonePaged =
    !isDeletedView && kind === "standalone" && !openEdit;
  const pagedOnServer = isDeletedView || isStandalonePaged;

  // ===== Data =====
  const listFilters = {
    includeContent: false,
    search: search || undefined,
    sourceRepo: sourceRepo || undefined,
    skillIds: hasImportFilter ? importedIds : undefined,
    labels,
    scope: scopeFilter.scope,
    teamIds: scopeFilter.teamIds,
    authorIds: scopeFilter.authorIds,
    excludeAuthorIds: scopeFilter.excludeAuthorIds,
    excludeOtherPersonalSkills: scopeFilter.excludeOtherPersonal,
    access: myList.onRegistry ? scopeFilter.access : undefined,
    list: myList.list,
    sharedWith: scopeFilter.sharedWith,
    owner: scopeFilter.owner,
    status: isDeletedView ? ("deleted" as const) : undefined,
    sortBy,
    sortDirection,
  } as const;
  const paged = useSkillsPaginated(
    { limit: pageSize, offset: pageIndex * pageSize, ...listFilters },
    {
      enabled: pagedOnServer && !isDeletedViewUndecided && !myList.redirecting,
      toastOnError: false,
    },
  );
  const whole = useSkillsList(listFilters, {
    enabled:
      !isDeletedView &&
      !isDeletedViewUndecided &&
      showStandalone &&
      !isStandalonePaged,
    toastOnError: false,
  });
  const standaloneQuery = pagedOnServer ? paged : whole;
  const external = useExternalMcpSkills({ enabled: showMcp });
  const plugin = usePluginSkills({ enabled: showPlugin });
  const { data: sourceReposData } = useSkillSourceRepos();
  const sourceRepos = sourceReposData?.repos ?? [];

  const standaloneSkills = useMemo<SkillItem[]>(
    () =>
      pagedOnServer
        ? (paged.data?.data ?? [])
        : (whole.data ?? ([] as SkillItem[])),
    [pagedOnServer, paged.data, whole.data],
  );
  const visibleExternal = useMemo<ExternalSkill[]>(
    () =>
      showMcp && !sourceRepo
        ? filterExternalSkills(external.data ?? [], search)
        : [],
    [showMcp, sourceRepo, external.data, search],
  );
  const visiblePlugin = useMemo<PluginSkill[]>(
    () =>
      showPlugin && !sourceRepo
        ? filterPluginSkills(plugin.data ?? [], search)
        : [],
    [showPlugin, sourceRepo, plugin.data, search],
  );
  const items = useMemo(
    () =>
      sortListedSkills(
        toListedSkills({
          standalone: showStandalone ? standaloneSkills : [],
          external: visibleExternal,
          plugin: visiblePlugin,
        }),
        sortBy,
        sortDirection,
      ),
    [
      showStandalone,
      standaloneSkills,
      visibleExternal,
      visiblePlugin,
      sortBy,
      sortDirection,
    ],
  );
  const total = pagedOnServer
    ? (paged.data?.pagination.total ?? 0)
    : items.length;
  const rows = pagedOnServer
    ? items
    : items.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);

  const standaloneIds = items
    .filter((item) => item.source === "standalone")
    .map((item) => item.skill.id);
  useRememberSkillOrder({
    filters: { kind, ...listFilters, page: pagedOnServer ? pageIndex : 0 },
    offset: pagedOnServer ? pageIndex * pageSize : 0,
    ids: standaloneIds,
    total: pagedOnServer ? total : standaloneIds.length,
    ready: standaloneQuery.isSuccess,
  });

  // ===== Legacy deep links =====
  const editId = searchParams.get("edit");
  useEffect(() => {
    if (editId) router.replace(skillPageHref(editId));
  }, [editId, router]);
  useEffect(() => {
    if (!openEdit || standaloneSkills.length === 0) return;
    const match = standaloneSkills.find((skill) => skill.name === openEdit);
    if (match) router.replace(skillPageHref(match.id));
  }, [openEdit, standaloneSkills, router]);

  // ===== Empty, loading and "no skills at all" =====
  const filtered =
    hasImportFilter ||
    !!search ||
    !!sourceRepo ||
    !!labels ||
    scopeFilter.hasActiveScopeFilters ||
    isDeletedView ||
    (myList.onRegistry && kind !== "all");
  const firstLoad = (query: { isPending: boolean; isFetching: boolean }) =>
    query.isPending && query.isFetching;
  const isInitialLoad =
    isDeletedViewUndecided ||
    isPluginSkillsUndecided ||
    firstLoad(standaloneQuery) ||
    (showMcp && firstLoad(external)) ||
    (showPlugin && firstLoad(plugin));
  const isFetching =
    standaloneQuery.isFetching ||
    (showMcp && external.isFetching) ||
    (showPlugin && plugin.isFetching);
  const loadFailed = standaloneQuery.isLoadingError;
  const showEmptyState =
    !loadFailed &&
    !isFetching &&
    !isPluginSkillsUndecided &&
    total === 0 &&
    !filtered;
  // The list opens on "Mine, Shared with me", so it asks again without the
  // access filter before saying there is no skill at all.
  const everySkill = useSkillsPaginated(
    { limit: 1, offset: 0, includeContent: false },
    { enabled: showEmptyState, toastOnError: false },
  );
  const isCheckingForAnySkill = showEmptyState && firstLoad(everySkill);
  const hasNoSkills =
    showEmptyState && everySkill.data?.pagination?.total === 0;
  const createPermission = useHasPermissions({ skill: ["create"] });
  const canCreate = createPermission.isPending
    ? undefined
    : createPermission.data;
  // No skills to list: the page to add the first one opens in its place.
  const opensAddPage = hasNoSkills && canCreate === true;
  useEffect(() => {
    if (opensAddPage) router.replace("/next/skills/new");
  }, [opensAddPage, router]);

  const clearFilters = () =>
    updateQueryParams({
      search: null,
      imported: null,
      sourceRepo: null,
      scope: null,
      teamIds: null,
      authorIds: null,
      excludeAuthorIds: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      status: null,
      kind: null,
      labels: null,
      page: "1",
    });

  // ===== Who may do what =====
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const { data: canReadTeams } = useHasPermissions({ team: ["read"] });
  const { data: userTeams } = useMyTeams({ enabled: !!canReadTeams });
  const userTeamIds = useMemo(
    () => new Set((userTeams ?? []).map((team) => team.id)),
    [userTeams],
  );
  const iacManagedLabel = useIacManagedLabel();
  const admin = useIsGlobalAdmin();
  const { data: canChat } = useHasPermissions({ chat: ["read", "create"] });
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  const { data: canReadMcpInstalls } = useHasPermissions({
    skill: ["read"],
    mcpServerInstallation: ["read"],
  });
  const { data: canDeleteSkills } = useHasPermissions({ skill: ["delete"] });
  const { data: readsEverySkill } = useHasPermissions({ skill: ["read"] }, "*");
  const access = (skill: SkillItem) => {
    const canModify = computeCanModifySkill({
      scopedGrants: scopedCapabilities.data ?? [],
      skill,
      isAdmin: !!isSkillAdmin,
      isTeamAdmin: false,
      currentUserId,
      userTeamIds,
    });
    const locked = iacManagedLockReason(skill.labels, iacManagedLabel);
    return {
      canModify,
      refusal: canModify
        ? (locked ?? null)
        : (locked ??
          notYoursToChange({ resource: "skill", scope: skill.scope })),
    };
  };

  // ===== Selection =====
  const filterSignature = JSON.stringify({ kind, ...listFilters });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const lastClicked = useRef<string | null>(null);
  const shiftHeld = useRef(false);
  // A selection belongs to the filters it was made under.
  const [selectionSignature, setSelectionSignature] = useState(filterSignature);
  if (selectionSignature !== filterSignature) {
    setSelectionSignature(filterSignature);
    setSelected(new Set());
    setEscalatedFor(null);
  }
  const allMatchingSelected = pagedOnServer && escalatedFor === filterSignature;
  const allMatching = useAllMatchingSkills(listFilters, {
    enabled: allMatchingSelected,
  });
  const selectableOnPage = rows.filter(canBulkActOnSkill);
  const pageKeys = rows.map((row) => row.key);
  const pageFullySelected =
    selectableOnPage.length > 0 &&
    selectableOnPage.every((row) => selected.has(row.key));
  const anySelected = selected.size > 0 || allMatchingSelected;
  const selectedItems = items.filter(
    (item): item is Extract<ListedSkill, { source: "standalone" }> =>
      item.source === "standalone" && selected.has(item.key),
  );
  const selectedSkills: SkillItem[] = allMatchingSelected
    ? (allMatching.data ?? selectedItems.map((item) => item.skill))
    : selectedItems.map((item) => item.skill);
  const allSelectableKeys = items.filter(canBulkActOnSkill).map((i) => i.key);
  const selectionBusy =
    allMatchingSelected && (allMatching.isFetching || allMatching.isError);
  const clearSelection = () => {
    setSelected(new Set());
    setEscalatedFor(null);
  };
  const toggleRow = (key: string, on: boolean) => {
    const keys =
      shiftHeld.current && lastClicked.current
        ? rangeKeys({
            keys: pageKeys,
            from: lastClicked.current,
            to: key,
            canSelect: (each) => allSelectableKeys.includes(each),
          })
        : [key];
    shiftHeld.current = false;
    lastClicked.current = key;
    setEscalatedFor(null);
    setSelected((prev) => {
      const next = new Set(prev);
      for (const each of keys) {
        if (on) next.add(each);
        else next.delete(each);
      }
      return next;
    });
  };
  const selectedBuiltInCount = selectedSkills.filter(
    (skill) => skill.sourceType === "built_in",
  ).length;

  // ===== Actions =====
  const [deleting, setDeleting] = useState<{
    skills: SkillItem[];
    fromSelection: boolean;
  } | null>(null);
  const [purging, setPurging] = useState<{
    skills: SkillItem[];
    fromSelection: boolean;
  } | null>(null);
  const [historySkillId, setHistorySkillId] = useState<string | null>(null);
  const [usageOf, setUsageOf] = useState<{
    reference: SkillUsageReference;
    name: string;
    allTime: { usageCount: number; lastUsedAt: string | null };
  } | null>(null);
  const restoreSkill = useRestoreSkill();
  const restoringRef = useRef(new Set<string>());
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const restore = useCallback(
    (id: string) => {
      const held = restoringRef.current;
      if (held.has(id)) return;
      held.add(id);
      setRestoringIds(new Set(held));
      void restoreSkill
        .mutateAsync(id)
        .catch(() => null)
        .finally(() => {
          held.delete(id);
          setRestoringIds(new Set(held));
        });
    },
    [restoreSkill],
  );
  const bulkRestoreSkills = useBulkRestoreSkills();
  const bulkRestore = useSingleFlight(async () => {
    const result = await bulkRestoreSkills
      .mutateAsync(selectedSkills.map((skill) => skill.id))
      .catch(() => null);
    if (!result || result.succeeded.length === 0) return;
    clearSelection();
  });
  const openUsage = (item: ListedSkill) => {
    if (item.source === "standalone") {
      router.push(skillPageHref(item.skill.id, "usage"));
      return;
    }
    setUsageOf({
      reference:
        item.source === "external_mcp"
          ? {
              kind: "externalMcp",
              mcpServerId: item.skill.mcpServerId,
              uri: item.skill.uri,
            }
          : {
              kind: "plugin",
              pluginId: item.skill.pluginId,
              skillPath: item.skill.skillPath,
            },
      name: item.skill.name,
      allTime: {
        usageCount: item.skill.usageCount,
        lastUsedAt: item.skill.lastUsedAt,
      },
    });
  };

  // ===== Filters =====
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEverySkill || accessOn("others"),
  );
  const setKind = (value: string) =>
    updateQueryParams({
      kind: value === "all" ? null : value,
      imported: null,
      ...(value === "mcp" || value === "plugin" ? { sourceRepo: null } : {}),
      page: "1",
    });
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "skill",
    value: scopeFilter.sharedWith ?? [],
    visible: !isDeletedView,
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "skill",
    value: scopeFilter.owner ?? [],
    visible: !isDeletedView,
    onChange: (next) =>
      updateQueryParams({
        owner: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useSkillLabelKeys,
    useLabelValues: useSkillLabelValues,
    onChange: (next) => updateQueryParams({ labels: next, page: "1" }),
  });
  // `skill:update` at `*`, the grant the deleted list answers to.
  const statusCategory = useStatusFilterCategory({
    value: isDeletedRequested ? "deleted" : "active",
    deletePermission: { skill: ["update"] },
    deletePermissionScope: "*",
    onChange: (next) =>
      updateQueryParams({
        status: next === "deleted" ? "deleted" : null,
        page: null,
      }),
  });
  const filterCategories: FilterCategory[] = [
    myList.category,
    {
      id: "imported",
      label: "Just imported",
      summary: "Just imported",
      active: true,
      visible: hasImportFilter,
      onClear: () => updateQueryParams({ imported: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "imported", label: "Just imported" },
            { value: "all", label: "All skills" },
          ]}
          value="imported"
          onChange={(value) => {
            if (value === "all")
              updateQueryParams({ imported: null, page: null });
          }}
        />
      ),
    },
    {
      id: "kind",
      label: "Kind",
      summary: SKILL_KIND_LABELS[kind],
      active: kind !== "all" && !hasImportFilter,
      visible: myList.onRegistry && !isDeletedView,
      onClear: () => setKind("all"),
      panel: (
        <FilterSingleChoice
          options={(["all", "standalone", "mcp", "plugin"] as const)
            .filter((value) => value !== "plugin" || pluginSkillsEnabled)
            .map((value) => ({ value, label: SKILL_KIND_LABELS[value] }))}
          value={kind}
          onChange={setKind}
        />
      ),
    },
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations, defaultAccess) !== null,
      visible: myList.onRegistry && !isDeletedView,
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
            if (next.length === 0) return;
            updateQueryParams({
              access: serializeAccess(next, defaultAccess),
              page: "1",
            });
          }}
        />
      ),
    },
    {
      ...sharedWithCategory,
      visible: myList.onRegistry && sharedWithCategory.visible,
    },
    { ...ownerCategory, visible: myList.onRegistry && ownerCategory.visible },
    {
      id: "repository",
      label: "Repository",
      summary: sourceRepo ? repositoryLabel(sourceRepo) : "All repositories",
      active: !!sourceRepo,
      // Only imported skills have a repository.
      visible: (showStandalone && sourceRepos.length > 0) || !!sourceRepo,
      onClear: () => updateQueryParams({ sourceRepo: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All repositories" },
            ...sourceRepos.map((repo) => ({
              value: repo,
              label: repositoryLabel(repo),
            })),
          ]}
          value={sourceRepo || "all"}
          onChange={(value) =>
            updateQueryParams({
              sourceRepo: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
    labelsCategory,
    { ...statusCategory, visible: myList.onRegistry && statusCategory.visible },
  ];

  // ===== Render =====
  const holding =
    isInitialLoad ||
    isCheckingForAnySkill ||
    (hasNoSkills && canCreate !== false);
  const addSkill = !hasNoSkills && !isInitialLoad && !isCheckingForAnySkill && (
    <Tooltip
      content={
        canCreate === false
          ? formatPermissionConstraint({ skill: ["create"] })
          : undefined
      }
    >
      {canCreate === false ? (
        <Button variant="primary" type="button" aria-disabled>
          <Plus />
          <span>Add skill</span>
        </Button>
      ) : (
        <Button variant="primary" asChild>
          <Link href="/next/skills/new">
            <Plus />
            <span>Add skill</span>
          </Link>
        </Button>
      )}
    </Tooltip>
  );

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
            {myList.onRegistry && <ResourceListActions resource="skill" />}
            {canCreate === true && !myList.onRegistry && (
              <Button variant="ghost" asChild>
                <Link href={draftChatHref("Create a skill that ")}>
                  <MessageCircle />
                  <span>Create in chat</span>
                </Link>
              </Button>
            )}
          </>
        }
        primaryAction={addSkill}
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-3 pt-8",
        )}
      >
        {holding ? null : hasNoSkills ? (
          <EmptyCard
            icon={BookOpen}
            title="No skills yet"
            description="Your admins haven't shared a skill yet."
          />
        ) : (
          <>
            <MyListNotice
              count={myList.newCount}
              view={myList.view}
              one="skill"
              many="skills"
              reviewHref={myList.newHref}
            />
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: "1" }),
                placeholder: "Search skills",
                loading: isFetching,
              }}
              categories={filterCategories}
              trailing={
                anySelected && (
                  <SelectionBar
                    count={selectedSkills.length}
                    onClear={clearSelection}
                    selectAllMatching={
                      pagedOnServer
                        ? {
                            total,
                            active: allMatchingSelected,
                            pageFullySelected,
                            onSelectAll: () => setEscalatedFor(filterSignature),
                          }
                        : {
                            total: allSelectableKeys.length,
                            active:
                              allSelectableKeys.length >
                                selectableOnPage.length &&
                              allSelectableKeys.every((key) =>
                                selected.has(key),
                              ),
                            pageFullySelected,
                            onSelectAll: () =>
                              setSelected(new Set(allSelectableKeys)),
                          }
                    }
                  >
                    {isDeletedView ? (
                      <>
                        <ReasonTooltip
                          reason={
                            canDeleteSkills === false
                              ? formatPermissionConstraint({
                                  skill: ["delete"],
                                })
                              : null
                          }
                        >
                          <SelectionAction
                            aria-disabled={
                              canDeleteSkills === false || undefined
                            }
                            disabled={
                              bulkRestoreSkills.isPending || selectionBusy
                            }
                            onClick={() => {
                              if (canDeleteSkills !== false) void bulkRestore();
                            }}
                          >
                            <ArchiveRestore />
                            <span>
                              {bulkRestoreSkills.isPending
                                ? "Restoring..."
                                : "Restore"}
                            </span>
                          </SelectionAction>
                        </ReasonTooltip>
                        {admin.isGlobalAdmin && (
                          <ReasonTooltip
                            reason={
                              selectedBuiltInCount > 0
                                ? `${BUILT_IN_PURGE_REFUSAL}. Untick ${selectedBuiltInCount === 1 ? "the built-in skill" : `the ${selectedBuiltInCount} built-in skills`} to delete the rest.`
                                : null
                            }
                          >
                            <SelectionAction
                              destructive
                              aria-disabled={
                                selectedBuiltInCount > 0 || undefined
                              }
                              disabled={selectionBusy}
                              onClick={() => {
                                if (selectedBuiltInCount > 0) return;
                                setPurging({
                                  skills: selectedSkills,
                                  fromSelection: true,
                                });
                              }}
                            >
                              <Trash2 />
                              <span>Delete permanently</span>
                            </SelectionAction>
                          </ReasonTooltip>
                        )}
                      </>
                    ) : (
                      <ReasonTooltip
                        reason={
                          canDeleteSkills === false
                            ? formatPermissionConstraint({ skill: ["delete"] })
                            : null
                        }
                      >
                        <SelectionAction
                          destructive
                          aria-disabled={canDeleteSkills === false || undefined}
                          disabled={selectionBusy}
                          onClick={() => {
                            if (canDeleteSkills === false) return;
                            setDeleting({
                              skills: selectedSkills,
                              fromSelection: true,
                            });
                          }}
                        >
                          <Trash2 />
                          <span>Delete</span>
                        </SelectionAction>
                      </ReasonTooltip>
                    )}
                  </SelectionBar>
                )
              }
            />

            {loadFailed ? (
              <LoadError
                title="Couldn't load your skills"
                error={standaloneQuery.error}
                onRetry={() => void standaloneQuery.refetch()}
              />
            ) : (
              <TableCard aria-label="Skills">
                {rows.length > 0 ? (
                  <Table>
                    <TableHeader>
                      <Th
                        aria-sort={
                          sortBy === "name"
                            ? sortDirection === "asc"
                              ? "ascending"
                              : "descending"
                            : undefined
                        }
                      >
                        <div className="flex items-center gap-2">
                          <TableSelectAll
                            label="Select all skills on this page"
                            checked={
                              pageFullySelected
                                ? true
                                : selectableOnPage.some((row) =>
                                      selected.has(row.key),
                                    )
                                  ? "indeterminate"
                                  : false
                            }
                            anySelected={anySelected}
                            onCheckedChange={(on) => {
                              setEscalatedFor(null);
                              setSelected((prev) => {
                                const next = new Set(prev);
                                for (const row of selectableOnPage) {
                                  if (on) next.add(row.key);
                                  else next.delete(row.key);
                                }
                                return next;
                              });
                            }}
                          />
                          <SortHeading
                            label="Skill"
                            column="name"
                            sortBy={sortBy}
                            direction={sortDirection}
                            onSort={(direction) =>
                              updateQueryParams({
                                sortBy: "name",
                                sortDirection: direction,
                                page: "1",
                              })
                            }
                          />
                        </div>
                      </Th>
                      <Th className={cn("w-[184px]", COLUMN.source)}>Source</Th>
                      <Th align="end" className={cn("w-[88px]", COLUMN.files)}>
                        Files
                      </Th>
                      <Th
                        align="end"
                        className={cn("w-[96px]", COLUMN.uses)}
                        sort={{
                          direction:
                            sortBy === "usageCount" ? sortDirection : null,
                          onSort: (direction) =>
                            updateQueryParams({
                              sortBy: "usageCount",
                              sortDirection: direction,
                              page: "1",
                            }),
                        }}
                      >
                        Uses
                      </Th>
                      <Th
                        className={cn(
                          "w-[96px]",
                          MY_LIST_ACTIONS_WIDTH[myList.view],
                        )}
                      >
                        <span className="sr-only">Actions</span>
                      </Th>
                    </TableHeader>
                    <TableBody>
                      {rows.map((item) => (
                        <SkillRow
                          listView={myList.view}
                          key={item.key}
                          item={item}
                          appIconLogo={appIconLogo}
                          deletedView={isDeletedView}
                          checked={
                            allMatchingSelected
                              ? canBulkActOnSkill(item)
                              : selected.has(item.key)
                          }
                          anySelected={anySelected}
                          onCheck={(on) => toggleRow(item.key, on)}
                          onShift={(held) => {
                            shiftHeld.current = held;
                          }}
                          access={
                            item.source === "standalone"
                              ? access(item.skill)
                              : null
                          }
                          canChat={canChat === true}
                          canReadUsage={
                            item.source === "external_mcp"
                              ? canReadMcpInstalls === true
                              : item.source === "standalone"
                                ? canReadSkills === true
                                : true
                          }
                          canOpenPlugin={
                            item.source === "plugin" &&
                            holdsItemGrant({
                              grants: scopedCapabilities.data,
                              resource: "plugin",
                              action: "read",
                              id: item.skill.pluginId,
                            })
                          }
                          canManagePlugin={
                            item.source === "plugin" &&
                            holdsItemGrant({
                              grants: scopedCapabilities.data,
                              resource: "plugin",
                              action: "update",
                              id: item.skill.pluginId,
                            })
                          }
                          canRestore={canDeleteSkills === true}
                          restoring={
                            item.source === "standalone" &&
                            restoringIds.has(item.skill.id)
                          }
                          isGlobalAdmin={admin.isGlobalAdmin}
                          onOpen={() => router.push(listedSkillHref(item))}
                          onUsage={() => openUsage(item)}
                          onHistory={(id) => setHistorySkillId(id)}
                          onDelete={(skill) =>
                            setDeleting({
                              skills: [skill],
                              fromSelection: false,
                            })
                          }
                          onRestore={restore}
                          onPurge={(skill) =>
                            setPurging({
                              skills: [skill],
                              fromSelection: false,
                            })
                          }
                        />
                      ))}
                    </TableBody>
                  </Table>
                ) : isFetching ? null : filtered ? (
                  <TableEmpty
                    title={
                      isDeletedView
                        ? "No deleted skills found"
                        : "No skills match the current filters"
                    }
                    action={
                      <Button type="button" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : myList.view === "new" ? (
                  <NothingNew onBack={myList.showMine} />
                ) : myList.onRegistry ? (
                  <TableEmpty title="No skills yet" />
                ) : (
                  <TableEmpty
                    title="No skills in your list yet"
                    action={
                      <Button asChild>
                        <Link href={myList.registry.href}>
                          <span>{myList.registry.title}</span>
                        </Link>
                      </Button>
                    }
                  />
                )}
                <Pagination
                  total={total}
                  pageIndex={pageIndex}
                  pageSize={pageSize}
                  noun="skills"
                  onChange={setPagination}
                />
              </TableCard>
            )}
          </>
        )}
      </div>

      {deleting && (
        <DeleteSkillsDialog
          skills={deleting.skills}
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          onDeleted={deleting.fromSelection ? clearSelection : undefined}
        />
      )}
      {purging && (
        <PermanentlyDeleteSkillsDialog
          skills={purging.skills}
          open
          onOpenChange={(open) => !open && setPurging(null)}
          onDeleted={purging.fromSelection ? clearSelection : undefined}
        />
      )}
      {historySkillId && (
        <SkillVersionHistoryDialog
          skillId={historySkillId}
          open
          onOpenChange={(open) => !open && setHistorySkillId(null)}
        />
      )}
      {usageOf && (
        <SkillUsageDialog
          skillRef={usageOf.reference}
          skillName={usageOf.name}
          allTime={usageOf.allTime}
          open
          onOpenChange={(open) => !open && setUsageOf(null)}
        />
      )}
    </div>
  );
}

/**
 * Columns leave as the card narrows, least useful first (Files, then Source,
 * then Uses), so the skill's name keeps at least ~200px and nothing scrolls
 * sideways.
 */
const COLUMN = {
  files: "hidden @[46rem]:table-cell",
  source: "hidden @2xl:table-cell",
  uses: "hidden @sm:table-cell",
};

function SortHeading({
  label,
  column,
  sortBy,
  direction,
  onSort,
}: {
  label: string;
  column: SkillSortBy;
  sortBy: SkillSortBy;
  direction: "asc" | "desc";
  onSort: (direction: "asc" | "desc") => void;
}) {
  const current = sortBy === column ? direction : null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-mx-2 gap-1 px-2 font-medium text-inherit"
      onClick={() => onSort(current === "asc" ? "desc" : "asc")}
    >
      <span>{label}</span>
      {current === "asc" ? (
        <ArrowUp aria-hidden className="size-3.5" />
      ) : current === "desc" ? (
        <ArrowDown aria-hidden className="size-3.5" />
      ) : (
        <ArrowUpDown aria-hidden className="size-3.5 opacity-50" />
      )}
    </Button>
  );
}

/** Shows why a control is refused, on hover and keyboard focus. */
function ReasonTooltip({
  reason,
  children,
}: {
  reason: string | null;
  children: React.ReactElement;
}) {
  return <Tooltip content={reason ?? undefined}>{children}</Tooltip>;
}

type RowAccess = { canModify: boolean; refusal: string | null };

function SkillRow({
  item,
  appIconLogo,
  deletedView,
  checked,
  anySelected,
  onCheck,
  onShift,
  access,
  canChat,
  canReadUsage,
  canOpenPlugin,
  canManagePlugin,
  canRestore,
  restoring,
  isGlobalAdmin,
  onOpen,
  onUsage,
  onHistory,
  onDelete,
  onRestore,
  onPurge,
  listView,
}: {
  item: ListedSkill;
  listView: MyListView;
  appIconLogo: string;
  deletedView: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  onShift: (held: boolean) => void;
  access: RowAccess | null;
  canChat: boolean;
  canReadUsage: boolean;
  canOpenPlugin: boolean;
  canManagePlugin: boolean;
  canRestore: boolean;
  restoring: boolean;
  isGlobalAdmin: boolean;
  onOpen: () => void;
  onUsage: () => void;
  onHistory: (id: string) => void;
  onDelete: (skill: SkillItem) => void;
  onRestore: (id: string) => void;
  onPurge: (skill: SkillItem) => void;
}) {
  const skill = item.skill;
  const href = listedSkillHref(item);
  const standalone = item.source === "standalone" ? item.skill : null;
  const listItem: MyListRowItem | null =
    standalone && !deletedView
      ? {
          resource: "skill",
          id: standalone.id,
          name: standalone.name,
          authorId: standalone.authorId,
        }
      : null;
  const compatibility =
    item.source === "external_mcp" ? null : item.skill.compatibility;
  const source = listedSkillSource(item);
  const files = listedSkillFileCount(item);
  const pluginId = item.source === "plugin" ? item.skill.pluginId : null;
  return (
    <Tr
      selected={checked}
      className={cn(!deletedView && "cursor-pointer")}
      onClick={(event) => {
        if (deletedView) return;
        // Clicks on the row's own controls and links do their own thing.
        if (
          (event.target as HTMLElement).closest(
            "a,button,input,[role=checkbox],[role=menuitem],[data-row-control]",
          )
        )
          return;
        onOpen();
      }}
    >
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          {/* Shift-click selects the rows between this one and the last. */}
          <span
            data-row-control
            onPointerDownCapture={(event) => onShift(event.shiftKey)}
            onKeyDownCapture={(event) => onShift(event.shiftKey)}
          >
            <TableRowSelect
              icon={<ListedSkillGlyph item={item} appIconLogo={appIconLogo} />}
              label={`Select ${skill.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={canBulkActOnSkill(item) ? onCheck : undefined}
              disabledReason={bulkRefusal(item)}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {deletedView ? (
                <span className="max-w-full truncate font-medium text-strong">
                  {skill.name}
                </span>
              ) : (
                <Link
                  href={href}
                  title={skill.name}
                  className="max-w-full truncate font-medium text-strong underline-offset-4 hover:underline"
                >
                  {skill.name}
                </Link>
              )}
              {listItem && <MyListChip item={listItem} view={listView} />}
              {standalone && <LabelTags labels={standalone.labels} />}
              {compatibility && (
                <Tooltip content={compatibility}>
                  <Chip
                    tone="warning"
                    icon={<Info aria-hidden />}
                    tabIndex={0}
                    aria-label={`Compatibility: ${compatibility}`}
                  >
                    Compatibility
                  </Chip>
                </Tooltip>
              )}
              {standalone?.githubSyncInterval && (
                <Tooltip content={syncDescription(standalone)}>
                  <Chip
                    tone={standalone.lastSyncError ? "destructive" : "neutral"}
                    icon={<RefreshCw aria-hidden />}
                    tabIndex={0}
                  >
                    {standalone.lastSyncError ? "Sync failed" : "Synced"}
                  </Chip>
                </Tooltip>
              )}
              {standalone?.templated && (
                <Tooltip content="Body is rendered with Handlebars at activation.">
                  <Chip icon={<Braces aria-hidden />} tabIndex={0}>
                    Templated
                  </Chip>
                </Tooltip>
              )}
            </div>
            {skill.description && (
              <div className="truncate text-xs text-muted-foreground">
                {skill.description}
              </div>
            )}
          </div>
        </div>
      </Td>
      <Td className={COLUMN.source}>
        {item.source === "plugin" && canOpenPlugin ? (
          <Link
            href={`/next/plugins/${item.skill.pluginId}`}
            title={source.label}
            className="block truncate text-link underline-offset-4 hover:underline"
          >
            {source.label}
          </Link>
        ) : (
          <span
            title={source.label}
            className={cn(
              "block truncate text-muted-foreground",
              source.isRepo && "font-mono text-xs",
            )}
          >
            {source.label}
          </span>
        )}
      </Td>
      <Td align="end" className={cn("text-muted-foreground", COLUMN.files)}>
        <span className="whitespace-nowrap">
          {files} {files === 1 ? "file" : "files"}
        </span>
      </Td>
      <Td align="end" className={COLUMN.uses}>
        <Tooltip content={usageDescription(skill)}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-mr-2 tabular-nums"
            aria-label={`${skill.name} usage: ${usageDescription(skill)}`}
            disabled={deletedView || !canReadUsage}
            onClick={onUsage}
          >
            {skill.usageCount}
          </Button>
        </Tooltip>
      </Td>
      <Td actions className="pr-4">
        <MyListActions item={listItem} view={listView}>
          {" "}
          <div className={cn("flex justify-end gap-1", TABLE_ROW_ACTION_CLASS)}>
            {deletedView && standalone ? (
              <DeletedRowActions
                skill={standalone}
                access={access}
                canRestore={canRestore}
                restoring={restoring}
                isGlobalAdmin={isGlobalAdmin}
                onRestore={onRestore}
                onPurge={onPurge}
              />
            ) : (
              <>
                {item.source !== "plugin" && canChat && (
                  <Tooltip content="Chat">
                    <Button
                      variant="ghost"
                      icon
                      asChild
                      aria-label={`Chat with ${skill.name}`}
                    >
                      <Link
                        href={
                          item.source === "external_mcp"
                            ? externalSkillChatHref(item.skill)
                            : standaloneChatHref(item.skill.id)
                        }
                      >
                        <MessageSquare />
                      </Link>
                    </Button>
                  </Tooltip>
                )}
                <Menu>
                  <MenuTrigger asChild>
                    <Button
                      variant="ghost"
                      icon
                      type="button"
                      aria-label={`More actions for ${skill.name}`}
                    >
                      <MoreHorizontal />
                    </Button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    {standalone ? (
                      <>
                        {listItem && <MyListMenuItem item={listItem} />}
                        {access?.refusal ? (
                          <MenuItem icon={<Pencil />} reason={access.refusal}>
                            Edit
                          </MenuItem>
                        ) : (
                          <MenuItem icon={<Pencil />} asChild>
                            <Link href={skillPageHref(standalone.id)}>
                              Edit
                            </Link>
                          </MenuItem>
                        )}
                        <MenuItem
                          icon={<ChartColumn />}
                          disabled={!canReadUsage}
                          onSelect={onUsage}
                        >
                          Usage
                        </MenuItem>
                        <MenuItem
                          icon={<History />}
                          onSelect={() => onHistory(standalone.id)}
                        >
                          Version history
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          destructive
                          icon={<Trash2 />}
                          reason={access?.refusal}
                          onSelect={() => onDelete(standalone)}
                        >
                          Delete
                        </MenuItem>
                      </>
                    ) : item.source === "external_mcp" ? (
                      <>
                        <MenuItem
                          icon={<ChartColumn />}
                          disabled={!canReadUsage}
                          onSelect={onUsage}
                        >
                          Usage
                        </MenuItem>
                        <MenuItem icon={<Server />} asChild>
                          <Link href={`/mcp/registry/${item.skill.catalogId}`}>
                            Manage MCP server
                          </Link>
                        </MenuItem>
                      </>
                    ) : (
                      <>
                        <MenuItem icon={<ChartColumn />} onSelect={onUsage}>
                          Usage
                        </MenuItem>
                        {canManagePlugin ? (
                          <MenuItem icon={<Puzzle />} asChild>
                            <Link href={`/next/plugins/${pluginId}`}>
                              Manage plugin
                            </Link>
                          </MenuItem>
                        ) : (
                          <MenuItem
                            icon={<Puzzle />}
                            reason={formatPermissionConstraint({
                              plugin: ["update"],
                            })}
                          >
                            Manage plugin
                          </MenuItem>
                        )}
                      </>
                    )}
                  </MenuContent>
                </Menu>
              </>
            )}
          </div>
        </MyListActions>
      </Td>
    </Tr>
  );
}

/** Restore at hand; deleting for good behind the menu, for global admins. */
function DeletedRowActions({
  skill,
  access,
  canRestore,
  restoring,
  isGlobalAdmin,
  onRestore,
  onPurge,
}: {
  skill: SkillItem;
  access: RowAccess | null;
  canRestore: boolean;
  restoring: boolean;
  isGlobalAdmin: boolean;
  onRestore: (id: string) => void;
  onPurge: (skill: SkillItem) => void;
}) {
  const refusal = !canRestore
    ? formatPermissionConstraint({ skill: ["delete"] })
    : access && !access.canModify
      ? notYoursToChange({ resource: "skill", scope: skill.scope })
      : null;
  return (
    <>
      <ReasonTooltip reason={restoring ? "Restoring..." : refusal}>
        <Button
          type="button"
          size="sm"
          aria-disabled={!!refusal || restoring || undefined}
          onClick={() => {
            if (refusal || restoring) return;
            onRestore(skill.id);
          }}
        >
          <ArchiveRestore />
          <span>{restoring ? "Restoring..." : "Restore"}</span>
        </Button>
      </ReasonTooltip>
      {isGlobalAdmin && (
        <Menu>
          <MenuTrigger asChild>
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`More actions for ${skill.name}`}
            >
              <MoreHorizontal />
            </Button>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem
              destructive
              icon={<Trash2 />}
              reason={
                skill.sourceType === "built_in" ? BUILT_IN_PURGE_REFUSAL : null
              }
              onSelect={() => onPurge(skill)}
            >
              Delete permanently
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </>
  );
}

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

/** What only the registry lists: kinds nobody lists, imported and deleted ones. */
const REGISTRY_PARAMS = ["scope", "status", "kind", "imported", "openEdit"];
