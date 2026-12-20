"use client";

import { ChevronDown, X } from "lucide-react";
import { useId } from "react";
import {
  DIMS,
  type DimId,
  METRICS,
  type SplitId,
} from "@/app/usage/spend/cost-explorer-data";
import type { useCostExplorer } from "@/app/usage/spend/use-cost-explorer";
import { Button } from "@/components/kit/button";
import { Field } from "@/components/kit/field";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Select } from "@/components/kit/select";
import { Truncate } from "@/components/kit/truncate";

type Explorer = ReturnType<typeof useCostExplorer>;

/**
 * The dashboard's one filter beside the time range: what the page shows.
 * The button names it ("Spend by model"); its panel holds a saved view, the
 * figure, the grouping, a label key, the split, a team admin's team, the
 * chart's form, and the model being explored with the way back.
 */
export function UsageViewPicker({ explorer }: { explorer: Explorer }) {
  const {
    q,
    activeView,
    viewOptions,
    applyView,
    metricOptions,
    groupOptions,
    splits,
    setSplit,
    update,
    chart,
    setChart,
    teamScoped,
    teams,
    teamId,
    chooseTeam,
    labelKeys,
    clearModel,
  } = explorer;
  const name = viewName(explorer);
  const id = useId();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          aria-label={`View: ${name}`}
          className="max-w-40 sm:max-w-64"
        >
          <Truncate>{name}</Truncate>
          <ChevronDown aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="View"
        className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] flex-col gap-4 overflow-y-auto"
      >
        {q.model && (
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-muted py-1 pr-1 pl-3 text-sm">
            <span className="min-w-0">
              <span className="text-muted-foreground">Model </span>
              <span className="font-medium text-strong break-all">
                {q.model}
              </span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              icon
              aria-label="All models"
              onClick={clearModel}
            >
              <X />
            </Button>
          </div>
        )}
        <Field label="Saved view" id={`${id}-view`}>
          <Select
            id={`${id}-view`}
            value={activeView?.id ?? CUSTOM}
            onValueChange={applyView}
            options={[
              ...viewOptions.map((view) => ({
                value: view.id,
                label: view.label,
              })),
              ...(activeView
                ? []
                : [{ value: CUSTOM, label: "Custom", disabled: true }]),
            ]}
          />
        </Field>
        <Field label="Show" id={`${id}-metric`}>
          <Select
            id={`${id}-metric`}
            value={q.metric}
            onValueChange={(metric) =>
              update({ metric: metric as typeof q.metric })
            }
            options={metricOptions.map((metric) => ({
              value: metric,
              label: METRICS[metric].label,
            }))}
          />
        </Field>
        <Field label="By" id={`${id}-group`}>
          <Select
            id={`${id}-group`}
            value={q.group}
            onValueChange={(group) => update({ group: group as DimId })}
            options={groupOptions.map((group) => ({
              value: group,
              label: DIMS[group].label,
            }))}
          />
        </Field>
        {q.group === "label" && !!labelKeys.data?.length && (
          <Field label="Label key" id={`${id}-label`}>
            <Select
              id={`${id}-label`}
              value={q.labelKey ?? ""}
              onValueChange={(labelKey) => update({ labelKey })}
              searchPlaceholder="Search label keys…"
              emptyMessage="No matching label keys"
              options={labelKeys.data.map((key) => ({
                value: key,
                label: key,
              }))}
            />
          </Field>
        )}
        {splits.length > 0 && (
          <Field label="Split by" id={`${id}-split`}>
            <Select
              id={`${id}-split`}
              value={q.split}
              onValueChange={(split) => setSplit(split as SplitId)}
              options={[
                { value: "none", label: "None" },
                ...splits.map((split) => ({
                  value: split,
                  label: DIMS[split].label,
                })),
              ]}
            />
          </Field>
        )}
        {teamScoped && teams.length > 1 && (
          <Field label="Team" id={`${id}-team`}>
            <Select
              id={`${id}-team`}
              value={teamId ?? ALL_TEAMS}
              onValueChange={(id) =>
                chooseTeam(id === ALL_TEAMS ? undefined : id)
              }
              options={[
                { value: ALL_TEAMS, label: "All my teams" },
                ...teams.map((team) => ({ value: team.id, label: team.name })),
              ]}
            />
          </Field>
        )}
        <Field label="Chart">
          <SegmentedControl
            aria-label="Chart"
            value={chart}
            onValueChange={setChart}
            options={[
              { value: "bars", label: "Bars" },
              { value: "lines", label: "Lines" },
              { value: "table", label: "None", ariaLabel: "No chart" },
            ]}
          />
        </Field>
      </PopoverContent>
    </Popover>
  );
}

/**
 * What the page shows, in words: "Billed spend by team and model", and the
 * model being explored.
 */
export function viewName({ q, metric, dim, splitLabel }: Explorer) {
  const base = `${metric.label} by ${dim.label.toLowerCase()}${
    splitLabel ? ` and ${splitLabel.toLowerCase()}` : ""
  }`;
  return q.model ? `${base}, ${q.model}` : base;
}

// ===

const CUSTOM = "custom";
const ALL_TEAMS = "all";
