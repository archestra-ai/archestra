"use client";
// Query model for the cost explorer: which metric × dimension
// combinations the API can answer, and a hook that turns whichever endpoint
// answers into one normalized cube (rows × time buckets, optional split).

import {
  type archestraApiTypes,
  DEFAULT_REASONING_EFFORT,
  type StatisticsTimeFrame,
  type SupportedProvider,
  UNRECORDED_REASONING_EFFORT,
} from "@archestra/shared";
import { useMemo } from "react";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useProxyLabelCosts } from "@/lib/proxy-label-costs.query";
import {
  useProfileStatistics,
  useProxyCostStatistics,
  useTeamStatistics,
} from "@/lib/statistics.query";
import {
  AGENT_USAGE_DIMS,
  AGENT_USAGE_METRICS,
  agentUsageSplits,
  isAgentUsageQuery,
  useAgentUsageCube,
} from "./agent-usage-cube";
import {
  type AppUsageDimension,
  formatCompact,
  formatCost,
  formatInt,
  type LlmUsageDimension,
  type SkillUsageDimension,
  type ToolCallUsageDimension,
  useAppCostAttribution,
  useAppUsage,
  useCostStatistics,
  useLlmUsage,
  useSkillCostAttribution,
  useSkillUsage,
  useToolCallUsage,
  useUserUsageWithSeries,
} from "./cost-explorer.query";

// ===== query model =====
export const METRIC_IDS = [
  "billed",
  "subscription",
  "requests",
  "tokens",
  "cacheRead",
  "cacheWrite",
  "cacheSavings",
  "toolCalls",
  "sessions",
  "appRuns",
  "skillActivations",
] as const;
export type MetricId = (typeof METRIC_IDS)[number];

export const DIM_IDS = [
  "time",
  "team",
  "agent",
  "model",
  "provider",
  "effort",
  "person",
  "app",
  "skill",
  "server",
  "tool",
  "method",
  "key",
  "providerKey",
  "pool",
  "label",
  "source",
  "client",
  "agentType",
  "invocation",
  "parentAgent",
  "rootAgent",
] as const;
export type DimId = (typeof DIM_IDS)[number];
export type SplitId = DimId | "none";
export type ChartKind = "bars" | "lines" | "table";

export type PivotQuery = {
  metric: MetricId;
  group: DimId;
  split: SplitId;
  chart: ChartKind;
  labelKey?: string;
  model?: string;
};

export const METRICS: Record<
  MetricId,
  { label: string; money: boolean; note: string; caution?: boolean }
> = {
  billed: {
    label: "Billed spend",
    money: true,
    note: "Usage charges recorded for metered API keys. Subscription fees are not included.",
  },
  subscription: {
    label: "Subscription estimate",
    money: true,
    note: "Subscription usage valued at equivalent API token rates. This is an estimate, not your subscription bill; subscription fees are excluded.",
    caution: true,
  },
  requests: {
    label: "Requests",
    money: false,
    note: "LLM requests through the proxy.",
  },
  tokens: {
    label: "Tokens",
    money: false,
    note: "Counts newly processed input and output. Reused cached input is shown separately and is not included. Requests in flight may not appear yet.",
  },
  cacheRead: {
    label: "Cache reads",
    money: false,
    note: "Input tokens reused from the provider cache, across all billing modes. Based on provider-reported usage.",
  },
  cacheWrite: {
    label: "Cache writes",
    money: false,
    note: "Input tokens written to the provider cache, across all billing modes. Based on provider-reported usage.",
  },
  cacheSavings: {
    label: "Net cache savings",
    money: true,
    note: "Estimated savings on metered API usage versus full input pricing, after cache-write surcharges. Can be negative. Depends on recorded usage and available prices; subscription usage is excluded. Savings are available organization-wide over time, not by model or person.",
  },
  toolCalls: {
    label: "Tool calls",
    money: false,
    note: "MCP tool calls through the gateway.",
  },
  sessions: {
    label: "Sessions",
    money: false,
    note: "Agent and external client sessions started. A session counts once, on the day of its first LLM request in the range.",
  },
  appRuns: {
    label: "App runs",
    money: false,
    note: "App opens recorded when a client lists its tools; not completed inference runs.",
  },
  skillActivations: {
    label: "Skill activations",
    money: false,
    note: "Times a skill was loaded into a conversation.",
  },
};

export const DIMS: Record<DimId, { label: string; plural: string }> = {
  time: { label: "Time", plural: "periods" },
  team: { label: "Team", plural: "teams" },
  agent: { label: "Agent", plural: "agents" },
  model: { label: "Model", plural: "models" },
  provider: { label: "Provider", plural: "providers" },
  effort: { label: "Reasoning effort", plural: "effort levels" },
  person: { label: "Person", plural: "people" },
  app: { label: "App", plural: "apps" },
  skill: { label: "Skill", plural: "skills" },
  server: { label: "MCP server", plural: "servers" },
  tool: { label: "Tool", plural: "tools" },
  method: { label: "Access method", plural: "access methods" },
  key: { label: "Credential", plural: "credentials" },
  providerKey: { label: "Provider key", plural: "provider keys" },
  pool: { label: "Model pool", plural: "model pools" },
  label: { label: "Label", plural: "label values" },
  source: { label: "Source", plural: "sources" },
  client: { label: "External client", plural: "external clients" },
  agentType: { label: "Agent type", plural: "agent types" },
  invocation: { label: "Invocation", plural: "invocations" },
  parentAgent: { label: "Parent agent", plural: "parent agents" },
  rootAgent: { label: "Root agent", plural: "root agents" },
};

const LLM_METRICS: MetricId[] = [
  "billed",
  "subscription",
  "requests",
  "tokens",
  "cacheRead",
  "cacheWrite",
];

const SUPPORT: Record<DimId, MetricId[]> = {
  time: [...LLM_METRICS, "cacheSavings"],
  team: LLM_METRICS,
  agent: [...LLM_METRICS, "toolCalls", "sessions"],
  model: LLM_METRICS,
  provider: LLM_METRICS,
  effort: LLM_METRICS,
  person: METRIC_IDS.filter((metric) => metric !== "cacheSavings"),
  app: ["billed", "requests", "tokens", "toolCalls", "appRuns"],
  skill: ["tokens", "skillActivations"],
  server: ["toolCalls"],
  tool: ["toolCalls"],
  method: LLM_METRICS,
  key: LLM_METRICS,
  providerKey: LLM_METRICS,
  pool: LLM_METRICS,
  label: LLM_METRICS,
  source: [...AGENT_USAGE_METRICS],
  client: [...AGENT_USAGE_METRICS],
  agentType: [...AGENT_USAGE_METRICS],
  invocation: LLM_METRICS,
  parentAgent: LLM_METRICS,
  rootAgent: LLM_METRICS,
};

export const supports = (group: DimId, metric: MetricId) =>
  SUPPORT[group].includes(metric);

