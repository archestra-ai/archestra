import { conversationIdOfPath } from "@archestra/shared/document-seed";

("use client");

import {
  type CSSProperties,
  startTransition,
  useEffect,
  useState,
} from "react";
import {
  MOBILE_HEADER_ACTIONS_CONTAINER_ID,
  MOBILE_HEADER_TITLE_CONTAINER_ID,
} from "@/components/chat/chat-help-link";
import { ConnectivityStatusBar } from "@/components/connectivity-status-bar";
import { ConversationSearchProvider } from "@/components/conversation-search-provider";
import { DevFeedbackLauncher } from "@/components/dev-feedback/dev-feedback-launcher";
import { ImpersonationBanner } from "@/components/impersonation-banner";
import { ImpersonationExpiry } from "@/components/impersonation-expiry";
import { LoadingState } from "@/components/loading";
import {
  NavigationStatusProvider,
  useNavigationStatus,
} from "@/components/navigation-status-provider";
import { SiteAnnouncementHost } from "@/components/site-announcement-slot";
import {
  SidebarCircleToggle,
  SidebarPlaceholder,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";
import { Version } from "@/components/version";
import { afterNextPaint, appInteractive } from "@/lib/app-interactive";
import { MAIN_CONTENT_ID } from "@/lib/app-shell-region";
import { useSession } from "@/lib/auth/auth.query";
import { chatPicker, useChatPick } from "@/lib/chat/chat-picker";
import { useConfig } from "@/lib/config/config.query";
import {
  ConnectivityProvider,
  useConnectivity,
} from "@/lib/config/connectivity";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useIsAppLoading } from "@/lib/hooks/use-is-app-loading";
import { useSidebarOpenState } from "@/lib/hooks/use-sidebar-open";
import { useLocalAppView } from "@/lib/local-app-view";
import {
  usePathname,
  useSearchParams,
  useScrollToTopOnNavigation,
} from "@/lib/navigation";
import { nextPages, sidebarPathname } from "@/lib/next-pages";
import { useNavOnboarding } from "@/lib/onboarding/use-nav-onboarding";
import { POLICY_WORKSPACE_PATH } from "@/lib/openappa-policy-views";
import { useOrganization } from "@/lib/organization.query";
import { useIsShellSeeded, useShellReady } from "@/lib/shell-deferral";
import { useActiveSiteNotification } from "@/lib/site-notification.query";
import { lazyComponent } from "@/lib/utils/preloadable-lazy";
import { cn } from "@/lib/utils/tailwind";
import { AuthSurfaceFrame } from "./auth-surface-frame";
import { ChatFrame } from "./chat-frame";
import { LocalAppViewPage, LocalAppViewSidebar } from "./local-app-view";
import { MaintenanceModeOverlay } from "./maintenance-mode-overlay";
import { McpDeploymentStatusFeed } from "./mcp-deployment-status-feed";
import { NotKitMarker } from "./not-kit-marker";
import { OldAppSidebar } from "./old-sidebar";
import { AppSidebar } from "./sidebar";
import { areaForPath, isChatList } from "./sidebar-areas";
import {
  SidebarResizeHandle,
  useSidebarWidthState,
} from "./sidebar-resize-handle";
import { isPlainClick } from "./sidebar-rows";
import { SiteAnnouncements } from "./site-announcements";
import { usePageReturnScroll } from "./use-page-return-scroll";

interface AppShellProps {
  children: React.ReactNode;
  initialSidebarOpen?: boolean | null;
}

/**
 * When the organization requires 2FA and the signed-in user hasn't enrolled,
 * every non-exempt API call is refused anyway — send them straight to the
 * enrollment page instead of flashing the app chrome and waiting for the
 * first 403 to bounce them.
 */
function useTwoFactorEnrollmentRedirect(enabled: boolean): boolean {
  const { data: session } = useSession();
  const { data: organization } = useOrganization();
  const mustEnroll =
    !!organization?.requireTwoFactor &&
    !!session &&
    !session.user.twoFactorEnabled;
  const shouldRedirect = enabled && mustEnroll;
  useEffect(() => {
    if (shouldRedirect) {
      window.location.replace("/auth/two-factor-setup");
    }
  }, [shouldRedirect]);
  return shouldRedirect;
}

export function AppShell(props: AppShellProps) {
  return (
    <>
      <AppShellSurface {...props} />
      {/* One toaster for every surface. Each surface used to render its own,
          so a toast raised on one (the sign-in callback page) was dropped
          when the app moved to the next (the page the person came from). */}
      <Toaster />
      <ImpersonationExpiry />
    </>
  );
}

