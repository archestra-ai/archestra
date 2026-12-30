"use client";

import {
  AppWindow,
  Bot,
  FolderKanban,
  Globe,
  Network,
  Puzzle,
  Server,
  Sparkles,
  Users,
} from "lucide-react";
import { useState } from "react";
import {
  ReassignDialog,
  type ReassignGroup,
} from "@/components/reassign-dialog";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import {
  type Member,
  type MemberOwnedResources,
  useMemberOwnedResources,
  useRemoveMember,
} from "@/lib/member.query";
import { useOrganization } from "@/lib/organization.query";
import { useAllMatchingProjects } from "@/lib/projects/projects.query";
import { useTeams } from "@/lib/teams/team.query";

/**
 * Confirms removing a member. Everything they share with others moves to a
 * new owner the admin picks (themselves by default); what only they could see
 * is deleted with them. Teams they created stay as they are.
 */
export function RemoveUserDialog({
  member,
  onOpenChange,
}: {
  member: Member;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: session } = useSession();
  const currentUserId = session?.user.id ?? "";
  const owned = useMemberOwnedResources(member.userId);
  const removeMember = useRemoveMember();
  const memberName = member.name || member.email;
  const projects = useOwnedProjects(member.userId);
  const shared: SharedItem[] = [
    ...(owned.data?.shared ?? []),
    ...projects.shared,
  ];
  const personal: PersonalCount[] = [
    ...(owned.data?.personal ?? []),
    ...(projects.personalCount > 0
      ? [{ kind: "project" as const, count: projects.personalCount }]
      : []),
  ];
  const { data: teams } = useTeams({ includeRelations: false });
  const createdTeams = (teams ?? []).filter(
    (team) => team.createdBy === member.userId,
  );
  const hasShared = shared.length > 0;

  // Start on the organization's configured new owner, unless that is the
  // person being removed; else on you.
  const { data: organization } = useOrganization();
  const configuredOwnerId = organization?.departingMemberOwnerId;
  const defaultOwnerId =
    configuredOwnerId && configuredOwnerId !== member.userId
      ? configuredOwnerId
      : currentUserId;
  const [pickedOwnerId, setNewOwnerId] = useState<string | null>(null);
  const newOwnerId = pickedOwnerId ?? defaultOwnerId;

  const ownerLookup = useMemberOptionsReferences({
    ids: newOwnerId && newOwnerId !== currentUserId ? [newOwnerId] : [],
  });
  const pickedRow = ownerLookup.data?.find((row) => row.id === newOwnerId);
  const ownerName = !newOwnerId
    ? "the new owner"
    : newOwnerId === currentUserId
      ? "you"
      : pickedRow?.name || pickedRow?.email || "the new owner";
  const pickedMember = newOwnerId === member.userId;
  const canConfirm =
    !removeMember.isPending &&
    !owned.isPending &&
    !projects.isPending &&
    (!hasShared || (!!newOwnerId && !pickedMember));

  return (
    <ReassignDialog
      onOpenChange={onOpenChange}
      title={`Remove ${memberName}`}
      description={
        hasShared
          ? `${memberName} leaves the organization. Pick who looks after what they share with others.`
          : `${memberName} leaves the organization and loses access to everything in it.`
      }
      picker={
        hasShared
          ? {
              label: "New owner",
              control: (
                <RemoteUserSelect
                  source="members"
                  value={newOwnerId}
                  onValueChange={setNewOwnerId}
                  placeholder="Choose a member"
                  ariaLabel="New owner"
                  className="w-full"
                  excludeIds={[member.userId]}
                  pinnedOption={
                    session
                      ? {
                          value: currentUserId,
                          label: `You (${session.user.name})`,
                        }
                      : undefined
                  }
                />
              ),
              hint: (
                <span>
                  The new owner can edit and manage each item. People who use
                  them today keep their access.
                </span>
              ),
              error: pickedMember ? (
                <span>Choose someone other than {memberName}.</span>
              ) : undefined,
            }
          : undefined
      }
      moving={{
        title: (
          <span key={ownerName}>
            Moves to <span className="text-foreground">{ownerName}</span>
          </span>
        ),
        groups: groupByKind(shared),
      }}
      deleted={{
        counts: personal.map((p) => ({
          key: p.kind,
          label:
            p.count === 1 ? KIND_LABELS[p.kind].one : KIND_LABELS[p.kind].many,
          icon: KIND_ICONS[p.kind],
          count: p.count,
        })),
        note: (
          <span>
            Only {memberName} could see these, so they go away with their
            account.
          </span>
        ),
      }}
      empty={
        <span>
          {owned.isPending || projects.isPending
            ? "Checking what they own…"
            : owned.isError || projects.isError
              ? "We couldn't check what they own. Anything they shared with others will move to you."
              : `${memberName} doesn't own anything in the organization.`}
        </span>
      }
      footerNote={
        createdTeams.length > 0 ? (
          <p className="text-muted-foreground text-xs">
            Teams {memberName} created stay, with their members and access:{" "}
            {createdTeams.map((team) => team.name).join(", ")}.
          </p>
        ) : undefined
      }
      confirm={{
        label: removeMember.isPending ? "Removing..." : "Remove user",
        disabled: !canConfirm,
        onConfirm: () => {
          // `mutate`, not `mutateAsync`: the hook already toasts failures,
          // and the dialog stays open so the removal can be retried.
          removeMember.mutate(
            {
              memberId: member.id,
              newOwnerId: hasShared ? newOwnerId : undefined,
            },
            { onSuccess: () => onOpenChange(false) },
          );
        },
      }}
    />
  );
}

