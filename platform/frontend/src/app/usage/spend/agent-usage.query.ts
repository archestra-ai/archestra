import {
  archestraApiSdk,
  type archestraApiTypes,
  type StatisticsTimeFrame,
} from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { throwOnApiError } from "@/lib/utils/api";

export type AgentUsageGroupBy = NonNullable<
  NonNullable<archestraApiTypes.GetAgentUsageData["query"]>["groupBy"]
>[number];
export type AgentUsageApiRow =
  archestraApiTypes.GetAgentUsageResponses["200"]["data"][number];

/** Usage of built agents and external clients, grouped as asked. */
export function useAgentUsageRows({
  timeframe,
  groupBy,
  enabled,
}: {
  timeframe: StatisticsTimeFrame;
  groupBy: AgentUsageGroupBy[];
  enabled: boolean;
}) {
  return useQuery({
    queryKey: ["usage-statistics", "getAgentUsage", groupBy, timeframe],
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getAgentUsage({
        query: { timeframe, groupBy },
        querySerializer: { array: { style: "form", explode: false } },
      });
      throwOnApiError(error, { toastOnError: false });
      if (!data) throw new Error("No usage response received");
      return data;
    },
    enabled,
  });
}

/**
 * The headline tiles: sessions and tool calls per day, and how many agents
 * and external clients were used. One request answers all of them, and it is
 * the same request the explorer sends for its default by-agent view, so that
 * view loads the agent usage endpoint once instead of three times.
 */
export function useAgentUsageTiles({
  timeframe,
  enabled,
}: {
  timeframe: StatisticsTimeFrame;
  enabled: boolean;
}) {
  const usage = useAgentUsageRows({
    timeframe,
    groupBy: ["day", "agent", "kind"],
    enabled,
  });
  const data = useMemo(() => {
    if (!usage.data) return undefined;
    const days = new Map<string, { sessions: number; toolCalls: number }>();
    const agents = new Set<string>();
    for (const row of usage.data.data) {
      const day = days.get(row.day ?? "") ?? { sessions: 0, toolCalls: 0 };
      day.sessions += row.sessions;
      day.toolCalls += row.toolCalls;
      days.set(row.day ?? "", day);
      if (row.agentKey) agents.add(row.agentKey);
    }
    const series = [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, day]) => day);
    return {
      totals: usage.data.totals,
      sessionsSeries: series.map((day) => day.sessions),
      toolCallsSeries: series.map((day) => day.toolCalls),
      activeAgents: agents.size,
    };
  }, [usage.data]);
  return { data, isPending: usage.isPending };
}
