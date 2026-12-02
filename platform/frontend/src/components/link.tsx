import type { AnchorHTMLAttributes, Ref } from "react";
import { Link as RouterLink, useInRouterContext } from "react-router";
import { keepsScrollPosition, scrollStateOf } from "@/lib/navigation";

export interface LinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  "href"
> {
  href: string;
  /** Replace the current history entry instead of adding one. */
  replace?: boolean;
  /** `false` keeps the scroll position; see `NavigateOptions.scroll`. */
  scroll?: boolean;
  /**
   * Accepted so call sites can state intent; page code is prefetched on
   * hover by `IntentPrefetchLink`, never by a plain link.
   */
  prefetch?: boolean;
  /**
   * Runs when a click is about to navigate inside the app: not for a click
   * that opens another tab or window, and not for an external link.
   */
  onNavigate?: () => void;
  ref?: Ref<HTMLAnchorElement>;
}

/**
 * The app's link. In-app hrefs navigate without a page load; hrefs to another
 * origin, to a non-http scheme, or opened in another browsing context render
 * a plain anchor. So does a link rendered outside the app's router (a
 * component rendered on its own), where a click loads the page.
 */
export default function Link({
  href,
  replace,
  scroll,
  prefetch: _prefetch,
  onNavigate,
  onClick,
  children,
  ...props
}: LinkProps) {
  const inRouter = useInRouterContext();
  if (
    !inRouter ||
    isExternalHref(href) ||
    (props.target && props.target !== "_self")
  ) {
    return (
      <a {...props} href={href} onClick={onClick}>
        {children}
      </a>
    );
  }
  return (
    <RouterLink
      {...props}
      to={href}
      replace={replace}
      onClick={(event) => {
        onClick?.(event);
        const opensElsewhere =
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey;
        if (!event.defaultPrevented && !opensElsewhere) onNavigate?.();
      }}
      preventScrollReset={keepsScrollPosition(href, { scroll })}
      state={scrollStateOf({ scroll })}
    >
      {children}
    </RouterLink>
  );
}

// === Internal helpers

function isExternalHref(href: string): boolean {
  const url = new URL(href, window.location.href);
  return (
    url.origin !== window.location.origin || !/^https?:$/.test(url.protocol)
  );
}
