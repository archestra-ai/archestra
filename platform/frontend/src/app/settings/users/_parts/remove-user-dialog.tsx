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
  UsersRound,
} from "lucide-react";
import { useState } from "react";
import {
  ReassignDialog,
  type ReassignGroup,
} from "@/components/reassign-dialog";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { useSession } from "@/lib/auth/auth.query";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import {
  type Member,
  type MemberOwnedResources,
  useMemberOwnedResources,
  useRemoveMember,
} from "@/lib/member.query";
import { useOrganization } from "@/lib/organization.query";

/**
 * Confirms removing a member. Everything they share with others, and the
 * teams they created, moves to a new owner the admin picks (themselves by
 * default); what only they could see is deleted with them.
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
  const shared = owned.data?.shared ?? [];
  const personal = owned.data?.personal ?? [];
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
          {owned.isPending
            ? "Checking what they own…"
            : owned.isError
              ? "We couldn't check what they own. Anything they shared with others will move to you."
              : `${memberName} doesn't own anything in the organization.`}
        </span>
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

type OwnedKind = MemberOwnedResources["personal"][number]["kind"];
type SharedItem = MemberOwnedResources["shared"][number];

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
          <span>
            {item.kind === "team"
              ? describeTeamMembers(item.sharedWith.people)
              : describeSharedWith(item.sharedWith)}
          </span>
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

/** A team's own row: who is in it once the member has left. */
function describeTeamMembers(others: number): string {
  if (others === 0) return "No other members";
  return `${others} ${others === 1 ? "member" : "members"}`;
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
  team: { one: "Team", many: "Teams" },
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
  team: UsersRound,
};
