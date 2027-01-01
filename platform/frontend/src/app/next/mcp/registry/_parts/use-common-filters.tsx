"use client";

import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import { useMemo } from "react";
import {
  resolveCatalogEnvironmentLabel,
  resolveSharedEnvironmentNames,
} from "@/app/mcp/registry/_parts/catalog-environment-label";
import {
  SORT_OPTIONS,
  type SortKey,
} from "@/app/mcp/registry/_parts/registry-list-controls";
import {
  sortKeyFromParams,
  sortParamsForKey,
} from "@/app/mcp/registry/_parts/registry-list-query";
import {
  type FilterCategory,
  FilterMultiChoice,
  FilterSingleChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useEnvironments } from "@/lib/environment.query";
import {
  useMcpCatalogLabelKeys,
  useMcpCatalogLabelValues,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpRegistryIssueIndex } from "@/lib/mcp/mcp-registry.query";

/** The filters every list of MCP servers has, over the list's own params. */
export function useCommonFilters({
  params,
  write,
  orders = SORT_OPTIONS,
}: {
  params:
    | URLSearchParams
    | { getAll(name: string): string[]; get(name: string): string | null };
  write: (change: (params: URLSearchParams) => void) => void;
  orders?: { key: SortKey; label: string }[];
}): Record<"labels" | "environment" | "author" | "order", FilterCategory> {
  const { data: issueIndex } = useMcpRegistryIssueIndex();
  const environments = useEnvironments().data?.environments;
  const environmentNames = useMemo(() => {
    const names = new Set<string>();
    for (const item of issueIndex?.catalogItems ?? []) {
      if (item.serverType === "builtin" || item.id === ARCHESTRA_MCP_CATALOG_ID)
        continue;
      const label = resolveCatalogEnvironmentLabel({
        environmentId: item.environmentId,
        environments: environments ?? [],
      });
      if (label) names.add(label);
      for (const name of resolveSharedEnvironmentNames({
        sharedEnvironmentIds: item.sharedEnvironmentIds,
        environments: environments ?? [],
      }))
        names.add(name);
    }
    return [...names].sort();
  }, [issueIndex, environments]);
  const authorNames = useMemo(() => {
    const names = new Set<string>();
    for (const item of issueIndex?.catalogItems ?? []) {
      if (item.id === ARCHESTRA_MCP_CATALOG_ID) continue;
      if (item.authorName) names.add(item.authorName);
    }
    return [...names].sort();
  }, [issueIndex]);

  const labels = useLabelsFilterCategory({
    labelsParam: params.get("labels") ?? undefined,
    useLabelKeys: useMcpCatalogLabelKeys,
    useLabelValues: useMcpCatalogLabelValues,
    onChange: (next) =>
      write((own) => {
        if (next) own.set("labels", next);
        else own.delete("labels");
      }),
  });
  const choice = (
    id: "environment" | "author",
    label: string,
    all: string[],
  ) => {
    const values = params.getAll(id);
    const set = (next: string[]) =>
      write((own) => {
        own.delete(id);
        for (const value of next) own.append(id, value);
      });
    return {
      id,
      label,
      summary: summarizeSelection(values),
      active: values.length > 0,
      visible: all.length > 0 || values.length > 0,
      onClear: () => set([]),
      panel: (
        <FilterMultiChoice
          options={all.map((value) => ({ value, label: value }))}
          values={values}
          onChange={set}
        />
      ),
    } satisfies FilterCategory;
  };
  const sort = sortKeyFromParams(params);
  const setSort = (key: SortKey) =>
    write((own) => {
      const { sortBy, sortDirection } = sortParamsForKey(key);
      own.set("sortBy", sortBy);
      own.set("sortDirection", sortDirection);
    });
  return {
    labels,
    environment: choice("environment", "Environment", environmentNames),
    author: choice("author", "Author", authorNames),
    order: {
      id: "order",
      label: "Order",
      summary: orders.find(({ key }) => key === sort)?.label ?? "",
      active: sort !== "attention",
      onClear: () => setSort("attention"),
      panel: (
        <FilterSingleChoice
          options={orders.map(({ key, label }) => ({ value: key, label }))}
          value={sort}
          onChange={(value) => setSort(value as SortKey)}
        />
      ),
    },
  };
}
