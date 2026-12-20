// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
"use client";
import {
  COMMUNITY_DOCS_URL,
  COMMUNITY_SLACK_URL,
  E2eTestId,
  GITHUB_REPO_NEW_ISSUE_URL,
  GITHUB_REPO_URL,
} from "@archestra/shared";
import {
  BookOpen,
  Bug,
  Github,
  Plus,
  Search,
  Settings,
  Slack,
  Star,
  Wrench,
} from "lucide-react";
import React from "react";
import { ChatSidebarSection } from "@/app/_parts/chat-sidebar-section";
import { ConnectNavIcon } from "@/app/_parts/connect-nav-icon";
import { getCostControlsNavigationUrl } from "@/app/_parts/costs-navigation";
import { getModelProvidersNavigationUrl } from "@/app/_parts/model-providers-navigation";
import { ShortcutHint } from "@/app/_parts/shortcut-hint";
import {
  areaForPath,
  type SidebarArea,
  SidebarAreaMemory,
} from "@/app/_parts/sidebar-areas";
import { NavRow, SidebarPrefetchLink } from "@/app/_parts/sidebar-rows";
import { SidebarSettingsList } from "@/app/_parts/sidebar-settings-list";
import { SidebarUserMenu } from "@/app/_parts/sidebar-user-menu";
import {
  chatsNavItems,
  contentNavGroups,
  isInsideLlmProxy,
  isNavItemPermitted,
  isNavItemTurnedOn,
  type NavGroup,
  type NavItem,
} from "@/app/_parts/studio-nav";
import { AppLogo } from "@/components/app-logo";
import {
  NavLabel,
  NavList,
  NavProvider,
  NavRow as KitNavRow,
} from "@/components/kit/nav";
import { OnboardingDot } from "@/components/onboarding-dot";
import { SidebarWarningsAccordion } from "@/components/sidebar-warnings-accordion";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { SHORTCUT_NEW_CHAT, SHORTCUT_SEARCH } from "@/consts";
import { useIsAuthenticated } from "@/lib/auth/use-is-authenticated";
import { isEmptyNewChat, NEW_CHAT_HREF } from "@/lib/chat/new-chat";
import config from "@/lib/config/config";
import { useDocsScreenshotMode } from "@/lib/docs-screenshot-mode";
import { readDocumentBoot } from "@/lib/document-boot";
import { useGithubStars } from "@/lib/github/github.query";
import { useAppIconLogo } from "@/lib/hooks/use-app-name";
import { useConnectNavigation } from "@/lib/hooks/use-connect-navigation";
import { useOnce } from "@/lib/hooks/use-once";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { sidebarPathname } from "@/lib/next-pages";
import type { NavDotKey } from "@/lib/onboarding/nav-onboarding";
import { useNavOnboarding } from "@/lib/onboarding/use-nav-onboarding";
import { cn } from "@/lib/utils/tailwind";
import { useNavPermissionMap } from "./use-settings-area-access";

/**
 * The app sidebar: three area rows at the top (New chat, Studio, Settings),
 * then the current area's list. The URL decides the area, and each area
 * remembers its last page and where its list was scrolled.
 */
