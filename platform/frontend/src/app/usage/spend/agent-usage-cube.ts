import {
  INTERACTION_SOURCE_DISPLAY,
  type InteractionSource,
  type StatisticsTimeFrame,
} from "@archestra/shared";
import { useMemo } from "react";
import {
  type AgentUsageApiRow,
  type AgentUsageGroupBy,
  useAgentUsageRows,
} from "./agent-usage.query";
import type {
  Cube,
  CubeRow,
  DimId,
  MetricId,
  PivotQuery,
} from "./cost-explorer-data";
import { formatCompact, formatCost, formatInt } from "./cost-explorer.query";

/**
 * The slices only GET /api/statistics/agent-usage answers: what started a
 * request, which external client sent it, and whether an agent is built in
 * the app or an external client.
 */
export const AGENT_USAGE_DIMS = ["client", "source", "agentType"] as const;
type AgentUsageDim = (typeof AGENT_USAGE_DIMS)[number];
/** The measures that endpoint carries. */
export const AGENT_USAGE_METRICS = [
  "billed",
  "subscription",
  "requests",
  "tokens",
  "toolCalls",
  "sessions",
] as const satisfies readonly MetricId[];
type Metric = (typeof AGENT_USAGE_METRICS)[number];
/** What those slices combine with, themselves included. */
const COMBINES_WITH: DimId[] = [...AGENT_USAGE_DIMS, "agent", "person"];

const isAgentUsageDim = (dim: string): dim is AgentUsageDim =>
  (AGENT_USAGE_DIMS as readonly string[]).includes(dim);
const isMetric = (metric: MetricId): metric is Metric =>
  (AGENT_USAGE_METRICS as readonly MetricId[]).includes(metric);

/** The second slices a grouping may take from the agent usage endpoint. */
export function agentUsageSplits(metric: MetricId, group: DimId): DimId[] {
  if (!isMetric(metric) || !COMBINES_WITH.includes(group)) return [];
  return COMBINES_WITH.filter(
    (dim) =>
      dim !== group &&
      // Agents and people already combine through the LLM usage endpoint,
      // except for sessions, which only this one counts.
      (metric === "sessions" || isAgentUsageDim(group) || isAgentUsageDim(dim)),
  );
}

/** True when the query needs the agent usage endpoint. */
export function isAgentUsageQuery(q: PivotQuery): boolean {
  return (
    q.metric === "sessions" ||
    (isMetric(q.metric) &&
      (isAgentUsageDim(q.group) ||
        (q.split !== "none" && isAgentUsageDim(q.split))))
  );
}

const API_DIM: Record<string, AgentUsageGroupBy> = {
  client: "agent",
  agent: "agent",
  source: "source",
  agentType: "kind",
  person: "userId",
};

type Numbers = Record<Metric, number> & { failed: number };
const zero = (): Numbers => ({
  billed: 0,
  subscription: 0,
  requests: 0,
  tokens: 0,
  toolCalls: 0,
  sessions: 0,
  failed: 0,
});
const numbersOf = (row: AgentUsageApiRow): Numbers => ({
  billed: row.billedCost,
  subscription: row.subscriptionCost,
  requests: row.requests,
  tokens: row.totalTokens,
  toolCalls: row.toolCalls,
  sessions: row.sessions,
  failed: row.failedRequests,
});
const add = (into: Numbers, from: Numbers) => {
  for (const key of Object.keys(into) as (keyof Numbers)[])
    into[key] += from[key];
};

/** Tells a connected client from an agent that happens to share its name. */
const EXTERNAL_HINT =
  "A client running outside the platform, such as on someone's machine, that connects through the LLM Proxy or an MCP Gateway. Not an agent built here.";
const NONE = "none";
const SOURCE_LABEL: Record<string, string> = {
  [NONE]: "Not recorded",
  llm_proxy: "LLM Proxy",
  mcp_gateway: "MCP Gateway",
};
const TYPE_LABEL = { agent: "Agents", client: "External clients" } as const;
const EXTRA: Record<
  Metric,
  { label: string; format: (value: number) => string }
> = {
  billed: { label: "Spend", format: formatCost },
  subscription: { label: "Subscription est.", format: formatCost },
  requests: { label: "Requests", format: formatInt },
  tokens: { label: "Tokens", format: formatCompact },
  toolCalls: { label: "Tool calls", format: formatInt },
  sessions: { label: "Sessions", format: formatInt },
};
/** The other measures shown beside the picked one. */
const EXTRA_COLS: Metric[] = [
  "sessions",
  "requests",
  "toolCalls",
  "tokens",
  "billed",
];

