"use client";

import {
  type ListWindowHook,
  useListNeighbours,
  useRememberListOrder,
} from "@/lib/hooks/use-list-order";
import {
  type McpRegistryListQuery,
  useMcpRegistryPage,
} from "@/lib/mcp/mcp-registry.query";
import { serverHref } from "./registry-links";

const LIST = "mcp-registry";

/**
 * The list page remembers the order its table shows (the request without its
 * paging, the total, the ids on the page), so a server opened from it can
 * step to its neighbours.
 */
export function useRememberRegistryOrder(args: {
  filters: McpRegistryListQuery;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  useRememberListOrder({ list: LIST, ...args });
}

/**
 * Where this server sits in the registry table it was opened from, with
 * links to the servers before and after it, for `RecordStepper`. Null when it
 * wasn't opened from the table.
 */
export function useRegistryNeighbours(id: string | undefined) {
  return useListNeighbours({
    list: LIST,
    id,
    href: serverHref,
    useWindow: useRegistryWindow,
  });
}

const useRegistryWindow: ListWindowHook<McpRegistryListQuery> = ({
  filters,
  offset,
  limit,
  enabled,
}) => {
  const query = useMcpRegistryPage(
    { ...filters, limit, offset },
    { enabled, placeholderScope: "stepper" },
  );
  return {
    ids: query.data?.data.map((row) => row.id),
    total: query.data?.pagination.total,
  };
};
