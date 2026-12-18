// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { runBulkAction } from "./bulk-action";
import { handleApiError, throwOnApiError, toApiError } from "./utils/api";
import { WORKLOAD_IDENTITY_PROVIDERS_KEY } from "./workload-identity-provider.query";

/**
 * What a set of federated credentials lets a workload sign in as: a service
 * account (its tokens are exchanged at the workload identity endpoint) or an
 * OAuth client (its tokens stand in for the client secret).
 */
export type FederatedCredentialOwner =
  | { kind: "serviceAccount"; id: string }
  | { kind: "oauthClient"; id: string; clientId: string };

/**
 * A credential of either owner. A service account's always trusts one
 * workload, so it reads as one with no agents.
 */
export type FederatedCredential = Omit<
  archestraApiTypes.GetOauthClientFederatedCredentialsResponses["200"][number],
  "oauthClientId"
>;
export type FederatedCredentialBody =
  archestraApiTypes.CreateOauthClientFederatedCredentialData["body"];
export type WorkloadAgent =
  archestraApiTypes.GetOauthClientWorkloadAgentsResponses["200"][number];

const {
  createOauthClientFederatedCredential,
  createServiceAccountFederatedCredential,
  deleteOauthClientFederatedCredential,
  deleteOauthClientWorkloadAgent,
  deleteServiceAccountFederatedCredential,
  getOauthClientFederatedCredentials,
  getOauthClientWorkloadAgents,
  getServiceAccountFederatedCredentials,
  updateOauthClientFederatedCredential,
  updateServiceAccountFederatedCredential,
} = archestraApiSdk;

export function useFederatedCredentials(owner: FederatedCredentialOwner) {
  return useQuery({
    queryKey: federatedCredentialsKey(owner),
    queryFn: async (): Promise<FederatedCredential[]> => {
      const path = { id: owner.id };
      if (owner.kind === "oauthClient") {
        const { data, error } = await getOauthClientFederatedCredentials({
          path,
        });
        // The tab renders its own QueryLoadError panel; don't also toast.
        throwOnApiError(error, { toastOnError: false });
        return data ?? [];
      }
      const { data, error } = await getServiceAccountFederatedCredentials({
        path,
      });
      throwOnApiError(error, { toastOnError: false });
      return (data ?? []).map(asCredential);
    },
  });
}

export function useSaveFederatedCredential(owner: FederatedCredentialOwner) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      credentialId,
      body,
    }: {
      /** Absent to create one. */
      credentialId?: string;
      body: FederatedCredentialBody;
    }): Promise<FederatedCredential | undefined> => {
      const { data, error } = await saveRequest({ owner, credentialId, body });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data && asCredential(data);
    },
    onSuccess: (data, variables) => {
      if (!data) return;
      toast.success(
        variables.credentialId
          ? "Federated credential updated"
          : "Federated credential created",
      );
      invalidate(queryClient, owner);
    },
  });
}

export function useDeleteFederatedCredential(owner: FederatedCredentialOwner) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (credentialId: string) => {
      const { data, error } = await deleteRequest(owner, credentialId);
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data) => {
      if (!data) return;
      toast.success("Federated credential deleted");
      invalidate(queryClient, owner);
    },
  });
}

/**
 * Deletes several credentials of one owner. Reports one outcome for the whole
 * selection (the caller toasts it), not a toast per credential.
 */
export function useBulkDeleteFederatedCredentials(
  owner: FederatedCredentialOwner,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (credentials: readonly FederatedCredential[]) =>
      runBulkAction({
        items: credentials,
        describe: (credential) => credential.name,
        run: async (credential) => {
          const { error } = await deleteRequest(owner, credential.id);
          if (error) throw toApiError(error);
        },
      }),
    onSettled: () => invalidate(queryClient, owner),
  });
}

/** The agents an "any agent" credential has admitted; read while shown. */
export function useWorkloadAgents(params: {
  oauthClientId: string;
  credentialId: string | undefined;
}) {
  const { oauthClientId, credentialId } = params;
  return useQuery({
    queryKey: [
      ...federatedCredentialsKey({ kind: "oauthClient", id: oauthClientId }),
      credentialId,
      "agents",
    ],
    enabled: !!credentialId,
    queryFn: async (): Promise<WorkloadAgent[]> => {
      const { data, error } = await getOauthClientWorkloadAgents({
        path: { id: oauthClientId, credentialId: credentialId ?? "" },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useDeleteWorkloadAgent(params: {
  oauthClientId: string;
  credentialId: string | undefined;
}) {
  const { oauthClientId, credentialId } = params;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (agentId: string) => {
      const { data, error } = await deleteOauthClientWorkloadAgent({
        path: { id: oauthClientId, credentialId: credentialId ?? "", agentId },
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
      // The credential's row counts its agents.
      queryClient.invalidateQueries({
        queryKey: federatedCredentialsKey({
          kind: "oauthClient",
          id: oauthClientId,
        }),
      });
    },
  });
}

// === Internal helpers

type ServiceAccountCredential =
  archestraApiTypes.GetServiceAccountFederatedCredentialsResponses["200"][number];

/** A service account's credential always admits its one workload. */
function asCredential(
  row: ServiceAccountCredential | FederatedCredential,
): FederatedCredential {
  return "admits" in row
    ? row
    : { ...row, admits: "subject", maxAgents: null, agentCount: 0 };
}

function saveRequest(params: {
  owner: FederatedCredentialOwner;
  credentialId?: string;
  body: FederatedCredentialBody;
}) {
  const { owner, credentialId } = params;
  if (owner.kind === "serviceAccount") {
    // A service account's credential always names one workload.
    const { providerId, issuer, name, audience, subject, claimConditions } =
      params.body;
    const body = {
      providerId,
      issuer,
      name,
      audience: audience ?? "",
      subject: subject ?? "",
      claimConditions,
    };
    return credentialId
      ? updateServiceAccountFederatedCredential({
          path: { id: owner.id, credentialId },
          body,
        })
      : createServiceAccountFederatedCredential({
          path: { id: owner.id },
          body,
        });
  }
  const { body } = params;
  return credentialId
    ? updateOauthClientFederatedCredential({
        path: { id: owner.id, credentialId },
        body,
      })
    : createOauthClientFederatedCredential({ path: { id: owner.id }, body });
}

function deleteRequest(owner: FederatedCredentialOwner, credentialId: string) {
  const path = { id: owner.id, credentialId };
  return owner.kind === "serviceAccount"
    ? deleteServiceAccountFederatedCredential({ path })
    : deleteOauthClientFederatedCredential({ path });
}

function federatedCredentialsKey(
  owner: Pick<FederatedCredentialOwner, "kind" | "id">,
) {
  return owner.kind === "serviceAccount"
    ? ["service-account", owner.id, "federated-credentials"]
    : ["oauth-clients", "federated-credentials", owner.id];
}

/**
 * A service account's health counts its credentials, so it refreshes too, and
 * so do the providers, which list what trusts them (a credential named by
 * issuer may also have added one).
 */
function invalidate(
  queryClient: ReturnType<typeof useQueryClient>,
  owner: FederatedCredentialOwner,
) {
  queryClient.invalidateQueries({ queryKey: federatedCredentialsKey(owner) });
  queryClient.invalidateQueries({ queryKey: WORKLOAD_IDENTITY_PROVIDERS_KEY });
  if (owner.kind === "serviceAccount") {
    queryClient.invalidateQueries({ queryKey: ["service-accounts"] });
    queryClient.invalidateQueries({
      queryKey: ["service-account", owner.id],
    });
  }
}
