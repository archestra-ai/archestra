import { useInfiniteQuery } from "@tanstack/react-query";
import {
  buildIconList,
  filterIcons,
  type ServiceIcon,
} from "./service-logo-picker.utils";

const PAGE_SIZE = 120;

interface ServiceIconsResponse {
  data: ServiceIcon[];
  total: number;
}

export function useServiceIcons(query: string) {
  const normalizedQuery = query.trim();

  return useInfiniteQuery({
    queryKey: ["service-icons", normalizedQuery],
    queryFn: ({ pageParam }) =>
      fetchServiceIcons({ query: normalizedQuery, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loadedCount = pages.reduce(
        (count, page) => count + page.data.length,
        0,
      );
      return loadedCount < lastPage.total ? loadedCount : undefined;
    },
    staleTime: 60 * 60 * 1000,
  });
}

/**
 * One page of the icons matching `query`. The icon set (a few thousand
 * brands) is a chunk of its own (see `service-icons-plugin.ts`), downloaded
 * the first time a picker asks.
 */
async function fetchServiceIcons({
  query,
  offset,
}: {
  query: string;
  offset: number;
}): Promise<ServiceIconsResponse> {
  allIcons ??= import("virtual:service-icons")
    .then((icons) => buildIconList(icons.default))
    .catch((error) => {
      // Let the next call try the download again.
      allIcons = undefined;
      throw error;
    });
  const matching = filterIcons(await allIcons, query);
  return {
    data: matching.slice(offset, offset + PAGE_SIZE),
    total: matching.length,
  };
}

let allIcons: Promise<ServiceIcon[]> | undefined;
