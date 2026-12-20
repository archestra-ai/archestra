"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import {
  BookOpen,
  Braces,
  Copy,
  Download,
  FileSpreadsheet,
  Gauge,
  Tag,
} from "lucide-react";
import { useMemo } from "react";
import { toast } from "sonner";
import {
  exportCsv,
  exportJson,
  exportParquet,
} from "@/app/usage/spend/cost-explorer-parts";
import {
  formatCompact,
  formatCost,
  useKpis,
} from "@/app/usage/spend/cost-explorer.query";
import { fmtMetric } from "@/app/usage/spend/cost-overview";
import { useCostExplorer } from "@/app/usage/spend/use-cost-explorer";
import type { DashboardChart } from "@/components/kit/dashboard-chart";
import {
  DashboardPage,
  type DashboardMenuItem,
  type DashboardTile,
} from "@/components/kit/dashboard-page";
import { LoadError } from "@/components/kit/load-error";
import { Skeleton } from "@/components/kit/skeleton";
import { TableEmpty } from "@/components/kit/table";
import { useStatisticsTimeRange } from "@/components/time-range-picker/statistics-time-range";
import { TimeRangePicker } from "@/components/time-range-picker/time-range-picker";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import {
  changeFrom,
  previousTimeframe,
  usageChart,
} from "./_parts/usage-chart.utils";
import { UsageTable } from "./_parts/usage-table";
import { UsageViewPicker, viewName } from "./_parts/usage-view-picker";

/**
 * Usage as a dashboard: what models cost, and how much agents, tools and
 * external clients are used. The page bar holds the time range and the view
 * (what to show, by what, split by what); the tiles the headline figures
 * against the previous period; the chart and the table the view's result.
 */
