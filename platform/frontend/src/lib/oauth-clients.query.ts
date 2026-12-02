import {
  archestraApiSdk,
  type archestraApiTypes,
  RESOURCE_NAME_TAKEN_MESSAGE,
} from "@archestra/shared";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { toBulkOutcome } from "@/lib/bulk-action";
import {
  getApiErrorType,
  handleApiError,
  throwOnApiError,
  toApiError,
} from "@/lib/utils/api";

/** Thrown when create/update is refused because another OAuth client holds the name. */
export class OAuthClientNameTakenError extends Error {
  constructor(message = RESOURCE_NAME_TAKEN_MESSAGE) {
    super(message);
    this.name = "OAuthClientNameTakenError";
  }
}

/** OAuth clients already loaded in the query cache, for instant duplicate-name checks. */
export function useCachedOauthClients(): Array<{ id: string; name: string }> {
  const queryClient = useQueryClient();
  const seen = new Map<string, { id: string; name: string }>();
  for (const [, value] of queryClient.getQueriesData<{
    data?: Array<{ id: string; name: string }>;
  }>({ queryKey: ["oauth-clients"] })) {
    if (!Array.isArray(value?.data)) continue;
    for (const item of value.data) {
      if (item?.id && typeof item.name === "string") {
        seen.set(item.id, { id: item.id, name: item.name });
      }
    }
  }
  return [...seen.values()];
}

const {
  getOauthClient,
  getOauthClients,
  createOauthClient,
  updateOauthClient,
  rotateOauthClientSecret,
  deleteOauthClient,
  bulkDeleteOauthClients,
} = archestraApiSdk;

type OauthClientsQuery = NonNullable<
  archestraApiTypes.GetOauthClientsData["query"]
>;
type OauthClientsParams = Partial<OauthClientsQuery> & {
  enabled?: boolean;
  toastOnError?: boolean;
};

export function useOauthClients(params?: OauthClientsParams) {
  const limit = params?.limit ?? 20;
  const offset = params?.offset ?? 0;
  const search = params?.search;
  const capability = params?.capability;
  const providerApiKeyId = params?.providerApiKeyId;
  const grantType = params?.grantType;
  const labels = params?.labels;
  const access = params?.access;
  const sharedWith = params?.sharedWith;
  const owner = params?.owner;

  return useQuery({
    queryKey: [
      "oauth-clients",
      limit,
      offset,
      search,
      capability,
      providerApiKeyId,
      grantType,
      labels,
      { access, sharedWith, owner },
    ],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const { data, error } = await getOauthClients({
        query: {
          limit,
          offset,
          search: search || undefined,
          capability,
          providerApiKeyId: providerApiKeyId || undefined,
          grantType: grantType || undefined,
          labels,
          access,
          sharedWith,
          owner,
        },
      });
      throwOnApiError(error, { toastOnError: params?.toastOnError ?? true });
      return (
        data ?? {
          data: [],
          pagination: {
            currentPage: 1,
            limit,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrev: false,
          },
        }
      );
    },
    enabled: params?.enabled,
  });
}

/** One client, for its own page. `null` when it does not exist (or is hidden). */
export function useOauthClient(id: string | null | undefined) {
  return useQuery({
    queryKey: ["oauth-clients", "detail", id],
    enabled: Boolean(id),
    queryFn: async () => {
      if (!id) return null;
      const { data, error } = await getOauthClient({ path: { id } });
      // The page renders its own QueryLoadError panel.
      throwOnApiError(error, { toastOnError: false, allowNotFound: true });
      return data ?? null;
    },
  });
}

export function useCreateOauthClient(options?: {
  inlineNameConflict?: boolean;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: archestraApiTypes.CreateOauthClientData["body"],
    ) => {
      const { data, error, response } = await createOauthClient({ body });
      if (error) {
        if (
          options?.inlineNameConflict &&
          (response?.status === 409 ||
            getApiErrorType(error) === "api_conflict_error")
        ) {
          throw new OAuthClientNameTakenError();
        }
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client created");
      queryClient.invalidateQueries({ queryKey: ["oauth-clients"] });
    },
  });
}

export function useUpdateOauthClient(options?: {
  inlineNameConflict?: boolean;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      id: string;
      body: archestraApiTypes.UpdateOauthClientData["body"];
    }) => {
      const { data, error, response } = await updateOauthClient({
        path: { id },
        body,
      });
      if (error) {
        if (
          options?.inlineNameConflict &&
          (response?.status === 409 ||
            getApiErrorType(error) === "api_conflict_error")
        ) {
          throw new OAuthClientNameTakenError();
        }
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client updated");
      queryClient.invalidateQueries({ queryKey: ["oauth-clients"] });
    },
  });
}

export function useRotateOauthClientSecret() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const { data, error } = await rotateOauthClientSecret({
        path: { id },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client secret rotated");
      queryClient.invalidateQueries({ queryKey: ["oauth-clients"] });
    },
  });
}

export function useDeleteOauthClient() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const { data, error } = await deleteOauthClient({ path: { id } });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client deleted");
      queryClient.invalidateQueries({ queryKey: ["oauth-clients"] });
    },
  });
}

/**
 * Deletes a selection of OAuth clients in one request. The caller reports the
 * batch once via `reportBulkOutcome` rather than a toast per row.
 */
export function useBulkDeleteOauthClients() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (clients: readonly { id: string }[]) =>
      bulkDeleteOauthClients({
        body: { ids: clients.map((client) => client.id) },
      }).then(({ data, error }) => {
        throwOnApiError(error, { toastOnError: false });
        return toBulkOutcome(data ?? { succeeded: [], failed: [] });
      }),
    // Settled rather than success: a partly applied batch still moved rows.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["oauth-clients"] });
    },
  });
}

/**
 * The clients that can reach one agent or MCP gateway. The server filters, so
 * this is one page unless more than 100 clients match.
 */
export function useOauthClientsForResource({
  resourceId,
  enabled = true,
}: {
  resourceId: string;
  enabled?: boolean;
}) {
  return useQuery({
    queryKey: ["oauth-clients", "applicable", resourceId],
    enabled,
    queryFn: async () => {
      const clients: archestraApiTypes.GetOauthClientsResponses["200"]["data"] =
        [];
      for (let offset = 0; ; offset += 100) {
        const { data, error } = await getOauthClients({
          query: { applicableTo: resourceId, limit: 100, offset },
        });
        throwOnApiError(error, { toastOnError: false });
        const page = data?.data ?? [];
        clients.push(...page);
        // An empty page also ends the walk, so a wrong hasNext cannot spin.
        if (!data?.pagination.hasNext || page.length === 0) return clients;
      }
    },
  });
}