export function splitOptions(metric: MetricId, group: DimId): DimId[] {
  const own = ownSplitOptions(metric, group);
  // Source, external client and agent type come from their own endpoint.
  return [
    ...own,
    ...agentUsageSplits(metric, group).filter((dim) => !own.includes(dim)),
  ];
}

function ownSplitOptions(metric: MetricId, group: DimId): DimId[] {
  if (group === "time") return [];
  if ((AGENT_USAGE_DIMS as readonly DimId[]).includes(group)) return [];
  if (metric === "toolCalls" && group !== "app") {
    const all: DimId[] = ["server", "tool", "person", "agent"];
    return all.filter(
      (d) => d !== group && !(group === "tool" && d === "server"),
    );
  }
  if (group === "app") return ["person"];
  if (group === "skill") return ["person"];
  if (group === "person") {
    if (metric === "appRuns") return ["app"];
    if (metric === "skillActivations") return ["skill"];
  }
  if (LLM_METRICS.includes(metric) && BREAKDOWN_DIMS.includes(group))
    return BREAKDOWN_DIMS.filter((d) => d !== group);
  return [];
}

/** Keep a query valid after one chip changes. */
export function normalize(q: PivotQuery): PivotQuery {
  const group = supports(q.group, q.metric)
    ? q.group
    : (PREFERRED_GROUP[q.metric] ??
      DIM_IDS.find((d) => supports(d, q.metric)) ??
      "person");
  const split =
    q.split !== "none" && splitOptions(q.metric, group).includes(q.split)
      ? q.split
      : "none";
  return { ...q, group, split };
}

/**
 * How an agent's requests came about: on its own run or as a subagent, which
 * agent delegated to it, and which agent started the run. Only the grouped
 * LLM usage endpoint answers these.
 */
const DELEGATION_DIMS: DimId[] = ["invocation", "parentAgent", "rootAgent"];

/** LLM dimensions that combine through GET /api/statistics/llm-usage. */
const BREAKDOWN_DIMS: DimId[] = [
  "team",
  "agent",
  "person",
  "key",
  "provider",
  "model",
  "effort",
  ...DELEGATION_DIMS,
];

const PREFERRED_GROUP: Partial<Record<MetricId, DimId>> = {
  cacheSavings: "time",
  toolCalls: "server",
  sessions: "agent",
  appRuns: "app",
  skillActivations: "skill",
};

// Named "<metric> by <grouping> [and <split>]", the way the controls read.
export const SAVED_VIEWS: { id: string; label: string; q: PivotQuery }[] = [
  {
    id: "spend-model",
    label: "Spend by model",
    q: { metric: "billed", group: "model", split: "none", chart: "bars" },
  },
  {
    id: "team-model",
    label: "Spend by team and model",
    q: { metric: "billed", group: "team", split: "model", chart: "table" },
  },
  {
    id: "keys",
    label: "Spend by credential",
    q: { metric: "billed", group: "key", split: "none", chart: "table" },
  },
  {
    id: "key-provider",
    label: "Spend by credential and provider",
    q: { metric: "billed", group: "key", split: "provider", chart: "table" },
  },
  {
    id: "provider-keys",
    label: "Spend by provider key",
    q: {
      metric: "billed",
      group: "providerKey",
      split: "none",
      chart: "table",
    },
  },
  {
    id: "spend-label",
    label: "Spend by label",
    q: {
      metric: "billed",
      group: "label",
      split: "none",
      chart: "bars",
    },
  },
  {
    id: "sessions-agent",
    label: "Sessions by agent",
    q: { metric: "sessions", group: "agent", split: "none", chart: "bars" },
  },
  {
    id: "sessions-agent-person",
    label: "Sessions by agent and person",
    q: { metric: "sessions", group: "agent", split: "person", chart: "bars" },
  },
  {
    id: "who",
    label: "Tokens by person",
    q: { metric: "tokens", group: "person", split: "none", chart: "lines" },
  },
  {
    id: "agent-person",
    label: "Tokens by agent and person",
    q: { metric: "tokens", group: "agent", split: "person", chart: "bars" },
  },
  {
    id: "subagents",
    label: "Tokens by agent and invocation",
    q: { metric: "tokens", group: "agent", split: "invocation", chart: "bars" },
  },
  {
    id: "subagents-parent",
    label: "Tokens by parent agent and agent",
    q: {
      metric: "tokens",
      group: "parentAgent",
      split: "agent",
      chart: "table",
    },
  },
  {
    id: "root-agent",
    label: "Tokens by root agent and agent",
    q: { metric: "tokens", group: "rootAgent", split: "agent", chart: "bars" },
  },
  {
    id: "cache-model",
    label: "Cache reads by model",
    q: { metric: "cacheRead", group: "model", split: "none", chart: "bars" },
  },
  {
    id: "cache-savings",
    label: "Cache savings over time",
    q: { metric: "cacheSavings", group: "time", split: "none", chart: "lines" },
  },
  {
    id: "tools",
    label: "Tool calls by server and tool",
    q: { metric: "toolCalls", group: "server", split: "tool", chart: "bars" },
  },
  {
    id: "apps",
    label: "App runs by app",
    q: { metric: "appRuns", group: "app", split: "none", chart: "bars" },
  },
  {
    id: "skills",
    label: "Skill activations by skill",
    q: {
      metric: "skillActivations",
      group: "skill",
      split: "none",
      chart: "bars",
    },
  },
];

// ===== formatting =====
export function formatValue(metric: MetricId, v: number) {
  if (METRICS[metric].money) return formatCost(v);
  return v >= 100_000 ? formatCompact(v) : formatInt(v);
}

export function formatCell(metric: MetricId, v: number) {
  if (metric === "cacheSavings") return formatCost(v);
  if (v === 0) return "·";
  if (METRICS[metric].money) {
    if (v >= 1000) return formatCost(v);
    if (v >= 10) return `$${Math.round(v)}`;
    // Two significant digits below a cent, so sub-cent ticks stay apart; the
    // exponent form keeps tiny ones within the chart's axis gutter.
    if (v > 0 && v < 0.0001) return `$${v.toExponential(1)}`;
    return v > 0 && v < 0.01
      ? `$${v.toFixed(1 - Math.floor(Math.log10(v)))}`
      : `$${v.toFixed(2)}`;
  }
  return formatCompact(v);
}

export function bucketFormatter(buckets: string[]) {
  const parse = (b: string) =>
    new Date(b.length === 10 ? `${b}T00:00:00Z` : b).getTime();
  const step =
    buckets.length > 1 ? parse(buckets[1]) - parse(buckets[0]) : 86_400_000;
  const daily = step >= 86_400_000;
  const multipleDays = buckets.some(
    (bucket) =>
      new Date(parse(bucket)).toISOString().slice(0, 10) !==
      new Date(parse(buckets[0])).toISOString().slice(0, 10),
  );
  const fmt = new Intl.DateTimeFormat(
    "en-US",
    daily
      ? { month: "short", day: "numeric", timeZone: "UTC" }
      : {
          ...(multipleDays
            ? { month: "short" as const, day: "numeric" as const }
            : {}),
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "UTC",
        },
  );
  return (b: string) => fmt.format(parse(b));
}

