"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { EntityBadge, type EntityKind } from "@/components/entity-badge";
import type { AgentRunListItem } from "@/lib/agent-runtime.query";

export type RunCallerFields = Pick<
  AgentRunListItem,
  "caller" | "actorKind" | "actorId" | "initiatorName"
>;
type RunCaller = NonNullable<AgentRunListItem["caller"]>;
export type RunTrace = NonNullable<
  archestraApiTypes.GetMyAgentRunResponses["200"]["trace"]
>;
type RunTraceStep = RunTrace["steps"][number];

/**
 * What started a run, as one linked badge: the most specific caller the run
 * stored, else the account that started it. Nothing is inferred; a run that
 * stored no caller names its account.
 */
export function RunCallerBadge({
  run,
  isOwn = false,
  compact = false,
  plain = false,
}: {
  run: RunCallerFields;
  /** The viewer started it: their own account reads "You". */
  isOwn?: boolean;
  compact?: boolean;
  /** Text rather than a chip, for a table column. "You" is muted there. */
  plain?: boolean;
}) {
  const look = { compact, plain };
  if (run.caller) return <CallerBadge caller={run.caller} {...look} />;
  return (
    <AccountBadge
      actorKind={run.actorKind}
      actorId={run.actorId}
      name={isOwn ? "You" : run.initiatorName}
      className={plain && isOwn ? "text-muted-foreground" : undefined}
      {...look}
    />
  );
}

type BadgeLook = { compact?: boolean; plain?: boolean };

/** One step of a run's chain, linked like the run's own caller. */
export function RunTraceStepBadge({ step }: { step: RunTraceStep }) {
  if (step.kind === "account") {
    return (
      <AccountBadge
        actorKind={step.actorKind}
        actorId={step.actorId}
        name={step.name}
      />
    );
  }
  if (step.kind === "hidden") {
    return (
      <EntityBadge
        kind="hiddenAgent"
        name="One you can't open"
        details="You don't have access to this Agent, so what started it stays hidden too."
      />
    );
  }
  return <CallerBadge caller={step} />;
}

// ===

const CHAT_KINDS = {
  slack: "slack",
  "ms-teams": "msTeams",
  telegram: "telegram",
  jira: "jira",
} as const satisfies Record<
  Extract<RunCaller, { kind: "chat" }>["provider"],
  EntityKind
>;

function CallerBadge({
  caller,
  ...look
}: {
  caller: RunCaller;
} & BadgeLook) {
  switch (caller.kind) {
    case "agent":
      return (
        <EntityBadge
          kind="agent"
          name={caller.agentName}
          href={`/agents/${caller.agentId}?${new URLSearchParams({ section: "runs", run: caller.runId })}`}
          {...look}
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
    case "githubWorkflow":
      return (
        <EntityBadge
          kind="githubWorkflow"
          name={workflowFileName(caller.workflowRef)}
          href={caller.url ?? undefined}
          external
          {...look}
          details={<span className="break-all">{caller.workflowRef}</span>}
        />
      );
    case "chat": {
      const channel = caller.channelName ?? caller.channelId;
      return (
        <EntityBadge
          kind={CHAT_KINDS[caller.provider]}
          name={caller.provider === "slack" ? `#${channel}` : channel}
          // Without a stable link to the thread, open the channel's setup.
          href={caller.url ?? `/settings/messaging-channels/${caller.provider}`}
          external={Boolean(caller.url)}
          {...look}
          details={
            caller.url
              ? "A message in this channel started the chain. Opens its thread."
              : "A message in this channel started the chain. Opens the channel's setup."
          }
        />
      );
    }
    case "email":
      return (
        <EntityBadge
          kind="email"
          name={caller.subject ?? caller.fromAddress}
          {...look}
          details={<span className="break-all">From {caller.fromAddress}</span>}
        />
      );
    case "schedule":
      return (
        <EntityBadge
          kind="schedule"
          name={caller.triggerName}
          href={
            caller.projectId
              ? `/projects/${caller.projectId}/schedules/${caller.triggerId}`
              : `/agents/${caller.agentId}#agent-schedules`
          }
          {...look}
          details="Ran on this schedule. Opens the schedule and its runs."
        />
      );
  }
}

function AccountBadge({
  actorKind,
  actorId,
  name,
  className,
  ...look
}: {
  actorKind: RunCallerFields["actorKind"];
  actorId: string;
  name: string | null;
  className?: string;
} & BadgeLook) {
  if (actorKind === "serviceAccount") {
    return (
      <EntityBadge
        kind="serviceAccount"
        name={name ?? "Service account"}
        href={`/settings/service-accounts/${actorId}`}
        className={className}
        {...look}
      />
    );
  }
  const [kind, fallbackName] = ACCOUNT_KINDS[actorKind];
  return (
    <EntityBadge
      kind={kind}
      name={name ?? fallbackName}
      className={className}
      {...look}
    />
  );
}

const ACCOUNT_KINDS = {
  user: ["person", "Unknown user"],
  team: ["team", "A team"],
  organization: ["organization", "Your organization"],
  oauthClient: ["oauthClient", "An OAuth client"],
  system: ["system", "Automation"],
  serviceAccount: ["serviceAccount", "Service account"],
} as const satisfies Record<
  RunCallerFields["actorKind"],
  readonly [EntityKind, string]
>;

/** `owner/repo/.github/workflows/triage.yml@refs/heads/main` → `triage.yml`. */
function workflowFileName(workflowRef: string): string {
  const path = workflowRef.split("@")[0] ?? workflowRef;
  return path.slice(path.lastIndexOf("/") + 1) || workflowRef;
}