export function AppSidebar() {
  const rawPathname = usePathname();
  // A redesigned page under /next selects its old page's item.
  const pathname = sidebarPathname(rawPathname);
  const searchParams = useSearchParams();
  const isAuthenticated = useIsAuthenticated();
  const { state: sidebarState, isMobile, setOpenMobile } = useSidebar();
  const closeMobileSheet = React.useCallback(() => {
    if (isMobile) setOpenMobile(false);
  }, [isMobile, setOpenMobile]);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Show community menu items unless the Enterprise license env var is set
  // (the small-team free tier doesn't hide them).
  const showLicenseCommunityLinks = !config.enterpriseFeatures.core;
  // SPDX-SnippetEnd
  const docsScreenshotMode = useDocsScreenshotMode();
  const showCommunityLinks = showLicenseCommunityLinks && !docsScreenshotMode;
  // GitHub stars are cosmetic and external, so defer them until after the
  // authenticated shell data has had a chance to load.
  const { data: starCount } = useGithubStars({
    enabled: showCommunityLinks && isAuthenticated,
    deferMs: 5000,
  });
  const permissionMap = useNavPermissionMap();
  const appIconLogo = useAppIconLogo();
  const { visible: showConnect } = useConnectNavigation();
  const bootEnv = readDocumentBoot().env;

  const memory = useSidebarAreaMemory();
  const search = searchParams.toString();
  const area = useSidebarArea({
    pathname,
    pageHref: `${rawPathname}${search ? `?${search}` : ""}`,
    memory,
  });
  const chatListFadeIn = useOnce();
  // Onboarding red dots: unseen nav items for this user (RBAC/flag filtered).
  const onboarding = useNavOnboarding();
  const { markSeen } = onboarding;
  // Screenshots show the steady-state shell, not a first visit's dots.
  const unseenKeys = docsScreenshotMode
    ? NO_UNSEEN_KEYS
    : onboarding.unseenKeys;
  const showStudioDot = !docsScreenshotMode && onboarding.showStudioDot;

  // Connect sits with the area rows, so it is visible from every area.
  const chatItems = React.useMemo(
    () =>
      chatsNavItems.filter((item) => {
        if (item.url === "/chat" || item.url === CONNECT_HREF) return false;
        return isNavItemTurnedOn(item, bootEnv);
      }),
    [bootEnv],
  );

  // Advertising a page this deployment turned off sends the reader looking for
  // something that isn't there, so Plugins waits for the flag answer rather
  // than appearing and then vanishing.
  const studioGroups = React.useMemo(
    () =>
      permissionMap
        ? contentNavGroups
            .map((group) => ({
              ...group,
              items: group.items
                .filter((item) => isNavItemTurnedOn(item, bootEnv))
                .filter((item) => isNavItemPermitted(item, permissionMap))
                .map((item) => withLandingUrl(item, permissionMap)),
            }))
            .filter((group) => group.items.length > 0)
        : [],
    [permissionMap, bootEnv],
  );

  const showStudio = studioGroups.length > 0;
  const showSettings = permissionMap?.["/settings"] === true;
  const studioHref =
    memory?.lastPage("studio") ?? studioGroups[0]?.items[0]?.url ?? "/agents";
  // Settings opens on its Overview until a settings page has been visited.
  // Settings has no Overview row: inside Settings its area row leads to the
  // Overview; from elsewhere it reopens the last settings page.
  const settingsHref =
    area === "settings"
      ? "/settings"
      : (memory?.lastPage("settings") ?? "/settings");

  const { ref: scrollRef, edges } = useAreaScroll(area, memory);
  // Connect is a top row with nothing under it: while it is open no area
  // is current and no list shows.
  const onConnect = pathname.startsWith(CONNECT_HREF);
  const shownArea = onConnect ? null : area;

  return (
    <NavProvider
      collapsed={sidebarState === "collapsed" && !isMobile}
      onNavigate={closeMobileSheet}
      linkAs={SidebarPrefetchLink}
    >
      <Sidebar collapsible="icon">
        {/* The wordmark, the area rows and the 24px under them stay put;
          only the list below scrolls. */}
        <SidebarHeader className="pt-3 pb-6 group-data-[collapsible=icon]:pt-2 group-data-[collapsible=icon]:pb-4 group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:gap-1">
          {/* 12px above the wordmark. */}
          <div className="group-data-[collapsible=icon]:hidden">
            <SidebarPrefetchLink href="/chat" className="block min-w-0">
              <AppLogo compact />
            </SidebarPrefetchLink>
          </div>
          <SidebarPrefetchLink
            href="/chat"
            className="hidden group-data-[collapsible=icon]:flex"
          >
            <img src={appIconLogo} alt="Logo" className="size-7" />
          </SidebarPrefetchLink>
          {isAuthenticated && permissionMap && (
            <SidebarAreaRows
              area={shownArea}
              pathname={pathname}
              showStudio={showStudio}
              showSettings={showSettings}
              studioHref={studioHref}
              settingsHref={settingsHref}
              studioDot={showStudioDot}
              showConnect={showConnect}
              connectDot={unseenKeys.has("nav:connect")}
              onConnectVisit={() => markSeen("nav:connect")}
            />
          )}
        </SidebarHeader>
        {/* The list scrolls in its own box. A 16px fade at an edge says
          there is more past it, so no row ends in a hard cut. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ScrollFade edge="top" visible={edges.above} />
          <SidebarContent ref={scrollRef}>
            {isAuthenticated && permissionMap && (
              <>
                {/* The rail's search. Expanded, search sits at the top of the
                chat list. */}
                <SidebarGroup className="hidden pt-0 group-data-[collapsible=icon]:flex">
                  <NavList>
                    <KitNavRow
                      icon={Search}
                      label="Search chats"
                      onClick={openConversationSearch}
                    />
                  </NavList>
                </SidebarGroup>
                {shownArea === "chat" && (
                  <SidebarGroup className="pt-0">
                    <NavList>
                      {chatItems.length === 0 ? (
                        <KitNavRow
                          icon={Search}
                          label="Search chats"
                          onClick={openConversationSearch}
                        />
                      ) : (
                        chatItems.map((item) => (
                          <NavRow
                            key={item.url}
                            item={item}
                            pathname={pathname}
                            searchParams={searchParams}
                            unseenDotKeys={unseenKeys}
                            onDotItemVisit={markSeen}
                          />
                        ))
                      )}
                    </NavList>
                    {/* Pinned chats and history, 16px under the rows above. */}
                    <div className="mt-4 group-data-[collapsible=icon]:hidden">
                      <ChatSidebarSection
                        slots={15}
                        flat
                        fadeIn={chatListFadeIn}
                        searchAction={<SearchChatsAction />}
                      />
                    </div>
                  </SidebarGroup>
                )}
                {shownArea === "studio" && (
                  <StudioList
                    groups={studioGroups}
                    pathname={pathname}
                    searchParams={searchParams}
                    unseenDotKeys={unseenKeys}
                    onDotItemVisit={markSeen}
                  />
                )}
                {shownArea === "settings" && (
                  <SidebarSettingsList pathname={pathname} />
                )}
                <NavSecondary
                  showCommunityLinks={showCommunityLinks}
                  starCount={starCount ?? ""}
                  className="mt-auto"
                />
              </>
            )}
            {!isAuthenticated && (
              <NavSecondary
                showCommunityLinks={showCommunityLinks}
                starCount={starCount ?? ""}
              />
            )}
          </SidebarContent>
          <ScrollFade edge="bottom" visible={edges.below} />
        </div>
        <SidebarFooter>
          {/* The studio list has its own Guardrails row, so the status row
            stays out of it. */}
          {!docsScreenshotMode && (
            <SidebarWarningsAccordion
              showGuardrailsStatus={shownArea !== "studio"}
            />
          )}
          {isAuthenticated && (
            <SidebarGroup className="mt-auto p-0">
              <SidebarGroupContent>
                <div
                  data-testid={E2eTestId.SidebarUserProfile}
                  className={cn(
                    "overflow-hidden",
                    // Collapsed: hide text/chevron, show only avatar circle
                    "group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:justify-center",
                    "group-data-[collapsible=icon]:[&_button]:size-7 group-data-[collapsible=icon]:[&_button]:min-w-0 group-data-[collapsible=icon]:[&_button]:rounded-full group-data-[collapsible=icon]:[&_button]:p-0",
                    "group-data-[collapsible=icon]:[&_[data-slot=avatar]]:size-7",
                    "group-data-[collapsible=icon]:[&_[data-slot=avatar-fallback]]:text-[9px]",
                    "group-data-[collapsible=icon]:[&_button>div]:gap-0",
                    "group-data-[collapsible=icon]:[&_button>div>div:not([data-slot=avatar])]:hidden",
                    "group-data-[collapsible=icon]:[&_button>svg]:hidden",
                  )}
                >
                  <SidebarUserMenu />
                </div>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarFooter>
      </Sidebar>
    </NavProvider>
  );
}

