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
import { ThemeProvider } from "@/app/_parts/theme-provider";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { sessionConfirmation } from "@/lib/auth/session-confirmation";
import {
  PageTitleProvider,
  useCurrentPageTitle,
} from "@/lib/hooks/use-page-title";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { NotFoundError, usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  configureRouterNavigation,
  loadInitialRoutes,
  pageRoutes,
  type RouteModule,
} from "@/page-routes";
import { endLocalSession } from "./local-session";

/**
 * The local app: the Nocturne pages of the app, served by the `archestra`
 * program on a person's own computer. Its root has none of the app's shell
 * (sign-in, organization, sidebar, websocket, analytics): a header, the page,
 * and the providers the pages need.
 */
export async function createLocalRouter() {
  const routes = localRoutes();
  await loadInitialRoutes(routes);
  const router = createBrowserRouter(routes);
  configureRouterNavigation(router, routes);
  return router;
}

/** The routes of the local app: `/dreamer` and below; `/` opens it. */
export function localRoutes(): RouteObject[] {
  const pages = pageRoutes(
    import.meta.glob("../app/dreamer/**/{page,layout}.tsx") as Record<
      string,
      RouteModule
    >,
  );
  return [
    {
      path: "/",
      Component: LocalRoot,
      ErrorBoundary: LocalErrorPage,
      children: [
        {
          ErrorBoundary: LocalErrorPage,
          children: [
            { index: true, element: <Navigate to="/dreamer" replace /> },
            ...pages,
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
              <div className="flex min-h-app-viewport w-full flex-col bg-background">
                <LocalHeader />
                <main className="flex min-w-0 flex-1 flex-col">
                  <Outlet />
                </main>
              </div>
            )}
            <Toaster />
          </PageTitleProvider>
        </ThemeProvider>
      </QueryClientProvider>
      <ScrollRestoration />
    </LocalModeProvider>
  );
}

/** The local app's areas; more join Nocturne as the local app grows. */
const AREAS = [{ href: "/dreamer", label: "Nocturne" }];

function LocalHeader() {
  const pathname = usePathname();
  return (
    <header className="flex h-12 shrink-0 items-center gap-6 border-b border-border px-4 sm:px-6">
      <Link href="/dreamer" className="flex items-center gap-2 font-semibold">
        <img src="/logo-icon.svg" alt="" className="size-5 dark:hidden" />
        <img
          src="/logo-icon-dark.svg"
          alt=""
          className="hidden size-5 dark:block"
        />
        <span>{DEFAULT_APP_NAME}</span>
      </Link>
      <nav aria-label="Areas" className="flex items-center gap-4 text-sm">
        {AREAS.map((area) => {
          const current =
            pathname === area.href || pathname.startsWith(`${area.href}/`);
          return (
            <Link
              key={area.href}
              href={area.href}
              aria-current={current ? "page" : undefined}
              className={cn(
                "text-muted-foreground transition-colors hover:text-foreground",
                current && "font-medium text-foreground",
              )}
            >
              {area.label}
            </Link>
          );
        })}
      </nav>
    </header>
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
          <Link href="/dreamer">Go to Nocturne</Link>
        </Button>
      </div>
    </div>
  );
}
