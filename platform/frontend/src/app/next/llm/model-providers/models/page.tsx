"use client";

import type { ResourceAccessRelation } from "@archestra/shared";
import { Boxes, Eye, EyeOff, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { MODEL_PROVIDERS_TITLE } from "@/app/llm/model-providers/_parts/model-providers-tabs";
import { EditModelDialog } from "@/app/llm/models/_parts/edit-model-dialog";
import {
  canFilterFreeModelsForApiKey,
  filterModelsForPage,
  type ModelsPageModelTypeFilter,
  type ModelsPagePricingFilter,
} from "@/app/llm/models/models-page-utils";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterMultiChoice,
  FilterSearchList,
  FilterSingleChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  type SortDirection,
  TableCard,
  TableEmpty,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { useSelectedLabels } from "@/components/label-select";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { SubscriptionReconnectNotice } from "@/components/subscription-reconnect-notice";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  useModelLabelKeys,
  useModelLabelValues,
} from "@/lib/entity-labels.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import {
  type ModelWithApiKeys,
  useBulkUpdateModelVisibility,
  useDeleteModel,
  useModelsWithApiKeys,
  useSyncLlmModels,
  useUpdateModel,
} from "@/lib/llm-models.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useModelStatistics } from "@/lib/statistics.query";
import { cn } from "@/lib/utils/tailwind";
import {
  MODEL_PROVIDERS_HREF,
  useModelProviderPageTabs,
} from "../_parts/provider-tabs";
import { type ModelRowFacts, ModelsTable } from "./_parts/model-rows";

const PAGE_SIZES = [10, 20, 50, 100];

/**
 * Model Providers' Models Catalog: every model the organization's provider
 * keys list, or that requests have used, with its prices and limits. Hide a
 * model to keep it out of pickers; edit one to set its price or limits.
 */
