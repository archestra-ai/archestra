"use client";

import { compareModelsForDisplay } from "@archestra/shared";
import { DEFAULT_USER_LIMIT_SCOPE } from "@/app/llm/(costs)/limits/_parts/default-limit-rows.utils";
import type { LimitFilterModel } from "@/app/llm/(costs)/limits/_parts/limit-model-filter";
import {
  type LimitData,
  USAGE_STATUSES,
  type UsageStatus,
} from "@/app/llm/(costs)/limits/_parts/limit-rules.utils";
import {
  type FilterCategory,
  FilterSearchList,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import {
  useLimitLabelKeys,
  useLimitLabelValues,
} from "@/lib/entity-labels.query";
import { useModelProviderCatalog } from "@/lib/integration-overrides";

/**
 * The limits list's search and filters, read from the URL under the old
 * page's names (`status`, `appliedTo`, `entityId`, `model`, `labels`,
 * `units`), so links from Costs keep working; `search` is new.
 */
export type LimitFilterValues = {
  search: string;
  status: UsageStatus | "all";
  units: "token_cost" | "requests" | "tokens" | "all";
  appliedTo: string;
  entityId: string | null;
  model: string;
  labels: string;
};

export function readLimitFilters(params: URLSearchParams): LimitFilterValues {
  const units = params.get("units");
  const status = params.get("status");
  const appliedTo = params.get("appliedTo") || "all";
  const entityId = params.get("entityId");
  return {
    search: params.get("search") || "",
    status: USAGE_STATUSES.includes(status as UsageStatus)
      ? (status as UsageStatus)
      : "all",
    units:
      units === "token_cost" || units === "requests" || units === "tokens"
        ? units
        : "all",
    appliedTo,
    // Only an id that looks like one, and only under a picked kind.
    entityId:
      appliedTo !== "all" && entityId && /^[\w-]{1,128}$/.test(entityId)
        ? entityId
        : null,
    model: params.get("model") || "all",
    labels: params.get("labels") || "",
  };
}

export function hasActiveLimitFilters(values: LimitFilterValues) {
  return (
    values.search.trim() !== "" ||
    values.status !== "all" ||
    values.units !== "all" ||
    values.appliedTo !== "all" ||
    Boolean(values.entityId) ||
    values.model !== "all" ||
    Boolean(values.labels)
  );
}

/** Every filter param, cleared: for "Clear filters". */
export const CLEARED_LIMIT_FILTERS = {
  search: null,
  status: null,
  units: null,
  appliedTo: null,
  entityId: null,
  model: null,
  labels: null,
};

export function useLimitFilterCategories({
  values,
  onChange,
  statusCounts,
  appliedToCounts,
  entityOptions,
  models,
  limitCountByModel,
}: {
  values: LimitFilterValues;
  /** Writes params and returns the list to its first page. */
  onChange: (updates: Record<string, string | null>) => void;
  statusCounts: Record<UsageStatus, number>;
  appliedToCounts: Record<string, number>;
  /** What the picked kind's limits apply to, for the entity filter. */
  entityOptions: Array<{ value: string; label: string }>;
  models: LimitFilterModel[];
  limitCountByModel: Map<string, number>;
}): FilterCategory[] {
  const providerCatalog = useModelProviderCatalog();
  const labels = useLabelsFilterCategory({
    labelsParam: values.labels || undefined,
    useLabelKeys: useLimitLabelKeys,
    useLabelValues: useLimitLabelValues,
    onChange: (next) => onChange({ labels: next }),
  });

  const statusOptions = [
    { value: "all", label: "All statuses" },
    ...USAGE_STATUSES.map((status) => ({
      value: status,
      label: STATUS_LABELS[status].label,
      description: STATUS_LABELS[status].hint,
      hint: String(statusCounts[status]),
    })),
  ];
  const appliedToOptions = [
    { value: "all", label: "Anything" },
    ...APPLIED_TO_OPTIONS.map((option) => ({
      ...option,
      hint: String(appliedToCounts[option.value] ?? 0),
    })),
  ];
  const appliedToLabel =
    APPLIED_TO_OPTIONS.find((option) => option.value === values.appliedTo)
      ?.label ?? "Anything";
  const entityLabel =
    entityOptions.find((option) => option.value === values.entityId)?.label ??
    "Any";

  // Models under their provider, as the chat model picker lists them, with
  // how many limits name each one. A model carried in from Costs that is no
  // longer offered still shows, so the filter can be seen and cleared.
  const modelOptions = [
    { value: "all", label: "All models" },
    ...(values.model !== "all" &&
    !models.some((model) => model.modelId === values.model)
      ? [{ value: values.model, label: values.model, group: "Selected model" }]
      : []),
    ...[...models]
      .sort(
        (a, b) =>
          providerCatalog
            .label(a.provider)
            .localeCompare(providerCatalog.label(b.provider)) ||
          compareModelsForDisplay(
            { modelId: a.modelId, isBest: a.isBest },
            { modelId: b.modelId, isBest: b.isBest },
          ),
      )
      .map((model) => ({
        value: model.modelId,
        label: model.displayName,
        group: providerCatalog.label(model.provider),
        hint: String(limitCountByModel.get(model.modelId) ?? 0),
      })),
  ];
  const modelLabel =
    modelOptions.find((option) => option.value === values.model)?.label ??
    values.model;

  return [
    {
      id: "status",
      label: "Status",
      summary:
        values.status === "all" ? "Any" : STATUS_LABELS[values.status].label,
      active: values.status !== "all",
      onClear: () => onChange({ status: null }),
      panel: (
        <FilterSingleChoice
          options={statusOptions}
          value={values.status}
          onChange={(status) =>
            onChange({ status: status === "all" ? null : status })
          }
        />
      ),
    },
    {
      id: "appliedTo",
      label: "Applied to",
      summary: appliedToLabel,
      active: values.appliedTo !== "all",
      onClear: () => onChange({ appliedTo: null, entityId: null }),
      panel: (
        <FilterSingleChoice
          options={appliedToOptions}
          value={values.appliedTo}
          onChange={(appliedTo) =>
            onChange({
              appliedTo: appliedTo === "all" ? null : appliedTo,
              entityId: null,
            })
          }
        />
      ),
    },
    {
      // Arrives from Costs ("Show limits for Platform"); not offered on its own.
      id: "entity",
      label: appliedToLabel,
      summary: entityLabel,
      active: Boolean(values.entityId),
      visible: Boolean(values.entityId),
      onClear: () => onChange({ entityId: null }),
      panel: (
        <FilterSingleChoice
          options={[{ value: "all", label: "Any" }, ...entityOptions]}
          value={values.entityId ?? "all"}
          onChange={(entityId) =>
            onChange({ entityId: entityId === "all" ? null : entityId })
          }
        />
      ),
    },
    {
      id: "model",
      label: "Model",
      summary: values.model === "all" ? "Any" : modelLabel,
      active: values.model !== "all",
      onClear: () => onChange({ model: null }),
      panel: (
        <FilterSearchList
          kind="single"
          placeholder="Search models"
          options={modelOptions}
          values={[values.model]}
          onSelect={(model) =>
            onChange({ model: model === "all" ? null : model })
          }
        />
      ),
    },
    labels,
    {
      id: "units",
      label: "Kind",
      summary: KIND_OPTIONS.find((o) => o.value === values.units)?.label ?? "",
      active: values.units !== "all",
      onClear: () => onChange({ units: null }),
      panel: (
        <FilterSingleChoice
          options={KIND_OPTIONS}
          value={values.units}
          onChange={(units) =>
            onChange({ units: units === "all" ? null : units })
          }
        />
      ),
    },
  ];
}

/** Whether a limit's units pass the Kind filter; per-minute rules count too. */
export function matchesUnits(
  limit: Pick<LimitData, "limitType">,
  units: LimitFilterValues["units"],
) {
  return (
    units === "all" ||
    limit.limitType === units ||
    (units === "requests" && limit.limitType === "requests_per_minute") ||
    (units === "tokens" && limit.limitType === "tokens_per_minute")
  );
}

// ===

// The thresholds of `getUsageStatus`.
const STATUS_LABELS: Record<UsageStatus, { label: string; hint: string }> = {
  safe: { label: "Within limit", hint: "Under 75% used" },
  warning: { label: "Near limit", hint: "75% to under 90% used" },
  danger: { label: "Critical", hint: "90% or more used" },
};

const APPLIED_TO_OPTIONS = [
  { value: "organization", label: "Organization" },
  { value: "team", label: "Team" },
  { value: "agent", label: "Agent" },
  { value: "user", label: "User" },
  { value: DEFAULT_USER_LIMIT_SCOPE, label: "Default user limit" },
  { value: "virtual_key", label: "Virtual key" },
  { value: "llm_oauth_client", label: "LLM OAuth client" },
  { value: "environment", label: "Environment" },
];

const KIND_OPTIONS = [
  { value: "all", label: "Any" },
  { value: "token_cost", label: "Spend" },
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
];
