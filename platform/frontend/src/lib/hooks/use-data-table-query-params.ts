"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  QueryParamsAdapter,
  QueryParamUpdates,
} from "@/lib/hooks/use-query-params-adapter";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  type PaginationChange,
  paginationHistoryMode,
  parseTablePagination,
} from "@/lib/utils/table-pagination";

/**
 * Use URL-backed table state for server-paginated or shareable table views.
 * Simple client-only filtering can stay in local component state when deep
 * linking is not valuable.
 */
export function useDataTableQueryParams(params?: {
  defaultPageSize?: number;
  /** See `parseTablePagination`: the page-size parameter of older links. */
  legacyPageSizeParam?: string;
  queryParamsAdapter?: QueryParamsAdapter;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const legacyPageSizeParam = params?.legacyPageSizeParam;
  const currentQueryString = searchParams.toString();

  // Reflect pagination and filter edits synchronously while `router.push` /
  // `router.replace` settles. Without this, controlled controls such as
  // `<Select value={`${pageSize}`}>` revert to the old value until
  // `useSearchParams()` catches up.
  const [optimisticQuery, setOptimisticQuery] = useState<{
    fromPathname: string;
    fromQuery: string;
    nextQuery: string;
  } | null>(null);

  const observedQueryRef = useRef({
    pathname,
    query: currentQueryString,
  });
  const stagedQueryRef = useRef(currentQueryString);
  if (
    observedQueryRef.current.pathname !== pathname ||
    observedQueryRef.current.query !== currentQueryString
  ) {
    observedQueryRef.current = { pathname, query: currentQueryString };
    stagedQueryRef.current = currentQueryString;
  }

  useEffect(() => {
    if (
      optimisticQuery &&
      (optimisticQuery.fromPathname !== pathname ||
        optimisticQuery.fromQuery !== currentQueryString)
    ) {
      setOptimisticQuery(null);
    }
  }, [currentQueryString, optimisticQuery, pathname]);

  const localSearchParams = useMemo(() => {
    if (
      optimisticQuery &&
      optimisticQuery.fromPathname === pathname &&
      optimisticQuery.fromQuery === currentQueryString
    ) {
      return new URLSearchParams(optimisticQuery.nextQuery);
    }
    return searchParams;
  }, [currentQueryString, optimisticQuery, pathname, searchParams]);

  const activeSearchParams =
    params?.queryParamsAdapter?.searchParams ?? localSearchParams;

  const { pageIndex, pageSize, offset } = parseTablePagination(
    activeSearchParams,
    {
      defaultPageSize: params?.defaultPageSize,
      legacyPageSizeParam,
    },
  );

  const updateQueryParams = useCallback(
    (
      updates: QueryParamUpdates,
      options?: { history?: "push" | "replace" },
    ) => {
      if (params?.queryParamsAdapter) {
        params.queryParamsAdapter.updateQueryParams(updates, options);
        return;
      }

      const nextParams = new URLSearchParams(stagedQueryRef.current);
      // A keyset cursor belongs to the listing it was issued for, so any
      // other change starts that listing over from the newest page.
      if (!("cursor" in updates) && nextParams.has("cursor")) {
        nextParams.delete("cursor");
        nextParams.delete("page");
      }
      for (const [key, value] of Object.entries(updates)) {
        if (value === null || value === undefined || value === "") {
          nextParams.delete(key);
        } else {
          nextParams.set(key, value);
        }
      }
      const nextQueryString = nextParams.toString();
      stagedQueryRef.current = nextQueryString;
      setOptimisticQuery({
        fromPathname: observedQueryRef.current.pathname,
        fromQuery: observedQueryRef.current.query,
        nextQuery: nextQueryString,
      });
      const href = nextQueryString
        ? `${pathname}?${nextQueryString}`
        : pathname;
      if (
        options?.history === "replace" &&
        typeof router.replace === "function"
      ) {
        router.replace(href, { scroll: false });
      } else {
        router.push(href, { scroll: false });
      }
    },
    [pathname, router, params?.queryParamsAdapter],
  );

  /**
   * Write what narrows the listing (a search, a filter, a sort) and return to
   * its first page: that is where the first matches are, and the page the
   * reader was on may not exist in the narrowed listing. Filter controls
   * write through this, so no table has to remember the reset.
   * `updateQueryParams` stays for URL state that leaves the rows alone, such
   * as which row is open.
   */
  const setFilters = useCallback(
    (updates: QueryParamUpdates) =>
      updateQueryParams({ ...updates, page: null }),
    [updateQueryParams],
  );

  const setPagination = useCallback(
    (
      pagination: { pageIndex: number; pageSize: number },
      change?: PaginationChange,
    ) => {
      updateQueryParams(
        {
          page: String(pagination.pageIndex + 1),
          pageSize: String(pagination.pageSize),
          // The size now lives in `pageSize`; a link keeps one of the two.
          ...(legacyPageSizeParam ? { [legacyPageSizeParam]: null } : {}),
        },
        { history: paginationHistoryMode(change) },
      );
    },
    [updateQueryParams, legacyPageSizeParam],
  );

  return {
    searchParams: activeSearchParams,
    pathname,
    pageIndex,
    pageSize,
    offset,
    updateQueryParams,
    setFilters,
    setPagination,
  };
}
