import { DEFAULT_TABLE_LIMIT } from "@/consts";

/** The API's own limit for one page (`PaginationQuerySchema`). */
export const MAX_TABLE_PAGE_SIZE = 100;

/**
 * The one place a table's `?page=` and `?pageSize=` are read, for every table
 * in the app: the offset-paged tables read both through
 * `useDataTableQueryParams`, and the tables with a URL scheme of their own
 * (logs, skills, knowledge, the registry) call this directly. A URL is typed,
 * pasted and edited by hand, so every value is made valid here instead of in
 * each table:
 *
 * - `page` is a positive whole number; anything else (`abc`, `0`, `-1`, `1.5`)
 *   is page 1. A page past the last one is pulled back by `DataTable`, which
 *   knows the row count.
 * - `pageSize` is a whole number from 1 to {@link MAX_TABLE_PAGE_SIZE};
 *   anything else is the table's default, and a larger number is the maximum.
 *
 * Without this, `?page=abc` sent `offset=NaN` to the API and drew
 * "Page NaN of 3" over an empty table, and `?pageSize=100000` was answered
 * with a 400.
 */
export function parseTablePagination(
  searchParams: { get: (name: string) => string | null },
  options?: {
    defaultPageSize?: number;
    /**
     * A parameter name the page used for its page size before `pageSize`.
     * Links saved with it keep their page size.
     */
    legacyPageSizeParam?: string;
  },
): { pageIndex: number; pageSize: number; offset: number } {
  const defaultPageSize = options?.defaultPageSize ?? DEFAULT_TABLE_LIMIT;
  const page = parsePositiveInteger(searchParams.get("page")) ?? 1;
  const requestedPageSize =
    parsePositiveInteger(searchParams.get("pageSize")) ??
    (options?.legacyPageSizeParam
      ? parsePositiveInteger(searchParams.get(options.legacyPageSizeParam))
      : null);
  const pageSize = Math.min(
    requestedPageSize ?? defaultPageSize,
    MAX_TABLE_PAGE_SIZE,
  );
  const pageIndex = page - 1;
  return { pageIndex, pageSize, offset: pageIndex * pageSize };
}

/**
 * How a pagination change came about, as `DataTable` reports it.
 *
 * `correction`: nobody chose this page. The table pulled the page number back
 * because the URL named a page past the last one (the last row of the last
 * page was deleted, or the link was edited by hand).
 */
export interface PaginationChange {
  reason: "correction";
}

/**
 * A page somebody chose is a step in the history, so Back returns to the page
 * before it. A corrected page number replaces the entry it corrects: if it
 * were pushed, Back would return to the invalid page, which is corrected
 * forward again, and the Back button would never leave the table.
 */
export function paginationHistoryMode(
  change: PaginationChange | undefined,
): "push" | "replace" {
  return change?.reason === "correction" ? "replace" : "push";
}

function parsePositiveInteger(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
