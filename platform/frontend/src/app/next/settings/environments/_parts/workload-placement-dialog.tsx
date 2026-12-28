"use client";

import { useState } from "react";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { Field } from "@/components/kit/field";
import { Select } from "@/components/kit/select";
import { useFeature } from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateWorkloadPlacement,
} from "@/lib/organization.query";

/**
 * Where the organization's pods run when neither an agent nor an environment
 * says: the namespace and node pools for agent runs, and the node pool for
 * MCP servers. Saved together, because a new MCP server node pool restarts
 * the servers that follow it.
 */
export function WorkloadPlacementDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: organization } = useOrganization();
  const workloadNamespaces = useFeature("workloadNamespaces") ?? [];
  const nodePlacements = useFeature("nodePlacements") ?? [];
  const update = useUpdateWorkloadPlacement();
  const saved: Draft = {
    agentRuntimeNamespace: organization?.agentRuntimeNamespace ?? null,
    agentRuntimePlacement: organization?.agentRuntimePlacement ?? null,
    agentRuntimePrivilegedPlacement:
      organization?.agentRuntimePrivilegedPlacement ?? null,
    mcpServerPlacement: organization?.mcpServerPlacement ?? null,
  };
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft = { ...saved, ...edits };
  const changed = (Object.keys(edits) as (keyof Draft)[]).filter(
    (key) => edits[key] !== saved[key],
  );
  const close = (next: boolean) => {
    if (!next) setEdits({});
    onOpenChange(next);
  };

  // A saved value the deployment no longer declares stays listed, so the
  // dialog shows what is stored rather than a blank field.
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
    { value: NONE, label: "Each environment's namespace" },
    ...workloadNamespaces.map((name) => ({ value: name, label: name })),
    ...(draft.agentRuntimeNamespace &&
    !workloadNamespaces.includes(draft.agentRuntimeNamespace)
      ? [
          {
            value: draft.agentRuntimeNamespace,
            label: draft.agentRuntimeNamespace,
            badge: "Not available",
          },
        ]
      : []),
  ];
  const select = (
    key: keyof Draft,
    label: string,
    options: { value: string; label: string }[],
  ) => (
    <Select
      aria-label={label}
      options={options}
      value={draft[key] ?? NONE}
      disabled={update.isPending}
      onValueChange={(next) =>
        setEdits((current) => ({
          ...current,
          [key]: next === NONE ? null : next,
        }))
      }
    />
  );

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      size="lg"
      title="Where pods run"
      description="For agents and environments that don't choose for themselves. An agent's own choice comes first, then its environment's, then these."
      footer={
        <>
          <Button type="button" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={changed.length === 0 || update.isPending}
            onClick={() =>
              update.mutate(
                Object.fromEntries(changed.map((key) => [key, draft[key]])),
                { onSuccess: () => close(false) },
              )
            }
          >
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Agent runs: namespace"
          hint="Keeps runs apart from MCP servers."
        >
          {select(
            "agentRuntimeNamespace",
            "Agent runs: namespace",
            namespaceOptions,
          )}
        </Field>
        <Field label="Agent runs: node pool" hint="The nodes runs start on.">
          {select(
            "agentRuntimePlacement",
            "Agent runs: node pool",
            poolOptions(draft.agentRuntimePlacement, "Cluster default"),
          )}
        </Field>
        <Field
          label="Privileged runs: node pool"
          hint="Runs with nested Docker, kept off the other nodes."
        >
          {select(
            "agentRuntimePrivilegedPlacement",
            "Privileged runs: node pool",
            poolOptions(
              draft.agentRuntimePrivilegedPlacement,
              "Same as agent runs",
              "privileged",
            ),
          )}
        </Field>
        <Field
          label="MCP servers: node pool"
          hint={
            changed.includes("mcpServerPlacement")
              ? "Saving restarts the MCP servers that follow this default."
              : "For self-hosted MCP servers."
          }
        >
          {select(
            "mcpServerPlacement",
            "MCP servers: node pool",
            poolOptions(draft.mcpServerPlacement, "Same nodes as the platform"),
          )}
        </Field>
      </div>
    </Dialog>
  );
}

// === Internal helpers

type Draft = {
  agentRuntimeNamespace: string | null;
  agentRuntimePlacement: string | null;
  agentRuntimePrivilegedPlacement: string | null;
  mcpServerPlacement: string | null;
};

const NONE = "\u0000none";