// === Internal helpers

/** The Settings Overview, as `sidebarPathname` gives it for /next/settings. */
const SETTINGS_OVERVIEW_HREF = "/settings";

const CONNECT_HREF = "/connection";

/**
 * New chat, Studio and Settings: they switch the list below, so the current
 * one is strong and medium without a fill (the fill marks the current page,
 * once). On an empty new chat, New chat is the page as well and gets the
 * fill. Up and down arrows move between them. Without Studio or Settings, New
 * chat stands alone.
 */
function SidebarAreaRows({
  area,
  pathname,
  showStudio,
  showSettings,
  studioHref,
  settingsHref,
  studioDot,
  showConnect,
  connectDot,
  onConnectVisit,
}: {
  /** The current area; none while Connect is open. */
  area: SidebarArea | null;
  pathname: string;
  showStudio: boolean;
  showSettings: boolean;
  studioHref: string;
  settingsHref: string;
  /** Some studio page is still unseen. */
  studioDot: boolean;
  /** The organization shows Connect and the reader may open it. */
  showConnect: boolean;
  /** Connect is still unseen. */
  connectDot: boolean;
  onConnectVisit: () => void;
}) {
  const onEmptyChat = isEmptyNewChat(pathname);
  const onSettingsOverview = pathname === SETTINGS_OVERVIEW_HREF;
  const onConnect = pathname.startsWith(CONNECT_HREF);
  const onKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[data-area-row]"),
    );
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (index === -1) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    rows[(index + step + rows.length) % rows.length]?.focus();
  };
  return (
    // 24px under the tagline: the header's 8px gap plus 16px.
    <NavList
      aria-label="Areas"
      onKeyDown={onKeyDown}
      className="mt-4 group-data-[collapsible=icon]:mt-0"
    >
      <KitNavRow
        icon={Plus}
        label="New chat"
        href={NEW_CHAT_HREF}
        data-area-row
        variant={onEmptyChat ? "page" : "area"}
        active={area === "chat"}
        current={onEmptyChat ? "page" : "true"}
        hint={<ShortcutHint modifier="alt" letter={SHORTCUT_NEW_CHAT.label} />}
        onClick={(event) => {
          // On an empty chat already: stay in it rather than open another.
          // A new-tab click still opens one.
          if (onEmptyChat && isPlainClick(event)) event.preventDefault();
        }}
      />
      {showStudio && (
        <KitNavRow
          icon={Wrench}
          label="Studio"
          href={studioHref}
          data-area-row
          variant="area"
          active={area === "studio"}
          current="true"
          // On a phone the sheet stays open so the studio list shows.
          keepOpen
          adornment={
            <OnboardingDot
              visible={studioDot && area !== "studio"}
              className="absolute inset-y-0 right-2 my-auto group-data-[collapsible=icon]:inset-y-auto group-data-[collapsible=icon]:right-1 group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:my-0 group-data-[collapsible=icon]:ring-2 group-data-[collapsible=icon]:ring-sidebar"
            />
          }
        />
      )}
      {showSettings && (
        <KitNavRow
          icon={Settings}
          label="Settings"
          href={settingsHref}
          data-area-row
          // The Overview has no row in the list, so on it Settings is both
          // the area and the page and takes the fill, like New chat on an
          // empty chat.
          variant={onSettingsOverview ? "page" : "area"}
          active={area === "settings"}
          current={onSettingsOverview ? "page" : "true"}
          keepOpen
        />
      )}
      {showConnect && (
        // An area with no list: open, it is both the area and the page, so it
        // takes the fill and the list under the rows is empty.
        <KitNavRow
          icon={ConnectNavIcon}
          label="Connect"
          href={CONNECT_HREF}
          data-area-row
          // Muted like the other rows of this block until open.
          variant={onConnect ? "page" : "area"}
          active={onConnect}
          current="page"
          onClick={onConnectVisit}
          adornment={
            <OnboardingDot
              visible={connectDot && !onConnect}
              className="absolute inset-y-0 right-2 my-auto group-data-[collapsible=icon]:inset-y-auto group-data-[collapsible=icon]:right-1 group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:my-0 group-data-[collapsible=icon]:ring-2 group-data-[collapsible=icon]:ring-sidebar"
            />
          }
        />
      )}
    </NavList>
  );
}

