import { type RefObject, useEffect, useRef } from "react";

/**
 * Loads a list's next page once the element at its end scrolls into view.
 *
 * Re-observes after each page lands: a page too short to fill the list leaves
 * the element visible, and the next page follows on its own. A failed page
 * stops that loop until the caller retries, or the still-visible element would
 * repeat the request back to back.
 */
export function useLoadOnView<T extends Element>({
  isFetchingNextPage,
  isFetchNextPageError,
  fetchNextPage,
}: {
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => unknown;
}): RefObject<T | null> {
  const ref = useRef<T>(null);
  // Read through a ref: a new function on every render must not re-observe.
  const fetchNextPageRef = useRef(fetchNextPage);
  useEffect(() => {
    fetchNextPageRef.current = fetchNextPage;
  }, [fetchNextPage]);

  useEffect(() => {
    const element = ref.current;
    if (isFetchingNextPage || isFetchNextPageError || !element) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting))
        void fetchNextPageRef.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isFetchingNextPage, isFetchNextPageError]);

  return ref;
}
