"use client";

import {
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";

const LIST = "plugins";

export const pluginHref = (id: string) => `/next/plugins/${id}`;

/**
 * The plugins list holds every row at once (it filters and pages in the
 * browser), so it remembers the whole filtered order from 0, and a plugin's
 * page steps through it without fetching.
 */
export function useRememberPluginOrder(args: {
  filters: unknown;
  ids: string[];
  ready: boolean;
}) {
  useRemember({
    list: LIST,
    filters: args.filters,
    offset: 0,
    ids: args.ids,
    total: args.ids.length,
    ready: args.ready,
  });
}

/** Where this plugin sits in the list it was opened from; null otherwise. */
export function usePluginNeighbours(id: string | undefined) {
  return useNeighbours({ list: LIST, id, href: pluginHref });
}
