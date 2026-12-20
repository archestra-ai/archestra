"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useProfilesPaginated } from "@/lib/agent.query";
import {
  type ListWindowHook,
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";
import { gatewayHref } from "./gateway-links";

/** What narrows the gateways table: the list request without its paging. */
export type GatewayListFilters = Omit<
  NonNullable<archestraApiTypes.GetAgentsData["query"]>,
  "limit" | "offset"
>;

const LIST = "mcp-gateways";

/**
 * The list page remembers the order its table shows (filters, total, the ids
 * on the page), so a gateway opened from it can step to its neighbours.
 */
export function useRememberGatewayOrder(args: {
  filters: GatewayListFilters;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  useRemember({ list: LIST, ...args });
}

/**
 * Where this gateway sits in the table it was opened from, with links to the
 * gateways before and after it. Null when it wasn't opened from the table.
 */
export function useGatewayNeighbours(id: string | undefined) {
  return useNeighbours({
    list: LIST,
    id,
    href: (each) => gatewayHref(each),
    useWindow: useGatewayWindow,
  });
}

const useGatewayWindow: ListWindowHook<GatewayListFilters> = ({
  filters,
  offset,
  limit,
  enabled,
}) => {
  const query = useProfilesPaginated({
    ...filters,
    limit,
    offset,
    enabled,
  });
  return {
    ids: query.data?.data.map((row) => row.id),
    total: query.data?.pagination.total,
  };
};
