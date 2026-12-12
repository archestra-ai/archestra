import {
  AGENT_OPTIONS_MAX_IDS,
  AGENT_OPTIONS_MAX_PAGE_SIZE,
  archestraApiSdk,
  type archestraApiTypes,
} from "@archestra/shared";
import {
  keepPreviousData as keepPreviousRows,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import {
  agentOptionsByIdsQueryKey,
  agentOptionsPageQueryKey,
} from "@/lib/connection-approval-query-keys";
import { throwOnApiError } from "@/lib/utils/api";

export type AgentOptionFilters = Omit<
  NonNullable<archestraApiTypes.GetAgentOptionsPageData["query"]>,
  "cursor" | "limit" | "search"
>;

/** Preserve get-or-create matching without downloading unrelated agents. */
export async function fetchInternalAgentOptionByName({
  name,
  authorId,
}: {
  name: string;
  authorId: string | undefined;
}) {
  if (!authorId) return undefined;
  const { data, error } = await archestraApiSdk.getAgentOptionsPage({
    query: {
      agentType: "agent",
      excludeBuiltIn: true,
      exactName: name,
      authorId,
      limit: 1,
    },
  });
  throwOnApiError(error, { toastOnError: false });
  return data?.data[0];
}

/** Fetch another page only after navigation; never drain the whole roster. */
export function useAgentOptionsPage({
  filters,
  search,
  enabled = true,
  limit = 20,
}: {
  filters?: AgentOptionFilters;
  search?: string;
  enabled?: boolean;
  limit?: number;
}) {
  const query = { excludeBuiltIn: true, ...filters, search, limit };
  return useInfiniteQuery({
    queryKey: agentOptionsPageQueryKey(query),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data, error } = await archestraApiSdk.getAgentOptionsPage({
        query: { ...query, cursor: pageParam },
      });
      throwOnApiError(error, { toastOnError: false });
      if (!data) throw new Error("Agent options are unavailable");
      return data;
    },
    getNextPageParam: (page) => page.pagination.nextCursor ?? undefined,
    enabled,
  });
}

/**
 * Names for explicit references, without fetching unrelated agents. Built-in
 * agents resolve too unless `filters.excludeBuiltIn` is true.
 *
 * `keepPreviousData` keeps the last resolved rows while a changed id list
 * loads, for editors whose list grows and shrinks one pick at a time. The
 * rows can then name ids no longer asked for, so callers filter by id.
 */
export function useAgentOptionsByIds({
  ids,
  filters,
  enabled = true,
  keepPreviousData = false,
}: {
  ids: readonly string[];
  filters?: Omit<
    NonNullable<archestraApiTypes.GetAgentOptionsData["query"]>,
    "ids" | "limit" | "cursor"
  >;
  enabled?: boolean;
  keepPreviousData?: boolean;
}) {
  const uniqueIds = [...new Set(ids)].sort();
  return useQuery({
    queryKey: agentOptionsByIdsQueryKey(uniqueIds, filters),
    queryFn: async () => {
      const batches: string[][] = [];
      for (
        let offset = 0;
        offset < uniqueIds.length;
        offset += AGENT_OPTIONS_MAX_IDS
      ) {
        batches.push(uniqueIds.slice(offset, offset + AGENT_OPTIONS_MAX_IDS));
      }
      // Batches are independent, so fetch them in parallel.
      const pages = await Promise.all(
        batches.map(async (batch) => {
          const options: archestraApiTypes.GetAgentOptionsResponses["200"]["data"] =
            [];
          // A batch fits one page; follow the cursor anyway.
          let cursor: string | undefined;
          do {
            const { data, error } = await archestraApiSdk.getAgentOptions({
              query: {
                excludeBuiltIn: false,
                ...filters,
                ids: batch,
                limit: AGENT_OPTIONS_MAX_PAGE_SIZE,
                cursor,
              },
            });
            throwOnApiError(error, { toastOnError: false });
            if (!data) throw new Error("Agent options are unavailable");
            options.push(...data.data);
            cursor = data.pagination.nextCursor ?? undefined;
          } while (cursor);
          return options;
        }),
      );
      // Keep one row per agent even if batches ever overlap.
      return [
        ...new Map(pages.flat().map((option) => [option.id, option])).values(),
      ];
    },
    enabled: enabled && uniqueIds.length > 0,
    placeholderData: keepPreviousData ? keepPreviousRows : undefined,
  });
}

/** Complete ID lookup for explicit bulk-selection/filtering actions only. */
export async function fetchAgentOptionIds(
  filters?: AgentOptionFilters,
  options?: { toastOnError?: boolean },
) {
  const { data, error } = await archestraApiSdk.getAgentOptionIds({
    query: { excludeBuiltIn: true, ...filters },
  });
  throwOnApiError(error, { toastOnError: options?.toastOnError ?? false });
  return data ?? [];
}

/** Explicit Select all needs IDs, never presentation data for the entire set. */
export function useAgentOptionIds({
  filters,
  enabled,
}: {
  filters?: AgentOptionFilters;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: ["agents", "options", "all-ids", filters],
    queryFn: () => fetchAgentOptionIds(filters),
    enabled,
  });
}
