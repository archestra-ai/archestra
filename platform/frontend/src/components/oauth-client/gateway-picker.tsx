"use client";

import {
  AgentSelector,
  type AgentSelectorAgent,
} from "@/components/agent-selector";
import type { AgentOptionFilters } from "@/lib/agent-options.query";

/** Shares grouping, search and personal-owner labels with other resource pickers. */
export function GatewayPicker({
  gateways,
  remoteFilters,
  value,
  onValueChange,
  label,
  description = "Choose which agents and MCP gateways this application can access.",
  error,
}: {
  gateways: AgentSelectorAgent[];
  remoteFilters?: AgentOptionFilters;
  value: string[];
  onValueChange: (value: string[]) => void;
  label: string;
  description?: string;
  /** Why the selection cannot be saved, shown under the picker. */
  error?: string;
}) {
  return (
    // A fieldset, so the label names the picker and the reason a save was
    // refused is read with it. min-w-0: a fieldset is otherwise as wide as
    // its content.
    <fieldset
      aria-label={label}
      aria-describedby={error ? "oauth-client-gateways-error" : undefined}
      data-invalid={error ? true : undefined}
      className="min-w-0 space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-sm">{label}</span>
        <span className="text-xs text-muted-foreground">
          {remoteFilters
            ? `${value.length} selected`
            : `${value.length} of ${gateways.length} selected`}
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        <span>{description}</span>
      </p>
      <AgentSelector
        mode="multiple"
        agents={gateways}
        remote={remoteFilters ? { filters: remoteFilters } : undefined}
        value={value}
        onValueChange={onValueChange}
        placeholder="Select agents and MCP gateways"
        searchPlaceholder="Search agents and MCP gateways"
        className="w-full"
      />
      {error && (
        <p
          id="oauth-client-gateways-error"
          className="text-sm text-destructive"
        >
          {error}
        </p>
      )}
    </fieldset>
  );
}
