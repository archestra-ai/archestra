import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { authQueryKeys } from "@/lib/auth/auth.query";
import { toBulkOutcome } from "@/lib/bulk-action";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";
import {
  fetchAllPages,
  wholeListPagination,
} from "@/lib/utils/fetch-all-pages";

type AllVirtualApiKeysQuery = NonNullable<
  archestraApiTypes.GetAllVirtualApiKeysData["query"]
>;
type AllVirtualApiKeysParams = Partial<AllVirtualApiKeysQuery> & {
  enabled?: boolean;
  toastOnError?: boolean;
  /**
   * Read every matching key, page by page, instead of one page: for pickers,
   * id→name lookups and counts that treat the list as complete.
   */
  everyPage?: boolean;
};
type CreatedVirtualKey = archestraApiTypes.CreateVirtualApiKeyResponses["200"];

const {
  getAllVirtualApiKeys,
  getVirtualApiKey,
  getVirtualApiKeyValue,
  createVirtualApiKey,
  updateVirtualApiKey,
  deleteVirtualApiKey,
  bulkDeleteVirtualApiKeys,
} = archestraApiSdk;

/**
 * Fetch a virtual key's raw value on demand (reveal/copy). Author-only —
 * the backend 403s for keys created by someone else.
 */
export function useFetchVirtualApiKeyValue() {
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await getVirtualApiKeyValue({ path: { id } });
      if (error) {
        handleApiError(error);
        return null;
      }
      return data?.value ?? null;
    },
  });
}

export function useVirtualApiKeys(providerApiKeyId: string | null) {
  return useQuery({
    queryKey: ["virtual-api-keys", providerApiKeyId],
    queryFn: async () => {
      if (!providerApiKeyId) return [];
      const { data, error } = await getAllVirtualApiKeys({
        query: {
          providerApiKeyId,
          limit: 100,
          offset: 0,
        },
      });
      throwOnApiError(error);
      return data?.data ?? [];
    },
    enabled: !!providerApiKeyId,
  });
}

export function useCreateVirtualApiKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      data,
    }: {
      data: archestraApiTypes.CreateVirtualApiKeyData["body"];
    }) => {
      const { data: responseData, error } = await createVirtualApiKey({
        body: data,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return responseData;
    },
    onSuccess: () => {
      toast.success("Virtual API key created");
      queryClient.invalidateQueries({
        queryKey: authQueryKeys.scopedCapabilities(),
      });
      queryClient.invalidateQueries({
        queryKey: ["all-virtual-api-keys"],
      });
      queryClient.invalidateQueries({
        queryKey: ["virtual-api-keys"],
      });
      // A key's pools and routers are read from each one's list of keys.
      queryClient.invalidateQueries({ queryKey: ["model-pools"] });
      queryClient.invalidateQueries({ queryKey: ["auto-routing"] });
    },
  });
}

/**
 * Keeps a key just created, with its value, for the page that shows it next.
 * The value route reveals a key only to its author, so an admin who creates a
 * key for someone else can copy it only from what creation returned.
 */
export function useHandOffCreatedVirtualKey() {
  const queryClient = useQueryClient();
  return useCallback(
    (key: CreatedVirtualKey) =>
      queryClient.setQueryData(handedOffKeyQueryKey(key.id), key),
    [queryClient],
  );
}

/**
 * The key handed off under `id`, with its value; for any other key, the stored
 * key without it.
 */
