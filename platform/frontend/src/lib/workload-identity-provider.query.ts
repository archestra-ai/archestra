// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "./utils/api";

export type WorkloadIdentityProvider =
  archestraApiTypes.GetWorkloadIdentityProvidersResponses["200"][number];
export type WorkloadIdentityProviderBody =
  archestraApiTypes.CreateWorkloadIdentityProviderData["body"];

const {
  createWorkloadIdentityProvider,
  deleteWorkloadIdentityProvider,
  getWorkloadIdentityProviders,
  updateWorkloadIdentityProvider,
} = archestraApiSdk;

export const WORKLOAD_IDENTITY_PROVIDERS_KEY = ["workload-identity-providers"];

/**
 * The organization's workload identity providers: the token issuers its
 * service accounts' and OAuth clients' federated credentials trust.
 * `enabled: false` skips the read for a caller who may not list them.
 */
export function useWorkloadIdentityProviders({
  enabled = true,
}: {
  enabled?: boolean;
} = {}) {
  return useQuery({
    queryKey: WORKLOAD_IDENTITY_PROVIDERS_KEY,
    enabled,
    queryFn: async (): Promise<WorkloadIdentityProvider[]> => {
      const { data, error } = await getWorkloadIdentityProviders();
      // The page renders its own QueryLoadError panel; don't also toast.
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useSaveWorkloadIdentityProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      /** Absent to add one. */
      id?: string;
      body: WorkloadIdentityProviderBody;
    }) => {
      const { data, error } = id
        ? await updateWorkloadIdentityProvider({ path: { id }, body })
        : await createWorkloadIdentityProvider({ body });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data, variables) => {
      if (!data) return;
      toast.success(
        variables.id
          ? "Workload identity provider updated"
          : "Workload identity provider added",
      );
      queryClient.invalidateQueries({
        queryKey: WORKLOAD_IDENTITY_PROVIDERS_KEY,
      });
    },
  });
}

export function useDeleteWorkloadIdentityProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await deleteWorkloadIdentityProvider({
        path: { id },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data) => {
      if (!data) return;
      toast.success("Workload identity provider deleted");
      queryClient.invalidateQueries({
        queryKey: WORKLOAD_IDENTITY_PROVIDERS_KEY,
      });
    },
  });
}