function AppShellSurface({
  children,
  initialSidebarOpen = null,
}: AppShellProps) {
  const pathname = usePathname();
  useScrollToTopOnNavigation("[data-page-scroll-container]");
  const isBrowserPreview = pathname.startsWith("/chat/browser-preview/");
  const isAuthPage = pathname.startsWith("/auth/");
  const isAuthCallback =
    pathname === "/oauth-callback" ||
    pathname === "/github/callback" ||
    pathname === "/github/app-setup" ||
    pathname === "/llm/model-providers/github-app";
  // Full-page app runtimes all live under /a/… (the owned standalone
  // /a/[appId] and the external /a/catalog/[catalogId]), so the whole
  // namespace is chrome-less by construction — no per-route regexes to keep in
  // sync. (The /apps gallery itself keeps the shell.)
  const isAppRuntime = pathname.startsWith("/a/");
  // Chat and project detail pages are viewport-locked, two-pane layouts
  // (content + right Files sidebar) that scroll each pane independently. They
  // need their children slot bounded to the viewport (min-h-0) so their
  // internal overflow containers take over. Other pages rely on natural body
  // scroll, so we only bound the chain for these to avoid clipping content.
  const isChat = pathname === "/chat" || pathname.startsWith("/chat/");
  const isProjectDetail = /^\/projects\/[^/]+/.test(pathname);
  // The policy workspace fills the viewport like an editor, with no version line.
  const isPolicySource = pathname === POLICY_WORKSPACE_PATH;
  // Projects and apps open in chat too; the old design has its own sidebar.
  // Its lists are ordinary pages that scroll.
  const chatFramed =
    !nextPages.isOldDesign &&
    areaForPath(sidebarPathname(pathname)) === "chat" &&
    !isChatList(sidebarPathname(pathname));
  usePageReturnScroll({
    selector: "[data-page-scroll-container]",
    href: `${pathname}?${useSearchParams()}`,
    onChat: chatFramed,
  });
  const isViewportLocked =
    chatFramed || isChat || isProjectDetail || isPolicySource;
  const [sidebarOpen, setSidebarOpen] = useSidebarOpenState(initialSidebarOpen);
  const sidebarWidth = useSidebarWidthState();
  const localView = useLocalAppView() && !nextPages.isOldDesign;
  const { data: appConfig } = useConfig();
  // Every signed-in user sees the active banner.
  // The banner waits for the page's first data (see useShellReady).
  const shellReady = useShellReady();
  // A server-seeded page has the banner and the sidebar's data in its HTML,
  // so both render with the page instead of after it.
  const shellSeeded = useIsShellSeeded();
  const { data: notification } = useActiveSiteNotification({
    enabled: shellReady && !isAuthPage && !isBrowserPreview && !isAppRuntime,
  });

  const redirectingToTwoFactorSetup = useTwoFactorEnrollmentRedirect(
    !isAuthPage && !isBrowserPreview && !isAppRuntime,
  );
  if (redirectingToTwoFactorSetup) {
    return (
      <main className="h-app-viewport w-full flex items-center justify-center bg-background">
        <LoadingState variant="viewport" />
      </main>
    );
  }

  // Chromeless surfaces (browser preview, app runtime):
  // no sidebar/header/version.
  if (isBrowserPreview || isAppRuntime || isAuthCallback) {
    return (
      <>
        <MaintenanceModeOverlay />
        {children}
      </>
    );
  }

  // Auth pages: render without sidebar, centered content with version at
  // bottom. The frame is shared with WithAuthCheck's session gate so the
  // loading indicator it shows ahead of this branch is centred in the same box.
  if (isAuthPage) {
    return (
      <>
        <MaintenanceModeOverlay />
        <AuthSurfaceFrame>{children}</AuthSurfaceFrame>
      </>
    );
  }

  // Without a cookie (an older browser preference or blocked cookies), resolve
  // local storage before drawing the shell at the wrong width. Once remembered,
  // later documents render their actual state directly into the server HTML.
  if (sidebarOpen === null) return null;

  // Authenticated shell. It renders as soon as we know the visitor is signed
  // in — the permission check that decides the sidebar's default width no
  // longer gates it. Waiting for that check used to mean a full-screen
  // "Loading your workspace…" ahead of the shell, and then a second loader
  // inside the shell once it appeared: two indicators, at two different
  // centres, in the space of a few hundred milliseconds. Boot progress is
  // reported in the sidebar toggle instead (see NavAwareSidebarCircleToggle).
  //
  // ConnectivityProvider wraps the shell so /ready polling and
  // useConnectivity() are available on every page rendered here (a page like
  // /chat calls useConnectivity() unconditionally). The auth/preview/runtime
  // branches above are intentionally outside it (no poll).
  return (
    <ConnectivityProvider>
      <McpDeploymentStatusFeed />
      <NavigationStatusProvider>
        <SidebarProvider
          open={sidebarOpen}
          onOpenChange={setSidebarOpen}
          style={
            {
              "--sidebar-width": `${sidebarWidth.width}px`,
            } as CSSProperties
          }
          // The width follows the pointer while dragging; easing it would lag,
          // and an eased collapse button would trail behind the sidebar edge.
          className={cn(
            sidebarWidth.resizing &&
              "cursor-col-resize select-none **:data-[slot=sidebar-container]:transition-none **:data-[slot=sidebar-gap]:transition-none **:data-[slot=sidebar-circle-toggle]:transition-none",
          )}
        >
          <SkipToContentLink />
          {/* The toggle is position:fixed, so DOM order only affects focus
                order: keeping it before the sidebar means expanding it with
                the keyboard tabs forward into the revealed sidebar content
                instead of skipping to <main> (WCAG 2.4.3). */}
          <NavAwareSidebarCircleToggle />
          <DeferredSidebar defer={isChat && !shellSeeded} />
          <SidebarResizeHandle
            width={sidebarWidth.width}
            onWidthChange={sidebarWidth.setWidth}
            onResizingChange={sidebarWidth.setResizing}
          />
          <MaintenanceModeOverlay />
          <DevFeedbackLauncher />
          <NotKitMarker />
          {/* MAIN_CONTENT_ID + tabIndex={-1} make this the "skip to main
              content" target (WCAG 2.4.1 Bypass Blocks), so activating that
              link moves keyboard focus past the sidebar navigation and into
              the page. A fullscreen MCP App sizes itself to the same element
              (see McpAppCard), which is why the id is shared rather than
              spelled twice. */}
          <main
            id={MAIN_CONTENT_ID}
            tabIndex={-1}
            onClickCapture={
              nextPages.isOldDesign || chatFramed ? undefined : openChatPicker
            }
            className="h-app-viewport w-full flex flex-col bg-background min-w-0 relative overflow-y-auto md:overflow-clip focus:outline-none"
          >
            <div className="shrink-0">
              <ConnectivityBar />
              <ImpersonationBanner />
              <header className="h-14 border-b border-border flex md:hidden items-center justify-between gap-4 px-4 bg-card/50 backdrop-blur supports-backdrop-filter:bg-card/50">
                <NavAwareSidebarTrigger />
                <div
                  id={MOBILE_HEADER_TITLE_CONTAINER_ID}
                  className="flex min-w-0 flex-1 items-center"
                />
                {/* Collapsed while empty, so the header gap does not push a
                    page's title row off the right edge. */}
                <div
                  id={MOBILE_HEADER_ACTIONS_CONTAINER_ID}
                  className="flex items-center gap-2 empty:hidden"
                />
              </header>
            </div>
            <div
              data-page-scroll-container
              className="flex-1 min-h-0 min-w-0 flex flex-col overflow-visible md:overflow-y-auto"
            >
              {/* The announcement goes into the page's own column, above
                  its title (see SiteAnnouncementSlot), and scrolls with
                  the page. */}
              <SiteAnnouncementHost
                announcements={
                  // The local app has none.
                  localView ? null : (
                    <SiteAnnouncements
                      notification={notification}
                      version={appConfig?.version}
                    />
                  )
                }
              >
                <div
                  className={cn(
                    "flex-1 flex flex-col",
                    // The kit's hover bands run past the page's edges.
                    "[.kit-palette_&]:overflow-x-clip",
                    isViewportLocked && "min-h-0",
                  )}
                >
                  {chatFramed ? (
                    <ChatFrame>{children}</ChatFrame>
                  ) : localView ? (
                    <LocalAppViewPage>{children}</LocalAppViewPage>
                  ) : (
                    children
                  )}
                </div>
              </SiteAnnouncementHost>
              {/* The new-chat screen shows its own version line under the
                  composer (`ChatPageContent` in `app/chat/page.client.tsx`)
                  and hides this one with the `hide-version` body class, but
                  only after it mounts: rendering it there would draw two
                  lines on the server and drop one as the page starts,
                  moving the centred composer. */}
              {/* The policy editor takes the whole height, so it has none. */}
              {pathname !== "/chat" &&
                !localView &&
                !conversationIdOfPath(pathname) &&
                !isPolicySource && (
                  <div
                    className={cn(
                      "contents",
                      pathname.startsWith("/chat/runs/") && "max-md:hidden",
                    )}
                  >
                    <Version />
                  </div>
                )}
            </div>
            <ChatPickerHost />
          </main>
          <ConversationSearchProvider />
          <AfterIdle>
            <FirstRunSetupDialog />
          </AfterIdle>
        </SidebarProvider>
      </NavigationStatusProvider>
    </ConnectivityProvider>
  );
}

