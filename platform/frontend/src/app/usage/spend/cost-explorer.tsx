"use client";
// one result: headline, chart, sortable summary or heat-shaded pivot, exports,
// and the REST call that returns the same data.

import { ArrowRight, Info, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Skeleton } from "@/components/ui/skeleton";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useAppName } from "@/lib/hooks/use-app-name";
import { cn } from "@/lib/utils/tailwind";
import {
  DIMS,
  type DimId,
  formatValue,
  METRICS,
  type SplitId,
  TIMEFRAME_LABEL,
} from "./cost-explorer-data";
import {
  ApiLine,
  ChartKindToggle,
  exportCsv,
  exportJson,
  exportParquet,
  PivotChart,
  PivotTable,
  QueryChip,
  Segmented,
  SummaryTable,
} from "./cost-explorer-parts";
import {
  formatCompact,
  formatCost,
  useCostsTimeRange,
} from "./cost-explorer.query";
import { fmtMetric, KpiTile } from "./cost-overview";
import { ExplorerToolbar } from "./explorer-toolbar";
import { ExportMenu } from "./export-menu";
import { useCostExplorer } from "./use-cost-explorer";

export default function CostExplorer() {
  const { timeframe, enabled } = useCostsTimeRange();
  const appName = useAppName();
  const {
    q,
    metric,
    dim,
    hasSplit,
    splits,
    activeView,
    viewOptions,
    applyView,
    metricOptions,
    groupOptions,
    setSplit,
    update,
    chart,
    setChart,
    view,
    setView,
    pivotCols,
    setPivotCols,
    pivotBySplit,
    focus,
    setFocus,
    toggleFocus,
    cube,
    kpis,
    agentTiles,
    showAgentTiles,
    statistics,
    teamScoped,
    teamId,
    chooseTeam,
    teams,
    labelKeys,
    labelKeysError,
    isLoadingLabels,
    isLoading,
    metricNote,
    attributionNote,
    headline,
    exportParams,
    limitsLink,
    limitsLabel,
    drilldownFrom,
    clearModel,
  } = useCostExplorer({ timeframe, enabled });

  const contentRef = useRef<HTMLDivElement>(null);
  const [settledHeight, setSettledHeight] = useState<number>();
  // A range change replaces a potentially long table with a few skeletons.
  // Reserve its settled height until the response arrives so the browser does
  // not clamp the page's scroll offset to the shorter loading layout.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || isLoading) return;
    const observer = new ResizeObserver(() => {
      setSettledHeight(content.getBoundingClientRect().height);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [isLoading]);

  const rangeLabel = TIMEFRAME_LABEL[String(timeframe)] ?? "selected range";
  const focusedLabels = cube.rows
    .filter((r) => focus.has(r.key))
    .map((r) => r.label);

  const queryControls = (
    <>
      {teamScoped && teams.length > 1 && (
        <QueryChip
          label="Team"
          className="max-sm:grow"
          value={teamId ?? ALL_TEAMS}
          options={[
            { id: ALL_TEAMS, label: "All my teams" },
            ...teams.map((team) => ({
              id: team.id,
              label: team.name,
            })),
          ]}
          onChange={(id) => chooseTeam(id === ALL_TEAMS ? undefined : id)}
        />
      )}
      {/* A saved view is a preset of the controls beside it; changing
              any of them makes the view custom. */}
      <QueryChip
        label="View"
        className="max-sm:grow"
        value={activeView?.id ?? CUSTOM_VIEW}
        options={[
          ...viewOptions.map((v) => ({
            id: v.id,
            label: v.label,
          })),
          ...(activeView
            ? []
            : [{ id: CUSTOM_VIEW, label: "Custom", disabled: true }]),
        ]}
        onChange={applyView}
      />
      <QueryChip
        label="Show"
        className="max-sm:grow"
        value={q.metric}
        tone={metric.caution ? "caution" : undefined}
        options={metricOptions.map((m) => ({
          id: m,
          label: METRICS[m].label,
        }))}
        onChange={(metric) => update({ metric })}
      />
      <QueryChip<DimId>
        label="by"
        className="max-sm:grow"
        value={q.group}
        options={groupOptions.map((d) => ({
          id: d,
          label: DIMS[d].label,
        }))}
        onChange={(group) => update({ group })}
      />
      {q.group === "label" && !!labelKeys.data?.length && (
        <SearchableSelect
          size="sm"
          ariaLabel="Label key"
          value={q.labelKey ?? ""}
          onValueChange={(labelKey) => update({ labelKey })}
          items={(labelKeys.data ?? []).map((key) => ({
            value: key,
            label: key,
          }))}
          placeholder="Label key"
          searchPlaceholder="Search label keys…"
          emptyMessage="No matching label keys"
          className="w-44 border-transparent bg-muted/60 shadow-none"
        />
      )}
      {splits.length > 0 && (
        <QueryChip<SplitId>
          label="split by"
          className="max-sm:grow"
          value={q.split}
          options={[
            { id: "none", label: "None" },
            ...splits.map((d) => ({
              id: d as SplitId,
              label: DIMS[d].label,
            })),
          ]}
          onChange={setSplit}
        />
      )}
    </>
  );

  return (
    <div
      ref={contentRef}
      className="space-y-4"
      aria-busy={isLoading}
      style={isLoading ? { minHeight: settledHeight } : undefined}
    >
      <div
        className={cn(
          "grid grid-cols-2 gap-3 md:grid-cols-3 [&>*:last-child:nth-child(odd)]:col-span-2 md:[&>*:last-child:nth-child(odd)]:col-span-1",
          !showAgentTiles && "xl:grid-cols-5",
        )}
      >
        <KpiTile
          label="API spend"
          value={fmtMetric("billed", kpis.billed.value)}
          caption="Metered API-key charges"
          series={kpis.billed.series}
          pending={kpis.isCostPending}
        />
        {!showAgentTiles && (
          <KpiTile
            label="Subscription usage estimate"
            value={fmtMetric("subscription", kpis.subscription.value)}
            caption="Usage at API rates, not a bill"
            pending={kpis.isCostPending}
            series={kpis.subscription.series}
            estimate
            colorClass="text-muted-foreground"
          />
        )}
        <KpiTile
          label="Requests"
          value={formatCompact(kpis.requests.value)}
          caption="LLM requests in selected period"
          series={kpis.requests.series}
          pending={kpis.isUsagePending}
          colorClass="text-chart-2"
        />
        <KpiTile
          label="Tokens"
          value={formatCompact(kpis.tokens.value)}
          caption="Input, output and cache"
          series={kpis.tokens.series}
          pending={kpis.isUsagePending}
          colorClass="text-chart-3"
        />
        {showAgentTiles && (
          <>
            <KpiTile
              label="Agent sessions"
              value={formatCompact(agentTiles.data?.totals.sessions ?? 0)}
              caption="Started with agents and external clients"
              series={agentTiles.data?.sessionsSeries}
              pending={agentTiles.isPending}
              colorClass="text-chart-5"
            />
            <KpiTile
              label="Tool calls"
              value={formatCompact(agentTiles.data?.totals.toolCalls ?? 0)}
              caption="MCP tool calls in selected period"
              series={agentTiles.data?.toolCallsSeries}
              pending={agentTiles.isPending}
              colorClass="text-chart-4"
            />
          </>
        )}
        <KpiTile
          label="Active people"
          value={String(kpis.people.value)}
          caption={
            showAgentTiles && agentTiles.data
              ? `${agentTiles.data.activeAgents} agents and external clients in use`
              : `Using ${appName} in selected period`
          }
          pending={kpis.isPeoplePending}
        />
      </div>

      <section
        aria-label="Cost explorer"
        className="overflow-hidden rounded-xl border bg-card"
      >
        <ExplorerToolbar
          controls={queryControls}
          summary={`${metric.label} by ${dim.label.toLowerCase()}`}
          model={q.model}
          onClearModel={clearModel}
          chartType={<ChartKindToggle value={chart} onChange={setChart} />}
          actions={
            limitsLink ? (
              <Button
                asChild
                variant="outline"
                size="sm"
                className="min-w-0 max-w-full"
              >
                <Link href={limitsLink} title={limitsLabel}>
                  <span className="max-w-64 truncate">{limitsLabel}</span>
                </Link>
              </Button>
            ) : undefined
          }
        />

        {/* Headline */}
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
            <div className="min-w-0">
              <div className="text-muted-foreground text-xs">
                {metric.label} by {dim.label.toLowerCase()}
                {hasSplit &&
                  ` and ${DIMS[q.split as DimId].label.toLowerCase()}`}{" "}
                · {rangeLabel}
              </div>
              {cube.isLoading ? (
                <Skeleton className="mt-1 h-9 w-36" />
              ) : (
                <div className="font-semibold text-3xl tabular-nums tracking-tight">
                  {formatValue(q.metric, cube.total)}
                </div>
              )}
            </div>
            {!cube.isLoading && headline.top && (
              <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
                {q.group !== "time" && (
                  <>
                    <Stat label={`Top ${dim.label.toLowerCase()}`}>
                      <span className="max-w-48 truncate">
                        {headline.top.label}
                      </span>
                      <span className="text-muted-foreground">
                        {(headline.topShare * 100).toFixed(0)}%
                      </span>
                    </Stat>
                    <Stat
                      label={dim.plural.replace(/^./, (c) => c.toUpperCase())}
                    >
                      {cube.rows.length}
                    </Stat>
                  </>
                )}
                {headline.trend !== null && (
                  <Stat label="2nd half vs 1st">
                    <span
                      className={cn(
                        headline.trend >= 0
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400",
                      )}
                    >
                      {formatTrend(headline.trend)}
                    </span>
                  </Stat>
                )}
              </dl>
            )}
          </div>

          {attributionNote && (
            <p className="text-xs text-muted-foreground">{attributionNote}</p>
          )}
          {cube.notice && (
            <p className="text-xs text-muted-foreground">{cube.notice}</p>
          )}
          <MetricNote
            caution={metric.caution}
            note={metricNote}
            extra={
              !q.model &&
              q.metric === "billed" &&
              statistics.data?.costSavings.totalSubscriptionCost ? (
                <UnstyledButton
                  onClick={() => update({ metric: "subscription" })}
                  className="text-left text-foreground underline-offset-2 hover:underline"
                >
                  Subscription usage at API rates:{" "}
                  <span className="whitespace-nowrap">
                    {formatCost(
                      statistics.data.costSavings.totalSubscriptionCost,
                    )}{" "}
                    (estimate, not a bill)
                    <ArrowRight className="ml-1 inline size-3 align-[-2px]" />
                  </span>
                </UnstyledButton>
              ) : !q.model && q.metric === "subscription" && statistics.data ? (
                <span>
                  Actually billed in this range:{" "}
                  <UnstyledButton
                    onClick={() => update({ metric: "billed" })}
                    className="font-medium text-foreground underline-offset-2 hover:underline"
                  >
                    {formatCost(statistics.data.costSavings.totalActualCost)}
                  </UnstyledButton>
                </span>
              ) : null
            }
          />

          {Boolean(cube.error || labelKeysError) && (
            <QueryLoadError
              title="Could not load usage statistics"
              description="Check your access and connection, then retry."
              onRetry={
                labelKeysError ? () => void labelKeys.refetch() : cube.retry
              }
            />
          )}
          {!cube.error &&
            !labelKeysError &&
            chart !== "table" &&
            (cube.isLoading || isLoadingLabels ? (
              <Skeleton className="h-[260px] w-full" />
            ) : cube.rows.length === 0 ? (
              <Empty
                text={
                  q.group === "label" && !q.labelKey
                    ? "No labels captured on requests in this time range."
                    : `No ${metric.label.toLowerCase()} in this range.`
                }
              />
            ) : (
              <PivotChart
                cube={cube}
                metric={q.metric}
                kind={chart}
                onDrilldown={drilldownFrom}
                split={hasSplit}
                focus={focus}
              />
            ))}
        </div>

        {/* Table */}
        <div className="border-t">
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <Segmented
              value={view}
              onChange={setView}
              items={[
                { id: "summary", label: "Summary" },
                { id: "pivot", label: "Pivot" },
              ]}
            />
            {view === "pivot" && hasSplit && (
              <Segmented
                value={pivotCols}
                onChange={setPivotCols}
                items={[
                  { id: "days", label: "Columns: time" },
                  {
                    id: "split",
                    label: `Columns: ${DIMS[q.split as DimId].label.toLowerCase()}`,
                  },
                ]}
              />
            )}
            {focus.size > 0 ? (
              <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-primary/10 py-0.5 pr-1 pl-2.5 text-primary text-xs">
                <span className="truncate">
                  Chart shows {focusedLabels.slice(0, 2).join(", ")}
                  {focusedLabels.length > 2 && ` +${focusedLabels.length - 2}`}
                </span>
                <UnstyledButton
                  aria-label="Clear selection"
                  onClick={() => setFocus(new Set())}
                  className="rounded-full p-0.5 hover:bg-primary/15"
                >
                  <X className="size-3" />
                </UnstyledButton>
              </span>
            ) : (
              chart !== "table" && (
                <span className="hidden text-muted-foreground text-xs md:inline">
                  {drilldownFrom
                    ? "Select a model name to explore its people, keys and agents. Click rows to compare."
                    : q.model
                      ? "Filtered to the selected model. Summary cards above cover all models."
                      : "Click rows to compare them in the chart"}
                </span>
              )
            )}
            <ExportMenu
              className="ml-auto"
              disabled={cube.rows.length === 0}
              onCsv={() => exportCsv(exportParams)}
              onJson={() => exportJson(exportParams)}
              onParquet={() => void exportParquet(exportParams)}
            />
          </div>
          <div className="border-t">
            {cube.error ? null : cube.isLoading ? (
              <div className="space-y-2 p-3">
                {[0, 1, 2, 3, 4].map((i) => (
                  <Skeleton key={i} className="h-7 w-full" />
                ))}
              </div>
            ) : cube.rows.length === 0 ? (
              <div className="p-4">
                <Empty text="Nothing to tabulate." />
              </div>
            ) : view === "summary" ? (
              <SummaryTable
                group={q.group}
                split={hasSplit ? q.split : undefined}
                timeframe={timeframe}
                cube={cube}
                metric={q.metric}
                dimLabel={q.group === "time" ? "Scope" : dim.label}
                splitLabel={hasSplit ? DIMS[q.split as DimId].label : null}
                focus={focus}
                onToggle={toggleFocus}
                onDrilldown={drilldownFrom}
              />
            ) : (
              <PivotTable
                group={q.group}
                split={hasSplit ? q.split : undefined}
                cube={cube}
                metric={q.metric}
                dimLabel={q.group === "time" ? "Scope" : dim.label}
                bySplit={pivotBySplit}
                focus={focus}
                onToggle={toggleFocus}
              />
            )}
          </div>
        </div>

        {/* API */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t bg-muted/20 px-3 py-2.5">
          <span className="text-muted-foreground text-xs">
            Same data from the {appName} API
          </span>
          <div className="min-w-0 flex-1 basis-72">
            <ApiLine call={cube.api} />
          </div>
        </div>
      </section>
    </div>
  );
}

// ===== local pieces =====
function formatTrend(t: number) {
  const pct = `${(t * 100).toFixed(0)}%`;
  return t >= 0 ? `+${pct}` : pct;
}

function Stat({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="flex min-w-0 items-baseline gap-1.5 font-medium tabular-nums">
        {children}
      </dd>
    </div>
  );
}

function MetricNote({
  note,
  caution,
  extra,
}: {
  note: string;
  caution?: boolean;
  extra?: React.ReactNode;
}) {
  return (
    // Icon gets its own column so wrapped lines and the extra line align
    // with the note text instead of the icon.
    <div
      className={cn(
        "flex gap-1.5 text-muted-foreground text-xs leading-relaxed",
        caution &&
          "rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-1.5 text-amber-800 dark:bg-amber-500/10 dark:text-amber-200",
      )}
    >
      <Info className="mt-[3px] size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
        <span>{note}</span>
        {extra && <span className="text-muted-foreground">{extra}</span>}
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="flex h-32 items-center justify-center rounded-md border border-dashed text-muted-foreground text-sm">
      {text}
    </div>
  );
}

const CUSTOM_VIEW = "custom";
const ALL_TEAMS = "all";
