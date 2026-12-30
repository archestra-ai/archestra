"use client";

import { useNewOwnerPicker } from "@/components/new-owner-picker";
import {
  groupOwnedResources,
  OWNED_RESOURCE_KIND_ICONS,
  ownedResourceKindLabel,
} from "@/components/owned-resource-groups";
import { ReassignDialog } from "@/components/reassign-dialog";
import {
  type Member,
  useMemberOwnedResources,
  useRemoveMember,
} from "@/lib/member.query";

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
  const owned = useMemberOwnedResources(member.userId);
  const removeMember = useRemoveMember();
  const memberName = member.name || member.email;
  const shared = owned.data?.shared ?? [];
  const personal = owned.data?.personal ?? [];
  const hasShared = shared.length > 0;
  const owner = useNewOwnerPicker({
    shared,
    blockedReason: owned.data?.blockedReason,
    missingPermissions: owned.data?.missingPermissions,
    target: { kind: "member", name: memberName },
    excluded: { userId: member.userId, name: memberName },
  });
  const { ownerName } = owner;
  const canConfirm =
    !removeMember.isPending && !owned.isPending && owner.canConfirm;

  return (
    <ReassignDialog
      onOpenChange={onOpenChange}
      title={`Remove ${memberName}`}
      description={
        hasShared
          ? `${memberName} leaves the organization. Pick who looks after what they share with others.`
          : `${memberName} leaves the organization and loses access to everything in it.`
      }
      picker={owner.picker}
      moving={{
        title: (
          <span key={ownerName}>
            Moves to <span className="text-foreground">{ownerName}</span>
          </span>
        ),
        groups: groupOwnedResources(shared, {
          teamMembers: describeTeamMembers,
        }),
      }}
      deleted={{
        counts: personal.map((p) => ({
          key: p.kind,
          label: ownedResourceKindLabel(p.kind, p.count),
          icon: OWNED_RESOURCE_KIND_ICONS[p.kind],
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
              newOwnerId: owner.newOwnerId,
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

/** A team's own row: who is in it once the member has left. */
function describeTeamMembers(others: number): string {
  if (others === 0) return "No other members";
  return `${others} ${others === 1 ? "member" : "members"}`;
}
