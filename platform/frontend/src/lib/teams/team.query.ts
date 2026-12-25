import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import { PERSISTED_QUERY_META } from "@/lib/query-persistence";
import { throwOnApiError } from "@/lib/utils/api";
import { API_PAGE_SIZE, fetchAllPages } from "@/lib/utils/fetch-all-pages";

const { getTeams, getTeam, getTeamLabelKeys, getTeamLabelValues } =
  archestraApiSdk;

type TeamsResponse = archestraApiTypes.GetTeamsResponses["200"];
export type Team = TeamsResponse["data"][number];
type Teams = Team[];
export type TeamWithVaultPath = Team & { vaultPath?: string | null };
type TeamsQuery = NonNullable<archestraApiTypes.GetTeamsData["query"]>;
type TeamsPaginatedParams = Pick<TeamsQuery, "limit" | "offset" | "name">;

export function useTeams(params?: {
  initialData?: Teams;
  enabled?: boolean;
  /**
   * When true, fetch only the teams the current user is a member of (even for
   * organization-level team managers). Use for resource team-assignment, where
   * membership determines which teams can be assigned.
   */
  mine?: boolean;
  /**
   * When true, fetch only the teams the current user has edit access to,
   * whether or not they are a member.
   */
  managed?: boolean;
  /** Omit members, labels and descendants when only team metadata is needed. */
  includeRelations?: boolean;
  /**
   * Omit member arrays but keep labels and descendants. Every row still has
   * `memberCount`.
   */
  includeMembers?: boolean;
  /**
   * Read only the first page of matches. For server-side search results that
   * show a handful of top hits; every other list reads every team, because
   * pickers, tables and id→name lookups treat the result as complete.
   */
  firstPage?: boolean;
  /** Server-side name filter (case-insensitive substring match). */
  name?: string;
  /** Server-side label filter, serialized as `key:val1|val2;key2:val3`. */
  labels?: string;
}) {
  const mine = params?.mine ?? false;
  const managed = !mine && (params?.managed ?? false);
  const firstPage = params?.firstPage ?? false;
  const name = params?.name?.trim() || undefined;
  const labels = params?.labels || undefined;
  return useQuery({
    queryKey: [
      "teams",
      ...(mine ? ["mine"] : []),
      ...(managed ? ["managed"] : []),
      ...(firstPage ? ["first-page"] : []),
      ...(params?.includeRelations === false ? ["metadata"] : []),
      ...(params?.includeMembers === false ? ["without-members"] : []),
      ...(name || labels ? [{ name, labels }] : []),
    ],
    queryFn: async () => {
      const fetchPage = async (page: { limit: number; offset: number }) => {
        const { data, error } = await getTeams({
          query: {
            ...page,
            ...(params?.includeRelations === false
              ? { includeRelations: false }
              : {}),
            ...(params?.includeMembers === false
              ? { includeMembers: false }
              : {}),
            ...(mine ? { mine: true } : {}),
            ...(managed ? { managed: true } : {}),
            ...(name ? { name } : {}),
            ...(labels ? { labels } : {}),
          },
        });
        throwOnApiError(error, { toastOnError: false });
        return { data: data?.data ?? [], total: data?.pagination?.total };
      };
      if (firstPage) {
        return (await fetchPage({ limit: API_PAGE_SIZE, offset: 0 })).data;
      }
      return fetchAllPages(fetchPage);
    },
    initialData: params?.initialData as Team[] | undefined,
    enabled: params?.enabled,
    meta: PERSISTED_QUERY_META,
  });
}

/**
 * One team with its labels, without the member
 * array: a large team's members are paged with `getTeamMembersPage`.
 */
export function useTeam(id: string | undefined) {
  return useQuery({
    queryKey: ["teams", id, "without-members"],
    queryFn: async () => {
      if (!id) return null;
      const { data, error } = await getTeam({
        path: { id },
        query: { includeMembers: false },
      });
      throwOnApiError(error, { allowNotFound: true, toastOnError: false });
      return data ?? null;
    },
    enabled: !!id,
  });
}

export function useTeamLabelKeys() {
  return useQuery({
    queryKey: ["teams", "labels", "keys"],
    queryFn: async () => {
      const { data, error } = await getTeamLabelKeys();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

export function useTeamLabelValues(params?: { key?: string }) {
  const { key } = params || {};
  return useQuery({
    queryKey: ["teams", "labels", "values", key],
    queryFn: async () => {
      const { data, error } = await getTeamLabelValues({
        query: key ? { key } : {},
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    enabled: key !== undefined,
  });
}

/**
 * The teams the current user is a member of, with `memberCount`
 * but without members, labels or descendants.
 */
export function useMyTeams(params?: {
  enabled?: boolean;
  includeDescendants?: boolean;
}) {
  return useTeams({
    mine: true,
    includeRelations: params?.includeDescendants ?? false,
    includeMembers: false,
    enabled: params?.enabled,
  });
}

/**
 * The teams the current user has edit access to, member or not, with
 * `memberCount` but without members. Who manages a team is a permission on
 * it, so this never starts from the teams the user belongs to.
 */
export function useManagedTeams(params?: {
  enabled?: boolean;
  includeDescendants?: boolean;
}) {
  return useTeams({
    managed: true,
    includeRelations: params?.includeDescendants ?? false,
    includeMembers: false,
    enabled: params?.enabled,
  });
}

/**
 * Teams the current user may assign a team-scoped resource to: a full
 * resource-admin can assign any team, anyone else only teams they belong to.
 * Pass the resource's admin flag (e.g. agent:admin, mcpServerInstallation:admin).
 */
export function useAssignableTeams(params: {
  isResourceAdmin: boolean;
  enabled?: boolean;
}) {
  const enabled = params.enabled ?? true;
  const isAdmin = !!params.isResourceAdmin;
  const allTeams = useTeams({
    includeRelations: false,
    enabled: enabled && isAdmin,
  });
  const myTeams = useTeams({
    mine: true,
    includeRelations: false,
    enabled: enabled && !isAdmin,
  });
  return isAdmin ? allTeams : myTeams;
}

export function useTeamsPaginated(params: TeamsPaginatedParams) {
  return useQuery({
    queryKey: ["teams", "paginated", params],
    queryFn: async () => {
      const { data, error } = await getTeams({ query: params });
      throwOnApiError(error, { toastOnError: false });
      return (
        data ?? {
          data: [] as Team[],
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

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 */

// SPDX-SnippetEnd
