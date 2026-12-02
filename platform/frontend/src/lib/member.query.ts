import {
  archestraApiSdk,
  type archestraApiTypes,
  calculatePaginationMeta,
} from "@archestra/shared";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { UserSelectOption } from "@/components/user-select-option";
import { authClient } from "@/lib/clients/auth/auth-client";
import { useAllMatching } from "@/lib/hooks/use-all-matching";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";
import { invitationKeys } from "./invitation.keys";
import {
  organizationKeys,
  useActiveOrganizationId,
} from "./organization.query";
import {
  parseRoleAssignmentBlocked,
  RoleAssignmentBlockedError,
} from "./role-assignment-blocked";

const { bulkDeleteMembers, getMembersOwnedResources, getMembers } =
  archestraApiSdk;

/**
 * Query keys for member/invitation queries
 */
export const memberKeys = {
  all: ["members"] as const,
  lists: () => [...memberKeys.all, "list"] as const,
  paginated: (query: Record<string, string | number | undefined>) =>
    [...memberKeys.lists(), "paginated", query] as const,
};

type MembersQuery = NonNullable<archestraApiTypes.GetMembersData["query"]>;
type MembersResponse = archestraApiTypes.GetMembersResponses["200"];
export type Member = MembersResponse["data"][number];
export type MemberBulkTarget =
  archestraApiTypes.BulkDeleteMembersData["body"]["targets"][number];
export type MemberBulkOutcome =
  archestraApiTypes.BulkDeleteMembersResponses["200"];

type InvitationsQuery = { limit: number; offset: number; email?: string };
export type Invitation = {
  id: string;
  email: string;
  role: string | null;
  expiresAt: string;
  status: string;
};
type PaginatedInvitationsResponse = {
  data: Invitation[];
  pagination: {
    currentPage: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
};
type RawInvitation = NonNullable<
  Awaited<ReturnType<typeof authClient.organization.listInvitations>>["data"]
>[number];

/**
 * Paginated members hook with search and role filter support
 */
/**
 * Every member matching the table's filters, not just the page in view.
 *
 * This is the whole roster the table paginates over — users who have not
 * completed signup are members too, so "every user matching these filters"
 * covers them as well.
 */
export function useAllMatchingMembers(
  query: Pick<MembersQuery, "name" | "role">,
  options?: { enabled?: boolean },
) {
  return useAllMatching({
    queryKey: [...memberKeys.all, "all-matching", query],
    enabled: options?.enabled,
    fetchPage: async ({ limit, offset }) => {
      const response = await getMembers({ query: { ...query, limit, offset } });
      throwOnApiError(response.error, { toastOnError: false });
      return response.data?.data ?? [];
    },
  });
}

export function useMembersPaginated(
  query: Required<Pick<MembersQuery, "limit" | "offset">> &
    Pick<MembersQuery, "name" | "role" | "sortBy" | "sortDirection">,
  options?: { enabled?: boolean },
) {
  return useQuery({
    enabled: options?.enabled ?? true,
    queryKey: memberKeys.paginated(query),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const response = await getMembers({ query });
      throwOnApiError(response.error, { toastOnError: false });
      return (
        response.data ?? {
          data: [] as Member[],
          pagination: {
            currentPage: 1,
            limit: query.limit,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrev: false,
          },
        }
      );
    },
  });
}

/**
 * Server-side member search for the user pickers.
 *
 * Every picker needs the same three things — debounce the keystrokes, ask the
 * API instead of filtering a locally-held roster, and keep the currently
 * selected user in the list even when the active query no longer matches them
 * (otherwise the trigger falls back to a bare id or an empty label). Owning
 * that here keeps the pickers from re-deriving it, each slightly differently.
 *
 * Pass `selectedUserIds` so the selection is retained; pass `enabled: false`
 * to hold the request back until a dialog is actually open.
 */
