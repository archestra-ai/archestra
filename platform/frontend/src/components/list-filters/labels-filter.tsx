"use client";

import { useState } from "react";
import {
  type FilterCategory,
  FilterPanelBack,
  FilterSearchList,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { serializeLabels } from "@/components/label-select";
import { parseLabelsParam } from "@/lib/labels-param";

/**
 * The `?labels=` filter as a category of a `FilterBar`: pick a key, then any
 * of its values. Shown once the entity has label keys, or while set.
 */
export function useLabelsFilterCategory({
  labelsParam,
  onChange,
  useLabelKeys,
  useLabelValues,
}: {
  labelsParam: string | undefined;
  /** Receives the serialized `labels` value, or null to clear it. */
  onChange: (labels: string | null) => void;
  /** The entity's label-keys hook, from `createEntityLabelQueries`. */
  useLabelKeys: () => { data: string[] | undefined };
  /** The entity's label-values hook, from `createEntityLabelQueries`. */
  useLabelValues: (params?: { key?: string }) => { data: string[] | undefined };
}): FilterCategory {
  const { data: labelKeys = [] } = useLabelKeys();
  const parsed = parseLabelsParam(labelsParam ?? null) ?? {};
  const picked = Object.entries(parsed).flatMap(([key, values]) =>
    values.map((value) => `${key}: ${value}`),
  );
  const toggle = (key: string, value: string) => {
    const current = parsed[key] ?? [];
    const next = { ...parsed };
    next[key] = current.includes(value)
      ? current.filter((each) => each !== value)
      : [...current, value];
    onChange(serializeLabels(next));
  };

  return {
    id: "labels",
    label: "Labels",
    summary: summarizeSelection(picked) || "Any",
    active: picked.length > 0,
    visible: labelKeys.length > 0 || picked.length > 0,
    onClear: () => onChange(null),
    panel: (
      <LabelsPanel
        labelKeys={labelKeys}
        selected={parsed}
        onToggle={toggle}
        useLabelValues={useLabelValues}
      />
    ),
  };
}

// ===

function LabelsPanel({
  labelKeys,
  selected,
  onToggle,
  useLabelValues,
}: {
  labelKeys: string[];
  selected: Record<string, string[]>;
  onToggle: (key: string, value: string) => void;
  useLabelValues: (params?: { key?: string }) => { data: string[] | undefined };
}) {
  const [key, setKey] = useState<string | null>(null);
  // Values load only once a key is open.
  const { data: values } = useLabelValues({ key: key ?? undefined });

  if (key) {
    return (
      <div>
        <FilterPanelBack label={key} onClick={() => setKey(null)} />
        <FilterSearchList
          key={key}
          options={(values ?? []).map((value) => ({ value, label: value }))}
          values={selected[key] ?? []}
          placeholder="Search values"
          loading={values === undefined}
          emptyText={values ? "No values." : "Loading…"}
          onSelect={(value) => onToggle(key, value)}
        />
      </div>
    );
  }
  return (
    <FilterSearchList
      kind="navigate"
      options={labelKeys.map((labelKey) => ({
        value: labelKey,
        label: labelKey,
        hint: selected[labelKey]?.length
          ? String(selected[labelKey].length)
          : undefined,
      }))}
      placeholder="Search keys"
      onSelect={setKey}
    />
  );
}
