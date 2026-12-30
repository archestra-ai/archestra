import { useSession } from "@/lib/auth/auth.query";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import { useOrganization } from "@/lib/organization.query";

/**
 * Who takes over what a removed user or deleted service account leaves behind
 * when nobody is picked: the organization's configured new owner, else you.
 * The configured owner is passed over when they are among `excludeUserIds`
 * (the people being removed) or no longer a member. `name` reads in a
 * sentence: "you", or the person's name.
 */
export function useDefaultNewOwner(excludeUserIds: readonly string[] = []) {
  const { data: session } = useSession();
  const { data: organization } = useOrganization();
  const currentUserId = session?.user.id ?? "";
  const configuredId = organization?.departingMemberOwnerId;
  const candidateId =
    configuredId &&
    configuredId !== currentUserId &&
    !excludeUserIds.includes(configuredId)
      ? configuredId
      : null;
  const lookup = useMemberOptionsReferences({
    ids: candidateId ? [candidateId] : [],
  });
  const row = lookup.data?.find((option) => option.id === candidateId);
  if (!candidateId || (lookup.data && !row))
    return { id: currentUserId, name: currentUserId ? "you" : "the new owner" };
  return {
    id: candidateId,
    name: row?.name || row?.email || "the new owner",
  };
}
