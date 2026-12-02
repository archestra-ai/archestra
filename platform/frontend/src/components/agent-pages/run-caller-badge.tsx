"use client";

import { EntityBadge } from "@/components/entity-badge";
import type { AgentRunListItem } from "@/lib/agent-runtime.query";

export type RunCallerFields = Pick<
  AgentRunListItem,
  "caller" | "actorKind" | "actorId" | "initiatorName"
>;

/**
 * What started a run, as one linked badge: the most specific caller the run
 * stored, else the account that started it. Nothing is inferred; a run that
 * stored no caller names its account.
 */
export function RunCallerBadge({
  run,
  isOwn = false,
  compact = false,
}: {
  run: RunCallerFields;
  /** The viewer started it: their own account reads "You". */
  isOwn?: boolean;
  compact?: boolean;
}) {
  const { caller } = run;
  if (caller?.kind === "agent") {
    return (
      <EntityBadge
        kind="agent"
        name={caller.agentName}
        href={`/agents/${caller.agentId}?${new URLSearchParams({ section: "runs", run: caller.runId })}`}
        compact={compact}
        details={
          <span>
            Started this from its run{" "}
            <span className="font-medium text-foreground">
              {caller.runTitle}
            </span>
            . Opens that run.
          </span>
        }
      />
    );
  }
  if (caller?.kind === "githubWorkflow") {
    return (
      <EntityBadge
        kind="githubWorkflow"
        name={workflowFileName(caller.workflowRef)}
        href={caller.url ?? undefined}
        external
        compact={compact}
        details={<span className="break-all">{caller.workflowRef}</span>}
      />
    );
  }
  if (run.actorKind === "serviceAccount") {
    return (
      <EntityBadge
        kind="serviceAccount"
        name={run.initiatorName ?? "Service account"}
        href={`/settings/service-accounts/${run.actorId}`}
        compact={compact}
      />
    );
  }
  if (run.actorKind === "user") {
    return (
      <EntityBadge
        kind="person"
        name={isOwn ? "You" : (run.initiatorName ?? "Unknown user")}
        compact={compact}
      />
    );
  }
  const [kind, fallbackName] =
    run.actorKind === "team"
      ? (["team", "A team"] as const)
      : run.actorKind === "organization"
        ? (["organization", "Your organization"] as const)
        : run.actorKind === "oauthClient"
          ? (["oauthClient", "An OAuth client"] as const)
          : (["system", "Automation"] as const);
  return (
    <EntityBadge
      kind={kind}
      name={run.initiatorName ?? fallbackName}
      compact={compact}
    />
  );
}

/** `owner/repo/.github/workflows/triage.yml@refs/heads/main` → `triage.yml`. */
function workflowFileName(workflowRef: string): string {
  const path = workflowRef.split("@")[0] ?? workflowRef;
  return path.slice(path.lastIndexOf("/") + 1) || workflowRef;
}
