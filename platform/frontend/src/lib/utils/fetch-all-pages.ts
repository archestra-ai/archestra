/** The API's per-page ceiling (`PaginationQuerySchema` caps `limit` at 100). */
export const API_PAGE_SIZE = 100;

/**
 * Every row of a paginated list endpoint, read page by page to the end.
 *
 * For a list the UI treats as complete: a table that pages, filters or
 * selects in the browser, a picker with no server-side search, or an id→name
 * lookup. Reading only the first page there hides every row past it.
 */
export async function fetchAllPages<T>(
  fetchPage: (page: {
    limit: number;
    offset: number;
  }) => Promise<{ data: T[]; total?: number }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += API_PAGE_SIZE) {
    const { data, total } = await fetchPage({ limit: API_PAGE_SIZE, offset });
    rows.push(...data);
    if (
      data.length < API_PAGE_SIZE ||
      (total !== undefined && rows.length >= total)
    ) {
      return rows;
    }
  }
}

/**
 * Pagination metadata for a list read to the end with `fetchAllPages`, for
 * hooks that hand the whole list back in their one-page response shape.
 */
export function wholeListPagination(total: number) {
  return {
    currentPage: 1,
    limit: Math.max(total, 1),
    total,
    totalPages: total > 0 ? 1 : 0,
    hasNext: false,
    hasPrev: false,
  };
}