// ===================================================================
// Internal helpers
// ===================================================================

type OwnedKind = MemberOwnedResources["personal"][number]["kind"] | "project";
type SharedItem = Omit<MemberOwnedResources["shared"][number], "kind"> & {
  kind: OwnedKind;
};
type PersonalCount = { kind: OwnedKind; count: number };

/** The member's projects: shared ones move, the rest go with their account. */
function useOwnedProjects(userId: string): {
  shared: SharedItem[];
  personalCount: number;
  isPending: boolean;
  isError: boolean;
} {
  const permission = useHasPermissions({ project: ["read"] });
  const { data, isLoading, isError } = useAllMatchingProjects(
    { owner: [userId] },
    { enabled: !!permission.data },
  );
  const projects = data ?? [];
  const shared = projects.filter((project) => project.visibility !== null);
  return {
    shared: shared.map((project) => ({
      id: project.id,
      kind: "project",
      name: project.name,
      sharedWith: {
        organization: project.visibility === "organization",
        teams: project.shareTeamNames ?? [],
        people: project.shareUserNames?.length ?? 0,
      },
    })),
    personalCount: projects.length - shared.length,
    isPending: permission.isPending || isLoading,
    isError,
  };
}

function groupByKind(items: SharedItem[]): ReassignGroup[] {
  const groups = new Map<OwnedKind, SharedItem[]>();
  for (const item of items) {
    const list = groups.get(item.kind) ?? [];
    list.push(item);
    groups.set(item.kind, list);
  }
  return [...groups.entries()].map(([kind, list]) => ({
    key: kind,
    label: list.length === 1 ? KIND_LABELS[kind].one : KIND_LABELS[kind].many,
    icon: KIND_ICONS[kind],
    items: list.map((item) => ({
      id: item.id,
      name: item.name,
      detail: (
        <>
          <Users className="size-3" />
          <span>{describeSharedWith(item.sharedWith)}</span>
        </>
      ),
    })),
  }));
}

function describeSharedWith(sharedWith: SharedItem["sharedWith"]): string {
  if (sharedWith.organization) return "Everyone";
  const parts = [...sharedWith.teams];
  if (sharedWith.people > 0)
    parts.push(
      `${sharedWith.people} ${sharedWith.people === 1 ? "person" : "people"}`,
    );
  return parts.length > 0 ? parts.join(", ") : "Others";
}

const KIND_LABELS: Record<OwnedKind, { one: string; many: string }> = {
  agent: { one: "Agent", many: "Agents" },
  mcpGateway: { one: "MCP gateway", many: "MCP gateways" },
  skill: { one: "Skill", many: "Skills" },
  plugin: { one: "Plugin", many: "Plugins" },
  catalog: { one: "MCP server", many: "MCP servers" },
  app: { one: "App", many: "Apps" },
  remoteAgent: { one: "Remote agent", many: "Remote agents" },
  project: { one: "Project", many: "Projects" },
};

const KIND_ICONS: Record<OwnedKind, typeof Bot> = {
  agent: Bot,
  mcpGateway: Network,
  skill: Sparkles,
  plugin: Puzzle,
  catalog: Server,
  app: AppWindow,
  remoteAgent: Globe,
  project: FolderKanban,
};
