"use client";

import { CircleDollarSign, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_USER_LIMIT_SCOPE,
  defaultLimitDeleteDescription,
  defaultLimitScopeName,
  type LimitTableRow,
  matchesDefaultLimitFilters,
  mergeLimitRows,
} from "@/app/llm/(costs)/limits/_parts/default-limit-rows.utils";
import {
  LimitFormDialog,
  type LimitFormTarget,
} from "@/app/llm/(costs)/limits/_parts/limit-form-dialog";
import {
  formatLimitAmount,
  getLimitInterval,
  getLimitModels,
  getUsageStatus,
  isCalendarCleanupInterval,
  isResettableLimit,
  LLM_LIMIT_TYPES,
  type LimitData,
  type UsageStatus,
} from "@/app/llm/(costs)/limits/_parts/limit-rules.utils";
import {
  UserLimitsOverview,
  type UserLimitsOverviewHandle,
} from "@/app/llm/(costs)/limits/_parts/user-limits-overview";
import {
  AFFECTED_STACK_SIZE,
  formatLimit,
} from "@/app/llm/(costs)/limits/_parts/user-limits-shared";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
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
import { useSelectedLabels } from "@/components/label-select";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  type DefaultUserLimit,
  useDefaultUserLimits,
  useDeleteDefaultUserLimit,
  useUserLimitUsageTop,
} from "@/lib/default-user-limit.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useTeamLimitAccess } from "@/lib/limits-access";
import {
  useBulkDeleteLimits,
  useDeleteLimit,
  useLimits,
  useResetLimitUsage,
} from "@/lib/limits.query";
import { useLlmModelOptions } from "@/lib/llm-models.query";
import { CostManagementPage } from "../_parts/cost-management-page";
import {
  CLEARED_LIMIT_FILTERS,
  hasActiveLimitFilters,
  matchesUnits,
  readLimitFilters,
  useLimitFilterCategories,
} from "./_parts/limit-filters";
import {
  DefaultLimitRow,
  LIMIT_COLUMN,
  LimitRow,
  type RowActionReasons,
} from "./_parts/limit-rows";
import { useLimitEntities } from "./_parts/use-limit-entities";
import { UsersSummary } from "./_parts/users-summary";

type Row = LimitTableRow<LimitData>;

/**
 * /next: Cost Management's Overview, the spend and rate limits. Default user
 * limits are rows of the same table; the line above it says who is at or
 * near their limit and opens the users list.
 */
