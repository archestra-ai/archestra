"use client";

import type { StatisticsTimeFrame } from "@archestra/shared";
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { useProxyLabelKeys } from "@/lib/proxy-label-costs.query";
import { useAgentUsageTiles } from "./agent-usage.query";
import {
  DIM_IDS,
  DIMS,
  type DimId,
  METRIC_IDS,
  METRICS,
  normalize,
  type PivotQuery,
  SAVED_VIEWS,
  type SplitId,
  splitOptions,
  supports,
  usePivotCube,
} from "./cost-explorer-data";
import { csvFilename } from "./cost-explorer-parts";
import { useCostStatistics, useKpis } from "./cost-explorer.query";
import { getCostLimitsLabel, getCostLimitsLink } from "./cost-limit-link";
import {
  decodeCostExplorer,
  EXPLORER_URL_KEYS,
  encodeCostExplorer,
} from "./explorer-url-state";
import { useModelUsageCube } from "./model-usage.query";
import { useExplorerUrlState } from "./use-explorer-url-state";
import { useResponsiveChart } from "./use-responsive-chart";

/**
 * The Usage explorer's state and data, shared by the page and its redesign
 * under /next: the query in the URL (metric, grouping, split, model
 * drill-down, rows compared in the chart, table view), what a team admin
 * without organization cost access may see, the cube that answers the
 * query, the headline figures and what each control offers.
 */