/**
 * The studio's pages in labelled groups. LLM Proxy's own pages show under it
 * only while one of them is open.
 */
function StudioList({
  groups,
  pathname,
  searchParams,
  unseenDotKeys,
  onDotItemVisit,
}: {
  groups: NavGroup[];
  pathname: string;
  searchParams: URLSearchParams;
  unseenDotKeys: Set<NavDotKey>;
  onDotItemVisit: (key: NavDotKey) => void;
}) {
  const insideLlmProxy = isInsideLlmProxy(pathname);
  return (
    <SidebarGroup className="pt-0">
      {groups.map((group, index) => (
        <React.Fragment key={group.id}>
          {group.label && (
            <NavLabel first={index === 0}>{group.label}</NavLabel>
          )}
          <NavList
            aria-label={group.label ?? "Studio"}
            className={cn(
              !group.label && index > 0 && "mt-4",
              // The rail has no labels; a little space keeps groups apart.
              index > 0 && "group-data-[collapsible=icon]:mt-2",
            )}
          >
            {group.items
              .filter((item) => !item.nested || insideLlmProxy)
              .map((item) => (
                <NavRow
                  key={item.url}
                  item={item}
                  nested={item.nested}
                  pathname={pathname}
                  searchParams={searchParams}
                  unseenDotKeys={unseenDotKeys}
                  onDotItemVisit={onDotItemVisit}
                  trailing={item.countBadge}
                />
              ))}
          </NavList>
        </React.Fragment>
      ))}
    </SidebarGroup>
  );
}

