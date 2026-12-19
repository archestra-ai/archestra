// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "./utils/api";

export type MyDelegation =
  archestraApiTypes.GetMyServiceAccountDelegationsResponses["200"][number];
export type OnBehalfOf = NonNullable<
  archestraApiTypes.GetServiceAccountResponses["200"]["onBehalfOf"]
>;

const {
  approveServiceAccountDelegation,
  getMyServiceAccountDelegations,
  revokeServiceAccountDelegation,
} = archestraApiSdk;

const MY_DELEGATIONS_KEY = ["service-account-delegations", "mine"] as const;

/** The service accounts that ask to act on the signed-in person's behalf. */
export function useMyDelegations() {
  return useQuery({
    queryKey: MY_DELEGATIONS_KEY,
    queryFn: async () => {
      const { data, error } = await getMyServiceAccountDelegations();
      throwOnApiError(error);
      return data ?? [];
    },
  });
}

/**
 * How many service accounts wait on the signed-in person: proposed and not yet
 * approved, or paused because something they were approved for changed.
 */
export function useDelegationsAwaitingYou(): number {
  const { data } = useMyDelegations();
  return data?.filter(needsYou).length ?? 0;
}

/** Proposed, or paused by a change: either way it waits on the person. */
export function needsYou(delegation: Pick<MyDelegation, "status">): boolean {
  return delegation.status !== "active";
}

/** Where the account page lists them; the user menu links here. */
export const DELEGATIONS_SECTION_ID = "acting-on-your-behalf";

export function useApproveDelegation() {
  return useDelegationDecision({
    call: (id) => approveServiceAccountDelegation({ path: { id } }),
    success: "It can now act on your behalf",
  });
}

export function useRevokeDelegation() {
  return useDelegationDecision({
    call: (id) => revokeServiceAccountDelegation({ path: { id } }),
    success: "It no longer acts on your behalf",
  });
}

function useDelegationDecision(params: {
  call: (
    serviceAccountId: string,
  ) => Promise<{ data?: OnBehalfOf; error?: unknown }>;
  success: string;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (serviceAccountId: string) => {
      const { data, error } = await params.call(serviceAccountId);
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (_data, serviceAccountId) => {
      toast.success(params.success);
      queryClient.invalidateQueries({ queryKey: MY_DELEGATIONS_KEY });
      queryClient.invalidateQueries({
        queryKey: ["service-account", serviceAccountId],
      });
    },
  });
}
