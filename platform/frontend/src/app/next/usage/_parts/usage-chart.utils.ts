import { parseCustomStatisticsTimeframe } from "@archestra/shared";
import type { StatisticsTimeFrame } from "@archestra/shared";
import {
  bucketFormatter,
  type Cube,
  formatCell,
  METRICS,
  type MetricId,
} from "@/app/usage/spend/cost-explorer-data";
import type {
  DashboardChart,
  DashboardSeries,
} from "@/components/kit/dashboard-chart";

/**
 * The explorer's result as a dashboard chart, as the old page drew it.
 *
 * Bars with a split: one bar per row (the first 8), its parts the split's
 * values (the first 6, the rest as "N more"). Otherwise one series per row
 * over time: the rows picked to compare, or else the first 7 as bars with
 * the rest folded into "N more", or the first 6 as lines.
 */
export function usageChart({
  cube,
  metric,
  kind,
  split,
  focus,
  title,
  help,
  pending,
  empty,
}: {
  cube: Cube;
  metric: MetricId;
  kind: "bars" | "lines";
  split: boolean;
  focus: Set<string>;
  title: string;
  help?: string;
  pending: boolean;
  empty: string;
}): DashboardChart {
  // A zero on the axis reads as one, not as the table's empty-cell dot.
  const format = (value: number) =>
    value === 0
      ? METRICS[metric].money
        ? "$0"
        : "0"
      : formatCell(metric, value);
  const ranked = cube.rows.map((row, rank) => ({ row, rank }));
  const chosen =
    focus.size > 0
      ? ranked.filter(({ row }) => focus.has(row.key))
      : ranked.slice(0, kind === "lines" ? 6 : 7);
  const base = { title, help, format, pending, empty };

  if (split && kind === "bars") {
    const rows = chosen.slice(0, 8);
    const parts = cube.splitKeys.slice(0, 6);
    const shownKeys = new Set(parts.map((part) => part.key));
    const series: DashboardSeries[] = parts.map((part) => ({
      key: `split:${part.key}`,
      label: part.label,
      values: rows.map(
        ({ row }) =>
          row.children.find((child) => child.key === part.key)?.total ?? 0,
      ),
    }));
    const hidden = cube.splitKeys.length - parts.length;
    if (hidden > 0) {
      series.push({
        key: "other",
        label: `${hidden} more`,
        other: true,
        values: rows.map(({ row }) =>
          row.children
            .filter((child) => !shownKeys.has(child.key))
            .reduce((sum, child) => sum + child.total, 0),
        ),
      });
    }
    return {
      ...base,
      kind: "stacked-bar",
      axis: { type: "category", labels: rows.map(({ row }) => row.label) },
      series: rows.length ? series : [],
    };
  }

  const rest =
    focus.size > 0 || kind === "lines"
      ? []
      : ranked.slice(7).filter(({ row }) => row.hasSeries);
  const noTrend =
    chosen.length > 0 && chosen.every(({ row }) => !row.hasSeries);
  const series: DashboardSeries[] = chosen.map(({ row, rank }) => ({
    key: `row:${row.key}`,
    label: row.label,
    slot: rank + 1,
    values: row.series,
  }));
  if (rest.length) {
    series.push({
      key: "other",
      label: `${rest.length} more`,
      other: true,
      values: cube.buckets.map((_, index) =>
        rest.reduce((sum, { row }) => sum + (row.series[index] ?? 0), 0),
      ),
    });
  }
  const formatBucket = bucketFormatter(cube.buckets);
  return {
    ...base,
    empty: noTrend
      ? "No daily trend for this selection. Totals are in the table."
      : empty,
    kind: kind === "lines" ? "line" : "stacked-bar",
    axis: { type: "time", labels: cube.buckets.map(formatBucket) },
    series: noTrend ? [] : series,
  };
}

/**
 * The period of the same length just before `timeframe`, for the tiles'
 * change; none for all time.
 */
export function previousTimeframe(
  timeframe: StatisticsTimeFrame,
  now: Date,
): StatisticsTimeFrame | undefined {
  const custom = parseCustomStatisticsTimeframe(timeframe);
  let start: Date;
  let end: Date;
  if (custom) {
    start = custom.startTime;
    end = custom.endTime;
  } else {
    const span = SPANS[timeframe];
    if (!span) return undefined;
    end = now;
    start = new Date(now.getTime() - span);
  }
  const length = end.getTime() - start.getTime();
  if (length <= 0) return undefined;
  const before = new Date(start.getTime() - length);
  return `custom:${before.toISOString()}_${start.toISOString()}`;
}

/** The change from `previous` to `current`, as a fraction; null from 0. */
export function changeFrom(previous: number | undefined, current: number) {
  if (previous === undefined || previous === 0) return null;
  return (current - previous) / previous;
}

// ===

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const SPANS: Record<string, number> = {
  "5m": 5 * MINUTE,
  "15m": 15 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": HOUR,
  "24h": DAY,
  "7d": 7 * DAY,
  "30d": 30 * DAY,
  "90d": 90 * DAY,
  "12m": 365 * DAY,
};