export const TIMEFRAME_LABEL: Record<string, string> = {
  "5m": "last 5 minutes",
  "15m": "last 15 minutes",
  "30m": "last 30 minutes",
  "1h": "last hour",
  "24h": "last 24 hours",
  "7d": "last 7 days",
  "30d": "last 30 days",
  "90d": "last 90 days",
  "12m": "last 12 months",
  all: "all time",
};

export const METHOD_NAMES: Record<string, string> = {
  virtual_key: "Virtual key",
  passthrough_virtual_key: "Passthrough key",
  oauth_client_credentials: "OAuth client credentials",
  oauth_user: "OAuth sign-in",
  jwks: "JWT / JWKS",
  provider_key: "Provider key",
  personal_token: "Personal token",
  internal: "Internal",
  unknown: "Unknown",
};

// ===== cube =====
export type ExtraCol = {
  id: string;
  label: string;
  format: (v: number) => string;
};

export type CubeChild = {
  key: string;
  label: string;
  total: number;
  series: number[];
};

export type CubeRow = {
  limitTarget?: { entityType: "virtual_key"; entityId: string };
  key: string;
  label: string;
  sub?: string;
  tag?: string;
  /** What the tag means, shown on hover. */
  tagHint?: string;
  total: number;
  series: number[];
  hasSeries: boolean;
  extras: Record<string, number>;
  children: CubeChild[];
};

export type Cube = {
  buckets: string[];
  rows: CubeRow[];
  splitKeys: { key: string; label: string; total: number }[];
  extraCols: ExtraCol[];
  api: string;
  isLoading: boolean;
  error?: unknown;
  notice?: string;
  retry: () => void;
  total: number;
  /**
   * Per-bucket totals that count each request once, set when rows overlap
   * (a team admin's teams, where a sub-team's spend also counts toward its
   * parent). The trend and pivot column totals use these over row sums.
   */
  bucketTotals?: number[];
  /**
   * Every metric per group and split, for the CSV export. Set by sources
   * that return them all at once; others export the metric on screen.
   */
  exportTable?: { header: string[]; rows: (string | number)[][] };
};

