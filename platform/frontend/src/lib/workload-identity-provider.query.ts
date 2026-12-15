// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "./utils/api";

export type WorkloadIdentityProvider =
  archestraApiTypes.GetOauthClientWorkloadIdentityProvidersResponses["200"][number];
export type WorkloadIdentityProviderBody =
  archestraApiTypes.CreateOauthClientWorkloadIdentityProviderData["body"];
export type WorkloadAgent =
  archestraApiTypes.GetOauthClientWorkloadAgentsResponses["200"][number];

const {
  createOauthClientWorkloadIdentityProvider,
  deleteOauthClientWorkloadAgent,
  deleteOauthClientWorkloadIdentityProvider,
  getOauthClientWorkloadAgents,
  getOauthClientWorkloadIdentityProviders,
  updateOauthClientWorkloadIdentityProvider,
} = archestraApiSdk;

/** The agent platforms whose grants sign agents in as an OAuth client. */
export function useWorkloadIdentityProviders(oauthClientId: string) {
  return useQuery({
    queryKey: providersKey(oauthClientId),
    queryFn: async (): Promise<WorkloadIdentityProvider[]> => {
      const { data, error } = await getOauthClientWorkloadIdentityProviders({
        path: { id: oauthClientId },
      });
      // The tab renders its own QueryLoadError panel; don't also toast.
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useSaveWorkloadIdentityProvider(oauthClientId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      providerId,
      body,
    }: {
      /** Absent to add one. */
      providerId?: string;
      body: WorkloadIdentityProviderBody;
    }) => {
      const { data, error } = providerId
        ? await updateOauthClientWorkloadIdentityProvider({
            path: { id: oauthClientId, providerId },
            body,
          })
        : await createOauthClientWorkloadIdentityProvider({
            path: { id: oauthClientId },
            body,
          });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data, variables) => {
      if (!data) return;
      toast.success(
        variables.providerId
          ? "Workload identity provider updated"
          : "Workload identity provider added",
      );
      queryClient.invalidateQueries({ queryKey: providersKey(oauthClientId) });
    },
  });
}

export function useDeleteWorkloadIdentityProvider(oauthClientId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (providerId: string) => {
      const { data, error } = await deleteOauthClientWorkloadIdentityProvider({
        path: { id: oauthClientId, providerId },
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
      queryClient.invalidateQueries({ queryKey: providersKey(oauthClientId) });
    },
  });
}

/** The agents a provider has introduced; read while its dialog is open. */
export function useWorkloadAgents(params: {
  oauthClientId: string;
  providerId: string | undefined;
}) {
  const { oauthClientId, providerId } = params;
  return useQuery({
    queryKey: [...providersKey(oauthClientId), providerId, "agents"],
    enabled: !!providerId,
    queryFn: async (): Promise<WorkloadAgent[]> => {
      const { data, error } = await getOauthClientWorkloadAgents({
        path: { id: oauthClientId, providerId: providerId ?? "" },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useDeleteWorkloadAgent(params: {
  oauthClientId: string;
  providerId: string | undefined;
}) {
  const { oauthClientId, providerId } = params;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (agentId: string) => {
      const { data, error } = await deleteOauthClientWorkloadAgent({
        path: { id: oauthClientId, providerId: providerId ?? "", agentId },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data) => {
      if (!data) return;
      toast.success("Agent removed");
      // The provider's row counts its agents.
      queryClient.invalidateQueries({ queryKey: providersKey(oauthClientId) });
    },
  });
}

// === Internal helpers

function providersKey(oauthClientId: string) {
  return ["oauth-clients", "workload-identity-providers", oauthClientId];
}