export default function NextModelsCatalogPage() {
  const pageTabs = useModelProviderPageTabs("models");
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") ?? "";
  const apiKeyFilter = searchParams.get("apiKey") ?? "all";
  const modelTypeParam = searchParams.get("modelType");
  const modelTypeFilter: ModelsPageModelTypeFilter =
    modelTypeParam === "chat" ||
    modelTypeParam === "embedding" ||
    modelTypeParam === "decisions"
      ? modelTypeParam
      : "all";
  const labels = searchParams.get("labels") || undefined;
  const sortParam = searchParams.get("sort");
  const sort: SortDirection | null =
    sortParam === "asc" || sortParam === "desc" ? sortParam : null;
  const { hasActiveScopeFilters, access, sharedWith } = useScopeFilterParams();
  const accessRelations = access ?? [];

  // ===== Data =====
  const query = useModelsWithApiKeys({
    toastOnError: false,
    access,
    sharedWith,
    apiKeyIds: apiKeyFilter === "all" ? undefined : [apiKeyFilter],
  });
  const models = useMemo(() => query.data ?? [], [query.data]);
  const { data: apiKeys = [], isLoading: apiKeysLoading } =
    useLlmProviderApiKeys();
  const sync = useSyncLlmModels();
  const updateModel = useUpdateModel();
  const deleteModel = useDeleteModel();
  const bulkVisibility = useBulkUpdateModelVisibility();
  const { data: canUpdateAll } = useHasPermissions({ llmModel: ["update"] });
  const { data: readsEveryModel } = useHasPermissions(
    { llmModel: ["read"] },
    "*",
  );
  const { data: canReadUsage } = useHasPermissions({ usage: ["read"] });
  const { data: scopedCapabilities } = useScopedCapabilities();
  const iacManagedLabel = useIacManagedLabel();
  const canUpdate = useCallback(
    (id: string) =>
      !!canUpdateAll ||
      !!scopedCapabilities?.some(
        (grant) =>
          grant.resource === "llmModel" &&
          grant.action === "update" &&
          (grant.scope === "*" || grant.scope === id),
      ),
    [canUpdateAll, scopedCapabilities],
  );

  // ===== Pricing filter =====
  const canFilterFree = useMemo(
    () =>
      canFilterFreeModelsForApiKey({ availableApiKeys: apiKeys, apiKeyFilter }),
    [apiKeys, apiKeyFilter],
  );
  // `freeOnly=true` is the link an earlier "Free only" switch wrote.
  const pricingParam =
    searchParams.get("pricing") ??
    (searchParams.get("freeOnly") === "true" ? "free" : null);
  const pricingFilter: ModelsPagePricingFilter =
    pricingParam === "free" ||
    pricingParam === "unpriced" ||
    (pricingParam === "used" && canReadUsage)
      ? pricingParam
      : "all";
  useEffect(() => {
    // Wait for the keys: on a cold cache they start empty, and clearing then
    // would drop a `?pricing=free` link before an OpenRouter key loads.
    if (!apiKeysLoading && !canFilterFree && pricingFilter === "free") {
      updateQueryParams({ pricing: null, freeOnly: null });
    }
  }, [apiKeysLoading, canFilterFree, pricingFilter, updateQueryParams]);
  // Traffic is looked up only for the filter that needs it.
  const statistics = useModelStatistics({
    timeframe: "30d",
    enabled: pricingFilter === "used",
  });
  const recentRequests = useMemo(
    () =>
      new Map((statistics.data ?? []).map((row) => [row.model, row.requests])),
    [statistics.data],
  );

  // ===== Rows =====
  const selectedLabels = useSelectedLabels();
  const rows = useMemo(() => {
    const filtered = filterModelsForPage({
      models,
      search,
      apiKeyFilter,
      modelTypeFilter,
      canFilterFreeModels: canFilterFree,
      pricingFilter,
      recentRequests,
    }).filter(
      (model) =>
        !selectedLabels ||
        Object.entries(selectedLabels).every(([key, values]) =>
          model.labels.some(
            (label) => label.key === key && values.includes(label.value),
          ),
        ),
    );
    if (!sort) return filtered;
    const sorted = [...filtered].sort((a, b) =>
      a.modelId.localeCompare(b.modelId),
    );
    return sort === "asc" ? sorted : sorted.reverse();
  }, [
    models,
    search,
    apiKeyFilter,
    modelTypeFilter,
    canFilterFree,
    pricingFilter,
    recentRequests,
    selectedLabels,
    sort,
  ]);
  const filtered = Boolean(
    search ||
    apiKeyFilter !== "all" ||
    modelTypeFilter !== "all" ||
    pricingFilter !== "all" ||
    labels ||
    hasActiveScopeFilters,
  );
  const clearFilters = () =>
    updateQueryParams({
      search: null,
      apiKey: null,
      modelType: null,
      pricing: null,
      freeOnly: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      page: null,
    });

  // ===== Selection and paging =====
  const selection = useBulkSelection({
    rows,
    getId: (model) => model.id,
    filterSignature: [
      search,
      apiKeyFilter,
      modelTypeFilter,
      pricingFilter,
      labels ?? "",
      accessRelations.join(","),
      sharedWith?.join(",") ?? "",
    ].join("\u0000"),
    matchDescription: "match the current filters",
  });
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(
    shownPage * pageSize,
    shownPage * pageSize + pageSize,
  );
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const selected = selection.selected;
  const anySelected = selected.length > 0;
  const pageAllSelected =
    pageRows.length > 0 &&
    pageRows.every((row) => selection.rowSelection[row.id]);
  const setHidden = (ignored: boolean) =>
    bulkVisibility.mutate(
      { models: selected, ignored },
      {
        onSuccess: (outcome) => {
          reportBulkOutcome({
            outcome,
            verb: ignored ? "Hid" : "Showed",
            failureVerb: ignored ? "hide" : "show",
            noun: "model",
          });
          if (outcome.failed.length === 0) selection.clearSelection();
        },
      },
    );

  // ===== Edit and delete =====
  const editId = searchParams.get("edit");
  const modelFromUrl = useMemo(
    () => models.find((model) => model.id === editId) ?? null,
    [models, editId],
  );
  const edit = useDialogUrlParam({
    paramName: "edit",
    entityFromUrl: modelFromUrl,
  });
  const [deleting, setDeleting] = useState<ModelWithApiKeys | null>(null);
  const factsOf = (model: ModelWithApiKeys): ModelRowFacts => {
    const locked = iacManagedLockReason(model.labels, iacManagedLabel) ?? null;
    return {
      model,
      editReason:
        locked ??
        (canUpdate(model.id)
          ? null
          : "You don't have permission to change this model"),
      deleteReason:
        locked ??
        (canUpdateAll
          ? null
          : "Needs permission to manage every model in the organization"),
      recentRequests:
        pricingFilter === "used"
          ? (recentRequests.get(model.modelId) ?? 0)
          : undefined,
      onEdit: () => edit.open(model),
      onToggleHidden: () =>
        updateModel.mutate({ id: model.id, ignored: !model.ignored }),
      onDelete: () => setDeleting(model),
    };
  };

  // ===== Filters =====
  const keyName = (id: string) =>
    apiKeys.find((key) => key.id === id)?.name ?? "Provider key";
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryModel || accessOn("others"),
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "llmModel",
    value: sharedWith ?? [],
    visible: readsEveryModel === true,
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: null,
      }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useModelLabelKeys,
    useLabelValues: useModelLabelValues,
    onChange: (next) => updateQueryParams({ labels: next, page: null }),
  });
  const pricingOptions = [
    { value: "all", label: "All prices" },
    ...(canFilterFree ? [{ value: "free", label: "Free" }] : []),
    { value: "unpriced", label: "Unpriced" },
    ...(canReadUsage
      ? [{ value: "used", label: "Unpriced, used in 30 days" }]
      : []),
  ];
  const filterCategories: FilterCategory[] = [
    {
      id: "apiKey",
      label: "Provider key",
      summary: apiKeyFilter === "all" ? "All keys" : keyName(apiKeyFilter),
      active: apiKeyFilter !== "all",
      onClear: () => updateQueryParams({ apiKey: null, page: null }),
      panel: (
        <FilterSearchList
          kind="single"
          placeholder="Search keys"
          options={[
            { value: "all", label: "All keys" },
            ...apiKeys.map((key) => ({ value: key.id, label: key.name })),
          ]}
          values={[apiKeyFilter]}
          onSelect={(value) =>
            updateQueryParams({
              apiKey: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
    {
      id: "modelType",
      label: "Type",
      summary: TYPE_LABELS[modelTypeFilter],
      active: modelTypeFilter !== "all",
      onClear: () => updateQueryParams({ modelType: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={Object.entries(TYPE_LABELS).map(([value, label]) => ({
            value,
            label,
          }))}
          value={modelTypeFilter}
          onChange={(value) =>
            updateQueryParams({
              modelType: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
    {
      id: "pricing",
      label: "Price",
      summary:
        pricingOptions.find((option) => option.value === pricingFilter)
          ?.label ?? "All prices",
      active: pricingFilter !== "all",
      onClear: () =>
        updateQueryParams({ pricing: null, freeOnly: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={pricingOptions}
          value={pricingFilter}
          onChange={(value) =>
            updateQueryParams({
              pricing: value === "all" ? null : value,
              freeOnly: null,
              page: null,
            })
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
      visible: accessOptions.length > 1,
      active: serializeAccess(accessRelations) !== null,
      onClear: () =>
        updateQueryParams({ access: null, sharedWith: null, page: null }),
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
            // One kind of access stays on: none would list nothing.
            if (next.length === 0) return;
            updateQueryParams({ access: serializeAccess(next), page: null });
          }}
        />
      ),
    },
    sharedWithCategory,
    labelsCategory,
  ];

  // ===== Render =====
  const refreshing = sync.isPending;
  const refreshReason =
    canUpdateAll === false
      ? "You don't have permission to refresh models"
      : null;
  const reconnect = apiKeys.filter((key) => key.requiresReauthentication);
  const syncFailures =
    sync.data?.success === false
      ? sync.data.failures.map((failure) => failure.name)
      : [];
  const loading = query.isPending;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={MODEL_PROVIDERS_TITLE}
        tabs={pageTabs}
        actions={
          <>
            <Tooltip content={refreshReason}>
              <Button
                type="button"
                aria-disabled={refreshReason ? true : undefined}
                disabled={refreshing}
                onClick={() => {
                  if (!refreshReason)
                    sync.mutate(undefined, {
                      onSuccess: () => void query.refetch(),
                    });
                }}
              >
                <RefreshCw
                  aria-hidden
                  className={cn(refreshing && "animate-spin")}
                />
                <span className="max-sm:sr-only">
                  {refreshing ? "Refreshing…" : "Refresh models"}
                </span>
              </Button>
            </Tooltip>
            <ResourceListActions resource="llmModel" />
          </>
        }
      />

      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3 pt-8")}>
        {(reconnect.length > 0 || syncFailures.length > 0) && (
          <div className="space-y-2 empty:hidden">
            {reconnect.map((key) => (
              <SubscriptionReconnectNotice key={key.id} credential={key} />
            ))}
            {syncFailures.length > 0 && (
              <Notice tone="warning" title="Some models could not be refreshed">
                {`${syncFailures.join(", ")}. Their models stay listed as they were.`}
              </Notice>
            )}
          </div>
        )}

        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load your models"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !loading && models.length === 0 && !filtered ? (
          <EmptyCard
            icon={Boxes}
            title={
              apiKeys.length === 0 ? "Add a model provider" : "No models yet"
            }
            description={
              apiKeys.length === 0
                ? "Models appear here once a provider's API key is added."
                : "Refresh to load the models your provider keys list."
            }
            action={
              apiKeys.length === 0 ? (
                <Button variant="primary" asChild>
                  <Link href={MODEL_PROVIDERS_HREF}>Go to Model Providers</Link>
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search by model ID or name",
                loading: query.isFetching,
              }}
              categories={filterCategories}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    disabled={bulkVisibility.isPending || !canUpdateAll}
                    onClick={() => setHidden(false)}
                  >
                    <Eye aria-hidden />
                    <span>Show</span>
                  </SelectionAction>
                  <SelectionAction
                    disabled={bulkVisibility.isPending || !canUpdateAll}
                    onClick={() => setHidden(true)}
                  >
                    <EyeOff aria-hidden />
                    <span>Hide</span>
                  </SelectionAction>
                </SelectionBar>
              }
            />
            <TableCard aria-busy={loading || undefined}>
              {loading || (pricingFilter === "used" && statistics.isPending) ? (
                <div className="divide-y divide-divider">
                  {[0, 1, 2].map((index) => (
                    <div
                      key={index}
                      className="flex h-[52px] items-center gap-3 px-3"
                    >
                      <Skeleton className="size-7" />
                      <Skeleton className="h-4 w-48" />
                    </div>
                  ))}
                </div>
              ) : rows.length === 0 ? (
                <TableEmpty
                  title="No models match your filters"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <ModelsTable
                  rows={pageRows.map(factsOf)}
                  sort={sort}
                  onSort={(direction) =>
                    updateQueryParams({ sort: direction, page: null })
                  }
                  isSelected={(id) => !!selection.rowSelection[id]}
                  anySelected={anySelected}
                  pageAllSelected={pageAllSelected}
                  onSelectPage={(on) =>
                    selection.setRowSelection((current) => {
                      const next = { ...current };
                      for (const row of pageRows) {
                        if (on) next[row.id] = true;
                        else delete next[row.id];
                      }
                      return next;
                    })
                  }
                  onSelect={(id, on) =>
                    selection.setRowSelection((current) => {
                      const next = { ...current };
                      if (on) next[id] = true;
                      else delete next[id];
                      return next;
                    })
                  }
                />
              )}
              <Pagination
                total={rows.length}
                pageIndex={shownPage}
                pageSize={pageSize}
                pageSizes={PAGE_SIZES}
                noun="models"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      {/* The edit dialog, in the app's look until it has a kit version. */}
      {edit.entity && (
        <EditModelDialog
          model={edit.entity}
          open
          onOpenChange={(open) => {
            if (!open) edit.close();
          }}
        />
      )}
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open && !deleteModel.isPending) setDeleting(null);
        }}
        title={`Delete ${deleting?.modelId ?? "model"}?`}
        description="Only entries seen in requests and listed under no provider key can be deleted. Recorded requests and spend stay. Another request can add it again."
        confirmLabel="Delete"
        isPending={deleteModel.isPending}
        onConfirm={() => {
          if (deleting)
            deleteModel.mutate(deleting.id, {
              onSuccess: () => setDeleting(null),
            });
        }}
      />
    </div>
  );
}

const TYPE_LABELS: Record<ModelsPageModelTypeFilter, string> = {
  all: "All types",
  chat: "Chat and generation",
  embedding: "Embedding",
  decisions: "Decision",
};

type AccessOptionId = "shared" | "others";

const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
};

const ACCESS_OPTION_IDS: AccessOptionId[] = ["shared", "others"];
