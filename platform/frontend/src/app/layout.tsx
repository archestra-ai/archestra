import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { cookies } from "next/headers";
import { PublicEnvScript } from "next-runtime-env";
import { AppInteractiveMarker } from "./_parts/app-interactive-marker";
import { AppShell } from "./_parts/app-shell";
import { MswInit } from "./_parts/msw-init";
import { PostHogProviderWrapper } from "./_parts/posthog-provider";
import { ArchestraQueryClientProvider } from "./_parts/query-client-provider";
// biome-ignore lint/style/noRestrictedImports: dual-licensed; renders null unless the deployment enables RUM
import { RumTracker } from "./_parts/rum-tracker.ee";
import { ThemeProvider } from "./_parts/theme-provider";
import { VisualViewportHeight } from "./_parts/visual-viewport-height";
import "./globals.css";
import { DEFAULT_APP_DESCRIPTION } from "@archestra/shared";
import { DynamicHead } from "@/components/dynamic-head";
import { OrgThemeLoader } from "@/components/org-theme-loader";
import { hasSessionCookie } from "@/lib/auth/session-cookie.server";
import { prefetchShellSeed } from "@/lib/auth/shell-seed.server";
import { ChatProvider } from "@/lib/chat/global-chat.context";
import {
  getCachedDeploymentAppearance,
  themeClassName,
} from "@/lib/favicon.server";
import { NavigationGuardRouterProvider } from "@/lib/guarded-router";
import { ListReturnUrlTracker } from "@/lib/hooks/use-list-return-url";
import { PageTitleProvider } from "@/lib/hooks/use-page-title";
import { parseSidebarOpen, SIDEBAR_COOKIE_NAME } from "@/lib/sidebar-state";
import { HIDE_DISMISSED_SITE_NOTIFICATIONS_SCRIPT } from "@/lib/site-notification-dismissal";
import { getThemeFontPreload } from "@/lib/theme-font.server";
import { RESTORE_REMEMBERED_THEME_SCRIPT } from "@/lib/theme-storage";
import { WebsocketInitializer } from "./_parts/websocket-initializer";
import { WithAuthCheck } from "./_parts/with-auth-check";
import { WithPagePermissions } from "./_parts/with-page-permissions";

// Register theme fonts for white-labeling without preloading every file.
// The active theme decides which CSS variable is used after appearance settings
// load, so eager preload would fetch every optional font on every page.
const latoFont = localFont({
  src: [
    { path: "../fonts/Lato-Light.woff2", weight: "300" },
    { path: "../fonts/Lato-Regular.woff2", weight: "400" },
    { path: "../fonts/Lato-Bold.woff2", weight: "700" },
    { path: "../fonts/Lato-Black.woff2", weight: "900" },
  ],
  variable: "--font-lato",
  display: "swap",
  preload: false,
});

// The default theme's font. Not preloaded here: the layout preloads the
// active theme's font instead (see getThemeFontPreload).
const geistFont = localFont({
  src: "../fonts/Geist-Variable.woff2",
  variable: "--font-geist",
  weight: "100 900",
  display: "swap",
  preload: false,
});

// Inter in two faces: a small latin subset that latin text needs, and the
// full file, which the browser fetches only for characters outside that
// range. globals.css joins them into --font-inter.
const interLatinFont = localFont({
  src: "../fonts/Inter-Variable-latin.woff2",
  variable: "--font-inter-latin",
  weight: "100 900",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  // The ranges the subset file holds (fonts/Inter-Variable-latin.woff2).
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
    },
  ],
});

const interFont = localFont({
  src: "../fonts/Inter-Variable.woff2",
  variable: "--font-inter-full",
  weight: "100 900",
  display: "swap",
  preload: false,
});

const openSansFont = localFont({
  src: "../fonts/OpenSans-Variable.woff2",
  variable: "--font-open-sans",
  weight: "300 800",
  display: "swap",
  preload: false,
});

