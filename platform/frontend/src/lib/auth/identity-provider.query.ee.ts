import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import {
  type Query,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  useEnterpriseFeature,
  usePublicEnterpriseCoreActive,
} from "@/lib/config/config.query";
import { handleApiError } from "@/lib/utils/api";

/**
 * Query key factory for identity provider-related queries
 */
export const identityProviderKeys = {
  all: ["identity-provider"] as const,
  public: ["identity-provider", "public"] as const,
  teamSyncOptions: ["identity-provider", "team-sync-options"] as const,
  details: () => [...identityProviderKeys.all, "details"] as const,
  latestIdTokenClaims: (id: string) =>
    [...identityProviderKeys.all, id, "latest-id-token-claims"] as const,
};

/**
 * Get public identity providers (minimal info for login page, no secrets)
 * Use this for unauthenticated contexts like the login page.
 * Automatically disabled when enterprise license is not activated.
 */
export function usePublicIdentityProviders() {
  // Pre-auth surface (login page + sign-in selector), so check the public flag.
  const enterpriseCoreActive = usePublicEnterpriseCoreActive();
  return useQuery({
    queryKey: identityProviderKeys.public,
    queryFn: async () => {
      const { data } = await archestraApiSdk.getPublicIdentityProviders();
      return data ?? [];
    },
    retry: false, // Don't retry on auth pages to avoid repeated 401 errors
    throwOnError: false, // Don't throw errors to prevent crashes
    enabled: enterpriseCoreActive === true,
  });
}

/**
 * Get identity providers as minimal team-sync options (id, name, and groups
 * extraction template — no configuration or secrets). Available with
 * team:read, so team admins can link external groups without
 * identityProvider:read. Automatically disabled without an enterprise license.
 */
export function useTeamSyncIdentityProviderOptions(params?: {
  enabled?: boolean;
}) {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return useQuery({
    queryKey: identityProviderKeys.teamSyncOptions,
    queryFn: async () => {
      const { data } =
        await archestraApiSdk.getIdentityProviderTeamSyncOptions();
      return data ?? [];
    },
    retry: false,
    throwOnError: false,
    enabled: enterpriseCoreActive && (params?.enabled ?? true),
  });
}

/**
 * Get identity providers with full configuration (admin only, requires authentication)
 * Use this for authenticated admin contexts like the identity providers settings page.
 * Automatically disabled when enterprise license is not activated.
 */
export function useIdentityProviders(params?: { enabled?: boolean }) {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return useQuery({
    queryKey: identityProviderKeys.all,
    queryFn: async () => {
      const { data } = await archestraApiSdk.getIdentityProviders();
      return data ?? [];
    },
    retry: false,
    throwOnError: false,
    enabled: enterpriseCoreActive && (params?.enabled ?? true),
  });
}

/**
 * Get single identity provider
 */
export function useIdentityProvider(id: string) {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return useQuery({
    queryKey: [...identityProviderKeys.details(), id],
    queryFn: async () => {
      const { data } = await archestraApiSdk.getIdentityProvider({
        path: { id },
      });
      return data ?? null;
    },
    retry: false,
    throwOnError: false,
    enabled: enterpriseCoreActive,
  });
}

export function useIdentityProviderLatestIdTokenClaims(id: string | undefined) {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return useQuery({
    queryKey: identityProviderKeys.latestIdTokenClaims(id ?? ""),
    queryFn: async () => {
      if (!id) return null;
      const { data, error } =
        await archestraApiSdk.getIdentityProviderLatestIdTokenClaims({
          path: { id },
        });
      if (error) {
        handleApiError(error);
        return null;
      }
      return data ?? null;
    },
    retry: false,
    throwOnError: false,
    enabled: enterpriseCoreActive && !!id,
    refetchOnMount: "always",
  });
}

/**
 * Create identity provider
 */
export function useCreateIdentityProvider(
  showFieldError?: (error: unknown) => boolean,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      data: archestraApiTypes.CreateIdentityProviderData["body"],
    ) => {
      const { data: createdProvider, error } =
        await archestraApiSdk.createIdentityProvider({
          body: data,
        });
      if (error) {
        handleApiError(error, { toastOnError: !showFieldError?.(error) });
        return null;
      }
      return createdProvider;
    },
    onSuccess: (data) => {
      if (!data) return;
      queryClient.invalidateQueries({ queryKey: identityProviderKeys.all });
      toast.success("Identity provider created");
    },
  });
}

/**
 * Update identity provider
 */
export function useUpdateIdentityProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      data,
    }: {
      id: string;
      data: archestraApiTypes.UpdateIdentityProviderData["body"];
    }) => {
      const { data: updatedProvider, error } =
        await archestraApiSdk.updateIdentityProvider({
          path: { id },
          body: data,
        });
      if (error) {
        handleApiError(error);
        return null;
      }
      return updatedProvider;
    },
    onSuccess: (data) => {
      if (!data) return;
      queryClient.invalidateQueries({ queryKey: identityProviderKeys.all });
      queryClient.invalidateQueries({
        queryKey: identityProviderKeys.details(),
      });
      toast.success("Identity provider updated");
    },
  });
}

/**
 * Delete identity provider
 */
export function useDeleteIdentityProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await archestraApiSdk.deleteIdentityProvider({
        path: { id },
      });
      if (error) {
        handleApiError(error);
        return null;
      }
      return data;
    },
    onSuccess: (data, id) => {
      if (!data) return;
      // Everything under the key except the deleted provider's own queries.
      // Its edit dialog is still mounted at this point, so refetching them
      // only fetches two 404s, one of which was shown as "Identity provider
      // not found" beside the success toast.
      queryClient.invalidateQueries({
        queryKey: identityProviderKeys.all,
        predicate: (query) => !query.queryKey.includes(id),
      });
      removeQueriesOnceUnobserved(
        queryClient,
        (query) =>
          query.queryKey[0] === identityProviderKeys.all[0] &&
          query.queryKey.includes(id),
      );
      toast.success("Identity provider deleted");
    },
  });
}

/**
 * Drops queries of a record that no longer exists as soon as nothing reads
 * them. Removing them while a component still does (the edit dialog, for the
 * moment it takes to close) would only make that component ask again, for a
 * record that answers 404.
 */
function removeQueriesOnceUnobserved(
  queryClient: QueryClient,
  matches: (query: Query) => boolean,
) {
  const cache = queryClient.getQueryCache();
  const removeUnobserved = () => {
    const left = cache.findAll({ predicate: matches });
    for (const query of left) {
      if (query.getObserversCount() === 0) cache.remove(query);
    }
    return left.every((query) => query.getObserversCount() === 0);
  };
  if (removeUnobserved()) return;
  const unsubscribe = cache.subscribe((event) => {
    if (
      event.type === "observerRemoved" &&
      matches(event.query) &&
      removeUnobserved()
    ) {
      unsubscribe();
    }
  });
}