export function usePivotCube(
  q: PivotQuery,
  timeframe: StatisticsTimeFrame,
  enabled: boolean,
  scope: {
    /** Only this team's requests; answered for the team and time groupings. */
    teamId?: string;
    /** A team admin's view: team rows can overlap, so totals come from costs. */
    teamScoped?: boolean;
  } = {},
): Cube {
  const { teamId, teamScoped = false } = scope;
  // These slices have their own endpoint and cube; the rest stay idle.
  const fromAgentUsage = isAgentUsageQuery(q);
  const agentUsageCube = useAgentUsageCube(
    q,
    timeframe,
    enabled && fromAgentUsage,
  );
  const src = resolveSource(q);
  const on = (kind: Source["kind"]) =>
    enabled && !fromAgentUsage && src.kind === kind;

  // Usage endpoints allow 100 rows per request; the usage hook collects pages.
  const toolArgs = {
    timeframe,
    groupBy: src.kind === "tool" ? src.dims : (["day"] as const).slice(),
    enabled: on("tool"),
    limit: 100,
  };
  const toolQ = useToolCallUsage(toolArgs);
  const appArgs = {
    timeframe,
    groupBy: src.kind === "app" ? src.dims : (["day"] as AppUsageDimension[]),
    enabled: on("app"),
    limit: 100,
  };
  const appCosts =
    src.kind === "app" &&
    q.group === "app" &&
    q.metric === "billed" &&
    q.split === "none";
  const appQ = useAppUsage({
    ...appArgs,
    enabled: appArgs.enabled && !appCosts,
  });
  const appCostQ = useAppCostAttribution({
    timeframe,
    enabled: enabled && appCosts,
  });
  const skillCostQ = useSkillCostAttribution({
    timeframe,
    enabled: on("skill") && q.group === "skill",
  });
  const skillArgs = {
    timeframe,
    groupBy:
      src.kind === "skill" ? src.dims : (["day"] as SkillUsageDimension[]),
    enabled: on("skill"),
    limit: 100,
  };
  const skillQ = useSkillUsage(skillArgs);
  const skillReachQ = useSkillUsage({
    timeframe,
    groupBy: ["skillId"],
    enabled: on("skill") && q.group === "skill",
  });
  const teamQ = useTeamStatistics({ timeframe, teamId, enabled: on("team") });
  const agentQ = useProfileStatistics({ timeframe, enabled: on("agent") });
  const dedupeTeams = teamScoped && src.kind === "team";
  const modelQ = useCostStatistics({
    timeframe,
    teamId,
    enabled: on("model") || on("time") || (on("team") && dedupeTeams),
  });
  const userQ = useUsersForPivot({
    timeframe,
    withModels: src.kind === "user" && src.models,
    sortBy:
      q.metric === "billed"
        ? "billedCost"
        : q.metric === "requests"
          ? "requests"
          : "totalTokens",
    enabled: on("user"),
  });
  const proxyQ = useProxyCostStatistics({
    timeframe,
    limit: 50,
    ...(q.group === "providerKey" ? { includeProviderKeys: "true" } : {}),
    ...(q.group === "pool" ? { includeModelPools: "true" } : {}),
    // Each row's trend comes back with the page instead of one request per row.
    includeGroupTimeSeries: "true",
    enabled: on("proxy") && q.group !== "label",
  });
  const llmQ = useLlmUsage({
    timeframe,
    groupBy: src.kind === "llm" ? src.dims : ["day"],
    model: q.model,
    enabled: on("llm"),
  });
  const providerCatalog = useModelProviderCatalog();
  const labelQ = useProxyLabelCosts({
    timeframe,
    labelKey: q.labelKey,
    includeGroupTimeSeries: "true",
    enabled: on("proxy") && q.group === "label",
  });

  const proxyBy = src.kind === "proxy" ? src.by : null;
  const proxyItems = useMemo((): ProxyItem[] => {
    if (proxyBy === "label") {
      if (!q.labelKey) return [];
      return (labelQ.data?.groups ?? []).map(({ value, ...totals }) => ({
        key: value === null ? "missing" : `value:${value}`,
        label: value ?? "Unassigned (label missing)",
        tag: value === null ? "Label missing" : undefined,
        totals,
      }));
    }
    return proxyBy && proxyQ.data
      ? proxyItemsFor(proxyBy, proxyQ.data, providerCatalog.label)
      : [];
  }, [proxyBy, proxyQ.data, labelQ.data, q.labelKey, providerCatalog]);

  const tf = String(timeframe);
  const cube = useMemo(() => {
    const metric = q.metric;
    const primary =
      src.kind === "tool"
        ? toolQ
        : src.kind === "app"
          ? appCosts
            ? appCostQ
            : appQ
          : src.kind === "skill"
            ? skillQ
            : src.kind === "llm"
              ? llmQ
              : src.kind === "team"
                ? teamQ
                : src.kind === "agent"
                  ? agentQ
                  : src.kind === "model" || src.kind === "time"
                    ? modelQ
                    : src.kind === "user"
                      ? userQ
                      : q.group === "label"
                        ? labelQ
                        : proxyQ;
    const failed = [
      primary,
      ...(src.kind === "skill" && q.group === "skill"
        ? [skillReachQ, skillCostQ]
        : []),
      ...(dedupeTeams ? [modelQ] : []),
    ].find((query) => query.isError);
    const base = {
      api: apiFor(src, tf, q, teamId),
      isLoading: false,
      error: failed?.error,
      retry: () => {
        void primary.refetch();
        if (dedupeTeams) void modelQ.refetch();
        if (src.kind === "skill") {
          void skillReachQ.refetch();
          void skillCostQ.refetch();
        }
      },
    };
    switch (src.kind) {
      case "time": {
        const data = modelQ.data;
        const cacheSavings = q.metric === "cacheSavings";
        const points = cacheSavings
          ? (data?.costSavings.timeSeries ?? []).map((point) => ({
              timestamp: point.timestamp,
              value: point.cacheSavings,
            }))
          : (data?.models ?? []).flatMap((model) =>
              model.timeSeries.map((point) => ({
                timestamp: point.timestamp,
                value: pointValue(metric, point),
              })),
            );
        const facts = points.map((point) => ({
          g: "all",
          gLabel: "All usage",
          b: point.timestamp,
          v: point.value,
        }));
        const total = cacheSavings
          ? (data?.costSavings.totalCacheSavings ?? 0)
          : (data?.models ?? []).reduce(
              (sum, model) =>
                sum +
                (metric === "billed"
                  ? model.cost
                  : metric === "subscription"
                    ? model.timeSeries.reduce(
                        (n, point) => n + pointValue(metric, point),
                        0,
                      )
                    : pointValue(metric, model)),
              0,
            );
        return {
          ...assemble(facts, {
            totals: new Map([["all", total]]),
            meta: new Map([["all", { g: "all", gLabel: "All usage" }]]),
          }),
          ...base,
          isLoading: modelQ.isLoading,
        };
      }
      case "tool": {
        const rows = toolQ.data?.data ?? [];
        const facts: Fact[] = rows.map((r) => {
          const g = toolDimValue(q.group, r);
          const s = q.split !== "none" ? toolDimValue(q.split, r) : null;
          return {
            ...g,

            s: s?.g,
            sLabel: s?.gLabel,
            b: r.day ?? "",
            v: r.calls,
            extra: { errors: r.errors },
          };
        });
        const cube = assemble(facts);
        for (const row of cube.rows) {
          row.extras.errorRate = row.total
            ? (row.extras.errors ?? 0) / row.total
            : 0;
        }
        return {
          ...cube,
          ...base,
          isLoading: toolQ.isLoading,
          extraCols: [
            { id: "errors", label: "Errors", format: formatInt },
            {
              id: "errorRate",
              label: "Error rate",
              format: (v: number) => `${(v * 100).toFixed(1)}%`,
            },
          ],
        };
      }
      case "app": {
        if (appCosts) {
          const rows = appCostQ.data?.data ?? [];
          const facts: Fact[] = rows.map((row) => ({
            g: row.appId,
            gLabel: row.appName,
            gSub: row.authorName ?? undefined,
            gTag: !row.hasBuildSession
              ? "No recorded build session"
              : row.buildSessionAppCount > 1
                ? `Shared build session · ${row.buildSessionAppCount} apps`
                : undefined,
            b: "",
            v: row.buildCost + row.runtimeCost,
            extra: {
              build: row.hasBuildSession ? row.buildCost : -1,
              runtime: row.runtimeCost,
              chat: row.estimatedChatEquivalentCost,
              savings: row.estimatedNetSavings,
            },
          }));
          return {
            ...assemble(facts),
            ...base,
            api: `GET /api/statistics/apps?timeframe=${tf}`,
            isLoading: appCostQ.isLoading,
            notice: `Build cost belongs to the authoring session and may be shared by several apps. Runtime cost is the app's own inference. Chat-equivalent estimates use the measured average of ${formatCost(appCostQ.data?.chatBaselineCostPerSession ?? 0)} across ${appCostQ.data?.chatBaselineSessions ?? 0} chat sessions.`,
            extraCols: [
              {
                id: "build",
                label: "Build spend",
                format: (value) => (value < 0 ? "—" : formatCost(value)),
              },
              { id: "runtime", label: "Runtime spend", format: formatCost },
              {
                id: "chat",
                label: "Chat-equivalent estimate",
                format: formatCost,
              },
              {
                id: "savings",
                label: "Estimated net savings",
                format: formatCost,
              },
            ],
          };
        }
        const rows = appQ.data?.data ?? [];
        const pick = (r: (typeof rows)[number]) =>
          metric === "billed"
            ? r.billedCost
            : metric === "requests"
              ? r.llmRequests
              : metric === "tokens"
                ? r.totalTokens
                : metric === "toolCalls"
                  ? r.toolCalls
                  : r.runs;
        const facts: Fact[] = rows.map((r) => {
          const isApp = q.group === "app";
          return {
            g: (isApp ? r.appId : r.userId) ?? "?",
            gLabel: (isApp ? r.appName : r.userName) ?? "Unknown",
            s:
              q.split === "none"
                ? undefined
                : ((isApp ? r.userId : r.appId) ?? undefined),
            sLabel:
              q.split === "none"
                ? undefined
                : ((isApp ? r.userName : r.appName) ?? "Unknown"),
            b: r.day ?? "",
            v: pick(r),
          };
        });
        return { ...assemble(facts), ...base, isLoading: appQ.isLoading };
      }
      case "skill": {
        const rows = skillQ.data?.data ?? [];
        const reach = new Map(
          (skillReachQ.data?.data ?? []).map((r) => [r.skillId, r.users]),
        );
        const facts: Fact[] = rows.map((r) => {
          const isSkill = q.group === "skill";
          return {
            g: (isSkill ? r.skillId : r.userId) ?? "?",
            gLabel: (isSkill ? r.skillName : r.userName) ?? "Unknown",
            s:
              q.split === "none"
                ? undefined
                : ((isSkill ? r.userId : r.skillId) ?? undefined),
            sLabel:
              q.split === "none"
                ? undefined
                : ((isSkill ? r.userName : r.skillName) ?? "Unknown"),
            b: r.day ?? "",
            v: metric === "tokens" ? r.contextTokens : r.activations,
          };
        });
        const cube = assemble(facts);
        if (q.group === "skill") {
          const attribution = new Map(
            (skillCostQ.data?.data ?? []).map((row) => [row.skillId, row]),
          );
          for (const row of cube.rows) {
            row.extras.people = reach.get(row.key) ?? 0;
            const context = attribution.get(row.key);
            if (context) {
              row.extras.turnSpend = context.attributedCost;
              row.extras.turnRequests = context.attributedRequests;
              if (context.measuredActivations < context.activations)
                row.tag = `${context.measuredActivations} of ${context.activations} context measurements`;
            }
          }
        }
        return {
          ...cube,
          ...base,
          isLoading:
            skillQ.isLoading || (q.group === "skill" && skillCostQ.isLoading),
          notice:
            q.group === "skill"
              ? "Context tokens measure the skill's injected content. Attributed turn spend covers entire turns and can overlap with other skills; it is not an exclusive skill cost. The attribution source is GET /api/statistics/skills."
              : undefined,
          extraCols:
            q.group === "skill"
              ? [
                  { id: "people", label: "People", format: formatInt },
                  {
                    id: "turnSpend",
                    label: "Attributed turn spend",
                    format: formatCost,
                  },
                  {
                    id: "turnRequests",
                    label: "Attributed requests",
                    format: formatInt,
                  },
                ]
              : [],
        };
      }
      case "llm": {
        const rows = llmQ.data?.data ?? [];
        const describe = (dim: DimId | SplitId, row: LlmUsageRow) =>
          llmDimValue(dim, row, providerCatalog.label);
        const facts: Fact[] = rows.map((row) => {
          const g = describe(q.group, row);
          const s = q.split === "none" ? null : describe(q.split, row);
          return {
            ...g,
            s: s?.g,
            sLabel: s?.gLabel,
            b: row.day ?? "",
            v: pointValue(metric, row),
          };
        });
        return {
          ...assemble(facts),
          ...base,
          isLoading: llmQ.isLoading,
          exportTable: llmExportTable(rows, q, describe),
        };
      }
      case "team":
      case "agent":
      case "model": {
        const list =
          src.kind === "team"
            ? (teamQ.data ?? []).map((t) => ({
                key: t.teamId,
                label: t.teamName,
                sub: `${t.members} ${t.members === 1 ? "member" : "members"}`,
                series: t.timeSeries,
                totals: t,
              }))
            : src.kind === "agent"
              ? (agentQ.data ?? []).map((a) => ({
                  key: a.agentId,
                  label: a.agentName,
                  sub: a.teamName,
                  series: a.timeSeries,
                  totals: a,
                }))
              : (modelQ.data?.models ?? []).map((m) => ({
                  key: m.model,
                  label: m.model,
                  sub: undefined,
                  series: m.timeSeries,
                  totals: m,
                }));
        const facts: Fact[] = list.flatMap((item) =>
          item.series.map((p) => ({
            g: item.key,
            gLabel: item.label,
            gSub: item.sub,
            b: p.timestamp,
            v: pointValue(metric, p),
          })),
        );
        const totals = new Map(
          list.map((item) => [
            item.key,
            metric === "billed"
              ? item.totals.cost
              : metric === "subscription"
                ? item.series.reduce(
                    (total, point) => total + pointValue(metric, point),
                    0,
                  )
                : pointValue(metric, item.totals),
          ]),
        );
        const meta = new Map(
          list.map((item) => [
            item.key,
            { g: item.key, gLabel: item.label, gSub: item.sub },
          ]),
        );
        const loading =
          src.kind === "team"
            ? teamQ.isLoading || (dedupeTeams && modelQ.isLoading)
            : src.kind === "agent"
              ? agentQ.isLoading
              : modelQ.isLoading;
        const cube = { ...assemble(facts, { totals, meta }), ...base };
        if (!dedupeTeams) return { ...cube, isLoading: loading };
        // Without the scope's costs, the overlapping rows have no honest
        // total: keep loading, or show the error (the failed list has it).
        if (!modelQ.data)
          return { ...cube, total: 0, isLoading: !modelQ.isError };
        // A sub-team's spend also counts toward its parent team, as it does
        // for spend limits, so these rows overlap. The scope's per-model
        // costs count each request once: the total, trend and column totals
        // come from them.
        const scoped = modelQ.data.models;
        const byBucket = new Map<string, number>();
        for (const m of scoped)
          for (const p of m.timeSeries)
            byBucket.set(
              p.timestamp,
              (byBucket.get(p.timestamp) ?? 0) + pointValue(metric, p),
            );
        return {
          ...cube,
          isLoading: loading,
          total: scoped.reduce(
            (sum, m) =>
              sum +
              (metric === "billed"
                ? m.cost
                : metric === "subscription"
                  ? m.timeSeries.reduce((t, p) => t + pointValue(metric, p), 0)
                  : pointValue(metric, m)),
            0,
          ),
          bucketTotals: cube.buckets.map((b) => byBucket.get(b) ?? 0),
          notice:
            cube.notice ??
            (teamId
              ? undefined
              : "A sub-team's spend also counts toward its parent team, as it does for spend limits, so rows can add up to more than the total."),
        };
      }
      case "user": {
        const facts: Fact[] = (userQ.data?.data ?? []).flatMap((u) =>
          src.models
            ? (u.models ?? []).flatMap((m) =>
                (m.timeSeries?.length
                  ? m.timeSeries
                  : [{ ...m, timestamp: "" }]
                ).map((p) => ({
                  g: u.userId,
                  gLabel: u.userName,
                  gSub: u.userEmail,
                  gTag: subscriptionTag(u),
                  s: m.model,
                  sLabel: m.model,
                  b: p.timestamp,
                  v: pointValue(metric, p),
                })),
              )
            : (u.timeSeries?.length
                ? u.timeSeries
                : [{ ...u, timestamp: "" }]
              ).map((p) => ({
                g: u.userId,
                gLabel: u.userName,
                gSub: u.userEmail,
                gTag: subscriptionTag(u),
                b: p.timestamp,
                v: pointValue(metric, p),
              })),
        );
        return { ...assemble(facts), ...base, isLoading: userQ.isLoading };
      }
      case "proxy": {
        const facts: Fact[] = [];
        const totals = new Map<string, number>();
        const meta = new Map<string, Omit<Fact, "b" | "v">>();
        const failedOver = new Map<string, number>();
        for (const item of proxyItems) {
          totals.set(item.key, pointValue(metric, item.totals));
          failedOver.set(item.key, item.totals.failedOverAttempts);
          meta.set(item.key, {
            g: item.key,
            gLabel: item.label,
            gSub: item.sub,
            gTag: item.tag,
            limitTarget: item.limitTarget,
          });
          for (const p of item.totals.timeSeries ?? []) {
            facts.push({
              g: item.key,
              gLabel: item.label,
              gSub: item.sub,
              gTag: item.tag,
              limitTarget: item.limitTarget,
              b: p.timestamp,
              v: pointValue(metric, p),
            });
          }
        }
        const cube = assemble(facts, { totals, meta });
        // A pool that failed over wrote one request per attempt; show how
        // many of the requests were attempts the client never saw.
        const showFailedOver =
          metric === "requests" &&
          proxyItems.some((item) => item.totals.failedOverAttempts > 0);
        if (showFailedOver) {
          for (const row of cube.rows) {
            row.extras.failedOver = failedOver.get(row.key) ?? 0;
          }
        }
        return {
          ...cube,
          ...base,
          extraCols: showFailedOver
            ? [{ id: "failedOver", label: "Failed over", format: formatInt }]
            : [],
          isLoading: primary.isLoading,
        };
      }
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- lists the query fields the cube reads; the query objects themselves change on every render
  }, [
    q.metric,
    q.group,
    q.split,
    q.labelKey,
    labelQ.data,
    labelQ.error,
    labelQ.isLoading,
    tf,
    src.kind,
    toolQ.error,
    toolQ.data,
    toolQ.isLoading,
    appCosts,
    appCostQ.data,
    appCostQ.error,
    appCostQ.isLoading,
    skillCostQ.data,
    skillCostQ.error,
    skillCostQ.isLoading,
    appQ.error,
    appQ.data,
    appQ.isLoading,
    skillQ.error,
    skillQ.data,
    skillQ.isLoading,
    skillReachQ.error,
    skillReachQ.data,
    teamQ.error,
    teamQ.data,
    teamQ.isLoading,
    agentQ.error,
    agentQ.data,
    agentQ.isLoading,
    modelQ.error,
    modelQ.data,
    modelQ.isLoading,
    userQ.error,
    userQ.data,
    userQ.isLoading,
    proxyQ.error,
    proxyQ.data,
    proxyQ.isLoading,
    proxyItems,
    teamId,
    dedupeTeams,
    llmQ.data,
    llmQ.error,
    llmQ.isLoading,
    providerCatalog,
  ]);
  return fromAgentUsage ? agentUsageCube : cube;
}

// ===== internals =====
type Source =
  | { kind: "tool"; dims: ToolCallUsageDimension[] }
  | { kind: "app"; dims: AppUsageDimension[] }
  | { kind: "skill"; dims: SkillUsageDimension[] }
  | { kind: "time" }
  | { kind: "team" }
  | { kind: "agent" }
  | { kind: "model" }
  | { kind: "user"; models: boolean }
  | { kind: "llm"; dims: LlmUsageDimension[] }
  | { kind: "proxy"; by: ProxyGroup };

function resolveSource(q: PivotQuery): Source {
  const split = q.split === "none" ? null : q.split;
  if (q.group === "time") return { kind: "time" };
  if (q.metric === "toolCalls" && q.group !== "app") {
    const dims = new Set<ToolCallUsageDimension>(["day"]);
    for (const d of [q.group, split]) {
      if (d === "server") dims.add("mcpServerName");
      if (d === "tool") {
        dims.add("mcpServerName");
        dims.add("toolName");
      }
      if (d === "person") dims.add("userId");
      if (d === "agent") dims.add("agentId");
    }
    return { kind: "tool", dims: [...dims] };
  }
  if (q.group === "app" || q.metric === "appRuns") {
    const dims: AppUsageDimension[] = ["day"];
    for (const d of [q.group, split]) {
      if (d === "app") dims.push("appId");
      if (d === "person") dims.push("userId");
    }
    return { kind: "app", dims };
  }
  if (q.group === "skill" || q.metric === "skillActivations") {
    const dims: SkillUsageDimension[] = ["day"];
    for (const d of [q.group, split]) {
      if (d === "skill") dims.push("skillId");
      if (d === "person") dims.push("userId");
    }
    return { kind: "skill", dims };
  }
  // A provider, a reasoning effort or a delegation slice, or a team, agent,
  // person, credential or model broken down by another of them, comes from
  // the grouped LLM usage endpoint. People by model keep the per-person
  // endpoint, which answers it on its own.
  if (
    LLM_METRICS.includes(q.metric) &&
    (q.group === "provider" ||
      q.group === "effort" ||
      DELEGATION_DIMS.includes(q.group) ||
      (BREAKDOWN_DIMS.includes(q.group) &&
        split !== null &&
        BREAKDOWN_DIMS.includes(split) &&
        !(q.group === "person" && split === "model")))
  ) {
    const dims: LlmUsageDimension[] = ["day"];
    for (const d of [q.group, split]) {
      if (d === "team") dims.push("teamId");
      if (d === "agent") dims.push("agentId");
      if (d === "person") dims.push("userId");
      if (d === "key") dims.push("credentialId");
      if (d === "provider") dims.push("provider");
      if (d === "model") dims.push("model");
      if (d === "effort") dims.push("reasoningEffort");
      if (d === "invocation") dims.push("invocation");
      if (d === "parentAgent") dims.push("parentAgentId");
      if (d === "rootAgent") dims.push("rootAgentId");
    }
    return { kind: "llm", dims };
  }
  if (q.group === "team") return { kind: "team" };
  if (q.group === "agent") return { kind: "agent" };
  if (q.group === "model") return { kind: "model" };
  if (
    q.group === "method" ||
    q.group === "key" ||
    q.group === "providerKey" ||
    q.group === "pool" ||
    q.group === "label"
  )
    return { kind: "proxy", by: q.group };
  return { kind: "user", models: split === "model" };
}

function apiFor(src: Source, tf: string, q: PivotQuery, teamId?: string) {
  const team = teamId ? `&teamId=${encodeURIComponent(teamId)}` : "";
  switch (src.kind) {
    case "tool":
      return `GET /api/statistics/mcp-tool-calls?groupBy=${src.dims.join(",")}&timeframe=${tf}`;
    case "app":
      return `GET /api/statistics/app-usage?groupBy=${src.dims.join(",")}&timeframe=${tf}`;
    case "skill":
      return `GET /api/statistics/skill-usage?groupBy=${src.dims.join(",")}&timeframe=${tf}`;
    case "llm":
      return `GET /api/statistics/llm-usage?groupBy=${src.dims.join(",")}&timeframe=${tf}${q.model ? `&model=${encodeURIComponent(q.model)}` : ""}`;
    case "team":
      return `GET /api/statistics/teams?timeframe=${tf}${team}`;
    case "agent":
      return `GET /api/statistics/agents?timeframe=${tf}`;
    case "time":
    case "model":
      return `GET /api/statistics/costs?timeframe=${tf}${team}`;
    case "user":
      return `GET /api/statistics/users?includeTimeSeries=true${src.models ? "&includeModels=true&includeModelTimeSeries=true" : ""}&timeframe=${tf}`;
    case "proxy":
      if (q.group === "label")
        return q.labelKey
          ? `GET /api/statistics/llm-proxy?timeframe=${tf}&labelKey=${encodeURIComponent(q.labelKey)}`
          : `GET /api/statistics/llm-proxy?timeframe=${tf}&includeLabelKeys=true`;
      if (q.group === "providerKey")
        return `GET /api/statistics/llm-proxy?timeframe=${tf}&includeProviderKeys=true`;
      if (q.group === "pool")
        return `GET /api/statistics/llm-proxy?timeframe=${tf}&includeModelPools=true`;
      return `GET /api/statistics/llm-proxy?timeframe=${tf}${q.group === "key" ? "&credentialId={id}" : "&authMethod={method}"}`;
  }
}

type Fact = {
  limitTarget?: CubeRow["limitTarget"];
  g: string;
  gLabel: string;
  gSub?: string;
  gTag?: string;
  s?: string;
  sLabel?: string;
  b: string;
  v: number;
  extra?: Record<string, number>;
};

type SeriesPointLike = {
  totalTokens?: number;
  value?: number;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  billedCost?: number;
  subscriptionCost?: number;
};

function pointValue(metric: MetricId, p: SeriesPointLike) {
  switch (metric) {
    case "billed":
      return p.billedCost ?? p.value ?? 0;
    case "subscription":
      return p.subscriptionCost ?? 0;
    case "requests":
      return p.requests ?? 0;
    case "cacheRead":
      return p.cacheReadTokens ?? 0;
    case "cacheWrite":
      return p.cacheWriteTokens ?? 0;
    case "tokens":
      return p.totalTokens ?? 0;
    default:
      return 0;
  }
}

function toolDimValue(
  dim: DimId | SplitId,
  r: {
    mcpServerName?: string;
    toolName?: string | null;
    userId?: string | null;
    userName?: string | null;
    agentId?: string | null;
    agentName?: string | null;
  },
): { g: string; gLabel: string; gSub?: string } {
  switch (dim) {
    case "server":
      return { g: r.mcpServerName ?? "?", gLabel: r.mcpServerName ?? "?" };
    case "tool":
      return {
        g: `${r.mcpServerName}/${r.toolName}`,
        gLabel: r.toolName ?? "?",
        gSub: r.mcpServerName,
      };
    case "person":
      return { g: r.userId ?? "?", gLabel: r.userName ?? "Unknown" };
    default:
      return { g: r.agentId ?? "?", gLabel: r.agentName ?? "Unknown" };
  }
}

function assemble(
  facts: Fact[],
  opts: {
    totals?: Map<string, number>;
    meta?: Map<string, Omit<Fact, "b" | "v">>;
  } = {},
): Omit<Cube, "api" | "isLoading" | "extraCols" | "error" | "retry"> & {
  extraCols: ExtraCol[];
} {
  const buckets = [...new Set(facts.map((f) => f.b).filter(Boolean))].sort();
  const idx = new Map(buckets.map((b, i) => [b, i]));
  type Acc = CubeRow & { childMap: Map<string, CubeChild> };
  const rows = new Map<string, Acc>();
  const splitTotals = new Map<
    string,
    { key: string; label: string; total: number }
  >();
  const ensure = (m: Omit<Fact, "b" | "v">) => {
    let row = rows.get(m.g);
    if (!row) {
      row = {
        key: m.g,
        label: m.gLabel,
        sub: m.gSub,
        tag: m.gTag,
        limitTarget: m.limitTarget,
        total: 0,
        series: buckets.map(() => 0),
        hasSeries: false,
        extras: {},
        children: [],
        childMap: new Map(),
      };
      rows.set(m.g, row);
    }
    return row;
  };
  for (const f of facts) {
    const row = ensure(f);
    const i = idx.get(f.b);
    if (i !== undefined) row.series[i] += f.v;
    row.total += f.v;
    row.hasSeries ||= i !== undefined;
    for (const [k, v] of Object.entries(f.extra ?? {}))
      row.extras[k] = (row.extras[k] ?? 0) + v;
    if (f.s !== undefined) {
      let child = row.childMap.get(f.s);
      if (!child) {
        child = {
          key: f.s,
          label: f.sLabel ?? f.s,
          total: 0,
          series: buckets.map(() => 0),
        };
        row.childMap.set(f.s, child);
      }
      if (i !== undefined) child.series[i] += f.v;
      child.total += f.v;
      const st = splitTotals.get(f.s) ?? {
        key: f.s,
        label: f.sLabel ?? f.s,
        total: 0,
      };
      st.total += f.v;
      splitTotals.set(f.s, st);
    }
  }
  for (const [, m] of opts.meta ?? new Map()) ensure(m);
  for (const [k, total] of opts.totals ?? new Map()) {
    const row = rows.get(k);
    if (row) row.total = total;
  }
  const out: CubeRow[] = [...rows.values()]
    .map(({ childMap, ...row }) => ({
      ...row,
      children: [...childMap.values()].sort((a, b) => b.total - a.total),
    }))
    .filter((r) => r.total > 0 || r.hasSeries || r.tag || opts.meta?.has(r.key))
    .sort((a, b) => b.total - a.total);
  return {
    buckets,
    rows: out,
    splitKeys: [...splitTotals.values()].sort((a, b) => b.total - a.total),
    extraCols: [],
    total: out.reduce((a, r) => a + r.total, 0),
  };
}

type ProxyData = archestraApiTypes.GetProxyCostStatisticsResponses["200"];
type ProxyGroup = "method" | "key" | "providerKey" | "pool" | "label";
/** One row of a proxy breakdown, with its trend when the page carried one. */
type ProxyItem = {
  key: string;
  label: string;
  sub?: string;
  tag?: string;
  limitTarget?: CubeRow["limitTarget"];
  totals: Omit<ProxyData["methods"][number], "authMethod">;
};

function proxyItemsFor(
  by: Exclude<ProxyGroup, "label">,
  data: ProxyData,
  providerLabel: (provider: SupportedProvider) => string,
): ProxyItem[] {
  if (by === "providerKey") {
    return (data.providerKeys ?? []).map((k) => ({
      key: k.providerApiKeyId ?? "none",
      label:
        k.providerApiKeyName ??
        (k.providerApiKeyId ? "Deleted provider key" : "No provider key"),
      sub: k.providerApiKeyId
        ? `ID ${k.providerApiKeyId}`
        : "The caller's own key, or a call from before keys were recorded",
      tag: k.provider
        ? providerLabel(k.provider as SupportedProvider)
        : undefined,
      totals: k,
    }));
  }
  if (by === "pool") {
    return (data.modelPools ?? []).map((p) => ({
      key: p.modelPoolId ?? "none",
      label: p.modelPoolName ?? (p.modelPoolId ? "Deleted pool" : "Not pooled"),
      sub: p.modelPoolId ? `ID ${p.modelPoolId}` : undefined,
      totals: p,
    }));
  }
  if (by === "method") {
    return data.methods.map((m) => ({
      key: m.authMethod,
      label: METHOD_NAMES[m.authMethod] ?? m.authMethod,
      totals: m,
    }));
  }
  return data.credentials.map((c, i) => {
    const method = METHOD_NAMES[c.authMethod] ?? c.authMethod;
    return {
      key: c.credentialId ?? `${c.authMethod}#${i}`,
      limitTarget:
        c.credentialId &&
        (c.authMethod === "virtual_key" ||
          c.authMethod === "passthrough_virtual_key")
          ? { entityType: "virtual_key" as const, entityId: c.credentialId }
          : undefined,
      label: c.credentialName ?? method,
      sub: c.credentialId
        ? `ID ${c.credentialId}`
        : "No individual credential identifier recorded",
      tag: method,
      totals: c,
    };
  });
}

type LlmUsageRow =
  archestraApiTypes.GetLlmUsageResponses["200"]["data"][number];

function llmDimValue(
  dim: DimId | SplitId,
  row: LlmUsageRow,
  providerLabel: (provider: SupportedProvider) => string,
): Omit<Fact, "b" | "v"> {
  switch (dim) {
    case "team":
      return { g: row.teamId ?? "?", gLabel: row.teamName ?? "Unknown team" };
    case "agent":
      return {
        g: row.agentId ?? "?",
        gLabel: row.agentName ?? "Unknown agent",
      };
    case "person":
      return row.userId
        ? { g: row.userId, gLabel: row.userName ?? "Unknown" }
        : { g: "unattributed", gLabel: "No person recorded" };
    case "provider":
      return {
        g: row.provider ?? "?",
        gLabel: row.provider
          ? providerLabel(row.provider as SupportedProvider)
          : "Unknown",
      };
    case "key": {
      const method = row.authMethod ?? "unknown";
      const methodName = METHOD_NAMES[method] ?? method;
      return {
        g: row.credentialId ?? method,
        gLabel: row.credentialName ?? methodName,
        gSub: row.credentialId ? `ID ${row.credentialId}` : undefined,
        gTag: methodName,
        limitTarget:
          row.credentialId &&
          (method === "virtual_key" || method === "passthrough_virtual_key")
            ? { entityType: "virtual_key", entityId: row.credentialId }
            : undefined,
      };
    }
    case "effort":
      return reasoningEffortValue(row.reasoningEffort);
    case "invocation":
      return row.invocation === "delegated"
        ? {
            g: "delegated",
            gLabel: "Delegated",
            gSub: "Requests agents made as subagents of another agent",
          }
        : {
            g: "direct",
            gLabel: "Direct",
            gSub: "Requests not made on another agent's behalf",
          };
    case "parentAgent":
      return row.parentAgentId
        ? {
            g: row.parentAgentId,
            gLabel: row.parentAgentName ?? "Deleted agent",
          }
        : {
            g: "direct",
            gLabel: "Not delegated",
            gSub: "Requests no agent delegated",
          };
    case "rootAgent":
      return {
        g: row.rootAgentId ?? "?",
        gLabel: row.rootAgentName ?? "Deleted agent",
      };
    default:
      return { g: row.model ?? "?", gLabel: row.model ?? "Unknown" };
  }
}

/**
 * A reasoning effort as recorded: the provider's own level name, the model's
 * default when the request set none, or nothing recorded (older requests).
 */
function reasoningEffortValue(
  effort: string | null | undefined,
): Pick<Fact, "g" | "gLabel" | "gSub"> {
  if (!effort)
    return {
      g: UNRECORDED_REASONING_EFFORT,
      gLabel: "Not recorded",
      gSub: "Requests from before reasoning effort was recorded",
    };
  if (effort === DEFAULT_REASONING_EFFORT)
    return {
      g: effort,
      gLabel: "Model default",
      gSub: "The request set no reasoning effort",
    };
  return { g: effort, gLabel: effort };
}

/** One line per group and split, summed over days, with every metric. */
function llmExportTable(
  rows: LlmUsageRow[],
  q: PivotQuery,
  describe: (dim: DimId | SplitId, row: LlmUsageRow) => Omit<Fact, "b" | "v">,
): NonNullable<Cube["exportTable"]> {
  const dims = (q.split === "none" ? [q.group] : [q.group, q.split]).map(
    (d) => d as DimId,
  );
  const sums = new Map<string, { labels: string[]; values: number[] }>();
  for (const row of rows) {
    const parts = dims.map((d) => describe(d, row));
    const id = parts.map((p) => p.g).join("\u0000");
    const entry = sums.get(id) ?? {
      labels: parts.flatMap((p, i) =>
        dims[i] === "key"
          ? [p.gLabel, p.gTag ?? "", row.credentialId ?? ""]
          : [p.gLabel],
      ),
      values: EXPORT_METRICS.map(() => 0),
    };
    EXPORT_METRICS.forEach(([, field], i) => {
      entry.values[i] += row[field];
    });
    sums.set(id, entry);
  }
  return {
    header: [
      ...dims.flatMap((d) =>
        d === "key"
          ? [DIMS.key.label, "Access method", "Credential ID"]
          : [DIMS[d].label],
      ),
      ...EXPORT_METRICS.map(([label]) => label),
    ],
    rows: [...sums.values()]
      .sort((a, b) => b.values[EXPORT_BILLED] - a.values[EXPORT_BILLED])
      .map((entry) => [...entry.labels, ...entry.values]),
  };
}

const EXPORT_METRICS = [
  ["Requests", "requests"],
  ["Input tokens", "inputTokens"],
  ["Output tokens", "outputTokens"],
  ["Cache read tokens", "cacheReadTokens"],
  ["Cache write tokens", "cacheWriteTokens"],
  ["Total tokens", "totalTokens"],
  ["Billed spend (USD)", "billedCost"],
  ["Subscription estimate (USD)", "subscriptionCost"],
] as const satisfies readonly (readonly [string, keyof LlmUsageRow])[];
const EXPORT_BILLED = EXPORT_METRICS.findIndex(
  ([, field]) => field === "billedCost",
);

function useUsersForPivot({
  timeframe,
  withModels,
  sortBy,
  enabled,
}: {
  timeframe: StatisticsTimeFrame;
  withModels: boolean;
  sortBy: "billedCost" | "requests" | "totalTokens";
  enabled: boolean;
}) {
  return useUserUsageWithSeries({
    timeframe,
    includeModels: withModels,
    sortBy,
    enabled,
  });
}

/**
 * Marks a person whose requests a subscription covered, counted by request
 * rather than by cost: a subscription model with no price costs nothing, and
 * one metered request must not hide the rest.
 */
function subscriptionTag(u: {
  requests: number;
  subscriptionRequests: number;
}): string | undefined {
  if (!(u.subscriptionRequests > 0)) return undefined;
  return u.subscriptionRequests >= u.requests
    ? "Subscription usage"
    : "Subscription + metered";
}