export function useMemberSearch({
  selectedUserIds = [],
  limit = 50,
  enabled = true,
}: {
  selectedUserIds?: string[];
  limit?: number;
  enabled?: boolean;
} = {}) {
  const [searchQuery, setSearchQuery] = useState("");
  const debouncedSearch = useDebouncedValue(searchQuery, 250);
  const { data, isFetching } = useMembersPaginated(
    { limit, offset: 0, name: debouncedSearch || undefined },
    { enabled },
  );

  const results = useMemo(
    () =>
      (data?.data ?? []).map((member) => ({
        userId: member.userId,
        name: member.name,
        email: member.email,
      })),
    [data],
  );

  // Remember everyone we've rendered so a selection made under an earlier
  // query can still be labelled under the current one.
  const seenUsers = useRef<Record<string, UserSelectOption>>({});
  for (const user of results) {
    seenUsers.current[user.userId] = user;
  }

  // Cheap enough to redo each render, and no consumer keys an effect off this
  // list — so it stays plain rather than memoised on a hand-rolled key derived
  // from the (freshly allocated every render) selectedUserIds array.
  const present = new Set(results.map((user) => user.userId));
  const retained = selectedUserIds
    .filter((userId) => !present.has(userId))
    .map((userId) => seenUsers.current[userId])
    .filter((user): user is UserSelectOption => Boolean(user));
  const users = [...retained, ...results];

  // True while the typed query is still debouncing or its fetch is in flight,
  // so a picker can say "Searching…" instead of a premature "no results".
  const isSearching = searchQuery !== debouncedSearch || isFetching;

  return {
    users,
    isSearching,
    onSearchQueryChange: setSearchQuery,
    emptyMessage: isSearching ? "Searching…" : "No matching users found.",
  };
}

/**
 * Paginated invitations hook (pending invitations only)
 */
export function useInvitationsPaginated(query: InvitationsQuery) {
  const { data: activeOrganizationId } = useActiveOrganizationId();

  return useQuery<PaginatedInvitationsResponse>({
    queryKey: invitationKeys.paginated({
      ...query,
      organizationId: activeOrganizationId,
    }),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!activeOrganizationId) {
        return buildEmptyPaginatedInvitations(query);
      }

      const allInvitations = await listPendingInvitations(activeOrganizationId);

      const email = query.email?.trim().toLowerCase();
      const matches = email
        ? allInvitations.filter((invitation) =>
            invitation.email.toLowerCase().includes(email),
          )
        : allInvitations;
      const paginatedInvitations = matches.slice(
        query.offset,
        query.offset + query.limit,
      );

      return {
        data: paginatedInvitations,
        pagination: calculatePaginationMeta(matches.length, {
          limit: query.limit,
          offset: query.offset,
        }),
      };
    },
    enabled: !!activeOrganizationId,
  });
}

/**
 * Update a member's role via better-auth
 */
export function useUpdateMemberRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      memberId,
      role,
    }: {
      memberId: string;
      role: string;
    }) => {
      const response = await authClient.organization.updateMemberRole({
        memberId,
        // better-auth's client types only admit its built-in role names;
        // custom and platform-defined roles pass through as plain strings.
        role: role as Parameters<
          typeof authClient.organization.updateMemberRole
        >[0]["role"],
      });
      if (response.error) {
        // A refused role is explained in the dialog, not a toast.
        throw (
          parseRoleAssignmentBlocked(response.error) ??
          new Error(response.error.message ?? "Failed to update role")
        );
      }
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: memberKeys.all });
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      toast.success("Member roles updated");
    },
    onError: (error: Error) => {
      if (error instanceof RoleAssignmentBlockedError) return;
      toast.error("Failed to update role", { description: error.message });
    },
  });
}

export type MemberOwnedResources =
  archestraApiTypes.GetMemberOwnedResourcesResponses["200"];

/**
 * What the given members own, taken together: what others use (which moves to
 * a new owner when they are removed) and how many personal items are deleted
 * with them. One request however many members are asked about.
 */
