import { useCallback, useMemo } from "react";
import { usePathname, useSearchParams } from "@/lib/navigation";

/**
 * A second list's own part of the URL: its params under `<scope>.`, read and
 * written by their plain names, so it filters and pages apart from the page's
 * main list.
 */
export function useScopedParams(scope: string) {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const prefix = `${scope}.`;
  const params = useMemo(
    () =>
      new URLSearchParams(
        [...searchParams.entries()].flatMap(([key, value]) =>
          key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : [],
        ),
      ),
    [searchParams, prefix],
  );
  const write = useCallback(
    (change: (params: URLSearchParams) => void) => {
      const own = new URLSearchParams(params);
      change(own);
      const next = new URLSearchParams(
        [...searchParams.entries()].filter(([key]) => !key.startsWith(prefix)),
      );
      for (const [key, value] of own) next.append(prefix + key, value);
      const query = next.toString();
      window.history.replaceState(
        null,
        "",
        query ? `${pathname}?${query}` : pathname,
      );
    },
    [params, searchParams, pathname, prefix],
  );
  return { params, write };
}