/**
 * Opens chat search (Cmd/Ctrl+K does too), at the right end of the history's
 * first label. Hovering swaps the magnifier for the shortcut, so the click
 * that would open search teaches the key.
 */
function SearchChatsAction() {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <UnstyledButton
      type="button"
      aria-label="Search chats"
      className="group/search absolute top-1/2 right-1 flex h-6 min-w-6 -translate-y-1/2 items-center justify-center rounded-md px-1 text-muted-foreground outline-hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        openConversationSearch();
      }}
    >
      <Search
        aria-hidden
        className="size-4 group-hover/search:hidden group-focus-visible/search:hidden"
      />
      <ShortcutHint
        modifier="mod"
        letter={SHORTCUT_SEARCH.label}
        className="ml-0 hidden text-xs group-hover/search:inline group-focus-visible/search:inline"
      />
    </UnstyledButton>
  );
}

/** A 16px fade from the sidebar's colour at an edge the list runs past. */
function ScrollFade({
  edge,
  visible,
}: {
  edge: "top" | "bottom";
  visible: boolean;
}) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-x-0 z-10 h-4 from-sidebar to-transparent transition-opacity",
        edge === "top" ? "top-0 bg-gradient-to-b" : "bottom-0 bg-gradient-to-t",
        visible ? "opacity-100" : "opacity-0",
      )}
    />
  );
}

