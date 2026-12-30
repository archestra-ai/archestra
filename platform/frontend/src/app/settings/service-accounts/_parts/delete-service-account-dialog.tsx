"use client";

import {
  CalendarClock,
  FileText,
  Fingerprint,
  KeyRound,
  type LucideIcon,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import { useState } from "react";
import { groupOwnedResources } from "@/components/owned-resource-groups";
import { ReassignDialog } from "@/components/reassign-dialog";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { useSession } from "@/lib/auth/auth.query";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import { useOrganization } from "@/lib/organization.query";
import {
  type ServiceAccountOwnedResources,
  useDeleteServiceAccount,
  useServiceAccountOwnedResources,
} from "@/lib/service-account.query";

/**
 * Confirms deleting a service account, the way removing a user is confirmed.
 * What the account created, and the projects it owns, move to a new owner the
 * admin picks (the organization's configured new owner, or themselves, by
 * default); its keys and the automations that run as it are deleted with it.
 */
export function DeleteServiceAccountDialog({
  account,
  onOpenChange,
  onDeleted,
}: {
  account: { id: string; name: string };
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const { data: session } = useSession();
  const currentUserId = session?.user.id ?? "";
  const owned = useServiceAccountOwnedResources(account.id);
  const deleteAccount = useDeleteServiceAccount();
  const shared = owned.data?.shared ?? [];
  const deleted = owned.data?.deleted ?? [];
  const hasShared = shared.length > 0;

  const { data: organization } = useOrganization();
  const defaultOwnerId = organization?.departingMemberOwnerId || currentUserId;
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
  const canConfirm =
    !deleteAccount.isPending &&
    !owned.isPending &&
    (!hasShared || !!newOwnerId);

  return (
    <ReassignDialog
      onOpenChange={onOpenChange}
      title={`Delete ${account.name}`}
      description={
        hasShared
          ? `${account.name} is deleted and its API keys stop working at once. Pick who looks after what it created.`
          : `${account.name} is deleted and its API keys stop working at once. To stop it and keep it, disable it instead.`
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
            }
          : undefined
      }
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
        counts: deleted.map((entry) => ({
          key: entry.kind,
          label:
            entry.count === 1
              ? DELETED_LABELS[entry.kind].one
              : DELETED_LABELS[entry.kind].many,
          icon: DELETED_ICONS[entry.kind],
          count: entry.count,
        })),
        note: (
          <span>
            These only work as {account.name}, so they go away with it. To stop
            it and keep them, disable it instead.
          </span>
        ),
      }}
      empty={
        <span>
          {owned.isPending
            ? "Checking what it owns…"
            : owned.isError
              ? "We couldn't check what it owns. Anything it created will move to you."
              : `${account.name} doesn't own anything in the organization.`}
        </span>
      }
      confirm={{
        label: deleteAccount.isPending
          ? "Deleting..."
          : "Delete service account",
        disabled: !canConfirm,
        onConfirm: () => {
          // `mutate`, not `mutateAsync`: the hook already toasts failures,
          // and the dialog stays open so the deletion can be retried.
          deleteAccount.mutate(
            {
              id: account.id,
              newOwnerId: hasShared ? newOwnerId : undefined,
            },
            {
              onSuccess: () => {
                onOpenChange(false);
                onDeleted?.();
              },
            },
          );
        },
      }}
    />
  );
}

// ===================================================================
// Internal helpers
// ===================================================================

type DeletedKind = ServiceAccountOwnedResources["deleted"][number]["kind"];

function describeTeamMembers(members: number): string {
  if (members === 0) return "No members";
  return `${members} ${members === 1 ? "member" : "members"}`;
}

const DELETED_LABELS: Record<DeletedKind, { one: string; many: string }> = {
  apiKey: { one: "API key", many: "API keys" },
  scheduledTask: { one: "Scheduled task", many: "Scheduled tasks" },
  webhookTrigger: { one: "Webhook trigger", many: "Webhook triggers" },
  oauthClient: { one: "OAuth client", many: "OAuth clients" },
  federatedCredential: {
    one: "Federated credential",
    many: "Federated credentials",
  },
  file: { one: "File", many: "Files" },
};

const DELETED_ICONS: Record<DeletedKind, LucideIcon> = {
  apiKey: KeyRound,
  scheduledTask: CalendarClock,
  webhookTrigger: Webhook,
  oauthClient: ShieldCheck,
  federatedCredential: Fingerprint,
  file: FileText,
};
