import {
  archestraApiSdk,
  type archestraApiTypes,
  type StatisticsTimeFrame,
} from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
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