export default function NextLimitsPage() {
  const access = useTeamLimitAccess();
  const iacManagedLabel = useIacManagedLabel();
  const limitsQuery = useLimits();
  const limits = limitsQuery.data ?? EMPTY;
  const { data: defaultUserLimits = EMPTY, isLoading: defaultsLoading } =
    useDefaultUserLimits(access.globalRead);
  const { data: userUsage } = useUserLimitUsageTop(
    AFFECTED_STACK_SIZE,
    access.globalRead,
  );
  const userUsageSummary = userUsage?.summary;
  const { nameOf, environments, environmentsLoading } =
    useLimitEntities(limits);
  const { data: modelsWithApiKeys = EMPTY } = useLlmModelOptions();
  const deleteLimit = useDeleteLimit();
  const resetLimitUsage = useResetLimitUsage();
  const bulkDeleteLimits = useBulkDeleteLimits();
  const deleteDefaultLimit = useDeleteDefaultUserLimit();
  const overviewRef = useRef<UserLimitsOverviewHandle>(null);

  // ===== URL =====
  const { searchParams, setFilters, pageIndex, pageSize, setPagination } =
    useDataTableQueryParams({ defaultPageSize: 10 });
  const filters = readLimitFilters(searchParams);
  const selectedLabels = useSelectedLabels();
  const filtered = hasActiveLimitFilters(filters);
  const clearFilters = () => setFilters(CLEARED_LIMIT_FILTERS);

  // ===== Dialogs =====
  const editId = searchParams.get("edit");
  // The list is whole (unfiltered, unpaged), so every limit `edit` can name
  // is in it.
  const limitFromUrl = limits.find((limit) => limit.id === editId) ?? null;
  const {
    entity: editingLimit,
    open: openEditDialog,
    close: closeEditDialog,
  } = useDialogUrlParam<LimitData>({
    paramName: "edit",
    entityFromUrl: limitFromUrl,
  });
  const [editingDefault, setEditingDefault] = useState<DefaultUserLimit | null>(
    null,
  );
  const [createSession, setCreateSession] = useState<number | null>(null);
  const [limitToDelete, setLimitToDelete] = useState<LimitData | null>(null);
  const [limitToReset, setLimitToReset] = useState<LimitData | null>(null);
  const [defaultToDelete, setDefaultToDelete] =
    useState<DefaultUserLimit | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // A limit opened from the URL or a row replaces whatever else was open.
  const editingLimitId = editingLimit?.id;
  useEffect(() => {
    if (!editingLimitId) return;
    setEditingDefault(null);
    setCreateSession(null);
  }, [editingLimitId]);
  const formTarget: LimitFormTarget | null = editingLimit
    ? { kind: "limit", limit: editingLimit }
    : editingDefault
      ? { kind: "default", limit: editingDefault }
      : createSession !== null
        ? { kind: "create", session: createSession }
        : null;
  const closeForm = () => {
    if (editingDefault) setEditingDefault(null);
    else if (editingLimit) closeEditDialog();
    else setCreateSession(null);
  };
  const openCreate = () => {
    closeEditDialog();
    setEditingDefault(null);
    setCreateSession(Date.now());
  };
  const openDefault = (limit: DefaultUserLimit) => {
    closeEditDialog();
    setCreateSession(null);
    setEditingDefault(limit);
  };

  // ===== Rows =====
  const llmLimits = useMemo(
    () => limits.filter((limit) => LLM_LIMIT_TYPES.includes(limit.limitType)),
    [limits],
  );
  const filterModels = useMemo(
    () =>
      modelsWithApiKeys.map((model) => ({
        modelId: model.modelId,
        provider: model.provider,
        // The name the chat model picker shows.
        displayName: model.description || model.modelId,
        isBest: model.isBest,
      })),
    [modelsWithApiKeys],
  );
  const modelByModelId = useMemo(
    () => new Map(filterModels.map((model) => [model.modelId, model])),
    [filterModels],
  );
  const term = filters.search.trim().toLowerCase();
  const filteredLimits = llmLimits.filter((limit) => {
    const status = getUsageStatus(limit).status;
    const models = getLimitModels(limit);
    return (
      (filters.status === "all" || status === filters.status) &&
      matchesUnits(limit, filters.units) &&
      (filters.appliedTo === "all" || limit.entityType === filters.appliedTo) &&
      (!filters.entityId || limit.entityId === filters.entityId) &&
      // An all-models limit applies to every model, so it matches any.
      (filters.model === "all" ||
        models.length === 0 ||
        models.includes(filters.model)) &&
      (!selectedLabels ||
        Object.entries(selectedLabels).every(([key, values]) =>
          limit.labels.some(
            (label) => label.key === key && values.includes(label.value),
          ),
        )) &&
      (!term ||
        [nameOf(limit), limit.reason ?? ""].some((text) =>
          text.toLowerCase().includes(term),
        ))
    );
  });
  const rows: Row[] = mergeLimitRows({
    limits: filteredLimits,
    defaults: defaultUserLimits.filter(
      (limit) =>
        matchesDefaultLimitFilters(limit, {
          status: filters.status,
          units: filters.units,
          appliedTo: filters.appliedTo,
          entityId: filters.entityId,
          model: filters.model,
          hasLabelFilter: Boolean(selectedLabels),
        }) &&
        (!term ||
          defaultLimitScopeName(limit, environments)
            .toLowerCase()
            .includes(term)),
    ),
  });
  const pageRows = rows.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);

  // ===== Filter menu =====
  const statusCounts: Record<UsageStatus, number> = {
    safe: 0,
    warning: 0,
    danger: 0,
  };
  const appliedToCounts: Record<string, number> = {};
  for (const limit of llmLimits) {
    statusCounts[getUsageStatus(limit).status] += 1;
    appliedToCounts[limit.entityType] =
      (appliedToCounts[limit.entityType] ?? 0) + 1;
  }
  if (defaultUserLimits.length > 0) {
    appliedToCounts[DEFAULT_USER_LIMIT_SCOPE] = defaultUserLimits.length;
  }
  // The filter keeps all-models limits for every model, so they count too.
  const limitCountByModel = useMemo(() => {
    const counted = [...llmLimits, ...defaultUserLimits];
    const allModels = counted.filter(
      (limit) => getLimitModels(limit).length === 0,
    ).length;
    const counts = new Map<string, number>(
      filterModels.map((model) => [model.modelId, allModels]),
    );
    for (const limit of counted) {
      for (const model of getLimitModels(limit)) {
        counts.set(model, (counts.get(model) ?? allModels) + 1);
      }
    }
    return counts;
  }, [llmLimits, defaultUserLimits, filterModels]);
  const entityOptions = filters.entityId
    ? [
        ...new Map([
          ...llmLimits
            .filter((limit) => limit.entityType === filters.appliedTo)
            .map((limit) => [limit.entityId, nameOf(limit)] as const),
          [
            filters.entityId,
            nameOf({
              entityType: filters.appliedTo as LimitData["entityType"],
              entityId: filters.entityId,
            }),
          ] as const,
        ]),
      ].map(([value, label]) => ({ value, label }))
    : [];
  const categories = useLimitFilterCategories({
    values: filters,
    onChange: setFilters,
    statusCounts,
    appliedToCounts,
    entityOptions,
    models: filterModels,
    limitCountByModel,
  });

  // ===== Selection =====
  // Default user limits and user limits are deleted one at a time; a
  // ceiling set above a team admin can't be deleted by them.
  const canSelect = useCallback(
    (limit: LimitData) =>
      limit.entityType !== "user" &&
      !access.isLocked(limit) &&
      !iacManagedLockReason(limit.labels, iacManagedLabel),
    [access, iacManagedLabel],
  );
  const selectableIds = filteredLimits.filter(canSelect).map((l) => l.id);
  const pageSelectableIds = pageRows
    .filter((row) => row.kind === "limit" && canSelect(row.limit))
    .map((row) => row.id);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  // A change of filters starts the selection over.
  const signature = JSON.stringify(filters);
  const [selectionFor, setSelectionFor] = useState(signature);
  if (selectionFor !== signature) {
    setSelectionFor(signature);
    setChecked(new Set());
  }
  const selectedLimits = filteredLimits.filter((limit) =>
    checked.has(limit.id),
  );
  const anySelected = selectedLimits.length > 0;
  const pageFullySelected =
    pageSelectableIds.length > 0 &&
    pageSelectableIds.every((id) => checked.has(id));
  const toggle = (ids: string[], on: boolean) =>
    setChecked((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  // ===== Row permissions =====
  const reasonsFor = (limit: LimitData): RowActionReasons => {
    const locked = access.isLocked(limit) ? ORG_SET_LIMIT_HINT : undefined;
    // Managed as code: its value and existence are the code's, while its
    // usage can still be reset.
    const iac = iacManagedLockReason(limit.labels, iacManagedLabel);
    return {
      edit:
        iac ??
        locked ??
        (access.allows("update", limit) ? undefined : NO_UPDATE_REASON),
      reset:
        locked ??
        (access.allows("update", limit) ? undefined : NO_UPDATE_REASON),
      remove:
        iac ??
        locked ??
        (access.allows("delete", limit) ? undefined : NO_DELETE_REASON),
    };
  };
  const organizationWide = { entityType: "organization", entityId: "" };
  const defaultReasons = {
    edit: access.allows("update", organizationWide)
      ? undefined
      : NO_UPDATE_REASON,
    remove: access.allows("delete", organizationWide)
      ? undefined
      : NO_DELETE_REASON,
  };

  const organizationDefault = defaultUserLimits.find(
    (limit) => limit.environmentId === null,
  );
  const organizationDefaultAmount = organizationDefault
    ? formatLimit(organizationDefault.limitValue)
    : undefined;
  const allowsCreate = access.allows("create");

  // Default user limits are rows too: wait for them, or an organization
  // with only defaults flashes the empty state.
  const loading =
    (limitsQuery.isPending && limits.length === 0) ||
    defaultsLoading ||
    environmentsLoading;
  const nothingYet =
    !loading && llmLimits.length === 0 && defaultUserLimits.length === 0;

  const addButton = allowsCreate ? (
    <Button type="button" variant="primary" onClick={openCreate}>
      <Plus />
      <span>Add limit</span>
    </Button>
  ) : (
    <Tooltip content="You need permission to add limits">
      <Button type="button" variant="primary" aria-disabled>
        <Plus />
        <span>Add limit</span>
      </Button>
    </Tooltip>
  );

  const list = limitsQuery.isLoadingError ? (
    <LoadError
      title="Couldn't load usage limits"
      error={limitsQuery.error}
      onRetry={() => void limitsQuery.refetch()}
    />
  ) : loading ? (
    <Skeleton className="h-64 w-full rounded-lg" />
  ) : nothingYet ? (
    <EmptyCard
      icon={CircleDollarSign}
      title="No limits yet"
      description="Cap what a team, user, agent or key can spend, or how many tokens and requests they can use."
      action={allowsCreate ? addButton : undefined}
    />
  ) : (
    <section aria-label="Limits" className="flex flex-col gap-3">
      <FilterBar
        search={{
          value: filters.search,
          onChange: (value) => setFilters({ search: value || null }),
          placeholder: "Search limits",
        }}
        categories={categories}
        trailing={
          <SelectionBar
            count={selectedLimits.length}
            onClear={() => setChecked(new Set())}
            selectAllMatching={{
              total: selectableIds.length,
              active:
                selectableIds.length > 0 &&
                selectedLimits.length === selectableIds.length,
              pageFullySelected,
              onSelectAll: () => toggle(selectableIds, true),
            }}
          >
            {selectedLimits.every((limit) => access.allows("delete", limit)) ? (
              <SelectionAction
                destructive
                disabled={bulkDeleteLimits.isPending}
                onClick={() => setBulkDeleting(true)}
              >
                <Trash2 />
                <span>Delete</span>
              </SelectionAction>
            ) : (
              <Tooltip content={NO_DELETE_REASON}>
                <SelectionAction destructive aria-disabled>
                  <Trash2 />
                  <span>Delete</span>
                </SelectionAction>
              </Tooltip>
            )}
          </SelectionBar>
        }
      />
      <TableCard>
        {rows.length > 0 ? (
          <Table>
            <TableHeader>
              <Th>
                <div className="flex items-center gap-2">
                  <TableSelectAll
                    label="Select all limits on this page"
                    checked={
                      pageFullySelected
                        ? true
                        : pageSelectableIds.some((id) => checked.has(id))
                          ? "indeterminate"
                          : false
                    }
                    anySelected={anySelected}
                    onCheckedChange={(on) => toggle(pageSelectableIds, on)}
                  />
                  Applied to
                </div>
              </Th>
              <Th className={LIMIT_COLUMN.models}>Models</Th>
              <Th className={LIMIT_COLUMN.kind}>Kind</Th>
              <Th className={LIMIT_COLUMN.usage}>Usage</Th>
              <Th className={LIMIT_COLUMN.actions}>
                <span className="sr-only">Actions</span>
              </Th>
            </TableHeader>
            <TableBody>
              {pageRows.map((row) =>
                row.kind === "default" ? (
                  <DefaultLimitRow
                    key={row.id}
                    limit={row.limit}
                    environments={environments}
                    usage={defaultUsage(row.limit)}
                    modelByModelId={modelByModelId}
                    anySelected={anySelected}
                    reasons={defaultReasons}
                    onViewUsers={() =>
                      overviewRef.current?.openRoster(
                        row.limit.environmentId === null
                          ? { filter: "default" }
                          : { environmentId: row.limit.environmentId },
                      )
                    }
                    onEdit={() => openDefault(row.limit)}
                    onDelete={() => setDefaultToDelete(row.limit)}
                  />
                ) : (
                  <LimitRow
                    key={row.id}
                    limit={row.limit}
                    name={nameOf(row.limit)}
                    usage={getUsageStatus(row.limit)}
                    modelByModelId={modelByModelId}
                    note={noteFor(row.limit)}
                    selection={{
                      checked: checked.has(row.id),
                      anySelected,
                      onCheck: canSelect(row.limit)
                        ? (on) => toggle([row.id], on)
                        : undefined,
                      disabledReason: selectReason(row.limit),
                    }}
                    reasons={reasonsFor(row.limit)}
                    onEdit={() => openEditDialog(row.limit)}
                    onReset={
                      isResettableLimit(row.limit)
                        ? () => setLimitToReset(row.limit)
                        : undefined
                    }
                    onDelete={() => setLimitToDelete(row.limit)}
                  />
                ),
              )}
            </TableBody>
          </Table>
        ) : (
          filtered && (
            <TableEmpty
              title="No limits match your filters"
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
          total={rows.length}
          pageIndex={pageIndex}
          pageSize={pageSize}
          onChange={setPagination}
          noun="limits"
        />
      </TableCard>
    </section>
  );

  function defaultUsage(limit: DefaultUserLimit) {
    if (!userUsageSummary) return undefined;
    // The organization default counts who it applies to; an environment's
    // counts who spent there.
    if (limit.environmentId === null) {
      return {
        users: userUsageSummary.organizationDefault,
        at: userUsageSummary.organizationDefaultAt,
        near: userUsageSummary.organizationDefaultNear,
      };
    }
    const entry = userUsageSummary.environments.find(
      (each) => each.environmentId === limit.environmentId,
    );
    return {
      users: entry?.users ?? 0,
      at: entry?.at ?? 0,
      near: entry?.near ?? 0,
    };
  }

  function noteFor(limit: LimitData) {
    if (access.isLocked(limit)) return ORG_SET_LIMIT_HINT;
    if (limit.reason) return limit.reason;
    // "Organization" is already the row's name.
    return limit.entityType === "organization"
      ? undefined
      : ENTITY_SCOPE_LABELS[limit.entityType];
  }

  function selectReason(limit: LimitData) {
    if (limit.entityType === "user") {
      return "User limits are deleted one at a time because they can span organizations";
    }
    if (access.isLocked(limit)) return ORG_SET_LIMIT_HINT;
    return iacManagedLockReason(limit.labels, iacManagedLabel) ?? undefined;
  }

  return (
    <CostManagementPage tab="overview" actions={addButton}>
      <UserLimitsOverview
        ref={overviewRef}
        enabled={access.globalRead}
        className="flex flex-col gap-8"
        renderSummary={(props) => <UsersSummary {...props} />}
        limitsTable={list}
      />

      <LimitFormDialog target={formTarget} onClose={closeForm} />
      <ConfirmDialog
        open={limitToReset !== null}
        onOpenChange={(open) => !open && setLimitToReset(null)}
        title={
          limitToReset
            ? `Reset usage for ${nameOf(limitToReset)}?`
            : "Reset usage?"
        }
        description={
          limitToReset &&
          `Spend goes from ${formatLimitAmount(limitToReset, getUsageStatus(limitToReset).actualUsage, 2)} back to $0, so requests this limit blocks run again. ${
            isCalendarCleanupInterval(getLimitInterval(limitToReset))
              ? "The next automatic reset stays on schedule."
              : "The next automatic reset is one interval from now."
          }`
        }
        variant="primary"
        confirmLabel="Reset usage"
        pendingLabel="Resetting…"
        isPending={resetLimitUsage.isPending}
        onConfirm={() => {
          if (!limitToReset) return;
          // A failed reset keeps the dialog open so it can be retried.
          resetLimitUsage.mutate(
            { id: limitToReset.id },
            { onSuccess: () => setLimitToReset(null) },
          );
        }}
      />
      <ConfirmDialog
        open={limitToDelete !== null}
        onOpenChange={(open) => !open && setLimitToDelete(null)}
        title={
          limitToDelete
            ? `Delete the limit on ${nameOf(limitToDelete)}?`
            : "Delete limit?"
        }
        description="Requests it held back go through again, unless another limit applies."
        isPending={deleteLimit.isPending}
        onConfirm={async () => {
          if (!limitToDelete) return;
          await deleteLimit.mutateAsync({ id: limitToDelete.id });
          setLimitToDelete(null);
        }}
      />
      <ConfirmDialog
        open={defaultToDelete !== null}
        onOpenChange={(open) => !open && setDefaultToDelete(null)}
        title="Delete default user limit?"
        description={
          defaultToDelete &&
          defaultLimitDeleteDescription({
            target: defaultToDelete,
            environmentName: defaultLimitScopeName(
              defaultToDelete,
              environments,
            ),
            organizationDefaultAmount,
          })
        }
        isPending={deleteDefaultLimit.isPending}
        onConfirm={async () => {
          if (!defaultToDelete) return;
          // Resolves to null on a failed request: keep the dialog to retry.
          const deleted = await deleteDefaultLimit.mutateAsync({
            id: defaultToDelete.id,
          });
          if (deleted) setDefaultToDelete(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedLimits.length} ${
          selectedLimits.length === 1 ? "limit" : "limits"
        }?`}
        description="Requests they held back go through again, unless another limit applies."
        isPending={bulkDeleteLimits.isPending}
        onConfirm={() =>
          bulkDeleteLimits.mutate(selectedLimits, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "limit",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) setChecked(new Set());
            },
          })
        }
      />
    </CostManagementPage>
  );
}

// ===

const EMPTY: never[] = [];

const ORG_SET_LIMIT_HINT =
  "Your team’s ceiling is managed by an organization limit manager or a parent team admin.";
const NO_UPDATE_REASON = "You need permission to change limits";
const NO_DELETE_REASON = "You need permission to delete limits";

const ENTITY_SCOPE_LABELS: Record<LimitData["entityType"], string> = {
  organization: "Organization",
  team: "Team",
  agent: "Agent",
  user: "User",
  virtual_key: "Virtual key",
  llm_oauth_client: "LLM OAuth client",
  environment: "Environment",
};
