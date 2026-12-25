import Link, { type LinkProps } from "@/components/link";
import { useRouter } from "@/lib/navigation";

/**
 * A link that loads its page's code on hover, focus or touch, so the click
 * that follows navigates without waiting for it. Use it where the next page
 * is likely: the sidebar, a table's rows.
 */
export function IntentPrefetchLink({
  href,
  onFocus,
  onMouseEnter,
  onTouchStart,
  onPrefetch,
  ...props
}: Omit<LinkProps, "prefetch"> & {
  /** Runs after the route prefetch, with the same URL. */
  onPrefetch?: (href: string) => void;
}) {
  const router = useRouter();

  const prefetch = () => {
    // Only an app path: not another site (`https:`, `mailto:`, `//host`),
    // a hash-only or a relative href.
    if (!href.startsWith("/") || href.startsWith("//")) return;
    router.prefetch(href);
    onPrefetch?.(href);
  };

  // The spread comes first so that these props always win over it.
  return (
    <Link
      {...props}
      href={href}
      onFocus={(event) => {
        prefetch();
        onFocus?.(event);
      }}
      onMouseEnter={(event) => {
        prefetch();
        onMouseEnter?.(event);
      }}
      onTouchStart={(event) => {
        prefetch();
        onTouchStart?.(event);
      }}
    />
  );
}
