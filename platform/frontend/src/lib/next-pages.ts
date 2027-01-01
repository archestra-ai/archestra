import {
  type LoaderFunctionArgs,
  matchRoutes,
  type RouteObject,
  redirect,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { readDocumentBoot } from "@/lib/document-boot";

/**
 * The redesigned pages under `/next` are the default. A page that has one
 * sends its old URL there, so the sidebar and every old link land on the new
 * page; `?old` on the old URL opens the old page instead.
 *
 * New design, at the foot of the sidebar, turns the whole app back: old
 * pages, old sidebar. The choice travels as `?ui=old` / `?ui=new` on a full
 * page load, is stored for the browser, and holds until the next load, so the
 * sidebar and the pages never disagree. An organization can set one design for
 * everyone (`designMode`); a person's own choice is then kept but not used.
 *
 * A browser that stored `archestra-old-pages` = `1` keeps the old pages but
 * the new sidebar: the e2e suite, written against that mix, does.
 */
class NextPages {
  private pages: RouteObject[] = [];
  private oldDesign = false;

  /** Whether this page load shows the old design: old pages and sidebar. */
  get isOldDesign(): boolean {
    return this.oldDesign;
  }

  /**
   * Whether the page must load again to show the design `mode` asks for: an
   * administrator changed it, or this document came without the
   * organization's settings. Remembers the mode for that load.
   */
  needsReloadFor(mode: DesignMode): boolean {
    if (!storeDesignMode(mode)) return false;
    return isOldIn(mode) !== this.oldDesign;
  }

  /**
   * Remembers the app's page routes, and makes every old page that has a
   * `/next` version redirect there. Call once, before the router is created.
   */
  register(pages: RouteObject[]) {
    this.pages = pages;
    const mode = readDesignMode();
    const choseOld = readDesignChoice({ store: mode === "choice" });
    this.oldDesign = mode === "choice" ? choseOld : mode === "old";
    const routes = pageRoutesOf(pages);
    const nextPaths = routes
      .map((route) => `/${route.path ?? ""}`)
      .filter(isNextPath);
    for (const route of routes) {
      const path = `/${route.path ?? ""}`;
      if (isNextPath(path)) {
        if (this.oldDesign) {
          route.loader = redirectToOldPage;
          route.shouldRevalidate = arrivedAtPage;
        }
        continue;
      }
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

  /**
   * The current page in the other design, for a full page load. A page the
   * other design lacks opens its closest parent there.
   */
  otherDesignHref(location: {
    pathname: string;
    search: string;
    hash: string;
  }): string {
    const { pathname } = location;
    const target = this.oldDesign
      ? (this.nextPageFor(pathname) ?? pathname)
      : this.oldDesignPathFor(pathname);
    // A parent page does not understand its child's filters and tabs.
    const samePage =
      this.oldDesign || target === (oldPathOf(pathname) ?? pathname);
    const params = new URLSearchParams(samePage ? location.search : "");
    params.delete(OLD_PAGE_PARAM);
    params.set(DESIGN_PARAM, this.oldDesign ? "new" : "old");
    return `${target}?${params}${samePage ? location.hash : ""}`;
  }

  /** The old page for any path, or the closest old page above it. */
  oldDesignPathFor(pathname: string): string {
    let old = oldPathOf(pathname);
    if (!old) return pathname;
    if (pathname === NEW_SERVICE_ACCOUNT) old = parentOf(old);
    while (old !== "/" && !this.isPage(old)) old = parentOf(old);
    return old;
  }

  private isPage(pathname: string) {
    return (matchRoutes(this.pages, pathname) ?? []).length > 0;
  }
}

export const nextPages = new NextPages();

export type DesignMode = "choice" | "new" | "old";

/**
 * The path the sidebar highlights for `pathname`: a `/next` page counts as
 * its old page, so its item stays selected.
 */
export function sidebarPathname(pathname: string): string {
  return oldPathOf(pathname) ?? pathname;
}

// === Internal helpers

const NEXT = "/next";

/** The query parameter that opens an old page without the redirect. */
const OLD_PAGE_PARAM = "old";

/** Old pages whose `/next` page lives under another path: [old, next]. */
const MOVED: Array<[string, string]> = [
  ["/llm/models", "/next/llm/model-providers/models"],
];

/**
 * Its old path would open an account called "new": a service account was
 * created in a dialog on the list.
 */
const NEW_SERVICE_ACCOUNT = "/next/settings/service-accounts/new";

/** Chooses the design on a page load: `old` or `new`. */
const DESIGN_PARAM = "ui";

const DESIGN_STORAGE_KEY = "archestra-design";

const DESIGN_MODE_STORAGE_KEY = "archestra-design-mode";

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
  if (
    nextPages.isOldDesign ||
    url.searchParams.has(OLD_PAGE_PARAM) ||
    prefersOldPages()
  )
    return null;
  const next = nextPages.nextPageFor(url.pathname);
  return next ? redirect(`${next}${url.search}${url.hash}`) : null;
}

function redirectToOldPage({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const old = nextPages.oldDesignPathFor(url.pathname);
  const samePage = old === oldPathOf(url.pathname);
  return redirect(samePage ? `${old}${url.search}${url.hash}` : old);
}

function arrivedAtPage({ currentUrl, nextUrl }: ShouldRevalidateFunctionArgs) {
  return currentUrl.pathname !== nextUrl.pathname;
}

function parentOf(pathname: string) {
  return pathname.slice(0, pathname.lastIndexOf("/")) || "/";
}

/**
 * The design for this page load: the URL's choice, which is stored and taken
 * off the address, else the stored one. Without `store` it is only taken off.
 */
function readDesignChoice({ store }: { store: boolean }): boolean {
  const url = new URL(window.location.href);
  const choice = url.searchParams.get(DESIGN_PARAM);
  const chosen = choice === "old" || choice === "new";
  if (chosen) {
    url.searchParams.delete(DESIGN_PARAM);
    window.history.replaceState(window.history.state, "", url);
  }
  if (!store) return false;
  try {
    if (choice === "old") {
      window.localStorage.setItem(DESIGN_STORAGE_KEY, "old");
    } else if (choice === "new") {
      window.localStorage.removeItem(DESIGN_STORAGE_KEY);
      window.localStorage.removeItem(OLD_PAGES_STORAGE_KEY);
    }
    if (!chosen)
      return window.localStorage.getItem(DESIGN_STORAGE_KEY) === "old";
  } catch {
    // Storage blocked: the choice holds for this page load only.
  }
  return choice === "old";
}

/**
 * The organization's design mode: from the document, else the one last seen in
 * this browser (a document can be sent without the organization's settings).
 */
function readDesignMode(): DesignMode {
  const mode = readDocumentBoot().shell?.bootstrap.organization?.designMode;
  if (mode) {
    storeDesignMode(mode);
    return mode;
  }
  try {
    const stored = window.localStorage.getItem(DESIGN_MODE_STORAGE_KEY);
    return stored === "old" || stored === "new" ? stored : "choice";
  } catch {
    return "choice";
  }
}

/** False when the browser blocks storage, so nobody reloads in a loop. */
function storeDesignMode(mode: DesignMode): boolean {
  try {
    if (mode === "choice")
      window.localStorage.removeItem(DESIGN_MODE_STORAGE_KEY);
    else window.localStorage.setItem(DESIGN_MODE_STORAGE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

function isOldIn(mode: DesignMode): boolean {
  if (mode !== "choice") return mode === "old";
  return window.localStorage.getItem(DESIGN_STORAGE_KEY) === "old";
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