const robotoFont = localFont({
  src: "../fonts/Roboto-Variable.woff2",
  variable: "--font-roboto",
  weight: "100 900",
  display: "swap",
  preload: false,
});

const sourceSansFont = localFont({
  src: "../fonts/SourceSans3-Variable.woff2",
  variable: "--font-source-sans",
  weight: "200 900",
  display: "swap",
  preload: false,
});

const jetbrainsMonoFont = localFont({
  src: "../fonts/JetBrainsMono-Variable.woff2",
  variable: "--font-jetbrains-mono",
  weight: "100 800",
  display: "swap",
  preload: false,
});

const dmSansFont = localFont({
  src: "../fonts/DMSans-Variable.woff2",
  variable: "--font-dm-sans",
  weight: "100 1000",
  display: "swap",
  preload: false,
});

const poppinsFont = localFont({
  src: [
    { path: "../fonts/Poppins-Light.woff2", weight: "300" },
    { path: "../fonts/Poppins-Regular.woff2", weight: "400" },
    { path: "../fonts/Poppins-Medium.woff2", weight: "500" },
    { path: "../fonts/Poppins-SemiBold.woff2", weight: "600" },
    { path: "../fonts/Poppins-Bold.woff2", weight: "700" },
  ],
  variable: "--font-poppins",
  display: "swap",
  preload: false,
});

const oxaniumFont = localFont({
  src: "../fonts/Oxanium-Variable.woff2",
  variable: "--font-oxanium",
  weight: "200 800",
  display: "swap",
  preload: false,
});

const montserratFont = localFont({
  src: "../fonts/Montserrat-Variable.woff2",
  variable: "--font-montserrat",
  weight: "100 900",
  display: "swap",
  preload: false,
});

const sourceCodeProFont = localFont({
  src: "../fonts/SourceCodePro-Variable.woff2",
  variable: "--font-source-code-pro",
  weight: "200 900",
  display: "swap",
  preload: false,
});

const merriweatherFont = localFont({
  src: "../fonts/Merriweather-Variable.woff2",
  variable: "--font-merriweather",
  weight: "300 900",
  display: "swap",
  preload: false,
});

const quicksandFont = localFont({
  src: "../fonts/Quicksand-Variable.woff2",
  variable: "--font-quicksand",
  weight: "300 700",
  display: "swap",
  preload: false,
});

const outfitFont = localFont({
  src: "../fonts/Outfit-Variable.woff2",
  variable: "--font-outfit",
  weight: "100 900",
  display: "swap",
  preload: false,
});

const plusJakartaSansFont = localFont({
  src: "../fonts/PlusJakartaSans-Variable.woff2",
  variable: "--font-plus-jakarta-sans",
  weight: "200 800",
  display: "swap",
  preload: false,
});

const libreBaskervilleFont = localFont({
  src: "../fonts/LibreBaskerville-Variable.woff2",
  variable: "--font-libre-baskerville",
  weight: "400 700",
  display: "swap",
  preload: false,
});

// Disc-glyph font that renders every character as a dot — visual masking for
// app-secret fields (.secret-masked in globals.css) without type="password",
// which would summon browser password managers. Source: text-security@3.2.1
// (https://github.com/noppa/text-security), SIL OFL 1.1 — same license family
// as the theme fonts above. display "block" + no fallback so the secret is
// never flashed in a real-glyph font while loading.
const secretMaskFont = localFont({
  src: "../fonts/TextSecurityDisc.woff2",
  variable: "--font-secret-mask",
  display: "block",
  fallback: [],
  adjustFontFallback: false,
  preload: false,
});

// A user agent can replay the favicon saved with an exact history URL while a
// new document is loading. Using only widely supported DOM, image, and canvas
// APIs, activate the current content-version during head parsing. Unsupported
// features simply leave the standards-based versioned link in place.
const ACTIVATE_FAVICON_SCRIPT = `(() => {
  const link = document.getElementById("app-favicon");
  if (!link || link.tagName !== "LINK" || typeof Image === "undefined") return;
  const image = new Image();
  image.addEventListener("load", () => {
    const canvas = document.createElement("canvas");
    const size = 64;
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context || !image.naturalWidth || !image.naturalHeight) return;
    const scale = Math.min(size / image.naturalWidth, size / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
    try {
      link.href = canvas.toDataURL("image/png");
    } catch {
      // Keep the versioned link if this user agent cannot serialize the canvas.
    }
  }, { once: true });
  image.src = link.href;
})();`;

