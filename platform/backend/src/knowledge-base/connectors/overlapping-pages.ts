/**
 * Reads an offset-paginated listing whose order can shift while it is read.
 *
 * Plain `offset += page.length` paging skips an item whenever one that sorts
 * before the offset leaves that position mid-read: it was deleted, or it was
 * edited and moved to the end of an `ORDER BY updated` listing. Everything
 * after it shifts one place left, so the first unread item lands on the page
 * that was already read. An item that was not touched by the sync's own pass
 * keeps its old timestamp, so the next incremental sync never sees it either.
 *
 * Each page here starts `overlap` items inside the previous one. When none of
 * the returned items were read before, the listing shifted further than the
 * overlap, and the reader steps back until the two pages meet again. Items are
 * de-duplicated by `keyOf`, which should include the item's version (an edit
 * re-ingests it; an unchanged item is not yielded twice).
 *
 * Each yield carries the whole page read (`page`) for checkpointing, and only
 * its not-yet-seen items (`fresh`) for ingestion.
 */
export async function* readOverlappingPages<T>(params: {
  fetchPage: (offset: number) => Promise<{ items: T[]; hasMore: boolean }>;
  keyOf: (item: T) => string;
  /** Items to re-read at the start of every page after the first. */
  overlap: number;
  startOffset?: number;
}): AsyncGenerator<{
  page: T[];
  fresh: T[];
  hasMore: boolean;
  offset: number;
}> {
  const { fetchPage, keyOf, overlap } = params;
  const start = params.startOffset ?? 0;
  const seen = new Set<string>();
  let offset = start;
  let isFirstPage = true;

  while (true) {
    let result = await fetchPage(offset);

    if (!isFirstPage) {
      while (
        offset > start &&
        !result.items.some((item) => seen.has(keyOf(item)))
      ) {
        offset = Math.max(start, offset - Math.max(overlap, 1));
        result = await fetchPage(offset);
      }
    }
    isFirstPage = false;

    const fresh: T[] = [];
    for (const item of result.items) {
      const key = keyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(item);
    }

    yield { page: result.items, fresh, hasMore: result.hasMore, offset };

    if (!result.hasMore) return;
    offset += Math.max(1, result.items.length - overlap);
  }
}

/**
 * The next request for a listing ordered by update time (ascending) that
 * takes a lower bound on it, such as GitHub's `since` or GitLab's
 * `updated_after`.
 *
 * Page numbers over such a listing shift whenever an item already read is
 * edited and moves to the end, skipping the item that slides onto a page
 * already read. Re-querying from the last item read instead cannot skip one:
 * everything not yet read sorts at or after it. The bound steps back one
 * second for listings whose bound or timestamps are second-granular, so
 * callers must skip items they already read (by id and update time). Only
 * when a whole page shares that second does the page number advance.
 */
export function nextUpdatedSincePage(params: {
  since: string | undefined;
  page: number;
  lastUpdatedAt: string;
}): { since: string; page: number } {
  const next = new Date(
    new Date(params.lastUpdatedAt).getTime() - 1000,
  ).toISOString();
  if (!params.since || new Date(next) > new Date(params.since)) {
    return { since: next, page: 1 };
  }
  return { since: params.since, page: params.page + 1 };
}
