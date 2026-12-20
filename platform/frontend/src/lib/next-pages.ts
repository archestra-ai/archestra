import {
  type LoaderFunctionArgs,
  matchRoutes,
  type RouteObject,
  redirect,
  type ShouldRevalidateFunctionArgs,
} from "react-router";

/**
 * The redesigned pages under `/next` are the default. A page that has one
 * sends its old URL there, so the sidebar and every old link land on the new
 * page; `?old` on the old URL opens the old page instead (the "Old page"
 * button). A browser that stored `archestra-old-pages` = `1` keeps the old
 * pages everywhere: the e2e suite, written against them, does.
 */
class NextPages {
  private pages: RouteObject[] = [];

  /**
   * Remembers the app's page routes, and makes every old page that has a
   * `/next` version redirect there. Call once, before the router is created.
   */
  register(pages: RouteObject[]) {
    this.pages = pages;
    const routes = pageRoutesOf(pages);
    const nextPaths = routes
      .map((route) => `/${route.path ?? ""}`)
      .filter(isNextPath);
    for (const route of routes) {
      const path = `/${route.path ?? ""}`;
      if (isNextPath(path)) continue;
      // A dynamic old page (`/settings/appearance/:section`) redirects when
      // a `/next` page exists for one of its URLs; which one is decided per
      // URL as it is opened.
      const hasNextPage =
        !!this.nextPageFor(path) ||
        nextPaths.some(
          (next) =>
            !!matchRoutes([{ path: route.path }], oldPathOf(next) ?? ""),
        );
      if (!hasNextPage) continue;
      route.loader = redirectToNextPage;
      // Only arriving at the page redirects: a change of its own search
      // params (filters, dialogs) keeps the old page that is open.
      route.shouldRevalidate = arrivedAtPage;
    }
  }

  /** The `/next` page for an old page's path, if one exists. */
  nextPageFor(pathname: string): string | null {
    const moved = MOVED.find(([old]) => old === pathname);
    if (moved) return moved[1];
    if (isNextPath(pathname)) return null;
    const next = `${NEXT}${pathname === "/" ? "" : pathname}`;
    return this.isPage(next) ? next : null;
  }

  /** The old page for a `/next` page's path, if one still exists. */
  oldPageFor(pathname: string): string | null {
    if (NO_OLD_PAGE.includes(pathname)) return null;
    const old = oldPathOf(pathname);
    return old && this.isPage(old) ? old : null;
  }

  private isPage(pathname: string) {
    return (matchRoutes(this.pages, pathname) ?? []).length > 0;
  }
}

export const nextPages = new NextPages();

/** The query parameter that opens an old page without the redirect. */
export const OLD_PAGE_PARAM = "old";

/**
 * The path the sidebar highlights for `pathname`: a `/next` page counts as
 * its old page, so its item stays selected.
 */
export function sidebarPathname(pathname: string): string {
  return oldPathOf(pathname) ?? pathname;
}

// === Internal helpers

const NEXT = "/next";

/** Old pages whose `/next` page lives under another path: [old, next]. */
const MOVED: Array<[string, string]> = [
  ["/llm/models", "/next/llm/model-providers/models"],
];

/**
 * `/next` pages whose old path only forwarded somewhere else (`/settings`
 * opened the first settings tab), or only matches an old record page by
 * its shape (a service account was created in a dialog, so
 * `/settings/service-accounts/new` would open an account called "new"):
 * there is no old page to offer.
 */
const NO_OLD_PAGE = [
  "/next/settings",
  "/next/studio",
  "/next/settings/service-accounts/new",
];

const OLD_PAGES_STORAGE_KEY = "archestra-old-pages";

function isNextPath(pathname: string) {
  return pathname === NEXT || pathname.startsWith(`${NEXT}/`);
}

function oldPathOf(pathname: string): string | null {
  // Tests that mock navigation can leave the path out.
  if (!pathname) return null;
  const moved = MOVED.find(([, next]) => next === pathname);
  if (moved) return moved[0];
  if (!pathname.startsWith(`${NEXT}/`)) return null;
  return pathname.slice(NEXT.length);
}

function redirectToNextPage({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  if (url.searchParams.has(OLD_PAGE_PARAM) || prefersOldPages()) return null;
  const next = nextPages.nextPageFor(url.pathname);
  return next ? redirect(`${next}${url.search}${url.hash}`) : null;
}

function arrivedAtPage({ currentUrl, nextUrl }: ShouldRevalidateFunctionArgs) {
  return currentUrl.pathname !== nextUrl.pathname;
}

function prefersOldPages() {
  try {
    return window.localStorage.getItem(OLD_PAGES_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Every route with a page, layouts left out. */
function pageRoutesOf(routes: RouteObject[]): RouteObject[] {
  return routes.flatMap((route) =>
    route.children ? pageRoutesOf(route.children) : [route],
  );
}