function identify(
  row: AgentUsageApiRow,
  dim: string,
): { key: string; label: string; tag?: string; tagHint?: string } {
  if (dim === "client" || dim === "agent") {
    const external = dim === "agent" && row.kind === "client";
    return {
      key: row.agentKey ?? NONE,
      label: row.agentName ?? "Unknown",
      tag: external ? "External" : undefined,
      tagHint: external ? EXTERNAL_HINT : undefined,
    };
  }
  if (dim === "agentType") {
    const kind = row.kind ?? "agent";
    return { key: kind, label: TYPE_LABEL[kind] };
  }
  if (dim === "source") {
    const source = row.source ?? NONE;
    return {
      key: source,
      label:
        SOURCE_LABEL[source] ??
        INTERACTION_SOURCE_DISPLAY[source as InteractionSource]?.label ??
        source,
    };
  }
  return {
    key: row.userId ?? NONE,
    label: row.userName ?? (row.userId ? "Unknown user" : "No user"),
  };
}

/**
 * The explorer's cube for a query over the agent usage endpoint: a row per
 * group with its daily series, split by a second dimension when one is
 * picked. Idle unless `enabled`.
 */
export function useAgentUsageCube(
  q: PivotQuery,
  timeframe: StatisticsTimeFrame,
  enabled: boolean,
): Cube {
  const metric: Metric = isMetric(q.metric) ? q.metric : "requests";
  const group = q.group;
  const split = q.split;
  // By client, only external clients count, whichever slice names them.
  const clientsOnly = group === "client" || split === "client";
  const groupBy = [
    ...new Set<AgentUsageGroupBy>([
      "day",
      API_DIM[group] ?? "agent",
      ...(split === "none" ? [] : [API_DIM[split] ?? "source"]),
      "kind",
    ]),
  ];
  const usage = useAgentUsageRows({ timeframe, groupBy, enabled });

  return useMemo(() => {
    const api = `GET /api/statistics/agent-usage?timeframe=${timeframe}&groupBy=${groupBy.join(",")}`;
    const error = usage.error ?? undefined;
    const base = {
      splitKeys: [],
      extraCols: [],
      api,
      error,
      retry: () => void usage.refetch(),
    };
    if (!usage.data)
      return { ...base, buckets: [], rows: [], isLoading: !error, total: 0 };

    const rows = usage.data.data.filter(
      (row) => !clientsOnly || row.kind === "client",
    );
    const buckets = [...new Set(rows.map((row) => row.day ?? ""))].sort();
    const bucketIndex = new Map(buckets.map((day, index) => [day, index]));
    const series = () => buckets.map(() => 0);

    type Entry = {
      id: ReturnType<typeof identify>;
      numbers: Numbers;
      series: number[];
      children: Map<
        string,
        { label: string; numbers: Numbers; series: number[] }
      >;
    };
    const groups = new Map<string, Entry>();
    const splits = new Map<string, { label: string; total: number }>();
    let total = 0;

    for (const row of rows) {
      const numbers = numbersOf(row);
      const index = bucketIndex.get(row.day ?? "") ?? 0;
      const id = identify(row, group);
      let entry = groups.get(id.key);
      if (!entry) {
        entry = { id, numbers: zero(), series: series(), children: new Map() };
        groups.set(id.key, entry);
      }
      add(entry.numbers, numbers);
      entry.series[index] += numbers[metric];
      total += numbers[metric];
      if (split === "none") continue;
      const part = identify(row, split);
      let child = entry.children.get(part.key);
      if (!child) {
        child = { label: part.label, numbers: zero(), series: series() };
        entry.children.set(part.key, child);
      }
      add(child.numbers, numbers);
      child.series[index] += numbers[metric];
      const known = splits.get(part.key) ?? { label: part.label, total: 0 };
      known.total += numbers[metric];
      splits.set(part.key, known);
    }

    const others = EXTRA_COLS.filter((id) => id !== metric);
    const cubeRows: CubeRow[] = [...groups.values()]
      .filter((entry) => entry.numbers[metric] !== 0)
      .map((entry) => ({
        key: entry.id.key,
        label: entry.id.label,
        tag: entry.id.tag,
        tagHint: entry.id.tagHint,
        total: entry.numbers[metric],
        series: entry.series,
        hasSeries: true,
        extras: {
          ...Object.fromEntries(others.map((id) => [id, entry.numbers[id]])),
          success: entry.numbers.requests
            ? 1 - entry.numbers.failed / entry.numbers.requests
            : 1,
        },
        children: [...entry.children.entries()]
          .map(([key, child]) => ({
            key,
            label: child.label,
            total: child.numbers[metric],
            series: child.series,
          }))
          .filter((child) => child.total !== 0)
          .sort((a, b) => b.total - a.total),
      }))
      .sort((a, b) => b.total - a.total);

    return {
      ...base,
      buckets,
      rows: cubeRows,
      splitKeys: [...splits.entries()]
        .map(([key, value]) => ({ key, ...value }))
        .filter((item) => item.total !== 0)
        .sort((a, b) => b.total - a.total),
      extraCols: [
        ...others.map((id) => ({ id, ...EXTRA[id] })),
        {
          id: "success",
          label: "Success",
          format: (value: number) => `${(value * 100).toFixed(1)}%`,
        },
      ],
      isLoading: false,
      total,
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the query is covered by its data and error.
  }, [usage.data, usage.error, timeframe, metric, group, split, clientsOnly]);
}
