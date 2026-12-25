import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  useLocation,
  useNavigate,
  useNavigationType,
  useParams as useRouteParams,
} from "react-router";

/**
 * The app's navigation API. Every component navigates through this module and
 * `@/components/link`, never through the router library directly, so the
 * router stays replaceable and tests mock one module
 * (`src/lib/__mocks__/navigation.ts`).
 */

export interface NavigateOptions {
  /**
   * `false` keeps the scroll position. By default a navigation to another
   * path scrolls to the top, and one that only changes the query string or
   * hash keeps the position.
   */
  scroll?: boolean;
}

export interface AppRouter {
  push(href: string, options?: NavigateOptions): void;
  replace(href: string, options?: NavigateOptions): void;
  back(): void;
  forward(): void;
  /** Loads the code of the page at `href` ahead of a navigation to it. */
  prefetch(href: string): void;
}

/**
 * Stable across renders, so it is safe in effect dependency lists.
 */
export function useRouter(): AppRouter {
  const navigate = useNavigate();
  return useMemo<AppRouter>(
    () => ({
      push: (href, options) => {
        navigate(href, {
          preventScrollReset: keepsScrollPosition(href, options),
          state: scrollStateOf(options),
        });
      },
      replace: (href, options) => {
        navigate(href, {
          replace: true,
          preventScrollReset: keepsScrollPosition(href, options),
          state: scrollStateOf(options),
        });
      },
      back: () => {
        navigate(-1);
      },
      forward: () => {
        navigate(1);
      },
      prefetch: (href) => {
        navigationHandlers?.prefetch(href);
      },
    }),
    [navigate],
  );
}

export function usePathname(): string {
  return useCurrentUrl().pathname;
}

/**
 * The current query string. Treat it as read-only: copy it to build another
 * URL, and navigate to change it.
 */
export function useSearchParams(): URLSearchParams {
  const { search } = useCurrentUrl();
  return useMemo(() => new URLSearchParams(search), [search]);
}

/** The matched route's dynamic segments, URL-decoded. */
export function useParams<
  T extends Record<string, string> = Record<string, string>,
>(): T {
  return useRouteParams() as T;
}

/**
 * Scrolls `selector`'s element to the top when a navigation lands on another
 * page. The router resets the window's scroll position; this is for a page
 * area that scrolls by itself. Back and forward keep the position, as does a
 * navigation that asked to (`scroll: false`).
 */
export function useScrollToTopOnNavigation(selector: string): void {
  const { pathname, state } = useLocation();
  const navigationType = useNavigationType();
  useEffect(() => {
    if (navigationType === "POP") return;
    if ((state as ScrollState | null)?.keepScroll) return;
    document.querySelector(selector)?.scrollTo({ top: 0 });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs once per page change; the rest is read as of that change
  }, [pathname]);
}

/**
 * Renders the not-found page in place of the current route. Call it while
 * rendering; it throws, and the router's error boundary shows the page.
 */
export function notFound(): never {
  throw new NotFoundError();
}

export class NotFoundError extends Error {
  constructor() {
    super("Page not found");
    this.name = "NotFoundError";
  }
}

/**
 * Registered once by the router (`src/router.tsx`), which knows the route
 * table; kept out of this module's imports so pages do not pull in the table.
 */
export function configureNavigation(handlers: {
  prefetch: (href: string) => void;
  isPending: () => boolean;
}): void {
  navigationHandlers = handlers;
}

export function isNavigationPending(): boolean {
  return navigationHandlers?.isPending() ?? false;
}

/**
 * Whether a navigation to `href` should leave the scroll position alone.
 * Shared with `@/components/link`.
 */
export function keepsScrollPosition(
  href: string,
  options?: NavigateOptions,
): boolean {
  if (options?.scroll === false) return true;
  if (options?.scroll === true) return false;
  const target = new URL(href, window.location.href);
  return target.pathname === window.location.pathname;
}

/**
 * The history state of a navigation that keeps a self-scrolling page area
 * where it is (see `useScrollToTopOnNavigation`). Shared with
 * `@/components/link`.
 */
export function scrollStateOf(
  options?: NavigateOptions,
): ScrollState | undefined {
  return options?.scroll === false ? { keepScroll: true } : undefined;
}

interface ScrollState {
  keepScroll: true;
}

// === Internal helpers

/**
 * The URL the hooks above report: the router's location, or the URL a
 * component wrote in place since the router last navigated.
 *
 * A component changes the address without a navigation by calling
 * `window.history.pushState` or `replaceState` itself: a filter kept in the
 * query string, or the chat taking its conversation's address without
 * remounting. The router does not see those writes, so they are recorded
 * here, each with the key of the router location it was made on. A write
 * stops applying when the router moves to another location.
 */
function useCurrentUrl(): { pathname: string; search: string } {
  const location = useLocation();
  const write = useSyncExternalStore(subscribeToInPlaceWrites, () => inPlace);
  return write && write.locationKey === location.key ? write : location;
}

interface InPlaceWrite {
  pathname: string;
  search: string;
  /** The router location this write was made on. */
  locationKey: string;
}

let inPlace: InPlaceWrite | null = null;
const inPlaceListeners = new Set<() => void>();
let observingHistory = false;

function subscribeToInPlaceWrites(listener: () => void): () => void {
  // From the first component that reads the URL, which mounts with the app.
  if (!observingHistory) {
    observingHistory = true;
    observeHistoryWrites();
  }
  inPlaceListeners.add(listener);
  return () => inPlaceListeners.delete(listener);
}

function setInPlace(write: InPlaceWrite | null): void {
  inPlace = write;
  for (const listener of inPlaceListeners) listener();
}

/** The router's own history entries carry its location key and index. */
function isRouterState(state: unknown): state is { key: string } {
  return (
    typeof state === "object" &&
    state !== null &&
    "key" in state &&
    "idx" in state
  );
}

function observeHistoryWrites(): void {
  for (const method of ["pushState", "replaceState"] as const) {
    const original = window.history[method].bind(window.history);
    window.history[method] = (state, unused, url) => {
      // The entry being left or replaced names the router location this
      // write is made on; after an earlier in-place write it has no key, and
      // that write's location still stands.
      const current: unknown = window.history.state;
      const locationKey = isRouterState(current)
        ? current.key
        : (inPlace?.locationKey ?? "default");
      original(state, unused, url);
      if (isRouterState(state)) return;
      setInPlace({
        pathname: window.location.pathname,
        search: window.location.search,
        locationKey,
      });
    };
  }
  // Back and forward are the router's to handle.
  window.addEventListener("popstate", () => setInPlace(null));
}

let navigationHandlers:
  | { prefetch: (href: string) => void; isPending: () => boolean }
  | undefined;
