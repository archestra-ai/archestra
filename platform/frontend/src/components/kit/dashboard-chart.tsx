"use client";

import * as React from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { HelpTip } from "@/components/kit/help-tip";
import { Skeleton } from "@/components/kit/skeleton";
import { Truncate } from "@/components/kit/truncate";
import { cn } from "@/lib/utils/tailwind";

/** One series of a dashboard chart: a value per label on the axis. */
type DashboardSeries = {
  key: string;
  label: string;
  values: number[];
  /**
   * The colour slot, 1 to 8, when it isn't the series' position: a series
   * keeps its colour when the page shows only some of them (the rows picked
   * to compare), because colour follows the thing, never its rank.
   */
  slot?: number;
  /**
   * The rest folded into one series ("3 more"): grey, and always last. At
   * most one, and only on bars.
   */
  other?: boolean;
};

/**
 * A chart on a `DashboardPage`: a title, one chart and, for two series or
 * more, a legend. Lines and bars run over time; bars over names (a
 * category axis) run sideways so long names stay readable.
 */
type DashboardChart = {
  title: string;
  /** What the figures mean, behind a "?" after the title. */
  help?: string;
  kind: "line" | "bar" | "stacked-bar";
  /** The labels along the axis: time buckets, or the names of things. */
  axis: { type: "time" | "category"; labels: string[] };
  /** Up to 8, in a fixed order: a series keeps its colour. */
  series: DashboardSeries[];
  /** Writes a value on the axis and in the tooltip. */
  format: (value: number) => string;
  /** Half the width, beside another half. Full width by default. */
  half?: boolean;
  /** Still loading: a placeholder in the chart's shape. */
  pending?: boolean;
  /** Shown in place of the chart when there is nothing to draw. */
  empty?: string;
};

const MAX_SERIES = 8;
const CHART_HEIGHT = 240;
const CATEGORY_ROW = 32;
const TICK = { fill: "var(--muted-foreground)", fontSize: 12 };

/**
 * The chart card. Colours follow the series' order (`--series-1` to
 * `--series-8`, "Other" in grey), lines are 2px, bar ends round 4px, stacked
 * parts sit 2px apart, and the grid stays quiet. Hovering shows every
 * series' value at that point, largest first.
 */
