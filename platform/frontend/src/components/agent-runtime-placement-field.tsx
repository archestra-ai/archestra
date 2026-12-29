"use client";

import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";

/**
 * Where an agent's own runs start, when that should differ from its
 * environment: a namespace, a node pool, or both. Only someone who may edit
 * environments can change it, because it overrides one. Renders nothing when
 * the deployment offers no choice and the agent has none saved.
 */
export function AgentRuntimePlacementField({
  namespace,
  placement,
  onNamespaceChange,
  onPlacementChange,
  disabled,
}: {
  namespace: string | null;
  placement: string | null;
  onNamespaceChange: (value: string | null) => void;
  onPlacementChange: (value: string | null) => void;
  disabled: boolean;
}) {
  const { isDocker } = useOrchestrator();
  const workloadNamespaces = useFeature("workloadNamespaces") || [];
  const nodePlacements = useFeature("nodePlacements") || [];
  const { data: canUpdateEnvironments } = useHasPermissions({
    environment: ["update"],
  });
  const locked = disabled || canUpdateEnvironments !== true;

  const namespaceMissing =
    namespace !== null && !workloadNamespaces.includes(namespace);
  const placementMissing =
    placement !== null &&
    !nodePlacements.some(({ name }) => name === placement);
  const namespaceOptions = [
    ...workloadNamespaces.map((name) => ({ name, note: null })),
    ...(namespaceMissing && namespace
      ? [{ name: namespace, note: "Not available" }]
      : []),
  ];
  const placementOptions = [
    ...nodePlacements.map(({ name, allowPrivileged }) => ({
      name,
      note: allowPrivileged ? "Allows privileged runs" : null,
    })),
    ...(placementMissing && placement
      ? [{ name: placement, note: "Not available" }]
      : []),
  ];
  const showNamespace = workloadNamespaces.length > 1 || namespace !== null;
  const showPlacement = nodePlacements.length > 0 || placement !== null;
  // Agent Runtime does not run on Docker. What is stored is kept.
  if (isDocker || (!showNamespace && !showPlacement)) return null;
  // One line above both selects, so a warning never pushes one label out of
  // line with the other.
  const missing = [
    ...(namespaceMissing ? [`Namespace ${namespace}`] : []),
    ...(placementMissing ? [`Node pool ${placement}`] : []),
  ];

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <Label>Where runs start</Label>
        <FieldDescription>
          Run this agent on other nodes than its environment. Its tools,
          knowledge and network egress still come from the environment.
        </FieldDescription>
      </div>
      {missing.length > 0 && (
        <InlineNotice>
          <span className="font-medium">
            {`${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} no longer available`}
          </span>
          <InlineNoticeText>
            Runs are refused until you choose another.
          </InlineNoticeText>
        </InlineNotice>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {showNamespace && (
          <PlacementSelect
            id="agent-runtime-namespace"
            label="Namespace"
            value={namespace}
            options={namespaceOptions}
            onChange={onNamespaceChange}
            disabled={locked}
          />
        )}
        {showPlacement && (
          <PlacementSelect
            id="agent-runtime-placement"
            label="Node pool"
            value={placement}
            options={placementOptions}
            onChange={onPlacementChange}
            disabled={locked}
          />
        )}
      </div>
      {canUpdateEnvironments === false && (
        <p className="text-xs text-muted-foreground">
          Changing it requires permission to update environments.
        </p>
      )}
    </div>
  );
}

// === Internal helpers ===

const INHERIT = "\u0000inherit";

function PlacementSelect({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: string | null;
  options: { name: string; note: string | null }[];
  onChange: (value: string | null) => void;
  disabled: boolean;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value ?? INHERIT}
        onValueChange={(next) => onChange(next === INHERIT ? null : next)}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={INHERIT}>Same as environment</SelectItem>
          {options.map(({ name, note }) => (
            <SelectItem key={name} value={name}>
              <span>{name}</span>
              {note && (
                <span className="ml-2 text-muted-foreground">{note}</span>
              )}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
