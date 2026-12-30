"use client";

import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { newOwnerHint } from "@/components/owned-resource-groups";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useSession } from "@/lib/auth/auth.query";
import { useDefaultNewOwner } from "@/lib/default-new-owner.query";
import { useMemberOptionsReferences } from "@/lib/member-options.query";

/**
 * The "New owner" picker of a removal dialog, for a user and a service
 * account alike. It starts on whoever would take over with nobody picked
 * (the organization's configured new owner, else you). When the server says
 * the caller may not hand these resources over, the reason shows as a warning
 * under the picker and `canConfirm` is false, so nobody finds out by trying.
 */
export function useNewOwnerPicker(params: {
  /** What moves to the new owner. No picker when empty. */
  shared: Parameters<typeof newOwnerHint>[0];
  /** Why the caller may not hand these over, from the owned-resources call. */
  blockedReason?: string | null;
  /** The person being removed, who cannot be the new owner. */
  excluded?: { userId: string; name: string };
}) {
  const { shared, blockedReason, excluded } = params;
  const { data: session } = useSession();
  const currentUserId = session?.user.id ?? "";
  const hasShared = shared.length > 0;

  const defaultOwnerId = useDefaultNewOwner(
    excluded ? [excluded.userId] : [],
  ).id;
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
  const pickedExcluded = !!excluded && newOwnerId === excluded.userId;

  return {
    /** Send with the removal; undefined when nothing moves. */
    newOwnerId: hasShared ? newOwnerId : undefined,
    /** Reads in "Moves to …": "you", or the person's name. */
    ownerName,
    canConfirm:
      !hasShared || (!blockedReason && !!newOwnerId && !pickedExcluded),
    picker: hasShared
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
              disabled={!!blockedReason}
              excludeIds={excluded ? [excluded.userId] : undefined}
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
          hint: <span>{newOwnerHint(shared)}</span>,
          error: pickedExcluded ? (
            <span>Choose someone other than {excluded.name}.</span>
          ) : undefined,
          warning: blockedReason ? (
            <InlineNotice variant="warning" size="sm">
              <TriangleAlert />
              <InlineNoticeText>{blockedReason}</InlineNoticeText>
            </InlineNotice>
          ) : undefined,
        }
      : undefined,
  };
}
