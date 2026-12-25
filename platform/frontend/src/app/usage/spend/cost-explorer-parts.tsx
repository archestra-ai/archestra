"use client";
import type { StatisticsTimeFrame } from "@archestra/shared";
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  LineChart as LineIcon,
  Table2,
  TerminalSquare,
} from "lucide-react";
import { type ReactNode, type SetStateAction, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
  type YAxisTickContentProps,
} from "recharts";
import { toast } from "sonner";
import { FilterSelect } from "@/components/filter-bar";
import { Button } from "@/components/ui/button";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
} from "@/components/ui/chart";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useIsMobile } from "@/lib/hooks/use-mobile";
import { cn } from "@/lib/utils/tailwind";
import {
  bucketFormatter,
  type ChartKind,
  type Cube,
  type CubeRow,
  formatCell,
  formatValue,
  type MetricId,
  TIMEFRAME_LABEL,
} from "./cost-explorer-data";

// ===== palette =====
import {
  decodeExplorerTable,
  EXPLORER_TABLE_URL_KEYS,
  type ExplorerSortKey,
  encodeExplorerTable,
} from "./explorer-url-state";

import {
  MARKED_DIMS,
  type RowMark,
  RowMarkIcon,
  useRowMarks,
} from "./row-mark";
import { useExplorerUrlState } from "./use-explorer-url-state";

export const PALETTE = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "oklch(0.7 0.12 200)",
  "oklch(0.68 0.19 350)",
  "oklch(0.74 0.15 128)",
];
const OTHER = "color-mix(in oklch, var(--muted-foreground) 40%, transparent)";
export const colorAt = (rank: number) => PALETTE[rank % PALETTE.length];

// ===== query chip =====
/** One choice of the explorer's query, named by the label inside its trigger. */
export function QueryChip<T extends string>({
  label,
  value,
  options,
  onChange,
  tone,
  className,
}: {
  label: string;
  value: T;
  options: { id: T; label: string; disabled?: boolean; hint?: string }[];
  onChange: (v: T) => void;
  tone?: "caution";
  className?: string;
}) {
  const current = options.find((o) => o.id === value);
  // Choices the metric cannot answer stay listed, after the ones it can.
  const ordered = [
    ...options.filter((o) => !o.disabled),
    ...options.filter((o) => o.disabled),
  ];
  return (
    <FilterSelect
      value={value}
      // A query chip always holds a choice; none of them is a set filter.
      inactiveValue={value}
      onValueChange={(next) => onChange(next as T)}
      ariaLabel={`${label} ${current?.label ?? ""}`}
      placeholder={label}
      showSearch={options.length > SEARCHABLE_FROM}
      items={ordered.map((o) => ({
        value: o.id,
        label: o.label,
        disabled: o.disabled,
        description: o.disabled ? "Not available for this metric" : undefined,
        selectedContent: (
          <span className="flex min-w-0 items-baseline gap-1.5">
            {/* Dimmed by opacity: the filter control repaints muted text. */}
            <span className="shrink-0 text-xs opacity-60">{label}</span>
            <span className="truncate font-medium">{o.label}</span>
          </span>
        ),
      }))}
      className={cn(
        "w-auto min-w-0 max-w-full",
        tone === "caution" &&
          "border-amber-500/50 bg-amber-500/5 dark:bg-amber-500/10",
        className,
      )}
    />
  );
}
/** Lists longer than this get a search field. */
const SEARCHABLE_FROM = 10;

export function ChartKindToggle({
  linesDisabled = false,
  value,
  onChange,
}: {
  value: ChartKind;
  linesDisabled?: boolean;
  onChange: (v: ChartKind) => void;
}) {
  const items: { id: ChartKind; label: string; icon: ReactNode }[] = [
    { id: "bars", label: "Stacked bars", icon: <BarChart3 /> },
    { id: "lines", label: "Lines", icon: <LineIcon /> },
    { id: "table", label: "Table only", icon: <Table2 /> },
  ];
  return (
    <div className="inline-flex h-8 items-center rounded-md border bg-background p-0.5 dark:bg-input/30">
      {items.map((it) => (
        <UnstyledButton
          key={it.id}
          type="button"
          title={it.label}
          aria-label={it.label}
          disabled={it.id === "lines" && linesDisabled}
          aria-pressed={value === it.id}
          onClick={() => onChange(it.id)}
          className={cn(
            "inline-flex h-full items-center rounded-[5px] px-2 text-muted-foreground transition-colors disabled:opacity-40 [&_svg]:size-4",
            value === it.id
              ? "bg-accent text-foreground"
              : "hover:text-foreground",
          )}
        >
          {it.icon}
        </UnstyledButton>
      ))}
    </div>
  );
}

