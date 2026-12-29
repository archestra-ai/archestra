"use client";

import { useState } from "react";
import { AgentIcon } from "@/components/agent-icon";
import { Select } from "@/components/kit/select";
import {
  type AgentOptionFilters,
  useAgentOptionsByIds,
  useAgentOptionsPage,
} from "@/lib/agent-options.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";

/**
 * One agent (or gateway) picked on a `/next` page: the kit's select, searched
 * on the server one page at a time, so an organization with thousands of
 * agents gets a short list it can search. `sentinel` is a standing choice
 * that is not an agent ("Each user's personal agent", "All agents"), listed
 * first; its value stands for it. A personal agent shows its owner.
 */
export function KitAgentSelect({
  value,
  onValueChange,
  filters,
  sentinel,
  placeholder = "Choose an agent",
  searchPlaceholder = "Search agents",
  emptyMessage = "No matching agents.",
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  value: string | null;
  onValueChange: (value: string) => void;
  filters?: AgentOptionFilters;
  sentinel?: { value: string; label: string };
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const debounced = useDebouncedValue(search, 250);
  const page = useAgentOptionsPage({
    filters,
    search: debounced.trim() || undefined,
    enabled: open,
  });
  const selectedId = value && value !== sentinel?.value ? value : null;
  const selected = useAgentOptionsByIds({
    ids: selectedId ? [selectedId] : [],
  });
  const listed = page.data?.pages.flatMap((each) => each.data) ?? [];
  const chosen = selected.data?.find((agent) => agent.id === selectedId);
  const agents =
    chosen && !listed.some((agent) => agent.id === chosen.id)
      ? [chosen, ...listed]
      : listed;
  const needle = search.trim().toLowerCase();
  const options = [
    ...(sentinel && (!needle || sentinel.label.toLowerCase().includes(needle))
      ? [{ value: sentinel.value, label: sentinel.label }]
      : []),
    ...agents.map((agent) => ({
      value: agent.id,
      label: agent.name,
      description:
        agent.scope === "personal"
          ? (agent.authorEmail ?? agent.authorName ?? undefined)
          : undefined,
      icon: (
        <AgentIcon
          icon={agent.icon}
          fallbackType={
            agent.agentType === "profile" ? "agent" : agent.agentType
          }
          size={16}
        />
      ),
    })),
  ];
  return (
    <Select
      value={value ?? sentinel?.value ?? null}
      onValueChange={onValueChange}
      options={options}
      valueLabel={
        selectedId && !chosen && selected.isPending ? "Loading…" : undefined
      }
      onSearchChange={setSearch}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
      loading={open && page.isPending}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      emptyMessage={emptyMessage}
      disabled={disabled}
      className={className}
      aria-label={ariaLabel}
    />
  );
}
