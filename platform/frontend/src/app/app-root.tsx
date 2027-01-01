import { Outlet, ScrollRestoration } from "react-router";
import { DynamicHead } from "@/components/dynamic-head";
import { McpBridgeSetupHost } from "@/components/mcp-bridge-setup";
import { OrgThemeLoader } from "@/components/org-theme-loader";
import { ChatProvider } from "@/lib/chat/global-chat.context";
import { readDocumentBoot } from "@/lib/document-boot";
import { ListReturnUrlTracker } from "@/lib/hooks/use-list-return-url";
import { PageTitleProvider } from "@/lib/hooks/use-page-title";
import { parseSidebarOpen, readSidebarOpenCookie } from "@/lib/sidebar-state";
import { AppInteractiveMarker } from "./_parts/app-interactive-marker";
import { AppShell } from "./_parts/app-shell";
import { ChatPlacementProvider } from "./_parts/chat-placement";
import { MswInit } from "./_parts/msw-init";
import { PostHogProviderWrapper } from "./_parts/posthog-provider";
import { ArchestraQueryClientProvider } from "./_parts/query-client-provider";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; renders null unless the deployment enables RUM
import { RumTracker } from "./_parts/rum-tracker.ee";
import { ThemeProvider } from "./_parts/theme-provider";
import { VisualViewportHeight } from "./_parts/visual-viewport-height";
import { WebsocketInitializer } from "./_parts/websocket-initializer";
import { WithAuthCheck } from "./_parts/with-auth-check";
import { WithPagePermissions } from "./_parts/with-page-permissions";

/**
 * The app's root: every provider, the signed-in shell, and the current page
 * in its outlet. What the document needs before any script runs (the theme's
 * class, the favicon, the font preload) is written by the backend that serves
 * `index.html`; this component starts from the boot data that came with it.
 */
export function AppRoot() {
  return (
    <>
      <VisualViewportHeight />
      <MswInit>
        <ArchestraQueryClientProvider shellSeed={boot.shell}>
          <ChatProvider>
            <ThemeProvider
              attribute="class"
              defaultTheme="system"
              enableSystem
              disableTransitionOnChange
            >
              <PostHogProviderWrapper>
                <PageTitleProvider>
                  <OrgThemeLoader />
                  <DynamicHead />
                  <WithAuthCheck hasSessionCookie={boot.hasSessionCookie}>
                    <WebsocketInitializer />
                    <RumTracker />
                    <ListReturnUrlTracker />
                    <McpBridgeSetupHost />
                    <ChatPlacementProvider>
                      <AppShell initialSidebarOpen={initialSidebarOpen}>
                        <WithPagePermissions>
                          <Outlet />
                        </WithPagePermissions>
                      </AppShell>
                    </ChatPlacementProvider>
                  </WithAuthCheck>
                </PageTitleProvider>
              </PostHogProviderWrapper>
            </ThemeProvider>
          </ChatProvider>
        </ArchestraQueryClientProvider>
      </MswInit>
      <AppInteractiveMarker />
      <ScrollRestoration />
    </>
  );
}

// === Internal helpers

// Read once per document: both describe the request that produced it.
const boot = readDocumentBoot();
const initialSidebarOpen = parseSidebarOpen(readSidebarOpenCookie());
