import {
  archestraApiSdk,
  type archestraApiTypes,
  RESOURCE_NAME_TAKEN_MESSAGE,
} from "@archestra/shared";
import {
  keepPreviousData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { toBulkOutcome } from "@/lib/bulk-action";
import { useAllMatching } from "@/lib/hooks/use-all-matching";
import {
  getApiErrorMessage,
  getApiErrorType,
  handleApiError,
  throwOnApiError,
  toApiError,
} from "@/lib/utils/api";

/** Thrown when create/update is refused because another role holds the name. */
export class RoleNameTakenError extends Error {
  constructor(message = RESOURCE_NAME_TAKEN_MESSAGE) {
    super(message);
    this.name = "RoleNameTakenError";
  }
}

const {
  getRoles,
  createRole,
  getRole,
  updateRole,
  deleteRole,
  bulkDeleteRoles,
} = archestraApiSdk;

type RolesQuery = NonNullable<archestraApiTypes.GetRolesData["query"]>;
type RolesPaginatedParams = Pick<
  RolesQuery,
  "limit" | "offset" | "name" | "kind" | "withUsage"
>;
type Role = archestraApiTypes.GetRolesResponses["200"]["data"][number];

/**
 * Query keys for role-related queries
 */
export const roleKeys = {
  all: ["roles"] as const,
  lists: () => [...roleKeys.all, "list"] as const,
  details: () => [...roleKeys.all, "detail"] as const,
  detail: (id: string | undefined) => [...roleKeys.details(), id] as const,
};

/**
 * Every role in the organization, for the pickers that assign one.
 *
 * This walks the pages rather than reading the first one: `/api/roles` serves
 * the four predefined roles ahead of the custom roles, so a single default-size
 * page left an organization seeing only its first six custom roles — in every
 * role picker at once, while the Roles settings page listed them all. That
 * reads as "the role I just made doesn't exist" rather than as a missing page.
 *
 * De-duplicated on `role`, the identifier the pickers use as an option value.
 * Two options sharing a value make a selection ambiguous, and there are two
 * ways to get there: a custom role whose generated identifier collides with a
 * predefined one (naming a role "Admin" yields `admin`), and a walk that races
 * a role being created, since a new name shifts the ordering under the offsets.
 * Predefined roles are served first and so win the collision.
 *
 * The walk still stops at `useAllMatching`'s ceiling, stated here rather than
 * inherited quietly, since an unstated ceiling is what this was. It sits far
 * above any workable number of roles: a picker listing a thousand of them has
 * problems that fetching the thousand-and-first would not fix.
 */
export function useRoles(options?: { enabled?: boolean }) {
  return useAllMatching<Role>({
    queryKey: [...roleKeys.lists()],
    enabled: options?.enabled,
    max: 1000,
    fetchPage: async ({ limit, offset }) => {
      const response = await getRoles({ query: { limit, offset } });
      throwOnApiError(response.error, { toastOnError: false });
      return response.data?.data ?? [];
    },
    select: dedupeByRole,
  });
}

export function useRolesPaginated(params: RolesPaginatedParams) {
  return useQuery({
    queryKey: [...roleKeys.lists(), "paginated", params],
    placeholderData: keepPreviousData,
    // Who holds a role changes on other pages (Users, Teams, Service
    // Accounts), so a list that shows usage is read again when it is opened.
    refetchOnMount: params.withUsage ? "always" : undefined,
    queryFn: async () => {
      const response = await getRoles({ query: params });
      throwOnApiError(response.error, { toastOnError: false });
      return (
        response.data ?? {
          data: [],
          pagination: {
            currentPage: 1,
            limit: params.limit,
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
 * Hook to fetch a specific role by ID. `withUsage` adds how many users,
 * invitations, teams and service accounts hold it.
 */
export function useRole(
  roleId: string | undefined,
  options: { withUsage?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const withUsage = options.withUsage === true;
  return useQuery({
    queryKey: withUsage
      ? [...roleKeys.detail(roleId), "usage"]
      : roleKeys.detail(roleId),
    placeholderData: () => findCachedRole(queryClient, roleId, withUsage),
    // Who holds the role changes on other pages; read it again when shown.
    refetchOnMount: withUsage ? "always" : undefined,
    queryFn: async () => {
      if (!roleId) return null;
      const response = await getRole({
        path: { roleId },
        query: withUsage ? { withUsage: true } : undefined,
      });
      throwOnApiError(response.error, {
        allowNotFound: true,
        toastOnError: false,
      });
      return response.data ?? null;
    },
    enabled: !!roleId,
  });
}

/**
 * Hook to create a new custom role
 */
export function useCreateRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: archestraApiTypes.CreateRoleData["body"]) => {
      const response = await createRole({ body: data });
      if (response.error) {
        if (isRoleNameTaken(response.error, response.response?.status)) {
          throw new RoleNameTakenError();
        }
        handleApiError(response.error);
        throw toApiError(response.error);
      }
      return response.data;
    },
    onSuccess: () => {
      toast.success("Role created");
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: roleKeys.lists() });
    },
  });
}

/**
 * Hook to update an existing custom role
 */
export function useUpdateRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      roleId,
      data,
    }: {
      roleId: string;
      data: archestraApiTypes.UpdateRoleData["body"];
    }) => {
      const response = await updateRole({
        path: { roleId },
        body: data,
      });
      if (response.error) {
        if (isRoleNameTaken(response.error, response.response?.status)) {
          throw new RoleNameTakenError();
        }
        handleApiError(response.error);
        throw toApiError(response.error);
      }
      return response.data;
    },
    onSuccess: (_data, variables) => {
      toast.success("Role updated");
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: roleKeys.lists() });
      queryClient.invalidateQueries({
        queryKey: roleKeys.detail(variables.roleId),
      });
    },
  });
}

