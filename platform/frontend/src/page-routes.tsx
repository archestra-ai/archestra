import { buildRouteTree, type RouteNode } from "@archestra/shared/route-table";
import type { ComponentType, ReactNode } from "react";
import {
  type createBrowserRouter,
  matchRoutes,
  Outlet,
  type RouteObject,
} from "react-router";
import { configureNavigation } from "@/lib/navigation";

/**
 * The routes of page and layout files, shared by the app's router and the
 * local app's (`src/local`). Each page and layout is its own chunk, loaded
 * when a navigation first reaches it.
 */

export type RouteModule = () => Promise<{ default: ComponentType<never> }>;

/** The routes of the route files in `modules`, keyed by file path. */
export function pageRoutes(
  modules: Record<string, RouteModule>,
): RouteObject[] {
  return buildRouteTree(modules).children.map((node) => routeObject(node));
}

/**
 * Loads the code of the page this document opens on before the first
 * render, so the app paints once, with the page in it.
 */
export async function loadInitialRoutes(routes: RouteObject[]) {
  await Promise.all(
    (matchRoutes(routes, window.location) ?? []).map(async ({ route }) => {
      const handle = route.handle as RouteHandle | undefined;
      if (!handle) return;
      Object.assign(route, await handle.load(), { lazy: undefined });
    }),
  );
}

/** Points `@/lib/navigation` at `router`, with prefetch over `routes`. */
export function configureRouterNavigation(
  router: ReturnType<typeof createBrowserRouter>,
  routes: RouteObject[],
) {
  configureNavigation({
    isPending: () => router.state.navigation.state !== "idle",
    prefetch: (href) => {
      const url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin) return;
      for (const { route } of matchRoutes(routes, url.pathname) ?? []) {
        // A failed preload is not an error: the navigation loads it again.
        (route.handle as RouteHandle | undefined)?.load().catch(() => {});
      }
    },
  });
}

// === Internal helpers

/** Loads a route's code and wraps it as the component the router renders. */
type RouteHandle = { load: () => Promise<{ Component: ComponentType }> };

/**
 * `prefix` is the path of the layouts above the node. A layout route has no
 * path of its own and its pages carry the whole path, so a layout matches
 * only through one of its pages: a URL that names a layout's folder and no
 * page in it is not found, and a page beside a layout's folder (`llm/page`
 * next to `llm/(costs)/layout`) is not shadowed by it.
 */
function routeObject(
  node: RouteNode<RouteModule>,
  prefix: string[] = [],
): RouteObject {
  const segments = [...prefix, ...node.segments];
  const path = segments.join("/");
  if (node.layout) {
    const loadLayout = node.layout;
    const load = once(async () => {
      const Layout = (await loadLayout()).default as ComponentType<{
        children: ReactNode;
      }>;
      return {
        Component: () => (
          <Layout>
            <Outlet />
          </Layout>
        ),
      };
    });
    return {
      handle: { load } satisfies RouteHandle,
      lazy: load,
      children: node.children.map((child) => routeObject(child, segments)),
    };
  }
  if (!node.page) throw new Error(`Route "${path}" has no page`);
  const loadPage = node.page;
  const load = once(async () => ({
    Component: (await loadPage()).default as ComponentType,
  }));
  const page = { handle: { load } satisfies RouteHandle, lazy: load };
  return path ? { path, ...page } : { index: true, ...page };
}

/**
 * Keeps the first result, so a layout is one component however often its
 * code is asked for. A failed load is not kept: the next call tries again.
 */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => {
    result ??= load().catch((error) => {
      result = undefined;
      throw error;
    });
    return result;
  };
}
