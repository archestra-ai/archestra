import {
  archestraApiClient,
  archestraApiSdk,
  type archestraApiTypes,
  type EnvironmentDefaultableResource,
} from "@archestra/shared";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { toBulkOutcome } from "@/lib/bulk-action";
import { invalidatePolicyViews } from "@/lib/openappa-policy-views";
import { resolveDefaultEnvironmentId } from "@/lib/resolve-default-environment";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

export const environmentKeys = {
  all: ["environments"] as const,
  list: () => [...environmentKeys.all, "list"] as const,
  k8sCapabilities: () => [...environmentKeys.all, "k8s-capabilities"] as const,
  playwrightBrowsers: () =>
    [...environmentKeys.all, "playwright-browsers"] as const,
};

export type EnvironmentList =
  archestraApiTypes.ListEnvironmentsResponses["200"];
export type EnvironmentWithAssignedCount =
  EnvironmentList["environments"][number];
export type K8sCapabilities =
  archestraApiTypes.GetK8sCapabilitiesResponses["200"];

export type EnvironmentResourceDefaults = EnvironmentList["resourceDefaults"];

const EMPTY_RESOURCE_DEFAULTS: EnvironmentResourceDefaults = {
  mcpRegistry: null,
  app: null,
  agent: null,
  mcpGateway: null,
  knowledgeSource: null,
};

const EMPTY_ENVIRONMENT_LIST: EnvironmentList = {
  environments: [],
  defaultAssignedCatalogCount: 0,
  resourceDefaults: EMPTY_RESOURCE_DEFAULTS,
};

export function useEnvironments(enabled = true) {
  const { data: canReadEnvironments } = useHasPermissions({
    environment: ["read"],
  });
  return useQuery({
    queryKey: environmentKeys.list(),
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.listEnvironments();
      throwOnApiError(error);
      return data ?? EMPTY_ENVIRONMENT_LIST;
    },
    enabled: enabled && !!canReadEnvironments,
    staleTime: 5 * 60 * 1000,
  });
}

/** The built-in browser of one environment; `environmentId` null is Default. */
type EnvironmentPlaywrightBrowser = {
  environmentId: string | null;
  serverId: string | null;
};

export function useEnvironmentPlaywrightBrowsers(enabled = true) {
  return useQuery({
    queryKey: environmentKeys.playwrightBrowsers(),
    queryFn: async () => {
      // The endpoint is not in the API reference, so the generated client has
      // no function for it.
      const { data, error } = await archestraApiClient.get<{
        200: EnvironmentPlaywrightBrowser[];
      }>({ url: "/api/environments/playwright-browsers" });
      throwOnApiError(error);
      return data ?? [];
    },
    enabled,
  });
}

export function useK8sCapabilities(enabled = true) {
  return useQuery({
    queryKey: environmentKeys.k8sCapabilities(),
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getK8sCapabilities();
      throwOnApiError(error);
      return data ?? null;
    },
    enabled,
    staleTime: 60 * 1000,
  });
}

export type EnvironmentDetails =
  archestraApiTypes.GetEnvironmentResponses["200"];
export type EnvironmentDependent = EnvironmentDetails["dependents"][number];
export type EnvironmentDependentKind = EnvironmentDependent["kind"];

/**
 * What uses an environment. With a destination, each dependent also says why
 * that destination would refuse it, so the dialog can block the delete before
 * anything moves.
 */
export function useEnvironmentDependents(
  id: string | undefined,
  targetEnvironmentId?: string,
) {
  return useQuery({
    queryKey: [...environmentKeys.all, "dependents", id, targetEnvironmentId],
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getEnvironment({
        path: { id: id ?? "" },
        query: targetEnvironmentId ? { targetEnvironmentId } : undefined,
      });
      throwOnApiError(error);
      return {
        dependents: data?.dependents ?? [],
        usageLimitCount: data?.usageLimitCount ?? 0,
      };
    },
    enabled: !!id,
    staleTime: 0,
    placeholderData: keepPreviousData,
  });
}

export function useCreateEnvironment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      quiet,
      ...body
    }: archestraApiTypes.CreateEnvironmentData["body"] & {
      /** The caller's dialog says how it went: no toast says it over it, and a failure throws to it. */
      quiet?: boolean;
    }) => {
      const { data, error } = await archestraApiSdk.createEnvironment({ body });
      if (error) {
        if (quiet) throw toApiError(error);
        handleApiError(error);
        return null;
      }
      return data;
    },
    onSuccess: (environment, { quiet }) => {
      if (!environment) return;
      invalidateEnvironmentLists(queryClient);
      if (!quiet) toast.success(`${environment.name} added`);
    },
  });
}