// Community links are optional chrome; gate them so white-labeled shells do not
// render the links or trigger their noncritical GitHub metadata queries.
function NavSecondary({
  showCommunityLinks,
  starCount,
  className,
}: {
  showCommunityLinks: boolean;
  starCount: string;
  className?: string;
}) {
  if (!showCommunityLinks) return null;
  return (
    <SidebarGroup className={className}>
      <SidebarGroupContent>
        <SidebarMenu>
          <CommunityLink
            href={GITHUB_REPO_URL}
            tooltip="Star us on GitHub"
            icon={<Github />}
          >
            <span className="flex items-center gap-2">
              Star us on GitHub
              <span className="flex items-center gap-1 text-xs">
                <Star className="h-3 w-3" />
                {starCount}
              </span>
            </span>
          </CommunityLink>
          <CommunityLink
            href={COMMUNITY_DOCS_URL}
            tooltip="Documentation"
            icon={<BookOpen />}
          >
            <span>Documentation</span>
          </CommunityLink>
          <CommunityLink
            href={COMMUNITY_SLACK_URL}
            tooltip="Talk to developers"
            icon={<Slack />}
          >
            <span>Talk to developers</span>
          </CommunityLink>
          <CommunityLink
            href={GITHUB_REPO_NEW_ISSUE_URL}
            tooltip="Report a bug"
            icon={<Bug />}
          >
            <span>Report a bug</span>
          </CommunityLink>
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

function CommunityLink({
  href,
  tooltip,
  icon,
  children,
}: {
  href: string;
  tooltip: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild tooltip={tooltip}>
        <a href={href} target="_blank" rel="noopener noreferrer">
          {icon}
          {children}
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * The area the sidebar shows: the URL's, or for a page that belongs to none
 * (Personal settings), the last one shown. Each area's page is remembered so
 * its row returns there.
 */
function useSidebarArea({
  pathname,
  pageHref,
  memory,
}: {
  pathname: string;
  pageHref: string;
  memory: SidebarAreaMemory | null;
}): SidebarArea {
  const routeArea = areaForPath(pathname);
  const [fallback, setFallback] = React.useState<SidebarArea>(
    () => memory?.lastArea() ?? "chat",
  );
  React.useEffect(() => {
    if (!routeArea) return;
    memory?.rememberArea(routeArea);
    memory?.rememberPage(routeArea, pageHref);
    setFallback(routeArea);
  }, [routeArea, pageHref, memory]);
  return routeArea ?? fallback;
}

function useSidebarAreaMemory(): SidebarAreaMemory | null {
  return React.useMemo(() => {
    try {
      return new SidebarAreaMemory(window.sessionStorage);
    } catch {
      return null;
    }
  }, []);
}

/**
 * Puts each area's list back where it was scrolled when the area comes back,
 * and reports whether the list runs past its top or bottom edge (for the
 * fades). The position is tracked as it scrolls, since by the time the area
 * changes the new list is already in place.
 */
function useAreaScroll(area: SidebarArea, memory: SidebarAreaMemory | null) {
  const [node, setNode] = React.useState<HTMLDivElement | null>(null);
  const [edges, setEdges] = React.useState(NO_OVERFLOW);
  const scrollTop = React.useRef(0);
  React.useLayoutEffect(() => {
    if (!node) return;
    if (memory) node.scrollTop = memory.scrollTop(area);
    scrollTop.current = node.scrollTop;
    const measure = () => {
      const above = node.scrollTop > 0;
      const below = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
      setEdges((current) =>
        current.above === above && current.below === below
          ? current
          : { above, below },
      );
    };
    const onScroll = () => {
      scrollTop.current = node.scrollTop;
      measure();
    };
    measure();
    node.addEventListener("scroll", onScroll, { passive: true });
    // The list grows as chats load and groups open or fold.
    let frame = 0;
    const remeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(remeasure);
    resize?.observe(node);
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(remeasure);
    mutations?.observe(node, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations?.disconnect();
      node.removeEventListener("scroll", onScroll);
      memory?.rememberScroll(area, scrollTop.current);
    };
  }, [node, area, memory]);
  return { ref: setNode, edges };
}

const NO_OVERFLOW = { above: false, below: false };

/**
 * Rows whose first page depends on what the reader may open: they go
 * straight to it rather than through a landing page that forwards.
 */
function withLandingUrl(
  item: NavItem,
  permissionMap: Record<string, boolean>,
): NavItem {
  if (item.url === "/openappa" && !permissionMap["/openappa"]) {
    // Without the Overview, the item opens what the reader has: Yells, or the
    // Policy page for their MCP servers' rules.
    return { ...item, url: "/openappa/policy" };
  }
  if (item.url === "/llm/model-providers") {
    return { ...item, url: getModelProvidersNavigationUrl(permissionMap) };
  }
  // Cost management is one row over two pages: a reader who may read exports
  // but not limits would otherwise land on a page they cannot see.
  if (item.url === "/llm/limits") {
    return { ...item, url: getCostControlsNavigationUrl(permissionMap) };
  }
  return item;
}

function openConversationSearch() {
  window.dispatchEvent(new CustomEvent("open-conversation-search"));
}

function isPlainClick(event: React.MouseEvent) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

const NO_UNSEEN_KEYS: Set<NavDotKey> = new Set();
