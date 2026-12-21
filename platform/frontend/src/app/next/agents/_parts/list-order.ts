"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { a2aRemoteAgentDetailHref } from "@/lib/a2a-remote-agent-route";
import { useAgentCatalog } from "@/lib/agent-catalog.query";
import {
  type ListWindowHook,
  useListNeighbours as useNeighbours,
  useRememberListOrder as useRemember,
} from "@/lib/hooks/use-list-order";
import { agentHref } from "./agent-links";

/** The list's query without its page: what the stepper fetches around. */
export type AgentListFilters = Omit<
  NonNullable<archestraApiTypes.GetAgentCatalogData["query"]>,
  "limit" | "offset"
>;

const LIST = "agents";

/**
 * The list holds agents and external A2A agents, so each place is
 * remembered as `agent:<id>` or `external:<id>`: an external one opens
 * its own (old) page.
 */
export function listEntryId(row: { type: string; value: { id: string } }) {
  return `${row.type === "external" ? "external" : "agent"}:${row.value.id}`;
}

export function listEntryHref(entry: string): string {
  const [type, ...rest] = entry.split(":");
  const id = rest.join(":");
  return type === "external" ? a2aRemoteAgentDetailHref(id) : agentHref(id);
}

/** The list page remembers the order it shows, for an agent's stepper. */
export function useRememberAgentOrder(args: {
  filters: AgentListFilters;
  offset: number;
  ids: string[];
  total: number;
  ready: boolean;
}) {
  useRemember({ list: LIST, ...args });
}

/**
 * Where this agent sits in the list it was opened from, with the links to
 * the rows before and after it. Null when it wasn't opened from the list.
 */
export function useAgentNeighbours(id: string | undefined) {
  return useNeighbours({
    list: LIST,
    id: id ? `agent:${id}` : undefined,
    href: listEntryHref,
    useWindow: useAgentWindow,
  });
}

const useAgentWindow: ListWindowHook<AgentListFilters> = ({
  filters,
  offset,
  limit,
  enabled,
}) => {
  const query = useAgentCatalog({ ...filters, limit, offset, enabled });
  return {
    ids: query.data?.data.map(listEntryId),
    total: query.data?.pagination.total,
  };
};
