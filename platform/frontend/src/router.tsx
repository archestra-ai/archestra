import { createBrowserRouter, type RouteObject } from "react-router";
import { RouteErrorPage } from "@/app/_parts/route-error-page";
import { AppRoot } from "@/app/app-root";
import NotFoundPage from "@/app/not-found";
import { nextPages } from "@/lib/next-pages";
import {
  configureRouterNavigation,
  loadInitialRoutes,
  pageRoutes,
  type RouteModule,
} from "./page-routes";

/**
 * The app's router. Routes come from the folders under `src/app` (see
 * `@/lib/route-table`); each page and layout is its own chunk, loaded when a
 * navigation first reaches it.
 */
export async function createAppRouter() {
  const routes = appRoutes();
  await loadInitialRoutes(routes);
  const router = createBrowserRouter(routes);
  configureRouterNavigation(router, routes);
  return router;
}

// === Internal helpers

function appRoutes(): RouteObject[] {
  const pages = pageRoutes(
    import.meta.glob("./app/**/{page,layout}.tsx") as Record<
      string,
      RouteModule
    >,
  );
  nextPages.register(pages);
  return [
    {
      path: "/",
      Component: AppRoot,
      // A failure in the shell itself, which the boundary below cannot show.
      ErrorBoundary: RouteErrorPage,
      children: [
        {
          // Keeps the shell on screen when a page fails or is not found.
          ErrorBoundary: RouteErrorPage,
          children: [...pages, { path: "*", Component: NotFoundPage }],
        },
      ],
    },
  ];
}
