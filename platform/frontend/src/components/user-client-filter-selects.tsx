"use client";

import { filterControlClass } from "@/components/filter-bar";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { DEFAULT_FILTER_ALL } from "@/consts";

/**
 * The shared "Filter by User" picker used by the LLM and MCP logs pages.
 * `value` is a user id or the "all" sentinel (DEFAULT_FILTER_ALL). `source`
 * picks the users offered: users with LLM logs, or organization members.
 */
export function UserFilterSelect({
  value,
  onValueChange,
  source,
}: {
  value: string;
  onValueChange: (value: string) => void;
  source: "logs" | "members";
}) {
  return (
    <RemoteUserSelect
      value={value}
      onValueChange={onValueChange}
      placeholder="Filter by User"
      className={filterControlClass({ active: value !== DEFAULT_FILTER_ALL })}
      searchMode="name"
      source={source}
      pinnedOption={{ value: DEFAULT_FILTER_ALL, label: "All users" }}
    />
  );
}
