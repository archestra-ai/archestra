import { archestraApiClient, DEFAULT_APP_NAME } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  type RouteObject,
  ScrollRestoration,
  useRouteError,
} from "react-router";
import { DEPLOY_FOR_TEAM_ITEM, localNavGroups } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";
import { ThemeProvider } from "@/app/_parts/theme-provider";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";
import { sessionConfirmation } from "@/lib/auth/session-confirmation";
import {
  PageTitleProvider,
  useCurrentPageTitle,
} from "@/lib/hooks/use-page-title";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { NotFoundError } from "@/lib/navigation";
import {
  configureRouterNavigation,
  loadInitialRoutes,
  pageRoutes,
  type RouteModule,
} from "@/page-routes";
import { endLocalSession } from "./local-session";
import { LocalSidebar } from "./local-sidebar";

/**
 * The local app: the Nocturne pages of the app, served by the `archestra`
 * program on a person's own computer, in its own window titled Archestra
 * (macOS) or a browser tab. Its root has the app's sidebar with the pages it
 * serves, and none of the rest of the app's shell (sign-in, organization,
 * websocket, analytics): the page, and the providers the pages need.
 */
export async function createLocalRouter() {
  const routes = localRoutes();
  await loadInitialRoutes(routes);
  const router = createBrowserRouter(routes);
  configureRouterNavigation(router, routes);
  return router;
}

/**
 * The routes of the local app: `/nocturne` and below, `/connection`, and a
 * placeholder for every other sidebar row; `/` opens Nocturne.
 */
export function localRoutes(): RouteObject[] {
  const pages = pageRoutes({
    ...(import.meta.glob("../app/nocturne/**/{page,layout}.tsx") as Record<
      string,
      RouteModule
    >),
    ...(import.meta.glob("../app/connection/page.tsx") as Record<
      string,
      RouteModule
    >),
  });
  return [
    {
      path: "/",
      Component: LocalRoot,
      ErrorBoundary: LocalErrorPage,
      children: [
        {
          ErrorBoundary: LocalErrorPage,
          children: [
            { index: true, element: <Navigate to="/nocturne" replace /> },
            ...pages,
            ...placeholderRoutes(),
            { path: "*", Component: LocalNotFound },
          ],
        },
      ],
    },
  ];
}

/** Shown in place of the app when this tab has no session, or lost it. */
export function LocalSignedOut() {
  return (
    <div className="flex min-h-app-viewport w-full items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <h1 className="text-xl font-semibold">Open {DEFAULT_APP_NAME} again</h1>
        <p className="text-sm text-muted-foreground">
          This page is not signed in. Open it from the {DEFAULT_APP_NAME} icon
          in the menu bar or the system tray.
        </p>
      </div>
    </div>
  );
}

// === Internal helpers

/** A page for each sidebar row that the local app has none for. */
function placeholderRoutes(): RouteObject[] {
  return [
    ...localNavGroups.flatMap((group) => group.items),
    DEPLOY_FOR_TEAM_ITEM,
  ]
    .filter((item) => item.url !== "/nocturne")
    .map(({ url, title, icon }) => ({
      path: url,
      element: <PlaceholderPage title={title} icon={icon} />,
    }));
}

function LocalRoot() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { throwOnError: false, retry: false } },
      }),
  );
  const signedOut = useSignedOutOnRefusal();
  useEffect(() => {
    // No sign-in to wait for: API errors toast from the start.
    sessionConfirmation.set(true);
  }, []);
  return (
    <LocalModeProvider>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <PageTitleProvider>
            <LocalDocumentTitle />
            {signedOut ? (
              <LocalSignedOut />
            ) : (
              <SidebarProvider>
                <LocalSidebar />
                <main className="flex h-app-viewport w-full min-w-0 flex-col overflow-y-auto bg-background">
                  <header className="flex h-14 shrink-0 items-center border-b border-border px-4 md:hidden">
                    <SidebarTrigger />
                  </header>
                  <Outlet />
                </main>
              </SidebarProvider>
            )}
            <Toaster />
          </PageTitleProvider>
        </ThemeProvider>
      </QueryClientProvider>
      <ScrollRestoration />
    </LocalModeProvider>
  );
}

/** The tab's title: the page's, then the app's (`DynamicHead` in the app). */
function LocalDocumentTitle() {
  const pageTitle = useCurrentPageTitle();
  useEffect(() => {
    document.title = pageTitle
      ? `${pageTitle} - ${DEFAULT_APP_NAME}`
      : DEFAULT_APP_NAME;
  }, [pageTitle]);
  return null;
}

/** True once the server refused this tab's session; it is then forgotten. */
function useSignedOutOnRefusal(): boolean {
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    const interceptor = archestraApiClient.interceptors.response.use(
      (response) => {
        if (response.status === 401) {
          endLocalSession();
          setRefused(true);
        }
        return response;
      },
    );
    return () => archestraApiClient.interceptors.response.eject(interceptor);
  }, []);
  return refused;
}

function LocalErrorPage() {
  const error = useRouteError();
  if (error instanceof NotFoundError) return <LocalNotFound />;
  return (
    <div className="flex w-full flex-1 items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <h1 className="text-xl font-semibold">This page failed to load</h1>
        <p className="text-sm text-muted-foreground">Reload to try again.</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </div>
  );
}

function LocalNotFound() {
  return (
    <div className="flex w-full flex-1 items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <h1 className="text-xl font-semibold">Page not found</h1>
        <Button asChild variant="outline">
          <Link href="/nocturne">Go to Nocturne</Link>
        </Button>
      </div>
    </div>
  );
}
