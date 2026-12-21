"use client";

import {
  type ListWindowHook,
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";
import { useAllVirtualApiKeys } from "@/lib/virtual-api-keys.query";

type ListFilters = Omit<
  NonNullable<Parameters<typeof useAllVirtualApiKeys>[0]>,
  "limit" | "offset" | "enabled" | "toastOnError" | "everyPage"
>;

const LIST = "virtual-keys";
const KEY_HREF = (id: string) => `/next/llm/proxy/virtual-keys/${id}`;

/**
 * The list page remembers the order it shows (its filters, total and the ids
 * on the current page), so a key opened from it can step to its neighbours.
 */
export function useRememberListOrder(args: {
  filters: ListFilters;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  useRemember({ list: LIST, ...args });
}

/**
 * Where this key sits in the list it was opened from, and the links to the
 * keys before and after it. Null when the key wasn't opened from the list.
 */
export function useListNeighbours(id: string | undefined) {
  return useNeighbours({
    list: LIST,
    id,
    href: KEY_HREF,
    useWindow: useKeyWindow,
  });
}

const useKeyWindow: ListWindowHook<ListFilters> = ({
  filters,
  offset,
  limit,
  enabled,
}) => {
  const query = useAllVirtualApiKeys({
    ...filters,
    limit,
    offset,
    enabled,
    toastOnError: false,
  });
  return {
    ids: query.data?.data.map((row) => row.id),
    total: query.data?.pagination.total,
  };
};
