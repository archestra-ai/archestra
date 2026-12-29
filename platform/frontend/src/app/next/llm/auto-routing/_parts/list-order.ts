"use client";

import {
  useListNeighbours,
  useRememberListOrder,
} from "@/lib/hooks/use-list-order";

const LIST = "auto-routers";
const ROUTER_HREF = (id: string) => `/next/llm/auto-routing/${id}`;

/**
 * The list page remembers every router it shows, in order (it loads them
 * all), so a router opened from it can step to its neighbours.
 */
export function useRememberRouterOrder(args: {
  filters: { search: string; status: string | null };
  ids: string[];
  ready: boolean;
}) {
  useRememberListOrder({
    list: LIST,
    filters: args.filters,
    offset: 0,
    ids: args.ids,
    total: args.ids.length,
    ready: args.ready,
  });
}

/** Where this router sits in the list it was opened from; null otherwise. */
export function useRouterNeighbours(id: string | undefined) {
  return useListNeighbours({ list: LIST, id, href: ROUTER_HREF });
}

export function routerHref(id: string) {
  return ROUTER_HREF(id);
}
