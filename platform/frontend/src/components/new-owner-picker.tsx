"use client";

import { Lock } from "lucide-react";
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
  /** What the caller lacks for it, as `resource:action`, from the same call. */
  missingPermissions?: string[];
  /** Who is being removed or deleted, to name in the warning. */
  target: { kind: "member" | "serviceAccount"; name: string };
  /** The person being removed, who cannot be the new owner. */
  excluded?: { userId: string; name: string };
}) {
  const { shared, blockedReason, excluded, target } = params;
  const missingPermissions = params.missingPermissions ?? [];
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
            <HandoffBlockedNotice
              target={target}
              movingCount={shared.length}
              missingPermissions={missingPermissions}
              fallback={blockedReason}
            />
          ) : undefined,
        }
      : undefined,
  };
}

/** At most this many missing permissions are shown; the rest are counted. */
const MAX_SHOWN_PERMISSIONS = 4;

function HandoffBlockedNotice(props: {
  target: { kind: "member" | "serviceAccount"; name: string };
  movingCount: number;
  missingPermissions: string[];
  /** The server's sentence, shown when it names no permission. */
  fallback: string;
}) {
  const { target, movingCount, missingPermissions } = props;
  const member = target.kind === "member";
  const verb = member ? "remove" : "delete";
  const shown = missingPermissions.slice(0, MAX_SHOWN_PERMISSIONS);
  const hidden = missingPermissions.slice(MAX_SHOWN_PERMISSIONS);
  if (missingPermissions.length === 0) {
    return (
      <InlineNotice variant="warning" size="sm">
        <Lock />
        <InlineNoticeText>{props.fallback}</InlineNoticeText>
      </InlineNotice>
    );
  }
  return (
    <InlineNotice variant="warning" size="sm">
      <Lock />
      <span className="font-medium">
        You can't {verb} {target.name}
      </span>
      <InlineNoticeText>
        Handing over the{" "}
        {movingCount === 1 ? "1 thing" : `${movingCount} things`}{" "}
        {member ? "they share" : "it created"} needs{" "}
        {missingPermissions.length === 1
          ? "1 permission"
          : `${missingPermissions.length} permissions`}{" "}
        you don't have. Ask an administrator to {verb} {member ? "them" : "it"}.
      </InlineNoticeText>
      <InlineNoticeText>
        <ul
          aria-label="Permissions you don't have"
          className="mt-1 flex flex-wrap items-center gap-1"
        >
          {shown.map((permission) => (
            <li
              key={permission}
              className="rounded border border-current/25 bg-background/60 px-1.5 py-0.5 font-mono text-[11px] leading-4"
            >
              {permission}
            </li>
          ))}
          {hidden.length > 0 && (
            <li title={hidden.join(", ")} className="px-0.5 text-xs">
              +{hidden.length} more
            </li>
          )}
        </ul>
      </InlineNoticeText>
    </InlineNotice>
  );
}