export function useMembersOwnedResources(
  userIds: string[],
  { enabled = true }: { enabled?: boolean } = {},
) {
  // The same people in another order are the same question.
  const sortedIds = useMemo(() => [...userIds].sort(), [userIds]);
  return useQuery({
    queryKey: [...memberKeys.all, "owned-resources", sortedIds] as const,
    queryFn: async () => {
      const { data, error } = await getMembersOwnedResources({
        body: { userIds: sortedIds },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? { shared: [], personal: [] };
    },
    enabled: enabled && sortedIds.length > 0,
  });
}

/**
 * Remove one accepted member. Everything they shared with others goes to
 * `newOwnerId`, or to you when it is omitted.
 */
export function useRemoveMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { memberId: string; newOwnerId?: string }) => {
      const response = await bulkDeleteMembers({
        body: {
          targets: [{ kind: "member", id: params.memberId }],
          newOwnerId: params.newOwnerId,
        },
      });
      if (response.error) {
        handleApiError(response.error);
        throw toApiError(response.error);
      }
      const failed = response.data?.failed[0];
      if (failed) {
        toast.error("Failed to remove member", { description: failed.error });
        throw new Error(failed.error);
      }
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({
        queryKey: organizationKeys.memberSignupStatus(),
      });
      toast.success("Member removed");
    },
    // After a refusal too: the usual reason is a list that is out of date,
    // such as a member someone else has just removed.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: memberKeys.all }),
  });
}

/**
 * Removes accepted and pending-signup members in one typed backend batch.
 * Everything they shared with others goes to `newOwnerId`, or to you when it
 * is omitted.
 */
export function useBulkDeleteMembers() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: {
      targets: MemberBulkTarget[];
      newOwnerId?: string;
    }) => {
      const response = await bulkDeleteMembers({ body: params });
      if (response.error) {
        handleApiError(response.error);
        throw toApiError(response.error);
      }
      return response.data as MemberBulkOutcome;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: memberKeys.lists() });
      queryClient.invalidateQueries({
        queryKey: organizationKeys.memberSignupStatus(),
      });
    },
  });
}

/**
 * Every pending invitation of the organization, for a reader that filters
 * them itself: a role's page lists the ones that carry the role.
 */
export function usePendingInvitations(options?: { enabled?: boolean }) {
  const { data: activeOrganizationId } = useActiveOrganizationId();
  return useQuery({
    queryKey: invitationKeys.pending(activeOrganizationId),
    queryFn: () =>
      activeOrganizationId ? listPendingInvitations(activeOrganizationId) : [],
    enabled: !!activeOrganizationId && options?.enabled !== false,
  });
}

/**
 * Cancel/revoke a pending invitation via better-auth
 */
export function useCancelInvitationMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (invitationId: string) => {
      const response = await authClient.organization.cancelInvitation({
        invitationId,
      });
      if (response.error) {
        throw new Error(
          response.error.message ?? "Failed to cancel invitation",
        );
      }
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: invitationKeys.lists() });
      toast.success("Invitation cancelled");
    },
    onError: (error: Error) => {
      toast.error("Failed to cancel invitation", {
        description: error.message,
      });
    },
  });
}

async function listPendingInvitations(
  organizationId: string,
): Promise<Invitation[]> {
  const response = await authClient.organization.listInvitations({
    query: { organizationId },
  });
  return (
    response.data
      ?.filter((invitation: RawInvitation) => invitation.status === "pending")
      .map((invitation: RawInvitation) => ({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role ?? null,
        expiresAt:
          invitation.expiresAt?.toISOString() ?? new Date().toISOString(),
        status: invitation.status,
      })) ?? []
  );
}

function buildEmptyPaginatedInvitations(query: InvitationsQuery) {
  return {
    data: [] as Invitation[],
    pagination: calculatePaginationMeta(0, {
      limit: query.limit,
      offset: query.offset,
    }),
  };
}