/**
 * Hook to delete a custom role
 */
/**
 * Deletes a selection of custom roles in one request. Predefined roles are
 * immutable, so the table never offers them; a role somebody still holds comes
 * back in `failed` with that reason while the rest are deleted.
 */
export function useBulkDeleteRoles() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (roles: readonly { id: string; name: string }[]) =>
      bulkDeleteRoles({
        body: { ids: roles.map((role) => role.id) },
      }).then(({ data, error }) => {
        throwOnApiError(error, { toastOnError: false });
        return toBulkOutcome(data ?? { succeeded: [], failed: [] });
      }),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: roleKeys.lists() }),
  });
}

/** Every role matching the table's filters, not just the page in view. */
export function useAllMatchingRoles(
  params: { search?: string },
  options?: { enabled?: boolean },
) {
  return useAllMatching({
    queryKey: [...roleKeys.lists(), "all-matching", params],
    enabled: options?.enabled,
    fetchPage: async ({ limit, offset }) => {
      // Bulk actions only ever apply to custom roles.
      const response = await getRoles({
        query: {
          name: params.search,
          kind: "custom",
          limit,
          offset,
          // The bulk delete dialog reads who holds each role before it asks.
          withUsage: true,
        },
      });
      throwOnApiError(response.error, { toastOnError: false });
      return response.data?.data ?? [];
    },
  });
}

export function useDeleteRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (roleId: string) => {
      const response = await deleteRole({ path: { roleId } });
      if (response.error) {
        handleApiError(response.error);
        return null;
      }
      return response.data;
    },
    onSuccess: (data) => {
      if (!data) return;
      toast.success("Role deleted");
      queryClient.invalidateQueries({ queryKey: roleKeys.lists() });
    },
  });
}

// ===
// Internal helpers
// ===

function findCachedRole(
  queryClient: QueryClient,
  roleId: string | undefined,
  preferUsage: boolean,
): Role | undefined {
  if (!roleId) return undefined;
  const cachedDetailWithUsage = queryClient.getQueryData<Role | null>([
    ...roleKeys.detail(roleId),
    "usage",
  ]);
  if (cachedDetailWithUsage) return cachedDetailWithUsage;
  const cachedDetail = queryClient.getQueryData<Role | null>(
    roleKeys.detail(roleId),
  );
  if (cachedDetail && (!preferUsage || cachedDetail.usage !== undefined)) {
    return cachedDetail;
  }

  let fallback: Role | undefined = cachedDetail ?? undefined;
  for (const [, value] of queryClient.getQueriesData<
    Role[] | { data?: Role[] }
  >({ queryKey: roleKeys.lists() })) {
    const list = Array.isArray(value) ? value : value?.data;
    if (!Array.isArray(list)) continue;
    const match = list.find(
      (candidate) => candidate.id === roleId || candidate.role === roleId,
    );
    if (!match) continue;
    if (match.usage !== undefined || !preferUsage) return match;
    fallback ??= match;
  }
  return fallback;
}

function isRoleNameTaken(error: unknown, status?: number): boolean {
  return (
    status === 409 ||
    getApiErrorType(error) === "api_conflict_error" ||
    getApiErrorMessage(error) === "That role name is already taken"
  );
}

function dedupeByRole(roles: Role[]): Role[] {
  const seen = new Set<string>();
  return roles.filter((role) => {
    if (seen.has(role.role)) return false;
    seen.add(role.role);
    return true;
  });
}