// ===== sparkline =====
export function Sparkline({
  values,
  color,
  width = 96,
  height = 22,
}: {
  values: number[];
  color: string;
  width?: number;
  height?: number;
}) {
  if (values.length < 2)
    return <span className="text-muted-foreground">—</span>;
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const range = Math.max(max - min, 1e-9);
  const y = (value: number) =>
    height - 2 - ((value - min) / range) * (height - 4);
  const step = width / (values.length - 1);
  const pts = values.map(
    (v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`,
  );
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="overflow-visible"
      aria-hidden="true"
    >
      <polyline
        points={`0,${y(0)} ${pts.join(" ")} ${width},${y(0)}`}
        fill={color}
        fillOpacity={0.12}
        stroke="none"
      />
      <polyline
        points={pts.join(" ")}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ===== chart =====
type TipItem = {
  dataKey?: string | number;
  value?: number | string;
  color?: string;
  fill?: string;
  stroke?: string;
};

export function PivotChart({
  cube,
  metric,
  kind,
  split,
  focus,
  onDrilldown,
}: {
  cube: Cube;
  metric: MetricId;
  kind: Exclude<ChartKind, "table">;
  split: boolean;
  focus: Set<string>;
  onDrilldown?: (model: string) => void;
}) {
  const isMobile = useIsMobile();
  const [hovered, setHovered] = useState<string | null>(null);
  const fmt = useMemo(() => bucketFormatter(cube.buckets), [cube.buckets]);
  const ranked = cube.rows.map((r, rank) => ({ r, rank }));
  const chosen =
    focus.size > 0
      ? ranked.filter(({ r }) => focus.has(r.key))
      : ranked.slice(0, kind === "lines" ? 6 : 7);
  const rest =
    focus.size > 0 || kind === "lines"
      ? []
      : ranked.slice(7).filter(({ r }) => r.hasSeries);

  const config: ChartConfig = {};
  const labelFor: Record<string, string> = {};

  if (split && kind === "bars") {
    // Composition: one bar per row, segments by split value.
    const top = chosen.slice(0, 8);
    const segs = cube.splitKeys.slice(0, 6);
    const segKeys = new Set(segs.map((s) => s.key));
    segs.forEach((s, j) => {
      config[`p${j}`] = { label: s.label, color: PALETTE[j] };
      labelFor[`p${j}`] = s.label;
    });
    config.other = { label: "Other", color: OTHER };
    labelFor.other = "Other";
    const data = top.map(({ r }) => {
      const d: Record<string, number | string> = { name: r.label, id: r.key };
      segs.forEach((s, j) => {
        d[`p${j}`] = r.children.find((c) => c.key === s.key)?.total ?? 0;
      });
      d.other = r.children
        .filter((c) => !segKeys.has(c.key))
        .reduce((a, c) => a + c.total, 0);
      return d;
    });
    return (
      <div className="space-y-3">
        <ChartContainer
          config={config}
          className="aspect-auto w-full"
          style={{
            height: Math.max(160, top.length * (isMobile ? 54 : 34) + 30),
          }}
        >
          <BarChart
            onMouseLeave={() => setHovered(null)}
            data={data}
            layout="vertical"
            margin={{ left: 4, right: 12, top: 4, bottom: 4 }}
            barSize={isMobile ? 12 : undefined}
          >
            <CartesianGrid horizontal={false} strokeDasharray="3 3" />
            <XAxis
              type="number"
              tickLine={false}
              axisLine={false}
              tickFormatter={(v: number) => formatCell(metric, v)}
            />
            <YAxis
              type="category"
              dataKey="name"
              width={isMobile ? 1 : 124}
              tick={
                isMobile
                  ? ({ y, payload }: YAxisTickContentProps) => {
                      const label = String(payload?.value ?? "");
                      return (
                        <text
                          x={8}
                          y={Number(y ?? 0) - 14}
                          textAnchor="start"
                          className="fill-muted-foreground text-[11px]"
                        >
                          {label.length > 38 ? `${label.slice(0, 37)}…` : label}
                        </text>
                      );
                    }
                  : undefined
              }
              tickLine={false}
              axisLine={false}
              tickFormatter={(v: string) =>
                v.length > 18 ? `${v.slice(0, 17)}…` : v
              }
            />
            <ChartTooltip
              cursor={{ fill: "var(--muted)", opacity: 0.4 }}
              content={(p) => (
                <PivotTooltip
                  {...(p as unknown as TipProps)}
                  metric={metric}
                  labelFor={labelFor}
                  config={config}
                  activeKey={hovered}
                />
              )}
            />
            {segs.map((_, j) => (
              <Bar
                // oxlint-disable-next-line react/no-array-index-key -- series slot
                key={j}
                dataKey={`p${j}`}
                onMouseEnter={() => setHovered(`p${j}`)}
                onMouseLeave={() => setHovered(null)}
                opacity={hovered && hovered !== `p${j}` ? 0.2 : 1}
                stackId="a"
                onClick={
                  onDrilldown
                    ? (bar) => {
                        if (typeof bar.payload?.id === "string")
                          onDrilldown(bar.payload.id);
                      }
                    : undefined
                }
                cursor={onDrilldown ? "pointer" : undefined}
                fill={`var(--color-p${j})`}
                isAnimationActive={false}
              />
            ))}
            <Bar
              dataKey="other"
              onMouseEnter={() => setHovered("other")}
              onMouseLeave={() => setHovered(null)}
              opacity={hovered && hovered !== "other" ? 0.2 : 1}
              stackId="a"
              onClick={
                onDrilldown
                  ? (bar) => {
                      if (typeof bar.payload?.id === "string") {
                        setHovered(null);
                        onDrilldown(bar.payload.id);
                      }
                    }
                  : undefined
              }
              cursor={onDrilldown ? "pointer" : undefined}
              fill="var(--color-other)"
              radius={[0, 3, 3, 0]}
              isAnimationActive={false}
            />
          </BarChart>
        </ChartContainer>
        <Legend
          activeKey={hovered}
          onHover={setHovered}
          items={[
            ...segs.map((s, j) => ({
              key: `p${j}`,
              label: s.label,
              color: PALETTE[j],
            })),
            ...(cube.splitKeys.length > segs.length
              ? [
                  {
                    key: "other",
                    label: `${cube.splitKeys.length - segs.length} more`,
                    color: OTHER,
                  },
                ]
              : []),
          ]}
        />
      </div>
    );
  }

  for (const { r, rank } of chosen) {
    config[`s${rank}`] = { label: r.label, color: colorAt(rank) };
    labelFor[`s${rank}`] = r.label;
  }
  if (rest.length) {
    config.other = { label: `${rest.length} more`, color: OTHER };
    labelFor.other = `${rest.length} more`;
  }
  const data = cube.buckets.map((b, i) => {
    const d: Record<string, number | string> = { t: fmt(b) };
    for (const { r, rank } of chosen) d[`s${rank}`] = r.series[i];
    if (rest.length) d.other = rest.reduce((a, { r }) => a + r.series[i], 0);
    return d;
  });
  const keys = [
    ...chosen.map(({ rank }) => `s${rank}`),
    ...(rest.length ? ["other"] : []),
  ];
  const noSeries = chosen.length > 0 && chosen.every(({ r }) => !r.hasSeries);

  const openSeries = (key: string) => {
    setHovered(null);
    const row = chosen.find(({ rank }) => key === `s${rank}`);
    if (row) onDrilldown?.(row.r.key);
  };

  const axes = (
    <>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis
        dataKey="t"
        tickLine={false}
        axisLine={false}
        minTickGap={24}
        tickMargin={8}
      />
      <YAxis
        tickLine={false}
        axisLine={false}
        // Fits an 8-character sub-cent label at 12px in a monospace theme.
        width={60}
        tickFormatter={(v: number) => formatCell(metric, v)}
      />
      <ChartTooltip
        cursor={kind === "bars" ? { fill: "var(--muted)", opacity: 0.4 } : true}
        content={(p) => (
          <PivotTooltip
            {...(p as unknown as TipProps)}
            metric={metric}
            labelFor={labelFor}
            config={config}
            activeKey={hovered}
            showTotal
          />
        )}
      />
    </>
  );

  return (
    <div className="space-y-3">
      {noSeries ? (
        <div className="flex h-[260px] items-center justify-center rounded-md border border-dashed text-muted-foreground text-sm">
          No daily trend for this selection. Totals are in the table.
        </div>
      ) : (
        <ChartContainer
          config={config}
          className="aspect-auto h-[260px] w-full"
        >
          {kind === "bars" ? (
            <BarChart
              onMouseLeave={() => setHovered(null)}
              data={data}
              margin={{ left: 0, right: 4, top: 4 }}
            >
              {axes}
              {keys.map((k, i) => (
                <Bar
                  key={k}
                  dataKey={k}
                  onMouseEnter={() => setHovered(k)}
                  onMouseLeave={() => setHovered(null)}
                  opacity={hovered && hovered !== k ? 0.2 : 1}
                  onClick={
                    onDrilldown && k !== "other"
                      ? () => openSeries(k)
                      : undefined
                  }
                  cursor={onDrilldown && k !== "other" ? "pointer" : undefined}
                  stackId="a"
                  fill={`var(--color-${k})`}
                  radius={i === keys.length - 1 ? [3, 3, 0, 0] : 0}
                  isAnimationActive={false}
                />
              ))}
            </BarChart>
          ) : (
            <LineChart
              onMouseLeave={() => setHovered(null)}
              data={data}
              margin={{ left: 0, right: 8, top: 4 }}
            >
              {axes}
              {keys.map((k) => (
                <Line
                  key={k}
                  dataKey={k}
                  onMouseEnter={() => setHovered(k)}
                  onMouseLeave={() => setHovered(null)}
                  opacity={hovered && hovered !== k ? 0.2 : 1}
                  onClick={
                    onDrilldown && k !== "other"
                      ? () => openSeries(k)
                      : undefined
                  }
                  cursor={onDrilldown && k !== "other" ? "pointer" : undefined}
                  type="monotone"
                  stroke={`var(--color-${k})`}
                  fill={`var(--color-${k})`}
                  activeDot={{
                    fill: `var(--color-${k})`,
                    stroke: `var(--color-${k})`,
                    r: 4,
                  }}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          )}
        </ChartContainer>
      )}
      <Legend
        activeKey={hovered}
        onHover={setHovered}
        onSelect={onDrilldown ? openSeries : undefined}
        items={[
          ...chosen.map(({ r, rank }) => ({
            key: `s${rank}`,
            label: r.label,
            color: colorAt(rank),
          })),
          ...(rest.length
            ? [{ key: "other", label: `${rest.length} more`, color: OTHER }]
            : []),
        ]}
      />
    </div>
  );
}

function Legend({
  items,
  activeKey,
  onHover,
  onSelect,
}: {
  items: { key?: string; label: string; color: string }[];
  activeKey?: string | null;
  onHover?: (key: string | null) => void;
  onSelect?: (key: string) => void;
}) {
  return (
    <ul
      aria-label="Usage chart legend"
      className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs"
    >
      {items.map((it) => (
        <li
          key={it.label}
          onMouseEnter={() => onHover?.(it.key ?? it.label)}
          onMouseLeave={() => onHover?.(null)}
          style={{ opacity: activeKey && activeKey !== it.key ? 0.3 : 1 }}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 transition-opacity"
        >
          <span
            className="size-2.5 shrink-0 rounded-[3px]"
            style={{ background: it.color }}
          />
          {onSelect && it.key !== "other" ? (
            <UnstyledButton
              onClick={() => onSelect(it.key ?? it.label)}
              onFocus={() => onHover?.(it.key ?? it.label)}
              onBlur={() => onHover?.(null)}
              className="min-w-0 break-words text-left text-muted-foreground hover:text-foreground"
            >
              <span>{it.label}</span>
            </UnstyledButton>
          ) : (
            <span className="min-w-0 break-words text-muted-foreground">
              {it.label}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

type TipProps = {
  active?: boolean;
  label?: string | number;
  payload?: TipItem[];
};

function PivotTooltip({
  active,
  label,
  payload,
  metric,
  labelFor,
  config,
  activeKey,
  showTotal,
}: TipProps & {
  metric: MetricId;
  labelFor: Record<string, string>;
  config: ChartConfig;
  activeKey?: string | null;
  showTotal?: boolean;
}) {
  if (!active || !payload?.length) return null;
  const items = [...payload]
    .filter((p) => Number(p.value) !== 0 || String(p.dataKey) === activeKey)
    .sort((a, b) => Number(b.value) - Number(a.value));
  const total = items.reduce((a, p) => a + Number(p.value), 0);
  const visible = items.slice(0, 8);
  const hovered = items.find((item) => String(item.dataKey) === activeKey);
  if (hovered && !visible.includes(hovered))
    visible[visible.length - 1] = hovered;
  return (
    <div className="grid min-w-44 gap-1.5 rounded-lg border bg-background px-2.5 py-2 text-xs shadow-xl">
      <div className="flex items-baseline justify-between gap-4 font-medium">
        <span>{label}</span>
        {showTotal && items.length > 1 && (
          <span className="font-mono tabular-nums">
            {formatValue(metric, total)}
          </span>
        )}
      </div>
      {visible.map((p) => {
        const selected = String(p.dataKey) === activeKey;
        return (
          <div
            key={String(p.dataKey)}
            aria-current={selected ? true : undefined}
            className={cn(
              "flex items-center gap-2",
              selected && "-mx-1.5 rounded bg-muted px-1.5 py-1 font-semibold",
            )}
          >
            <span
              className="size-2 shrink-0 rounded-[2px]"
              style={{
                background:
                  config[String(p.dataKey)]?.color ??
                  p.color ??
                  p.stroke ??
                  p.fill,
              }}
            />
            <span
              className={cn(
                "max-w-40 flex-1 truncate",
                selected ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {labelFor[String(p.dataKey)] ?? p.dataKey}
            </span>
            <span className="font-mono tabular-nums">
              {formatValue(metric, Number(p.value))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ===== tables =====
type SortKey = ExplorerSortKey;

export function SummaryTable({
  cube,
  metric,
  dimLabel,
  splitLabel,
  focus,
  onToggle,
  showTimeline = true,
  onDrilldown,
  timeframe,
  group,
  split,
}: {
  cube: Cube;
  /** The dimension rows stand for, to show its logo or avatar. */
  group?: string;
  /** The dimension split rows stand for, likewise. */
  split?: string;
  timeframe: StatisticsTimeFrame;
  metric: MetricId;
  dimLabel: string;
  splitLabel: string | null;
  focus: Set<string>;
  onToggle: (key: string) => void;
  showTimeline?: boolean;
  onDrilldown?: (model: string) => void;
}) {
  const markOf = useRowMarks(group);
  const splitMarkOf = useRowMarks(split);
  const splitMarked = !!split && MARKED_DIMS.has(split);
  const [table, setTable] = useExplorerUrlState({
    keys: EXPLORER_TABLE_URL_KEYS,
    decode: decodeExplorerTable,
    encode: encodeExplorerTable,
    timeframe,
  });
  const { sort, open, showAll } = table;
  const setSort = (value: SetStateAction<typeof sort>) =>
    setTable("sort", value);
  const setOpen = (value: SetStateAction<Set<string>>) =>
    setTable("open", value);
  const setShowAll = (value: SetStateAction<boolean>) =>
    setTable("showAll", value);
  const fmtBucket = useMemo(
    () => bucketFormatter(cube.buckets),
    [cube.buckets],
  );
  const rank = new Map(cube.rows.map((r, i) => [r.key, i]));
  const peakOf = (r: CubeRow) => (r.series.length ? Math.max(...r.series) : 0);
  const rows = [...cube.rows].sort((a, b) => {
    const v = (r: CubeRow) =>
      sort.key === "label"
        ? r.label
        : sort.key === "total"
          ? r.total
          : sort.key === "peak"
            ? peakOf(r)
            : (r.extras[sort.key.slice(2)] ?? 0);
    const av = v(a);
    const bv = v(b);
    return typeof av === "string"
      ? av.localeCompare(String(bv)) * sort.dir
      : (av - Number(bv)) * sort.dir;
  });
  const visible = showAll ? rows : rows.slice(0, 15);
  const head = (key: SortKey, label: string, right = true) => (
    <SortHead
      label={label}
      active={sort.key === key}
      dir={sort.dir}
      right={right}
      onClick={() =>
        setSort((s) => ({
          key,
          dir:
            s.key === key ? (s.dir === 1 ? -1 : 1) : key === "label" ? 1 : -1,
        }))
      }
    />
  );

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[600px] text-sm sm:min-w-[850px]">
        <thead>
          <tr className="border-b text-muted-foreground text-xs">
            {head("label", dimLabel, false)}
            {cube.extraCols.map((c) => (
              <RowGroup key={c.id}>{head(`x:${c.id}`, c.label)}</RowGroup>
            ))}
            {head("total", "Total")}
            <th className="w-[15%] px-3 py-2 text-left font-medium">Share</th>
            {showTimeline && (
              <>
                <th className="px-3 py-2 text-left font-medium">
                  <span className="block">Trend</span>
                  <span className="block text-[10px] font-normal">
                    {cube.buckets.length
                      ? `${fmtBucket(cube.buckets[0])}–${fmtBucket(cube.buckets[cube.buckets.length - 1])} UTC`
                      : "No time series"}
                  </span>
                </th>
                {head("peak", "Peak")}
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {visible.map((r) => {
            const i = rank.get(r.key) ?? 0;
            const share = cube.total ? r.total / cube.total : 0;
            const peakIdx = r.series.indexOf(peakOf(r));
            const isOpen = open.has(r.key);
            const focused = focus.has(r.key);
            const mark = markOf(r);
            return (
              <RowGroup key={r.key}>
                <tr
                  onClick={() => onToggle(r.key)}
                  className={cn(
                    "cursor-pointer border-b transition-colors hover:bg-muted/40",
                    focused && "bg-muted/60 hover:bg-muted/60",
                  )}
                >
                  {/* Pinned on phones so the label stays beside the scrolled metrics. */}
                  <td
                    className={cn(
                      "min-w-40 max-w-sm px-3 py-2 max-sm:sticky max-sm:left-0 max-sm:z-10 max-sm:max-w-44 max-sm:bg-card sm:min-w-72",
                      focused &&
                        "max-sm:bg-[color-mix(in_oklch,var(--muted)_60%,var(--card))]",
                    )}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {r.children.length > 0 ? (
                        <UnstyledButton
                          aria-label={
                            isOpen ? "Collapse" : `Expand by ${splitLabel}`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpen((s) => {
                              const n = new Set(s);
                              n.has(r.key) ? n.delete(r.key) : n.add(r.key);
                              return n;
                            });
                          }}
                          className="-ml-1 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          {isOpen ? (
                            <ChevronDown className="size-3.5" />
                          ) : (
                            <ChevronRight className="size-3.5" />
                          )}
                        </UnstyledButton>
                      ) : null}
                      {mark ? (
                        <span
                          className={cn(
                            "flex shrink-0 rounded-full ring-offset-background",
                            focused && "ring-2 ring-ring ring-offset-1",
                          )}
                        >
                          <RowMarkIcon mark={mark} />
                        </span>
                      ) : (
                        <span
                          className={cn(
                            "size-2.5 shrink-0 rounded-[3px] ring-offset-background",
                            focused && "ring-2 ring-ring ring-offset-1",
                          )}
                          style={{ background: colorAt(i) }}
                        />
                      )}
                      {onDrilldown ? (
                        <UnstyledButton
                          aria-label={`Explore ${r.label}`}
                          className="min-w-0 flex-1 whitespace-normal break-words text-left font-medium text-primary underline-offset-4 hover:underline"
                          onClick={(event) => {
                            event.stopPropagation();
                            onDrilldown(r.key);
                          }}
                        >
                          <span>{r.label}</span>
                        </UnstyledButton>
                      ) : (
                        <span
                          title={r.label}
                          className="min-w-0 flex-1 whitespace-normal break-words font-medium"
                        >
                          {r.label}
                        </span>
                      )}
                      {r.sub && (
                        <span
                          title={r.sub}
                          className="hidden break-all text-muted-foreground text-xs sm:inline"
                        >
                          {r.sub}
                        </span>
                      )}
                      {r.tag && <Tag text={r.tag} hint={r.tagHint} />}
                    </div>
                  </td>
                  {cube.extraCols.map((c) => (
                    <td
                      key={c.id}
                      className="px-3 py-2 text-right font-mono text-muted-foreground text-xs tabular-nums"
                    >
                      {c.format(r.extras[c.id] ?? 0)}
                    </td>
                  ))}
                  <td className="px-3 py-2 text-right font-mono font-medium tabular-nums">
                    {formatValue(metric, r.total)}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.max(share * 100, 0.5)}%`,
                            background: colorAt(i),
                          }}
                        />
                      </div>
                      <span className="w-11 text-right font-mono text-muted-foreground text-xs tabular-nums">
                        {(share * 100).toFixed(share < 0.1 ? 1 : 0)}%
                      </span>
                    </div>
                  </td>
                  {showTimeline && (
                    <>
                      <td className="px-3 py-1.5">
                        {r.hasSeries ? (
                          <Sparkline values={r.series} color={colorAt(i)} />
                        ) : (
                          <span className="text-muted-foreground text-xs">
                            no trend
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-muted-foreground text-xs">
                        {r.hasSeries && peakIdx >= 0 ? (
                          <>
                            <span className="font-mono text-foreground tabular-nums">
                              {formatCell(metric, r.series[peakIdx])}
                            </span>{" "}
                            <span>{fmtBucket(cube.buckets[peakIdx])}</span>
                          </>
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                    </>
                  )}
                </tr>
                {isOpen &&
                  r.children.slice(0, 12).map((c) => (
                    <tr key={c.key} className="border-b bg-muted/20 text-xs">
                      <td className="max-w-0 py-1 pr-3 pl-12 max-sm:sticky max-sm:left-0 max-sm:z-10 max-sm:bg-card">
                        <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                          {splitMarked && <SplitMark mark={splitMarkOf(c)} />}
                          <span className="truncate">{c.label}</span>
                        </span>
                      </td>
                      {cube.extraCols.map((x) => (
                        <td key={x.id} />
                      ))}
                      <td className="px-3 py-1 text-right font-mono tabular-nums">
                        {formatValue(metric, c.total)}
                      </td>
                      <td
                        title={`${r.total ? ((c.total / r.total) * 100).toFixed(0) : 0}% of ${r.label}`}
                        className="whitespace-nowrap px-3 py-1 font-mono text-muted-foreground tabular-nums"
                      >
                        {r.total ? ((c.total / r.total) * 100).toFixed(0) : 0}%
                        of{" "}
                        {r.label.length > 16
                          ? `${r.label.slice(0, 15)}…`
                          : r.label}
                      </td>
                      {showTimeline && (
                        <>
                          <td className="px-3 py-0.5">
                            <Sparkline
                              values={c.series}
                              color="var(--muted-foreground)"
                              height={14}
                            />
                          </td>
                          <td />
                        </>
                      )}
                    </tr>
                  ))}
              </RowGroup>
            );
          })}
        </tbody>
      </table>
      {rows.length > 15 && (
        <div className="border-t px-3 py-2">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setShowAll((s) => !s)}
          >
            {showAll ? "Show top 15" : `Show all ${rows.length}`}
          </Button>
        </div>
      )}
    </div>
  );
}

