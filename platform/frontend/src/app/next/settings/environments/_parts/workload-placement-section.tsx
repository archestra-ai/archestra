"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/kit/dialog";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { useFeature } from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateWorkloadPlacement,
} from "@/lib/organization.query";

/**
 * The namespace and node pools the organization's pods use when neither the
 * agent nor its environment sets one. Each choice saves as it is made,
 * except the MCP server node pool, which asks first: changing it restarts
 * the servers that follow it.
 */
export function WorkloadPlacementSection({ canEdit }: { canEdit: boolean }) {
  const { data: organization } = useOrganization();
  const workloadNamespaces = useFeature("workloadNamespaces") || [];
  const nodePlacements = useFeature("nodePlacements") || [];
  const update = useUpdateWorkloadPlacement();
  // The MCP server node pool waiting for its restart to be confirmed.
  const [pendingMcpPool, setPendingMcpPool] = useState<
    { value: string | null } | undefined
  >();
  const saved = {
    agentRuntimeNamespace: organization?.agentRuntimeNamespace ?? null,
    agentRuntimePlacement: organization?.agentRuntimePlacement ?? null,
    agentRuntimePrivilegedPlacement:
      organization?.agentRuntimePrivilegedPlacement ?? null,
    mcpServerPlacement: organization?.mcpServerPlacement ?? null,
  };

  // A saved value the deployment no longer declares stays listed, so the
  // row shows what is stored rather than a blank field.
  const poolOptions = (
    value: string | null,
    none: string,
    only: "all" | "privileged" = "all",
  ) => [
    { value: NONE, label: none },
    ...nodePlacements
      .filter(({ allowPrivileged }) => only === "all" || allowPrivileged)
      .map(({ name, allowPrivileged }) => ({
        value: name,
        label: name,
        ...(allowPrivileged && only === "all"
          ? { description: "Allows privileged runs" }
          : {}),
      })),
    ...(value && !nodePlacements.some(({ name }) => name === value)
      ? [{ value, label: value, badge: "Not available" }]
      : []),
  ];
  const namespaceOptions = [
    { value: NONE, label: "Environment's namespace" },
    ...workloadNamespaces.map((name) => ({ value: name, label: name })),
    ...(saved.agentRuntimeNamespace &&
    !workloadNamespaces.includes(saved.agentRuntimeNamespace)
      ? [
          {
            value: saved.agentRuntimeNamespace,
            label: saved.agentRuntimeNamespace,
            badge: "Not available",
          },
        ]
      : []),
  ];
  const row = (
    key: keyof typeof saved,
    title: string,
    description: string,
    options: { value: string; label: string }[],
  ) => (
    <RowListItem
      key={key}
      title={title}
      description={<span className="whitespace-normal">{description}</span>}
      trailing={
        <Select
          aria-label={title}
          className="w-56"
          options={options}
          value={saved[key] ?? NONE}
          disabled={!canEdit || update.isPending}
          onValueChange={(next) => {
            const value = next === NONE ? null : next;
            if (value === saved[key]) return;
            if (key === "mcpServerPlacement") setPendingMcpPool({ value });
            else update.mutate({ [key]: value });
          }}
        />
      }
    />
  );

  return (
    <Section
      title="Kubernetes defaults"
      description="Used when neither the agent nor its environment sets one."
    >
      <RowList aria-label="Kubernetes defaults">
        {[
          workloadNamespaces.length > 1 || saved.agentRuntimeNamespace
            ? row(
                "agentRuntimeNamespace",
                "Agent run namespace",
                "Keeps agent runs apart from MCP servers.",
                namespaceOptions,
              )
            : null,
          row(
            "agentRuntimePlacement",
            "Agent run node pool",
            "The nodes agent runs start on.",
            poolOptions(saved.agentRuntimePlacement, "Cluster default"),
          ),
          row(
            "agentRuntimePrivilegedPlacement",
            "Privileged run node pool",
            "For runs that need nested Docker.",
            poolOptions(
              saved.agentRuntimePrivilegedPlacement,
              "Same as agent runs",
              "privileged",
            ),
          ),
          row(
            "mcpServerPlacement",
            "MCP server node pool",
            "For self-hosted MCP servers. Changing it restarts them.",
            poolOptions(saved.mcpServerPlacement, "Same as the platform"),
          ),
        ].filter(Boolean)}
      </RowList>
      <ConfirmDialog
        open={pendingMcpPool !== undefined}
        onOpenChange={(open) => {
          if (!open) setPendingMcpPool(undefined);
        }}
        title="Restart MCP servers?"
        description={`Self-hosted MCP servers that use this default will restart on ${pendingMcpPool?.value ?? "the platform's nodes"}.`}
        confirmLabel="Change and restart"
        variant="primary"
        pendingLabel="Saving…"
        isPending={update.isPending}
        onConfirm={() =>
          update.mutate(
            { mcpServerPlacement: pendingMcpPool?.value ?? null },
            { onSuccess: () => setPendingMcpPool(undefined) },
          )
        }
      />
    </Section>
  );
}

// === Internal helpers

const NONE = "\u0000none";
