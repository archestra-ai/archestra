import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { toBulkOutcome } from "@/lib/bulk-action";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";
import {
  fetchAllPages,
  wholeListPagination,
} from "@/lib/utils/fetch-all-pages";

const {
  getLlmOauthClients,
  createLlmOauthClient,
  updateLlmOauthClient,
  rotateLlmOauthClientSecret,
  deleteLlmOauthClient,
  bulkDeleteLlmOauthClients,
} = archestraApiSdk;

type LlmOauthClientsQuery = NonNullable<
  archestraApiTypes.GetLlmOauthClientsData["query"]
>;
type LlmOauthClientsParams = Partial<LlmOauthClientsQuery> & {
  enabled?: boolean;
  toastOnError?: boolean;
  /**
   * Read every matching client, page by page, instead of one page: for
   * pickers, id→name lookups and counts that treat the list as complete.
   */
  everyPage?: boolean;
};

export function useLlmOauthClients(params?: LlmOauthClientsParams) {
  const limit = params?.limit ?? 20;
  const offset = params?.offset ?? 0;
  const search = params?.search;
  const providerApiKeyId = params?.providerApiKeyId;
  const grantType = params?.grantType;
  const labels = params?.labels;
  const access = params?.access;
  const sharedWith = params?.sharedWith;
  const owner = params?.owner;
  const everyPage = params?.everyPage ?? false;
  const toastOnError = params?.toastOnError ?? true;

  return useQuery({
    queryKey: [
      "llm-oauth-clients",
      everyPage ? "every-page" : limit,
      everyPage ? 0 : offset,
      search,
      providerApiKeyId,
      grantType,
      labels,
      { access, sharedWith, owner },
    ],
    queryFn: async () => {
      const filters = {
        search: search || undefined,
        providerApiKeyId: providerApiKeyId || undefined,
        grantType: grantType || undefined,
        labels,
        access,
        sharedWith,
        owner,
      };
      if (everyPage) {
        const rows = await fetchAllPages(async (page) => {
          const { data, error } = await getLlmOauthClients({
            query: { ...page, ...filters },
          });
          throwOnApiError(error, { toastOnError });
          return { data: data?.data ?? [], total: data?.pagination?.total };
        });
        return { data: rows, pagination: wholeListPagination(rows.length) };
      }
      const { data, error } = await getLlmOauthClients({
        query: { limit, offset, ...filters },
      });
      throwOnApiError(error, { toastOnError });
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

export function useCreateLlmOauthClient() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: archestraApiTypes.CreateLlmOauthClientData["body"],
    ) => {
      const { data, error } = await createLlmOauthClient({ body });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client created");
      queryClient.invalidateQueries({ queryKey: ["llm-oauth-clients"] });
    },
  });
}

export function useUpdateLlmOauthClient() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      id: string;
      body: archestraApiTypes.UpdateLlmOauthClientData["body"];
    }) => {
      const { data, error } = await updateLlmOauthClient({
        path: { id },
        body,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client updated");
      queryClient.invalidateQueries({ queryKey: ["llm-oauth-clients"] });
    },
  });
}

export function useRotateLlmOauthClientSecret() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const { data, error } = await rotateLlmOauthClientSecret({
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
      queryClient.invalidateQueries({ queryKey: ["llm-oauth-clients"] });
    },
  });
}

export function useDeleteLlmOauthClient() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const { data, error } = await deleteLlmOauthClient({ path: { id } });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("OAuth client deleted");
      queryClient.invalidateQueries({ queryKey: ["llm-oauth-clients"] });
    },
  });
}

/**
 * Deletes a selection of OAuth clients in one request. The caller reports the
 * batch once via `reportBulkOutcome` rather than a toast per row.
 */
export function useBulkDeleteLlmOauthClients() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (clients: readonly { id: string }[]) =>
      bulkDeleteLlmOauthClients({
        body: { ids: clients.map((client) => client.id) },
      }).then(({ data, error }) => {
        throwOnApiError(error, { toastOnError: false });
        return toBulkOutcome(data ?? { succeeded: [], failed: [] });
      }),
    // Settled rather than success: a partly applied batch still moved rows.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["llm-oauth-clients"] });
    },
  });
}