export function PivotTable({
  cube,
  metric,
  dimLabel,
  bySplit,
  focus,
  onToggle,
  group,
  split,
}: {
  cube: Cube;
  /** The dimension rows stand for, to show its logo or avatar. */
  group?: string;
  /** The dimension split columns stand for, likewise. */
  split?: string;
  metric: MetricId;
  dimLabel: string;
  bySplit: boolean;
  focus: Set<string>;
  onToggle: (key: string) => void;
}) {
  const markOf = useRowMarks(group);
  const colMarkOf = useRowMarks(bySplit ? split : undefined);
  const colsMarked = bySplit && !!split && MARKED_DIMS.has(split);
  const cols = pivotColumns(cube, bySplit);
  const matrix = cube.rows.map((r) => pivotValues(r, cube, bySplit));
  const max = Math.max(1e-9, ...matrix.flat().map(Math.abs));
  // Overlapping rows (a team admin's teams) carry their own bucket totals.
  const bucketTotals = bySplit ? undefined : cube.bucketTotals;
  const colTotals = cols.map((_, j) =>
    bucketTotals
      ? (bucketTotals[j] ?? 0)
      : matrix.reduce((a, row) => a + row[j], 0),
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
        <thead>
          <tr className="text-muted-foreground">
            <th className="sticky left-0 z-10 min-w-28 max-w-56 border-b bg-card px-3 py-2 text-left font-medium sm:min-w-40">
              {dimLabel}
            </th>
            {cols.map((c) => (
              <th
                key={c.key}
                title={c.label}
                className="min-w-14 max-w-24 truncate border-b px-1.5 py-2 text-right font-medium whitespace-nowrap"
              >
                {colsMarked ? (
                  <span className="flex items-center justify-end gap-1">
                    <SplitMark mark={colMarkOf(c)} />
                    <span className="truncate">{c.label}</span>
                  </span>
                ) : (
                  c.label
                )}
              </th>
            ))}
            <th className="border-b border-l bg-card px-3 py-2 text-right font-medium sm:sticky sm:right-0 sm:z-10">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {cube.rows.map((r, i) => (
            <tr
              key={r.key}
              onClick={() => onToggle(r.key)}
              className="group cursor-pointer"
            >
              <td
                className={cn(
                  "sticky left-0 z-10 max-w-56 border-b bg-card px-3 py-1.5 group-hover:bg-muted",
                  focus.has(r.key) && "bg-muted",
                )}
              >
                <div className="flex min-w-0 max-w-36 items-center gap-2 sm:max-w-none sm:flex-wrap">
                  {markOf(r) ? (
                    <span className="flex shrink-0">
                      <RowMarkIcon mark={markOf(r) as RowMark} />
                    </span>
                  ) : (
                    <span
                      className="size-2 shrink-0 rounded-[2px]"
                      style={{ background: colorAt(i) }}
                    />
                  )}
                  <span
                    title={r.label}
                    className="min-w-0 flex-1 truncate font-medium sm:whitespace-normal sm:break-words"
                  >
                    {r.label}
                  </span>
                  {r.tag && <Tag text={r.tag} hint={r.tagHint} compact />}
                </div>
              </td>
              {matrix[i].map((v, j) => (
                <td
                  key={cols[j].key}
                  className="border-b border-l border-l-background px-1.5 py-1.5 text-right font-mono tabular-nums"
                  style={{
                    background:
                      v !== 0
                        ? `color-mix(in oklch, var(--chart-1) ${Math.round(8 + Math.sqrt(Math.abs(v) / max) * 62)}%, transparent)`
                        : undefined,
                  }}
                >
                  <span className={v === 0 ? "text-muted-foreground/50" : ""}>
                    {r.hasSeries || bySplit ? formatCell(metric, v) : ""}
                  </span>
                </td>
              ))}
              <td className="border-b border-l bg-card px-3 py-1.5 text-right font-mono font-medium tabular-nums group-hover:bg-muted sm:sticky sm:right-0 sm:z-10">
                {formatValue(metric, r.total)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="text-muted-foreground">
            <td className="sticky left-0 z-10 bg-card px-3 py-2 font-medium">
              All
            </td>
            {colTotals.map((v, j) => (
              <td
                key={cols[j].key}
                className="px-1.5 py-2 text-right font-mono tabular-nums"
              >
                {formatCell(metric, v)}
              </td>
            ))}
            <td className="border-l bg-card px-3 py-2 text-right font-mono font-medium text-foreground tabular-nums sm:sticky sm:right-0 sm:z-10">
              {formatValue(metric, cube.total)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ===== api line + csv =====
export function ApiLine({ call }: { call: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-dashed px-2.5 py-1.5">
      <TerminalSquare className="size-3.5 shrink-0 text-muted-foreground" />
      <code className="min-w-0 flex-1 truncate font-mono text-muted-foreground text-xs">
        {call}
      </code>
      <UnstyledButton
        aria-label="Copy API call"
        onClick={() => {
          void navigator.clipboard?.writeText(call.replace(/^GET /, ""));
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
        className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
      </UnstyledButton>
    </div>
  );
}

type ExportParams = {
  cube: Cube;
  metric: MetricId;
  dimLabel: string;
  view: "summary" | "pivot";
  bySplit: boolean;
  filename: string;
};

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** A table to download: its column names, its rows, and the CSV file name. */
export type TableExport = {
  header: string[];
  rows: (string | number)[][];
  filename: string;
};

export function exportTableCsv({ header, rows, filename }: TableExport) {
  downloadBlob(
    new Blob([tableCsvText(header, rows)], { type: "text/csv;charset=utf-8" }),
    filename,
  );
}

export function exportTableJson({ header, rows, filename }: TableExport) {
  const names = uniqueColumnNames(header);
  const objects = rows.map((row) =>
    Object.fromEntries(names.map((name, index) => [name, row[index]])),
  );
  downloadBlob(
    new Blob([JSON.stringify(objects, null, 2)], { type: "application/json" }),
    filename.replace(/\.csv$/, ".json"),
  );
}

export async function exportTableParquet({
  header,
  rows,
  filename,
}: TableExport) {
  try {
    const { parquetWriteBuffer } = await import("hyparquet-writer");
    const buffer = parquetWriteBuffer({
      columnData: tableParquetColumns(header, rows),
    });
    downloadBlob(
      new Blob([buffer], { type: "application/vnd.apache.parquet" }),
      filename.replace(/\.csv$/, ".parquet"),
    );
  } catch {
    toast.error("Could not export Parquet file");
  }
}

/** Download the table on screen as a CSV file named after what it shows. */
export function exportCsv(params: ExportParams) {
  exportTableCsv({ ...exportRows(params), filename: params.filename });
}

export function exportJson(params: ExportParams) {
  exportTableJson({ ...exportRows(params), filename: params.filename });
}

export async function exportParquet(params: ExportParams) {
  await exportTableParquet({
    ...exportRows(params),
    filename: params.filename,
  });
}

export function parquetColumns(params: Omit<ExportParams, "filename">) {
  const { header, rows } = exportRows(params);
  return tableParquetColumns(header, rows);
}

function tableParquetColumns(header: string[], rows: (string | number)[][]) {
  const names = uniqueColumnNames(header);
  return names.map((name, index) => {
    const values = rows.map((row) => row[index]);
    if (values.every((value) => typeof value === "number")) {
      return { name, data: values as number[], type: "DOUBLE" as const };
    }
    return {
      name,
      data: values.map(String),
      type: "STRING" as const,
    };
  });
}

function uniqueColumnNames(names: string[]) {
  const seen = new Set<string>();
  return names.map((name) => {
    let unique = name;
    let count = 2;
    while (seen.has(unique) || (unique !== name && names.includes(unique))) {
      unique = `${name} (${count++})`;
    }
    seen.add(unique);
    return unique;
  });
}

/**
 * The table as CSV. Text that a spreadsheet would run as a formula is quoted.
 */
function tableCsvText(header: string[], rows: (string | number)[][]) {
  const esc = (s: string | number) => {
    let t = String(s);
    if (typeof s === "string" && /^[=+@\-\t\r]/.test(t)) t = `'${t}`;
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const num = (v: number) => (Number.isInteger(v) ? v : v.toFixed(4));
  return [header, ...rows]
    .map((row) =>
      row
        .map((cell) => esc(typeof cell === "number" ? num(cell) : cell))
        .join(","),
    )
    .join("\n");
}

function exportRows({
  cube,
  metric,
  dimLabel,
  view,
  bySplit,
}: {
  cube: Cube;
  metric: MetricId;
  dimLabel: string;
  view: "summary" | "pivot";
  bySplit: boolean;
}) {
  let lines: (string | number)[][];
  if (view === "summary" && cube.exportTable) {
    lines = [cube.exportTable.header, ...cube.exportTable.rows];
  } else if (view === "summary") {
    lines = [
      [dimLabel, ...cube.extraCols.map((c) => c.label), metric, "share"],
      ...cube.rows.map((r) => [
        r.label,
        ...cube.extraCols.map((c) => r.extras[c.id] ?? 0),
        r.total,
        cube.total ? r.total / cube.total : 0,
      ]),
    ];
  } else {
    const cols = pivotColumns(cube, bySplit);
    lines = [
      [dimLabel, ...cols.map((c) => c.csv), "total"],
      ...cube.rows.map((r) => [
        r.label,
        ...pivotValues(r, cube, bySplit),
        r.total,
      ]),
    ];
  }
  return { header: lines[0] as string[], rows: lines.slice(1) };
}

/**
 * e.g. `costs-billed-spend-by-team-and-model-last-7-days-2026-11-04.csv`.
 * `today` is the export date; a custom range names its own dates instead.
 */
export function csvFilename({
  scope,
  parts,
  timeframe,
  today = new Date(),
}: {
  scope: string;
  parts: (string | null | undefined)[];
  timeframe: string;
  today?: Date;
}) {
  const custom = /^custom:(\d{4}-\d{2}-\d{2})[^_]*_(\d{4}-\d{2}-\d{2})/.exec(
    timeframe,
  );
  const range = custom
    ? `${custom[1]}-to-${custom[2]}`
    : `${TIMEFRAME_LABEL[timeframe] ?? timeframe}-${localDate(today)}`;
  const slug = [scope, ...parts.filter(Boolean), range]
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${slug}.csv`;
}

// ===== helpers =====
function localDate(date: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function pivotColumns(cube: Cube, bySplit: boolean) {
  if (bySplit) {
    const top = cube.splitKeys.slice(0, 12);
    return [
      ...top.map((s) => ({ key: s.key, label: s.label, csv: s.label })),
      ...(cube.splitKeys.length > 12
        ? [{ key: "__other", label: "Other", csv: "Other" }]
        : []),
    ];
  }
  const fmt = bucketFormatter(cube.buckets);
  return cube.buckets.map((b) => ({ key: b, label: fmt(b), csv: b }));
}

function pivotValues(r: CubeRow, cube: Cube, bySplit: boolean) {
  if (!bySplit) return r.series;
  const top = cube.splitKeys.slice(0, 12);
  const keys = new Set(top.map((s) => s.key));
  const vals = top.map(
    (s) => r.children.find((c) => c.key === s.key)?.total ?? 0,
  );
  if (cube.splitKeys.length > 12)
    vals.push(
      r.children
        .filter((c) => !keys.has(c.key))
        .reduce((a, c) => a + c.total, 0),
    );
  return vals;
}

function SortHead({
  label,
  active,
  dir,
  right,
  onClick,
}: {
  label: string;
  active: boolean;
  dir: 1 | -1;
  right?: boolean;
  onClick: () => void;
}) {
  const btn = (
    <UnstyledButton
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 hover:text-foreground",
        active && "text-foreground",
      )}
    >
      {label}
      {active &&
        (dir === 1 ? (
          <ArrowUp className="size-3" />
        ) : (
          <ArrowDown className="size-3" />
        ))}
    </UnstyledButton>
  );
  if (!right) {
    return (
      <th className="px-3 py-2 text-left font-medium max-sm:sticky max-sm:left-0 max-sm:z-10 max-sm:bg-card">
        {btn}
      </th>
    );
  }
  return <th className="px-3 py-2 text-right font-medium">{btn}</th>;
}

function Tag({
  text,
  hint,
  compact = false,
}: {
  text: string;
  hint?: string;
  /** Three letters, for a narrow first column; the hint spells it out. */
  compact?: boolean;
}) {
  const tag = (
    <span
      className={cn(
        "shrink-0 rounded border px-1.5 py-px text-[10px] text-muted-foreground uppercase tracking-wide",
        compact && "px-1 text-[9px]",
        hint && "cursor-help",
      )}
      title={compact && !hint ? text : undefined}
    >
      {compact ? text.slice(0, 3) : text}
    </span>
  );
  if (!hint) return tag;
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{tag}</TooltipTrigger>
      <TooltipContent className="max-w-64">
        {compact ? `${text}: ${hint}` : hint}
      </TooltipContent>
    </Tooltip>
  );
}

function RowGroup({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function Segmented<T extends string>({
  value,
  onChange,
  items,
}: {
  value: T;
  onChange: (v: T) => void;
  items: { id: T; label: string; disabled?: boolean; title?: string }[];
}) {
  return (
    <div className="inline-flex h-7 items-center rounded-md bg-muted p-0.5 text-xs">
      {items.map((it) => (
        <UnstyledButton
          key={it.id}
          type="button"
          disabled={it.disabled}
          title={it.title}
          aria-pressed={value === it.id}
          onClick={() => onChange(it.id)}
          className={cn(
            "h-full rounded-[5px] px-2.5 transition-colors disabled:opacity-40",
            value === it.id
              ? "bg-background font-medium text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span>{it.label}</span>
        </UnstyledButton>
      ))}
    </div>
  );
}

/** A split value's mark, or a blank of its size so labels stay aligned. */
function SplitMark({ mark }: { mark: RowMark | undefined }) {
  return mark ? (
    <span className="flex shrink-0">
      <RowMarkIcon mark={mark} size="sm" />
    </span>
  ) : (
    <span className="size-4 shrink-0" />
  );
}