/**
 * On chat pages the server did not seed, the sidebar after the page's first
 * commit. Its navigation, conversation list and their queries are not what
 * the visitor came for, so the first render draws its empty frame at the
 * exact width, and the real sidebar replaces it in a transition right after
 * the page (the chat composer) has committed and painted. A seeded page has
 * the sidebar's data and renders it in the HTML. Its code ships with the
 * shell: loaded later, it would not be there when the page hydrates, and the
 * server's sidebar would drop to the frame and back.
 */
function DeferredSidebar({ defer }: { defer: boolean }) {
  // Only where the composer is the first screen. Elsewhere the sidebar mounts
  // with the page, as before: deferring it there buys nothing and moves its
  // mount into the moment someone starts using the page.
  const [mounted, setMounted] = useState(!defer);
  const localView = useLocalAppView();
  useEffect(() => {
    afterNextPaint(() => startTransition(() => setMounted(true)));
  }, []);
  if (!mounted) return <SidebarPlaceholder collapsible="icon" />;
  if (nextPages.isOldDesign) return <OldAppSidebar />;
  return localView ? <LocalAppViewSidebar /> : <AppSidebar />;
}

/** Renders its children from the first idle callback after the app is interactive. */
function AfterIdle({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void appInteractive.whenIdle().then(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return ready ? <>{children}</> : null;
}

/**
 * A link on the page that starts a chat with a prompt asks which chat first.
 * A click for a new tab, and a menu's or the picker's own link, which already
 * says which, go where they lead.
 */
function openChatPicker(event: React.MouseEvent) {
  const anchor = (event.target as Element).closest("a");
  const href = anchor?.getAttribute("href");
  if (!anchor || !href || anchor.target || !isPlainClick(event)) return;
  if (!event.currentTarget.contains(anchor)) return;
  if (chatPicker.toggle({ href, anchor })) event.preventDefault();
}

function ChatPickerHost() {
  return useChatPick() ? <ChatPicker /> : null;
}

const ChatPicker = lazyComponent(() =>
  import("@/components/chat/chat-picker").then((m) => m.ChatPicker),
);

const FirstRunSetupDialog = lazyComponent(() =>
  import("@/components/first-run-setup-dialog").then(
    (m) => m.FirstRunSetupDialog,
  ),
);

function ConnectivityBar() {
  const { state, retry } = useConnectivity();
  const appName = useAppName();
  return (
    <ConnectivityStatusBar state={state} onRetry={retry} appName={appName} />
  );
}

/**
 * The app's only loading indicator. It sits in a fixed position on the sidebar
 * edge, so it reports progress without moving anything on the page — which is
 * the whole point: page-level loaders were appearing at three different
 * heights during a single refresh.
 */
function NavAwareSidebarCircleToggle() {
  const { isNavigating } = useNavigationStatus();
  const { showCollapsedToggleDot } = useNavOnboarding();
  const isAppLoading = useIsAppLoading();
  const loading = isNavigating || isAppLoading;
  return (
    <>
      {/* The toggle's spinner is decorative, so the same state is announced
          here (WCAG 4.1.3). This is the only announcement left now that the
          page-level loaders are gone, and it is polite and unlabelled while
          idle, so it does not interrupt or repeat. */}
      <output aria-live="polite" className="sr-only">
        {loading ? <span>Loading…</span> : null}
      </output>
      <SidebarCircleToggle loading={loading} showDot={showCollapsedToggleDot} />
    </>
  );
}

// Visually hidden until focused; the first tab stop on every authenticated
// page, letting keyboard and screen-reader users jump past the sidebar nav.
function SkipToContentLink() {
  return (
    <a
      href={`#${MAIN_CONTENT_ID}`}
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-md focus:ring-2 focus:ring-ring"
    >
      Skip to main content
    </a>
  );
}

function NavAwareSidebarTrigger() {
  const { showCollapsedToggleDot } = useNavOnboarding();
  return (
    <SidebarTrigger
      className="cursor-pointer hover:bg-accent transition-colors rounded-md p-2"
      showDot={showCollapsedToggleDot}
    />
  );
}