export const metadata: Metadata = {
  description: DEFAULT_APP_DESCRIPTION,
};

// interactive-widget makes the Android on-screen keyboard resize the layout
// viewport instead of overlaying it, so the viewport-locked shell keeps its
// input visible. iOS ignores the property; VisualViewportHeight covers it.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const [{ favicon, theme, themeFont }, cookieStore, shellSeed] =
    await Promise.all([
      getCachedDeploymentAppearance().then(async (appearance) => ({
        ...appearance,
        // Looked up as soon as the theme is known, beside the other reads.
        themeFont: await getThemeFontPreload(appearance.theme),
      })),
      cookies(),
      prefetchShellSeed(),
    ]);
  // Presence only; nothing is fetched for it. See WithAuthCheck.
  const sessionCookie = hasSessionCookie(cookieStore);

  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${latoFont.variable} ${geistFont.variable} ${interLatinFont.variable} ${interFont.variable} ${openSansFont.variable} ${robotoFont.variable} ${sourceSansFont.variable} ${jetbrainsMonoFont.variable} ${dmSansFont.variable} ${poppinsFont.variable} ${oxaniumFont.variable} ${montserratFont.variable} ${sourceCodeProFont.variable} ${merriweatherFont.variable} ${quicksandFont.variable} ${outfitFont.variable} ${plusJakartaSansFont.variable} ${libreBaskervilleFont.variable} ${secretMaskFont.variable} ${themeClassName(theme)}`}
    >
      <head>
        <link rel="describedby" href="/llms.txt" type="text/plain" />
        {/* The active theme's font: otherwise the browser finds it only
            once the stylesheet applies, late in the first paint. */}
        {themeFont && (
          <link
            rel="preload"
            as="font"
            type="font/woff2"
            href={themeFont}
            crossOrigin="anonymous"
          />
        )}
        <PublicEnvScript />
        {favicon.version && (
          <link
            rel="preload"
            as="image"
            href={favicon.href}
            fetchPriority="high"
          />
        )}
        <link
          id="app-favicon"
          rel="icon"
          href={favicon.href}
          data-favicon-version={favicon.version ?? "default"}
        />
        {favicon.version && <script>{ACTIVATE_FAVICON_SCRIPT}</script>}
        {!theme && <script>{RESTORE_REMEMBERED_THEME_SCRIPT}</script>}
        {/* A server-rendered page has the active site notification in its
            HTML; hide it before the first paint if this browser dismissed it. */}
        <script>{HIDE_DISMISSED_SITE_NOTIFICATIONS_SCRIPT}</script>
      </head>
      <body className="font-sans antialiased">
        <VisualViewportHeight />
        <MswInit>
          <ArchestraQueryClientProvider shellSeed={shellSeed}>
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
                    <WithAuthCheck hasSessionCookie={sessionCookie}>
                      <WebsocketInitializer />
                      <RumTracker />
                      <ListReturnUrlTracker />
                      <NavigationGuardRouterProvider>
                        <AppShell
                          initialSidebarOpen={parseSidebarOpen(
                            cookieStore.get(SIDEBAR_COOKIE_NAME)?.value,
                          )}
                        >
                          <WithPagePermissions>{children}</WithPagePermissions>
                        </AppShell>
                      </NavigationGuardRouterProvider>
                    </WithAuthCheck>
                  </PageTitleProvider>
                </PostHogProviderWrapper>
              </ThemeProvider>
            </ChatProvider>
          </ArchestraQueryClientProvider>
        </MswInit>
        <AppInteractiveMarker />
      </body>
    </html>
  );
}