export function useHandedOffVirtualKey(id: string | null) {
  return useQuery({
    queryKey: handedOffKeyQueryKey(id),
    queryFn: async (): Promise<CreatedVirtualKey | null> => {
      if (!id) return null;
      const { data, error } = await getVirtualApiKey({ path: { id } });
      throwOnApiError(error, { allowNotFound: true, toastOnError: false });
      return data ?? null;
    },
    enabled: !!id,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useDeleteVirtualApiKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const { data: responseData, error } = await deleteVirtualApiKey({
        path: { id },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return responseData;
    },
    onSuccess: () => {
      toast.success("Virtual API key deleted");
      queryClient.invalidateQueries({
        queryKey: ["all-virtual-api-keys"],
      });
      queryClient.invalidateQueries({
        queryKey: ["virtual-api-keys"],
      });
    },
  });
}

export function useUpdateVirtualApiKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      data,
    }: {
      id: string;
      data: archestraApiTypes.UpdateVirtualApiKeyData["body"];
    }) => {
      const { data: responseData, error } = await updateVirtualApiKey({
        path: { id },
        body: data,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return responseData;
    },
    onSuccess: () => {
      toast.success("Virtual API key updated");
      queryClient.invalidateQueries({
        queryKey: authQueryKeys.scopedCapabilities(),
      });
      queryClient.invalidateQueries({
        queryKey: ["all-virtual-api-keys"],
      });
      queryClient.invalidateQueries({
        queryKey: ["virtual-api-keys"],
      });
      // A key's pools and routers are read from each one's list of keys.
      queryClient.invalidateQueries({ queryKey: ["model-pools"] });
      queryClient.invalidateQueries({ queryKey: ["auto-routing"] });
    },
  });
}

export function useAllVirtualApiKeys(params?: AllVirtualApiKeysParams) {
  const limit = params?.limit ?? 20;
  const offset = params?.offset ?? 0;
  const search = params?.search;
  const providerApiKeyId = params?.providerApiKeyId;
  const keyType = params?.keyType;
  const scope = params?.scope;
  const labels = params?.labels;
  const access = params?.access;
  const sharedWith = params?.sharedWith;
  const owner = params?.owner;
  const toastOnError = params?.toastOnError;
  const everyPage = params?.everyPage ?? false;
  return useQuery({
    queryKey: [
      "all-virtual-api-keys",
      everyPage ? "every-page" : limit,
      everyPage ? 0 : offset,
      search,
      providerApiKeyId,
      keyType,
      scope,
      { labels, access, sharedWith, owner },
    ],
    queryFn: async () => {
      const filters = {
        search: search || undefined,
        providerApiKeyId: providerApiKeyId || undefined,
        keyType: keyType || undefined,
        scope: scope || undefined,
        labels: labels || undefined,
        access,
        sharedWith,
        owner,
      };
      if (everyPage) {
        const rows = await fetchAllPages(async (page) => {
          const { data, error } = await getAllVirtualApiKeys({
            query: { ...page, ...filters },
          });
          throwOnApiError(error, { toastOnError });
          return { data: data?.data ?? [], total: data?.pagination?.total };
        });
        return { data: rows, pagination: wholeListPagination(rows.length) };
      }
      const { data, error } = await getAllVirtualApiKeys({
        query: {
          limit,
          offset,
          search: search || undefined,
          providerApiKeyId: providerApiKeyId || undefined,
          keyType: keyType || undefined,
          scope: scope || undefined,
          labels: labels || undefined,
          access,
          sharedWith,
          owner,
        },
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

/**
 * Deletes a selection of virtual keys in one request. The caller reports the
 * batch once via `reportBulkOutcome` rather than a toast per row.
 */
export function useBulkDeleteVirtualApiKeys() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (keys: readonly { id: string }[]) =>
      bulkDeleteVirtualApiKeys({
        body: { ids: keys.map((key) => key.id) },
      }).then(({ data, error }) => {
        throwOnApiError(error, { toastOnError: false });
        return toBulkOutcome(data ?? { succeeded: [], failed: [] });
      }),
    // Settled rather than success: a partly applied batch still moved rows.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["all-virtual-api-keys"] });
      queryClient.invalidateQueries({ queryKey: ["virtual-api-keys"] });
    },
  });
}

export function useVirtualKey(id: string | undefined) {
  return useQuery({
    queryKey: ["virtual-api-keys", "detail", id],
    queryFn: async () => {
      if (!id) return null;
      const { data, error } = await getVirtualApiKey({ path: { id } });
      throwOnApiError(error, { allowNotFound: true, toastOnError: false });
      return data ?? null;
    },
    enabled: !!id,
  });
}

// === Internal helpers

/** Outside the "virtual-api-keys" prefix, so a key mutation never refetches it. */
function handedOffKeyQueryKey(id: string | null) {
  return ["virtual-key-handoff", id] as const;
}
