"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/kit/dialog";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { useFeature } from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateKubernetesDefaults,
} from "@/lib/organization.query";

/**
 * The namespace and node pool the organization's agent runs and self-hosted
 * MCP servers use when neither the agent nor its environment chooses. Each
 * choice saves as it is made, except the two for MCP servers, which ask
 * first: changing them restarts servers.
 */
export function KubernetesDefaultsSection({ canEdit }: { canEdit: boolean }) {
  const { data: organization } = useOrganization();
  const workloadNamespaces = useFeature("workloadNamespaces") || [];
  const nodePools = useFeature("nodePools") || [];
  const platformNamespace = useFeature("orchestratorK8sNamespace");
  const update = useUpdateKubernetesDefaults();
  // The MCP server change waiting for its restart to be confirmed.
  const [pendingRestart, setPendingRestart] = useState<
    | { key: "mcpServerNamespace" | "mcpServerNodePool"; value: string | null }
    | undefined
  >();
  const saved = {
    agentRuntimeNamespace: organization?.agentRuntimeNamespace ?? null,
    agentRuntimeNodePool: organization?.agentRuntimeNodePool ?? null,
    agentRuntimePrivilegedNodePool:
      organization?.agentRuntimePrivilegedNodePool ?? null,
    mcpServerNamespace: organization?.defaultEnvironmentNamespace ?? null,
    mcpServerNodePool: organization?.mcpServerNodePool ?? null,
  };
  const pending = update.isPending;

  // A saved value the deployment no longer declares stays listed, so the
  // row shows what is stored rather than a blank field.
  const poolOptions = (
    value: string | null,
    none: string,
    only: "all" | "privileged" = "all",
  ) => [
    { value: NONE, label: none },
    ...nodePools
      .filter(({ allowPrivileged }) => only === "all" || allowPrivileged)
      .map(({ name, allowPrivileged }) => ({
        value: name,
        label: name,
        ...(allowPrivileged && only === "all"
          ? { description: "Allows privileged runs" }
          : {}),
      })),
    ...(value && !nodePools.some(({ name }) => name === value)
      ? [{ value, label: value, badge: "Not available" }]
      : []),
  ];
  const namespaceOptions = (value: string | null, none: string) => [
    { value: NONE, label: none },
    ...workloadNamespaces
      .filter((name) => name !== platformNamespace)
      .map((name) => ({ value: name, label: name })),
    ...(value &&
    value !== platformNamespace &&
    !workloadNamespaces.includes(value)
      ? [{ value, label: value, badge: "Not available" }]
      : []),
  ];
  const showNamespaces =
    workloadNamespaces.length > 1 ||
    !!saved.agentRuntimeNamespace ||
    !!saved.mcpServerNamespace;
  const save = (key: keyof typeof saved, value: string | null) => {
    if (key === "mcpServerNamespace" || key === "mcpServerNodePool")
      setPendingRestart({ key, value });
    else update.mutate({ [key]: value });
  };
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
          disabled={!canEdit || pending}
          onValueChange={(next) => {
            const value = next === NONE ? null : next;
            if (value !== saved[key]) save(key, value);
          }}
        />
      }
    />
  );

  return (
    <Section
      title="Kubernetes defaults"
      description="Where agent runs and self-hosted MCP servers go by default. An agent or an environment can choose its own."
    >
      <RowList aria-label="Kubernetes defaults">
        {[
          showNamespaces
            ? row(
                "agentRuntimeNamespace",
                "Agent run namespace",
                "Pick one to keep agent runs out of the MCP servers' namespace.",
                namespaceOptions(
                  saved.agentRuntimeNamespace,
                  "Same as MCP servers",
                ),
              )
            : null,
          row(
            "agentRuntimeNodePool",
            "Agent run node pool",
            "The nodes agent runs start on.",
            poolOptions(saved.agentRuntimeNodePool, "Cluster default"),
          ),
          row(
            "agentRuntimePrivilegedNodePool",
            "Privileged run node pool",
            "For agents with Privileged mode on. Their containers can reach the node, so give them nodes of their own.",
            poolOptions(
              saved.agentRuntimePrivilegedNodePool,
              "Same as agent runs",
              "privileged",
            ),
          ),
          showNamespaces
            ? row(
                "mcpServerNamespace",
                "MCP server namespace",
                "The namespace self-hosted MCP servers and code sandboxes start in. Changing it restarts them.",
                namespaceOptions(
                  saved.mcpServerNamespace,
                  "Same as the platform",
                ),
              )
            : null,
          row(
            "mcpServerNodePool",
            "MCP server node pool",
            "The nodes self-hosted MCP servers start on. Changing it restarts them.",
            poolOptions(saved.mcpServerNodePool, "Same as the platform"),
          ),
        ].filter(Boolean)}
      </RowList>
      <ConfirmDialog
        open={pendingRestart !== undefined}
        onOpenChange={(open) => {
          if (!open) setPendingRestart(undefined);
        }}
        title="Restart MCP servers?"
        description={
          pendingRestart?.key === "mcpServerNamespace"
            ? `Self-hosted MCP servers that use this default will restart in ${pendingRestart.value ?? "the platform's namespace"}.`
            : `Self-hosted MCP servers that use this default will restart on ${pendingRestart?.value ?? "the platform's nodes"}.`
        }
        confirmLabel="Change and restart"
        variant="primary"
        pendingLabel="Saving…"
        isPending={pending}
        onConfirm={() => {
          if (!pendingRestart) return;
          update.mutate(
            { [pendingRestart.key]: pendingRestart.value },
            { onSuccess: () => setPendingRestart(undefined) },
          );
        }}
      />
    </Section>
  );
}

// === Internal helpers

const NONE = "\u0000none";