export function useUpdateEnvironment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: {
      id: string;
      body: archestraApiTypes.UpdateEnvironmentData["body"];
      /** The caller's dialog says how it went: no toast says it over it, and a failure throws to it. */
      quiet?: boolean;
    }) => {
      const { data, error } = await archestraApiSdk.updateEnvironment({
        path: { id: params.id },
        body: params.body,
      });
      if (error) {
        if (params.quiet) throw toApiError(error);
        handleApiError(error);
        return null;
      }
      return data;
    },
    onSuccess: (environment, { quiet }) => {
      if (!environment) return;
      invalidateEnvironmentLists(queryClient);
      if (!quiet) toast.success(`${environment.name} updated`);
    },
  });
}

export function useUpdateEnvironmentResourceDefaults() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: archestraApiTypes.UpdateEnvironmentResourceDefaultsData["body"],
    ) => {
      const { data, error } =
        await archestraApiSdk.updateEnvironmentResourceDefaults({ body });
      if (error) {
        handleApiError(error);
        return null;
      }
      return data;
    },
    onSuccess: (defaults) => {
      if (!defaults) return;
      queryClient.invalidateQueries({ queryKey: environmentKeys.list() });
      toast.success("Default environment updated");
    },
  });
}

/**
 * The environment a new resource of this kind should start out in, mirroring
 * the backend's own resolution: the org's configured default for the kind,
 * falling back to null (the Default environment) when none is configured or
 * when the configured one is restricted and this user may not deploy there.
 * Without that fallback a create form would pre-select an environment its own
 * selector hides.
 *
 * `isResolved` tells a form when the answer is trustworthy, so it seeds its
 * field exactly once instead of overwriting an edit the user already made.
 */
export function useDefaultEnvironmentIdForResource(
  resource: EnvironmentDefaultableResource,
): { environmentId: string | null; isResolved: boolean } {
  const { data: environmentList, isSuccess: environmentsLoaded } =
    useEnvironments();

  // The listing already answers "may I deploy here?" per environment, so there
  // is no separate permission round trip to wait for.
  if (!environmentsLoaded) {
    return { environmentId: null, isResolved: false };
  }

  return {
    environmentId: resolveDefaultEnvironmentId({
      environments: environmentList?.environments ?? [],
      resourceDefaults:
        environmentList?.resourceDefaults ?? EMPTY_RESOURCE_DEFAULTS,
      resource,
    }),
    isResolved: true,
  };
}

export function useDeleteEnvironment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      params:
        | string
        | {
            id: string;
            targetEnvironmentId?: string;
            /** The caller's dialog says how it went: no toast says it over it. */
            quiet?: boolean;
          },
    ) => {
      const { id, targetEnvironmentId, quiet } =
        typeof params === "string"
          ? { id: params, targetEnvironmentId: undefined, quiet: false }
          : params;
      const { data, error } = await archestraApiSdk.deleteEnvironment({
        path: { id },
        query: { targetEnvironmentId },
      });
      if (error) {
        if (quiet) throw toApiError(error);
        handleApiError(error);
        throwOnApiError(error);
      }
      return data;
    },
    onSuccess: (_data, params) => {
      invalidateEnvironmentLists(queryClient);
      // Everything that used the environment now lives somewhere else.
      invalidateMovedObjects(queryClient);
      if (typeof params === "string" || !params.quiet)
        toast.success("Environment deleted");
    },
    onError: () => {
      queryClient.invalidateQueries({ queryKey: environmentKeys.all });
      invalidateMovedObjects(queryClient);
    },
  });
}

/**
 * Deletes a selection of environments in one request, bypassing
 * `useDeleteEnvironment` so a batch reports once rather than per row. An
 * environment still holding catalog items comes back in `failed` with that
 * reason while the rest are deleted.
 */
export function useBulkDeleteEnvironments() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (environments: readonly { id: string; name: string }[]) =>
      archestraApiSdk
        .bulkDeleteEnvironments({
          body: { ids: environments.map((environment) => environment.id) },
        })
        .then(({ data, error }) => {
          throwOnApiError(error, { toastOnError: false });
          return toBulkOutcome(data ?? { succeeded: [], failed: [] });
        }),
    // Resources in a deleted environment fall back to Default by FK, so the
    // catalog and agent lists are stale too.
    onSettled: () => {
      invalidateEnvironmentLists(queryClient);
      queryClient.invalidateQueries({ queryKey: ["mcp-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["internal-mcp-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
  });
}

/**
 * The environments' own list, and the Guardrails pages that name each
 * environment: their selectors follow an added, renamed or deleted one at once.
 */
export function invalidateEnvironmentLists(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  queryClient.invalidateQueries({ queryKey: environmentKeys.list() });
  void invalidatePolicyViews(queryClient);
}

// ===================================================================
// Internal helpers
// ===================================================================

/** The lists an environment delete can move objects out of. */
function invalidateMovedObjects(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  for (const key of [
    "mcp-catalog",
    "internal-mcp-catalog",
    "mcp-registry",
    "mcp-servers",
    "apps",
    "agents",
    "skills",
    "connectors",
  ]) {
    queryClient.invalidateQueries({ queryKey: [key] });
  }
}
