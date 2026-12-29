"use client";

import {
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";

const LIST = "provider-keys";

/** A provider key's page under /next. */
export const keyHref = (id: string) => `/next/llm/model-providers/keys/${id}`;

/**
 * The list page remembers every key its table shows, in order: the table
 * loads all of them at once, so no window has to be fetched later.
 */
export function useRememberKeyOrder(args: {
  filters: Record<string, unknown>;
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

/** Where this key sits in the table it was opened from; null otherwise. */
export function useKeyNeighbours(id: string | undefined) {
  return useNeighbours({ list: LIST, id, href: keyHref });
}
