import {
  archestraApiSdk,
  type archestraApiTypes,
  type MyListResource,
} from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

export type MyListItem = archestraApiTypes.GetMyListResponses["200"][number];

const myListQueryKey = ["my-list"] as const;

/**
 * What other people share that is in the reader's list, and what is new to
 * them. Their own things aren't in it: a row knows its author.
 */
export function useMyListItems(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: myListQueryKey,
    enabled: options?.enabled ?? true,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getMyList();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

/** How many of these kinds are suggested to the reader and unanswered. */
export function useNewToMe(
  resources: readonly MyListResource[],
  options?: { enabled?: boolean },
): number {
  const { data = [] } = useMyListItems(options);
  return data.filter(
    (item) => item.state === "new" && resources.includes(item.resource),
  ).length;
}

/** Adds a shared thing to the reader's list, or removes or dismisses it. */
export function useSetInMyList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      resource,
      id,
      inList,
    }: {
      resource: MyListResource;
      id: string;
      inList: boolean;
    }) => {
      const { data, error } = await archestraApiSdk.updateMyListItem({
        path: { resource, id },
        body: { inList },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data ?? [];
    },
    onSuccess: async (items) => {
      queryClient.setQueryData(myListQueryKey, items);
      await Promise.all(
        // Every list that filters by it.
        [["agents"], ["skills"], ["mcp-catalog"]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
  });
}
