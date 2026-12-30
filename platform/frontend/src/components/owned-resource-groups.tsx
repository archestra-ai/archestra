import type { archestraApiTypes } from "@archestra/shared";
import {
  AppWindow,
  Bot,
  FolderKanban,
  Globe,
  type LucideIcon,
  Network,
  Puzzle,
  Server,
  Sparkles,
  Users,
  UsersRound,
} from "lucide-react";
import type { ReassignGroup } from "@/components/reassign-dialog";

/** One resource that moves to a new owner when its owner goes away. */
export type MovingOwnedResource =
  archestraApiTypes.GetMemberOwnedResourcesResponses["200"]["shared"][number];
export type OwnedResourceKind = MovingOwnedResource["kind"];

/**
 * The "Moves to" ledger of a reassign dialog: what an owner leaves behind,
 * grouped by kind, each row naming who uses it. `teamMembers` words a team's
 * row, whose count is its members rather than who it is shared with.
 */
export function groupOwnedResources(
  items: MovingOwnedResource[],
  { teamMembers }: { teamMembers: (count: number) => string },
): ReassignGroup[] {
  const groups = new Map<OwnedResourceKind, MovingOwnedResource[]>();
  for (const item of items) {
    const list = groups.get(item.kind) ?? [];
    list.push(item);
    groups.set(item.kind, list);
  }
  return [...groups.entries()].map(([kind, list]) => ({
    key: kind,
    label: ownedResourceKindLabel(kind, list.length),
    icon: OWNED_RESOURCE_KIND_ICONS[kind],
    items: list.map((item) => ({
      id: item.id,
      name: item.name,
      detail: (
        <>
          <Users className="size-3" />
          <span>
            {item.kind === "team"
              ? teamMembers(item.sharedWith.people)
              : describeSharedWith(item.sharedWith)}
          </span>
        </>
      ),
    })),
  }));
}

export function ownedResourceKindLabel(
  kind: OwnedResourceKind,
  count: number,
): string {
  const labels = KIND_LABELS[kind];
  return count === 1 ? labels.one : labels.many;
}

export const OWNED_RESOURCE_KIND_ICONS: Record<OwnedResourceKind, LucideIcon> =
  {
    agent: Bot,
    mcpGateway: Network,
    skill: Sparkles,
    plugin: Puzzle,
    catalog: Server,
    app: AppWindow,
    remoteAgent: Globe,
    project: FolderKanban,
    team: UsersRound,
  };

// ===================================================================
// Internal helpers
// ===================================================================

function describeSharedWith(
  sharedWith: MovingOwnedResource["sharedWith"],
): string {
  if (sharedWith.organization) return "Everyone";
  const parts = [...sharedWith.teams];
  if (sharedWith.people > 0)
    parts.push(
      `${sharedWith.people} ${sharedWith.people === 1 ? "person" : "people"}`,
    );
  return parts.length > 0 ? parts.join(", ") : "Others";
}

const KIND_LABELS: Record<OwnedResourceKind, { one: string; many: string }> = {
  agent: { one: "Agent", many: "Agents" },
  mcpGateway: { one: "MCP gateway", many: "MCP gateways" },
  skill: { one: "Skill", many: "Skills" },
  plugin: { one: "Plugin", many: "Plugins" },
  catalog: { one: "MCP server", many: "MCP servers" },
  app: { one: "App", many: "Apps" },
  remoteAgent: { one: "Remote agent", many: "Remote agents" },
  project: { one: "Project", many: "Projects" },
  team: { one: "Team", many: "Teams" },
};