function DashboardChartCard({ chart }: { chart: DashboardChart }) {
  const { title, help, series, pending, empty } = chart;
  const named = series.filter((each) => !each.other);
  if (import.meta.env.DEV) checkChart(chart);
  const hasData =
    series.length > 0 && series.some((each) => each.values.some((v) => v));
  return (
    <section
      aria-label={title}
      data-kit
      data-slot="dashboard-chart"
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-4",
        chart.half ? "@3xl/dashboard:col-span-1" : "@3xl/dashboard:col-span-2",
      )}
    >
      <header className="flex min-w-0 items-center gap-2">
        <h2 className="min-w-0 text-base font-medium text-strong">
          <Truncate>{title}</Truncate>
        </h2>
        {help && <HelpTip topic={title}>{help}</HelpTip>}
      </header>
      {pending ? (
        <Skeleton style={{ height: CHART_HEIGHT }} className="w-full" />
      ) : !hasData && empty ? (
        <div
          style={{ height: CHART_HEIGHT }}
          className="flex items-center justify-center rounded-md bg-muted px-4 text-center text-sm text-muted-foreground"
        >
          {empty}
        </div>
      ) : (
        <>
          <ChartBody chart={chart} />
          {(named.length > 1 || series.some((each) => each.other)) && (
            <ul
              aria-label={`${title} legend`}
              className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
            >
              {series.map((each, index) => (
                <li
                  key={each.key}
                  className="inline-flex max-w-full min-w-0 items-center gap-2"
                >
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-[2px]"
                    style={{ background: colorOf(each, index) }}
                  />
                  <span className="min-w-0 break-words">{each.label}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

// ===

function ChartBody({ chart }: { chart: DashboardChart }) {
  const { kind, axis, series, format } = chart;
  const sideways = axis.type === "category" && kind !== "line";
  const data = axis.labels.map((label, index) => {
    const point: Record<string, string | number> = { label };
    for (const each of series) point[each.key] = each.values[index] ?? 0;
    return point;
  });
  const tooltip = (
    <Tooltip
      cursor={
        kind === "line"
          ? { stroke: "var(--input)", strokeWidth: 1 }
          : { fill: "var(--muted)" }
      }
      isAnimationActive={false}
      content={(props) => (
        <ChartTooltip
          active={props.active}
          label={props.label}
          payload={props.payload as readonly TooltipItem[] | undefined}
          series={series}
          format={format}
        />
      )}
    />
  );
  const grid = (
    <CartesianGrid
      stroke="var(--border)"
      vertical={sideways}
      horizontal={!sideways}
    />
  );

  if (kind === "line") {
    return (
      <div style={{ height: CHART_HEIGHT }} className="w-full min-w-0">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            data={data}
            margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
            accessibilityLayer
          >
            {grid}
            <XAxis
              dataKey="label"
              tick={TICK}
              tickLine={false}
              axisLine={false}
              minTickGap={24}
              tickMargin={8}
            />
            <YAxis
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width={64}
              tickFormatter={(value: number) => format(value)}
            />
            {tooltip}
            {series.map((each, index) => (
              <Line
                key={each.key}
                dataKey={each.key}
                name={each.label}
                type="monotone"
                stroke={colorOf(each, index)}
                strokeWidth={2}
                dot={false}
                activeDot={{
                  r: 4,
                  fill: colorOf(each, index),
                  stroke: "var(--card)",
                  strokeWidth: 2,
                }}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    );
  }

  const stacked = kind === "stacked-bar";
  const last = series.length - 1;
  const height = sideways
    ? Math.max(CHART_HEIGHT / 2, axis.labels.length * CATEGORY_ROW + 32)
    : CHART_HEIGHT;
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={data}
          layout={sideways ? "vertical" : "horizontal"}
          margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
          barCategoryGap={sideways ? 8 : "20%"}
          accessibilityLayer
        >
          {grid}
          {sideways ? (
            <>
              <XAxis
                type="number"
                tick={TICK}
                tickLine={false}
                axisLine={false}
                tickFormatter={(value: number) => format(value)}
              />
              <YAxis
                type="category"
                dataKey="label"
                tickLine={false}
                axisLine={false}
                width={128}
                tick={CategoryTick}
              />
            </>
          ) : (
            <>
              <XAxis
                dataKey="label"
                tick={TICK}
                tickLine={false}
                axisLine={false}
                minTickGap={24}
                tickMargin={8}
              />
              <YAxis
                tick={TICK}
                tickLine={false}
                axisLine={false}
                width={64}
                tickFormatter={(value: number) => format(value)}
              />
            </>
          )}
          {tooltip}
          {series.map((each, index) => (
            <Bar
              key={each.key}
              dataKey={each.key}
              name={each.label}
              stackId={stacked ? "stack" : undefined}
              fill={colorOf(each, index)}
              // Parts of a stack sit 2px apart on the card's colour.
              stroke={stacked ? "var(--card)" : undefined}
              strokeWidth={stacked ? 2 : 0}
              radius={
                !stacked || index === last
                  ? sideways
                    ? [0, 4, 4, 0]
                    : [4, 4, 0, 0]
                  : 0
              }
              maxBarSize={sideways ? 20 : 40}
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** A name beside a sideways bar, on one line, cut with "…" past 18 letters. */
function CategoryTick({
  x,
  y,
  payload,
}: {
  x?: number | string;
  y?: number | string;
  payload?: { value?: unknown };
}) {
  const value = String(payload?.value ?? "");
  return (
    <text
      x={Number(x ?? 0)}
      y={Number(y ?? 0)}
      dy={4}
      textAnchor="end"
      fill={TICK.fill}
      fontSize={TICK.fontSize}
    >
      <title>{value}</title>
      {value.length > 18 ? `${value.slice(0, 17)}…` : value}
    </text>
  );
}

type TooltipItem = { dataKey?: string | number; value?: number | string };

function ChartTooltip({
  active,
  label,
  payload,
  series,
  format,
}: {
  active?: boolean;
  label?: string | number;
  payload?: readonly TooltipItem[];
  series: DashboardSeries[];
  format: (value: number) => string;
}) {
  if (!active || !payload?.length) return null;
  const items = payload
    .map((item) => {
      const index = series.findIndex((each) => each.key === item.dataKey);
      return { each: series[index], index, value: Number(item.value) || 0 };
    })
    .filter((item) => item.each && item.value !== 0)
    .sort((a, b) => b.value - a.value);
  const total = items.reduce((sum, item) => sum + item.value, 0);
  const shown = items.slice(0, MAX_SERIES);
  return (
    <div className="grid min-w-44 max-w-72 gap-1 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <div className="flex items-baseline justify-between gap-4 font-medium text-strong">
        <span className="min-w-0 break-words">{label}</span>
        {items.length > 1 && (
          <span className="tabular-nums">{format(total)}</span>
        )}
      </div>
      {shown.length === 0 && (
        <span className="text-muted-foreground">Nothing</span>
      )}
      {shown.map(({ each, index, value }) => (
        <div key={each.key} className="flex items-center gap-2">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-[2px]"
            style={{ background: colorOf(each, index) }}
          />
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {each.label}
          </span>
          <span className="tabular-nums">{format(value)}</span>
        </div>
      ))}
    </div>
  );
}

function colorOf(series: DashboardSeries, index: number) {
  if (series.other) return "var(--series-other)";
  return `var(--series-${(((series.slot ?? index + 1) - 1) % MAX_SERIES) + 1})`;
}

/** The chart rules, enforced while developing. */
function checkChart(chart: DashboardChart) {
  const named = chart.series.filter((each) => !each.other);
  const others = chart.series.filter((each) => each.other);
  if (named.length > MAX_SERIES)
    throw new Error(
      `[kit] DashboardChart "${chart.title}" has ${named.length} series; fold the rest into one "other" series (at most ${MAX_SERIES}).`,
    );
  if (others.length > 1 || (others[0] && chart.series.at(-1) !== others[0]))
    throw new Error(
      `[kit] DashboardChart "${chart.title}": one "other" series at most, and last.`,
    );
  if (chart.kind === "line" && chart.axis.type !== "time")
    throw new Error(
      `[kit] DashboardChart "${chart.title}": lines run over time only.`,
    );
}

export { DashboardChartCard, type DashboardChart, type DashboardSeries };