export default function UsagePage() {
  const { range, setRange, timeframe, isResolved } = useStatisticsTimeRange({
    storageKey: "cost-statistics-timeframe",
    defaultTimeframe: "1h",
  });
  const explorer = useCostExplorer({ timeframe, enabled: isResolved });
  const {
    q,
    metric,
    dim,
    hasSplit,
    splitLabel,
    chart,
    focus,
    setFocus,
    toggleFocus,
    cube,
    kpis,
    statistics,
    teamScoped,
    teamId,
    labelKeys,
    labelKeysError,
    isLoadingLabels,
    isLoading,
    metricNote,
    attributionNote,
    exportParams,
    limitsLink,
    limitsLabel,
    drilldownFrom,
  } = explorer;
  const pageMap = usePermissionMap(requiredPagePermissionsMap);
  const prometheusDocs = getFrontendDocsUrl("admin/observability/metrics");

  // The tiles' change: the same figures over the period just before.
  const previous = useMemo(
    () => previousTimeframe(timeframe, new Date()),
    [timeframe],
  );
  const previousKpis = useKpis({
    timeframe: previous ?? timeframe,
    teamId,
    enabled: isResolved && !!previous,
  });
  const before = (pick: (k: typeof kpis) => number) =>
    previous && !previousKpis.isCostPending ? pick(previousKpis) : undefined;
  const change = (pick: (k: typeof kpis) => number) =>
    changeFrom(before(pick), pick(kpis));

  const tiles: DashboardTile[] = [
    {
      label: "Billed spend",
      value: fmtMetric("billed", kpis.billed.value),
      change: change((k) => k.billed.value),
      pending: kpis.isCostPending,
    },
    ...(teamScoped
      ? [
          {
            label: "Subscription estimate",
            value: fmtMetric("subscription", kpis.subscription.value),
            change: change((k) => k.subscription.value),
            pending: kpis.isCostPending,
          },
        ]
      : []),
    {
      label: "Requests",
      value: formatCompact(kpis.requests.value),
      change: change((k) => k.requests.value),
      pending: kpis.isUsagePending,
    },
    {
      label: "Tokens",
      value: formatCompact(kpis.tokens.value),
      change: change((k) => k.tokens.value),
      pending: kpis.isUsagePending,
    },
    ...(teamScoped
      ? []
      : [
          {
            label: "Active people",
            value: String(kpis.people.value),
            change: change((k) => k.people.value),
            pending: kpis.isPeoplePending,
          },
        ]),
  ];

  const failed = Boolean(cube.error || labelKeysError);
  const retry = labelKeysError ? () => void labelKeys.refetch() : cube.retry;
  const pending = cube.isLoading || isLoadingLabels;
  const nothing =
    q.group === "label" && !q.labelKey
      ? "No labels captured on requests in this time range."
      : `No ${metric.label.toLowerCase()} in this range.`;
  const name = viewName(explorer);

  const subscriptionCost = statistics.data?.costSavings.totalSubscriptionCost;
  const help = [
    metricNote,
    attributionNote,
    cube.notice,
    !q.model && q.metric === "billed" && subscriptionCost
      ? `Subscription usage at API rates in this range: ${formatCost(subscriptionCost)} (an estimate, not a bill). Show Subscription estimate to see it.`
      : null,
    !q.model && q.metric === "subscription" && statistics.data
      ? `Actually billed in this range: ${formatCost(statistics.data.costSavings.totalActualCost)}.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  const charts: DashboardChart[] =
    chart === "table"
      ? []
      : [
          usageChart({
            cube,
            metric: q.metric,
            kind: chart,
            split: hasSplit,
            focus,
            title: name,
            help,
            pending,
            empty: failed ? "Could not load usage statistics." : nothing,
          }),
        ];

  const hasRows = !failed && cube.rows.length > 0;
  const menu: DashboardMenuItem[] = [
    ...(hasRows
      ? [
          {
            label: "Download CSV",
            icon: <FileSpreadsheet />,
            onSelect: () => exportCsv({ ...exportParams, view: "summary" }),
          },
          {
            label: "Download JSON",
            icon: <Braces />,
            onSelect: () => exportJson({ ...exportParams, view: "summary" }),
          },
          {
            label: "Download Parquet",
            icon: <Download />,
            onSelect: () =>
              void exportParquet({ ...exportParams, view: "summary" }),
          },
          {
            label: "Download CSV by time",
            description: `A column per ${cube.buckets.length > 1 ? "period" : "bucket"}`,
            icon: <FileSpreadsheet />,
            onSelect: () =>
              exportCsv({
                ...exportParams,
                view: "pivot",
                bySplit: false,
              }),
          },
          ...(hasSplit && splitLabel
            ? [
                {
                  label: `Download CSV by ${splitLabel.toLowerCase()}`,
                  description: `A column per ${splitLabel.toLowerCase()}`,
                  icon: <FileSpreadsheet />,
                  onSelect: () =>
                    exportCsv({
                      ...exportParams,
                      view: "pivot",
                      bySplit: true,
                    }),
                },
              ]
            : []),
        ]
      : []),
    {
      label: "Copy API call",
      description: cube.api.replace(/^GET /, ""),
      icon: <Copy />,
      onSelect: () => {
        navigator.clipboard?.writeText(cube.api.replace(/^GET /, "")).then(
          () => toast.success("Copied"),
          () => toast.error("Couldn't copy"),
        );
      },
    },
    ...(limitsLink
      ? [{ label: limitsLabel, icon: <Gauge />, href: limitsLink }]
      : []),
    ...(pageMap?.["/llm/models"]
      ? [{ label: "Token prices", icon: <Tag />, href: "/llm/models" }]
      : []),
    ...(prometheusDocs
      ? [
          {
            label: "Prometheus metrics",
            description: "The same numbers at scale",
            icon: <BookOpen />,
            href: prometheusDocs,
          },
        ]
      : []),
  ];

  return (
    <DashboardPage
      title="Usage"
      timeRange={
        <TimeRangePicker value={range} onChange={setRange} allowAllTime />
      }
      filter={<UsageViewPicker explorer={explorer} />}
      menu={menu}
      busy={isLoading}
      tiles={tiles}
      charts={charts}
      table={
        failed ? (
          <div className="p-4">
            <LoadError
              variant="inline"
              title="Could not load usage statistics"
              description="Check your access and connection, then retry."
              onRetry={retry}
            />
          </div>
        ) : pending ? (
          <div className="flex flex-col gap-2 p-4">
            {[0, 1, 2, 3, 4].map((row) => (
              <Skeleton key={row} className="h-8 w-full" />
            ))}
          </div>
        ) : cube.rows.length === 0 ? (
          <TableEmpty title={nothing} />
        ) : (
          <UsageTable
            cube={cube}
            metric={q.metric}
            dimLabel={q.group === "time" ? "Scope" : dim.label}
            dimPlural={dim.plural}
            splitLabel={splitLabel}
            group={q.group}
            timeframe={timeframe}
            focus={focus}
            onFocusChange={setFocus}
            onToggle={toggleFocus}
            onDrilldown={drilldownFrom}
            rowColors={chart !== "table" && !(hasSplit && chart === "bars")}
          />
        )
      }
    />
  );
}
