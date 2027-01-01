import { usePathname, useSearchParams } from "@/lib/navigation";

/** The page the reader is on, filters included: what a chat links back to. */
export function useCurrentHref(): string {
  const pathname = usePathname();
  const query = useSearchParams()?.toString();
  return query ? `${pathname}?${query}` : pathname;
}