export function useCostExplorer({
  timeframe,
  enabled,
}: {
  timeframe: StatisticsTimeFrame;
  enabled: boolean;
}) {
  const { data: canReadApps } = useHasPermissions({ app: ["read"] });
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  const limitsAccess = useTeamLimitAccess();
  const { data: canReadCosts, isPending: isCostAccessPending } =
    useHasPermissions({ usage: ["read"] });
  // Without organization cost access, a team admin sees only their teams'
  // requests, which the backend scopes for the team and cost endpoints.
  const teamScoped =
    !isCostAccessPending && !canReadCosts && limitsAccess.isTeamAdmin;
  const [teamId, setTeamId] = useState<string>();
  const ready = enabled && !isCostAccessPending;
  const canGroup = (group: DimId) =>
    (!teamScoped || TEAM_SCOPED_GROUPS.includes(group)) &&
    (group !== "app" || !!canReadApps) &&
    (group !== "skill" || !!canReadSkills);
  const [explorer, setExplorer] = useExplorerUrlState({
    keys: EXPLORER_URL_KEYS,
    decode: decodeCostExplorer,
    encode: encodeCostExplorer,
    timeframe,
  });
  const { focus, view, pivotCols } = explorer;
  // A shared link may name a grouping, breakdown or model drill-down a team
  // admin cannot read (breakdowns come from the organization-wide usage
  // endpoint); fall back to spend by model, or drop the breakdown.
  // Team-scoped sources carry no subscription estimate per team or model,
  // so a team admin explores billed spend; the KPI still shows the estimate.
  const scopeQuery = (raw: PivotQuery): PivotQuery =>
    !teamScoped
      ? raw
      : raw.metric === "subscription"
        ? scopeQuery({ ...raw, metric: "billed" })
        : !canGroup(raw.group) || raw.model
          ? {
              ...raw,
              metric: supports("model", raw.metric) ? raw.metric : "billed",
              group: "model",
              split: "none",
              model: undefined,
            }
          : raw.split !== "none"
            ? { ...raw, split: "none" }
            : raw;
  const query = scopeQuery(explorer.query);
  // Controls change the query on screen, never a hidden grouping or model
  // filter that would force the fallback again.
  const scopeQueryRef = useRef(scopeQuery);
  scopeQueryRef.current = scopeQuery;
  const setQ = useCallback(
    (value: SetStateAction<PivotQuery>) =>
      setExplorer("query", (previous) => {
        const shown = scopeQueryRef.current(previous);
        return typeof value === "function" ? value(shown) : value;
      }),
    [setExplorer],
  );
  const setFocus = useCallback(
    (value: SetStateAction<Set<string>>) => setExplorer("focus", value),
    [setExplorer],
  );
  const setView = (value: SetStateAction<"summary" | "pivot">) =>
    setExplorer("view", value);
  const setPivotCols = (value: SetStateAction<"days" | "split">) =>
    setExplorer("pivotCols", value);

  const labelKeys = useProxyLabelKeys({
    timeframe,
    enabled: ready && query.group === "label",
  });
  const labelKey = labelKeys.data?.includes(query.labelKey ?? "")
    ? query.labelKey
    : labelKeys.data?.[0];
  const q = { ...query, labelKey };
  const [chart, setChart] = useResponsiveChart(
    q.chart,
    explorer.mobileChart,
    (chart) => setQ((previous) => ({ ...previous, chart })),
    (chart) => setExplorer("mobileChart", chart),
  );
  useEffect(() => {
    if (
      query.group !== "label" ||
      !labelKeys.isSuccess ||
      query.labelKey === labelKey
    )
      return;
    setQ((previous) => ({ ...previous, labelKey }));
    setFocus(new Set());
  }, [
    query.group,
    query.labelKey,
    labelKey,
    labelKeys.isSuccess,
    setQ,
    setFocus,
  ]);
  const kpis = useKpis({ timeframe, teamId, enabled: ready });
  // A model's usage split by reasoning effort comes from the grouped LLM
  // usage endpoint, filtered to the model; the rest of a model drill-down
  // from the per-model endpoint.
  const modelByEffort = !!q.model && q.split === "effort";
  const allModelsCube = usePivotCube(
    q,
    timeframe,
    ready && (!q.model || modelByEffort),
    { teamId, teamScoped },
  );
  const modelCube = useModelUsageCube({
    model: modelByEffort ? undefined : q.model,
    group: q.group === "key" || q.group === "agent" ? q.group : "person",
    metric: q.metric,
    timeframe,
  });
  const cube = q.model && !modelByEffort ? modelCube : allModelsCube;
  const drilldown = (model: string) => {
    setQ((previous) => ({
      ...previous,
      model,
      group: "person",
      split: "none",
    }));
    setFocus(new Set());
    setView("summary");
  };
  const clearModel = () => {
    setQ((previous) => ({
      ...previous,
      model: undefined,
      group: "model",
      split: "none",
    }));
    setFocus(new Set());
  };

  // Sessions, tool calls and active agents come from the agent usage
  // endpoint, which a team admin without organization-wide access cannot
  // read.
  const showAgentTiles = !teamScoped;
  const agentTiles = useAgentUsageTiles({
    timeframe,
    enabled: ready && showAgentTiles,
  });
  const statistics = useCostStatistics({
    timeframe,
    teamId,
    enabled: ready && (q.metric === "billed" || q.metric === "subscription"),
  });

  const isLoadingLabels = q.group === "label" && labelKeys.isPending;
  const labelKeysError = q.group === "label" && labelKeys.isError;
  const isLoading = cube.isLoading || kpis.isCostPending || isLoadingLabels;

  const update = (patch: Partial<PivotQuery>) => {
    setQ((prev) => normalize({ ...prev, ...patch }));
    setFocus(new Set());
  };
  const toggleFocus = (key: string) =>
    setFocus((s) => {
      const n = new Set(s);
      n.has(key) ? n.delete(key) : n.add(key);
      return n;
    });

  const metric = METRICS[q.metric];
  const dim =
    q.group === "label"
      ? { label: q.labelKey ?? "Label", plural: "label values" }
      : DIMS[q.group];
  const splits = (
    teamScoped
      ? []
      : q.model
        ? splitOptions(q.metric, q.group).filter((d) => d === "effort")
        : splitOptions(q.metric, q.group)
  ).filter((d) => d !== "method" && canGroup(d) && d !== q.group);
  const hasSplit = q.split !== "none";
  const splitLabel = hasSplit ? DIMS[q.split as DimId].label : null;
  const activeView = SAVED_VIEWS.find(
    (v) =>
      v.q.metric === q.metric && v.q.group === q.group && v.q.split === q.split,
  );
  const metricNote =
    q.metric === "tokens" && q.group === "skill"
      ? "Tokens each skill injected into context."
      : metric.note;

  const attributionNote =
    q.group === "label"
      ? "Label priority: authenticated virtual key / OAuth client → billing team. First matching value wins; captured at request start."
      : q.group === "app" && ["billed", "requests", "tokens"].includes(q.metric)
        ? "Inference attributed to app sessions. This does not mean every app itself runs a model."
        : q.group === "key" && !q.model
          ? "Credential names and recorded IDs are shown in full. Calls without an individual credential ID cannot be distinguished further."
          : q.group === "providerKey" || q.group === "pool"
            ? "A request a model pool failed over counts once per attempt. A failed attempt is free unless a timeout cut it off, which bills an estimate of the input it read. Pick Requests to see how many there were."
            : null;

  const headline = useMemo(() => {
    const top = cube.rows[0];
    const n = cube.buckets.length;
    let trend: number | null = null;
    if (n >= 4) {
      const half = Math.floor(n / 2);
      const { bucketTotals } = cube;
      const sumRange = (a: number, b: number) =>
        bucketTotals
          ? bucketTotals.slice(a, b).reduce((x, y) => x + y, 0)
          : cube.rows.reduce(
              (acc, r) => acc + r.series.slice(a, b).reduce((x, y) => x + y, 0),
              0,
            );
      const first = sumRange(0, half);
      const second = sumRange(n - half, n);
      trend = first > 0 ? (second - first) / first : null;
    }
    return {
      top,
      topShare: top && cube.total ? top.total / cube.total : 0,
      trend,
    };
  }, [cube]);

  const pivotBySplit = hasSplit && pivotCols === "split";
  const exportParams = {
    cube,
    metric: q.metric,
    dimLabel: dim.label,
    view,
    bySplit: pivotBySplit,
    filename: csvFilename({
      scope: "costs",
      parts: [
        view === "summary" && cube.exportTable ? null : metric.label,
        `by ${dim.label}`,
        hasSplit ? `and ${splitLabel}` : null,
        q.model,
      ],
      timeframe: String(timeframe),
    }),
  };
  const focusedRows = cube.rows.filter((row) => focus.has(row.key));
  const limitsLink = limitsAccess.canRead
    ? getCostLimitsLink(
        q,
        focusedRows.length === 1 ? focusedRows[0] : undefined,
      )
    : null;
  const limitsLabel = getCostLimitsLabel(
    q,
    focusedRows.length === 1 ? focusedRows[0] : undefined,
  );
  const drilldownFrom =
    q.group === "model" && !teamScoped ? drilldown : undefined;

  /** The saved views the controls can switch to. */
  const viewOptions = SAVED_VIEWS.filter(
    (v) =>
      canGroup(v.q.group) &&
      // A model drill-down answers one grouping and no split.
      (!q.model ||
        (["person", "key", "agent"].includes(v.q.group) &&
          v.q.split === "none")),
  );
  const applyView = (id: string) => {
    const view = SAVED_VIEWS.find((v) => v.id === id);
    if (!view) return;
    setQ({ ...view.q, model: q.model });
    setFocus(new Set());
  };
  const metricOptions = METRIC_IDS.filter(
    (m) =>
      (!q.model ||
        [
          "billed",
          "subscription",
          "requests",
          "tokens",
          "cacheRead",
          "cacheWrite",
        ].includes(m)) &&
      (m !== "appRuns" || canReadApps) &&
      (m !== "skillActivations" || canReadSkills) &&
      (!teamScoped ||
        (m !== "subscription" &&
          DIM_IDS.some((d) => canGroup(d) && supports(d, m)))),
  );
  const groupOptions = DIM_IDS.filter(
    (d) =>
      d !== "method" &&
      canGroup(d) &&
      supports(d, q.metric) &&
      (!q.model || ["person", "key", "agent"].includes(d)),
  );
  const setSplit = (split: SplitId) => {
    update({ split });
    if (split !== "none") setPivotCols("split");
  };
  const chooseTeam = (id: string | undefined) => {
    setTeamId(id);
    setFocus(new Set());
  };

  return {
    q,
    metric,
    dim,
    splitLabel,
    hasSplit,
    splits,
    activeView,
    viewOptions,
    applyView,
    metricOptions,
    groupOptions,
    setSplit,
    update,
    setQ,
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
    focusedRows,
    cube,
    kpis,
    agentTiles,
    showAgentTiles,
    statistics,
    teamScoped,
    teamId,
    chooseTeam,
    teams: limitsAccess.teams,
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
  };
}

// ===

/** The groupings the team-scoped endpoints answer. */
const TEAM_SCOPED_GROUPS: DimId[] = ["time", "team", "model"];
