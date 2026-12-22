import {
  AppWindow,
  BookOpen,
  Bot,
  CircleAlert,
  Gauge,
  Network,
  Server,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import Link from "@/components/link";
import {
  ReassignDialog,
  type ReassignGroup,
} from "@/components/reassign-dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type EnvironmentDependent,
  type EnvironmentDependentKind,
  type EnvironmentWithAssignedCount,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";

type NetworkPolicy = EnvironmentWithAssignedCount["networkPolicy"];

type Destination = {
  id: string;
  name: string;
  namespace: string | null;
  networkPolicy: NetworkPolicy;
};

/**
 * Confirms deleting an environment. Objects that use it move to the
 * environment the person picks; the notice says what that changes, and the
 * server's pre-check names any object the destination would refuse, so
 * nothing moves unless everything can.
 */
export function DeleteEnvironmentDialog({
  target,
  onClose,
  onDeleted,
}: {
  target: EnvironmentWithAssignedCount;
  onClose: () => void;
  /** After the environment is gone, before `onClose` (its page leaves). */
  onDeleted?: () => void;
}) {
  const deleteMutation = useDeleteEnvironment();
  const [destinationId, setDestinationId] = useState("");
  const { data, isPending, isError, isFetching } = useEnvironmentDependents(
    target.id,
    destinationId || undefined,
  );
  const { data: environmentList } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();

  const dependents = data?.dependents ?? [];
  const usageLimitCount = data?.usageLimitCount ?? 0;
  const inUse = dependents.length > 0;
  const cannotReassign = dependents.some((item) => !item.canReassign);
  const blocked = destinationId
    ? dependents.filter((item) => item.blockedReason)
    : [];

  const destinations: Destination[] = [
    {
      id: "default",
      name: defaultEnvironment.name,
      namespace: defaultEnvironment.namespace,
      networkPolicy: defaultEnvironment.networkPolicy as NetworkPolicy,
    },
    ...(environmentList?.environments ?? [])
      // Hide places the caller can deploy nothing to; the server's pre-check
      // names anything else a destination would refuse.
      .filter(
        (environment) =>
          environment.id !== target.id && environment.deployKinds.length > 0,
      )
      .map((environment) => ({
        id: environment.id,
        name: environment.name,
        namespace: environment.namespace,
        networkPolicy: environment.networkPolicy,
      })),
  ];
  const destination = destinations.find((item) => item.id === destinationId);
  const destinationName = destination?.name ?? "the new environment";
  const effectivePolicy = (policy: NetworkPolicy) =>
    policy ?? (defaultEnvironment.networkPolicy as NetworkPolicy);
  const kinds = new Set(dependents.map((item) => item.kind));

  // Nothing to move: the ordinary confirmation, as everywhere else.
  if (!inUse) {
    return (
      <DeleteConfirmDialog
        open
        onOpenChange={(open) => !open && !deleteMutation.isPending && onClose()}
        title={`Delete ${target.name}?`}
        description={
          isPending
            ? "Checking what uses this environment…"
            : isError
              ? "We couldn't check what uses this environment. Close this dialog and try again."
              : `This removes the ${target.name} environment${
                  usageLimitCount > 0
                    ? ` and its ${usageLimitCount === 1 ? "usage limit" : "usage limits"}`
                    : ""
                }. This can't be undone.`
        }
        isPending={deleteMutation.isPending}
        confirmDisabled={isPending || isError || isFetching}
        onConfirm={() =>
          deleteMutation.mutate(
            { id: target.id },
            {
              onSuccess: () => {
                onDeleted?.();
                onClose();
              },
            },
          )
        }
      />
    );
  }

  return (
    <ReassignDialog
      onOpenChange={(open) => !open && !deleteMutation.isPending && onClose()}
      title={`Delete ${target.name}`}
      description="Existing objects already use this environment. Choose which environment to move them to before deleting it."
      notice={
        !cannotReassign ? (
          <ImpactNotice
            kinds={kinds}
            destinationName={destinationName}
            picked={!!destination}
            toDefault={destinationId === "default"}
            egress={
              destination
                ? {
                    from: describeEgress(effectivePolicy(target.networkPolicy)),
                    to: describeEgress(
                      effectivePolicy(destination.networkPolicy),
                    ),
                  }
                : null
            }
            namespace={
              destination && destination.namespace !== target.namespace
                ? (destination.namespace ?? "the platform namespace")
                : null
            }
          />
        ) : null
      }
      picker={{
        label: "Move to",
        htmlFor: "delete-environment-target",
        control: (
          <Select
            value={destinationId}
            onValueChange={setDestinationId}
            disabled={cannotReassign || deleteMutation.isPending}
          >
            <SelectTrigger id="delete-environment-target" className="w-full">
              <SelectValue placeholder="Choose an environment" />
            </SelectTrigger>
            <SelectContent>
              {destinations.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ),
        error: cannotReassign ? (
          <span>
            You need permission to edit every object here before you can move
            them and delete {target.name}.
          </span>
        ) : blocked.length > 0 && !isFetching ? (
          <span>
            {explainBlocked({
              blocked,
              destinationName,
              blocksAllEgress:
                effectivePolicy(destination?.networkPolicy ?? null)
                  ?.egressMode === "off",
            })}
          </span>
        ) : undefined,
      }}
      blocked={{
        title: (
          <span>
            Can't move to{" "}
            <span className="text-foreground">{destinationName}</span>
          </span>
        ),
        groups: groupDependents(blocked),
      }}
      moving={{
        title: (
          <span>
            Moves to <span className="text-foreground">{destinationName}</span>
          </span>
        ),
        groups: groupDependents(
          dependents.filter((item) => !blocked.includes(item)),
        ),
      }}
      deleted={{
        counts:
          usageLimitCount > 0
            ? [
                {
                  key: "usage-limit",
                  label: usageLimitCount === 1 ? "Usage limit" : "Usage limits",
                  icon: Gauge,
                  count: usageLimitCount,
                },
              ]
            : [],
        note: <span>These belong to {target.name} and go away with it.</span>,
      }}
      footerNote={
        deleteMutation.isError ? (
          <p className="text-destructive text-xs">
            <span>
              {target.name} was not deleted. Anything already moved stays in its
              new environment; review what's left and try again.
            </span>
          </p>
        ) : null
      }
      confirm={{
        label: deleteMutation.isPending
          ? "Moving and deleting…"
          : "Move and delete",
        disabled:
          isPending ||
          isError ||
          isFetching ||
          deleteMutation.isPending ||
          cannotReassign ||
          !destinationId ||
          blocked.length > 0,
        onConfirm: () =>
          deleteMutation.mutate(
            {
              id: target.id,
              targetEnvironmentId: destinationId,
            },
            {
              onSuccess: () => {
                onDeleted?.();
                onClose();
              },
            },
          ),
      }}
    />
  );
}

// ===================================================================
// Internal helpers
// ===================================================================

function ImpactNotice({
  kinds,
  destinationName,
  picked,
  toDefault,
  egress,
  namespace,
}: {
  kinds: Set<EnvironmentDependentKind>;
  destinationName: string;
  picked: boolean;
  toDefault: boolean;
  egress: { from: string; to: string } | null;
  namespace: string | null;
}) {
  const d = destinationName;
  const egressChange =
    egress && egress.from !== egress.to
      ? `go from ${egress.from} to ${egress.to} egress`
      : picked
        ? "keep the same egress"
        : `run under ${d}'s egress policy and image rules`;
  const servers = kinds.has("mcpServer");
  const apps = kinds.has("app");
  const lines: { key: string; label: string; text: string }[] = [];
  if (servers || apps)
    lines.push({
      key: "server",
      label:
        servers && apps
          ? "MCP servers and apps"
          : apps
            ? "MCP Apps"
            : "MCP servers",
      text: `${egressChange}${namespace ? ` and redeploy into ${namespace}` : picked ? " and restart" : ". Installed ones restart"}.`,
    });
  if (kinds.has("agent"))
    lines.push({
      key: "agent",
      label: "Agents",
      text: `see ${d}'s tools, skills and knowledge, and their code sandboxes follow its egress policy${egress && egress.from !== egress.to ? ` (${egress.to})` : ""}.`,
    });
  if (kinds.has("mcpGateway"))
    lines.push({
      key: "gateway",
      label: "MCP gateways",
      text: `expose the tools available in ${d}.`,
    });
  if (kinds.has("skill"))
    lines.push({
      key: "skill",
      label: "Skills",
      text: toDefault
        ? `limited to this environment alone become available in every environment, since ${d} can't limit skills.`
        : `become available to agents in ${d} instead.`,
    });
  if (kinds.has("knowledgeConnector"))
    lines.push({
      key: "connector",
      label: "Knowledge connectors",
      text: `sync through ${d}'s network and are searchable by its agents.`,
    });

  return (
    <InlineNotice variant="warning">
      <TriangleAlert />
      <span className="font-medium">
        {picked
          ? `Moving to ${d} changes how these objects run`
          : "Moving changes how these objects run"}
      </span>
      <InlineNoticeText>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {lines.map((line) => (
            <li key={line.key}>
              <span>
                <span className="font-medium">{line.label}</span> {line.text}
              </span>
            </li>
          ))}
        </ul>
      </InlineNoticeText>
    </InlineNotice>
  );
}

/**
 * Why the destination refuses, in one sentence per cause, e.g. "5 MCP servers
 * connect to hosts on the internet, but Sandbox blocks all outbound internet."
 */
function explainBlocked({
  blocked,
  destinationName: d,
  blocksAllEgress,
}: {
  blocked: EnvironmentDependent[];
  destinationName: string;
  blocksAllEgress: boolean;
}): string {
  const byCode = new Map<string, EnvironmentDependent[]>();
  for (const item of blocked) {
    const code = item.blockedCode ?? "other";
    byCode.set(code, [...(byCode.get(code) ?? []), item]);
  }
  const sentences = [...byCode.entries()].map(([code, items]) => {
    const subject = countLabel(items);
    const one = items.length === 1;
    switch (code) {
      case "egress":
        return blocksAllEgress
          ? `${subject} ${one ? "connects" : "connect"} to the internet, but ${d} blocks all outbound internet.`
          : `${subject} ${one ? "connects to a host" : "connect to hosts"} ${d}'s egress allowlist doesn't include.`;
      case "configRule":
        return `${subject} ${one ? "has config values" : "have config values"} ${d}'s validation rule rejects.`;
      case "nameTaken":
        return `${subject} ${one ? "has" : "have"} the same name as an MCP server already in ${d}.`;
      case "permission":
        return `You don't have permission to deploy ${[...new Set(items.map((item) => inSentence(KINDS[item.kind].many)))].join(", ")} to ${d}.`;
      default:
        return `${d} can't take ${subject}.`;
    }
  });
  return `${sentences.join(" ")} They're listed under "Can't move" below. Pick another environment, or fix them first.`;
}

function countLabel(items: EnvironmentDependent[]): string {
  const kinds = new Set(items.map((item) => item.kind));
  const n = items.length;
  if (kinds.size === 1) {
    const meta = KINDS[items[0].kind];
    return `${n} ${inSentence(n === 1 ? meta.one : meta.many)}`;
  }
  return `${n} ${n === 1 ? "object" : "objects"}`;
}

/** "Agents" → "agents" mid-sentence; acronyms such as "MCP" stay. */
function inSentence(label: string): string {
  return /^[A-Z][a-z]/.test(label)
    ? label[0].toLowerCase() + label.slice(1)
    : label;
}

function groupDependents(dependents: EnvironmentDependent[]): ReassignGroup[] {
  return KIND_ORDER.flatMap((kind) => {
    const items = dependents.filter((item) => item.kind === kind);
    if (items.length === 0) return [];
    const meta = KINDS[kind];
    return [
      {
        key: kind,
        label: items.length === 1 ? meta.one : meta.many,
        icon: meta.icon,
        items: items.map((item, index) => ({
          id: item.id ?? `hidden-${kind}-${index}`,
          name: item.id ? (
            <Link className="hover:underline" href={meta.href(item.name)}>
              {item.name}
            </Link>
          ) : (
            <span className="text-muted-foreground italic">{item.name}</span>
          ),
          note: item.blockedReason ? (
            <span className="flex items-start gap-1 text-destructive">
              <CircleAlert className="mt-0.5 size-3 shrink-0" />
              <span>{item.blockedReason}</span>
            </span>
          ) : undefined,
        })),
      },
    ];
  });
}

function describeEgress(policy: NetworkPolicy): string {
  const mode = policy?.egressMode ?? "unrestricted";
  if (mode === "off") return "Block all";
  if (mode === "unrestricted" || !policy) return "Public internet";
  const rules = policy.allowedDomains.length + policy.allowedCidrs.length;
  const preset =
    policy.domainPreset === "common_dependencies"
      ? "common dependencies"
      : policy.domainPreset === "package_managers"
        ? "package managers"
        : null;
  const parts = [preset, rules > 0 ? `${rules} rules` : null].filter(Boolean);
  return parts.length > 0 ? `Allowlist (${parts.join(", ")})` : "Allowlist";
}

const KIND_ORDER: EnvironmentDependentKind[] = [
  "agent",
  "mcpGateway",
  "mcpServer",
  "app",
  "skill",
  "knowledgeConnector",
];

const search = (path: string) => (name: string) =>
  `${path}?search=${encodeURIComponent(name)}`;

const KINDS: Record<
  EnvironmentDependentKind,
  {
    one: string;
    many: string;
    icon: ReassignGroup["icon"];
    href: (name: string) => string;
  }
> = {
  agent: { one: "Agent", many: "Agents", icon: Bot, href: search("/agents") },
  mcpGateway: {
    one: "MCP gateway",
    many: "MCP gateways",
    icon: Network,
    href: search("/mcp/gateways"),
  },
  mcpServer: {
    one: "MCP server",
    many: "MCP servers",
    icon: Server,
    href: search("/mcp/registry"),
  },
  app: {
    one: "MCP App",
    many: "MCP Apps",
    icon: AppWindow,
    href: search("/apps"),
  },
  skill: {
    one: "Skill",
    many: "Skills",
    icon: Sparkles,
    href: search("/skills"),
  },
  knowledgeConnector: {
    one: "Knowledge connector",
    many: "Knowledge connectors",
    icon: BookOpen,
    href: () => "/knowledge/connectors",
  },
};
