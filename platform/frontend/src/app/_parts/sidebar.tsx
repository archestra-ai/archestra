"use client";
import { Plus, Search, Settings, Wrench } from "lucide-react";
import React from "react";
import { ChatSidebarSection } from "@/app/_parts/chat-sidebar-section";
import { ConnectNavIcon } from "@/app/_parts/connect-nav-icon";
import { ShortcutHint } from "@/app/_parts/shortcut-hint";
import {
  areaForPath,
  type SidebarArea,
  SidebarAreaMemory,
} from "@/app/_parts/sidebar-areas";
import { NavRow, SidebarPrefetchLink } from "@/app/_parts/sidebar-rows";
import { SidebarSettingsList } from "@/app/_parts/sidebar-settings-list";
import {
  openConversationSearch,
  SearchChatsAction,
  SidebarCommunityLinks,
  SidebarUserRow,
} from "@/app/_parts/sidebar-shared";
import {
  chatsNavItems,
  contentNavGroups,
  isInsideLlmProxy,
  isNavItemPermitted,
  type NavGroup,
  withLandingUrl,
} from "@/app/_parts/studio-nav";
import { AppLogo } from "@/components/app-logo";
import {
  NavAreaSwitch,
  NavLabel,
  NavList,
  NavPanel,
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
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar";
import { SHORTCUT_NEW_CHAT } from "@/consts";
import { useIsAuthenticated } from "@/lib/auth/use-is-authenticated";
import { isEmptyNewChat, NEW_CHAT_HREF } from "@/lib/chat/new-chat";
import { useDocsScreenshotMode } from "@/lib/docs-screenshot-mode";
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
 * The app sidebar: the area switch at the top (New chat, Studio, Settings),
 * Connect under them, the current area's list in a panel in the page colour below, and
 * at the foot setup warnings and the user row. The URL decides the area, and each area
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
  const docsScreenshotMode = useDocsScreenshotMode();
  const permissionMap = useNavPermissionMap();
  const appIconLogo = useAppIconLogo();
  const { visible: showConnect } = useConnectNavigation();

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

  // Connect is a top row, so it is visible from every area.
  const chatItems = React.useMemo(
    () =>
      chatsNavItems.filter((item) => {
        // Connect is a top row, not part of the chat list.
        return item.url !== "/chat" && item.url !== CONNECT_HREF;
      }),
    [],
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
                .filter((item) => isNavItemPermitted(item, permissionMap))
                .map((item) => withLandingUrl(item, permissionMap)),
            }))
            .filter((group) => group.items.length > 0)
        : [],
    [permissionMap],
  );

  const showStudio = studioGroups.length > 0;
  const showSettings = permissionMap?.["/settings"] === true;
  // Like Settings: inside Studio its area row leads to the Overview; from
  // elsewhere it reopens the last Studio page.
  const studioHref =
    area === "studio"
      ? STUDIO_OVERVIEW_HREF
      : (memory?.lastPage("studio") ?? STUDIO_OVERVIEW_HREF);
  // Settings opens on its Overview until a settings page has been visited.
  // Settings has no Overview row: inside Settings its area row leads to the
  // Overview; from elsewhere it reopens the last settings page.
  const settingsHref =
    area === "settings"
      ? "/settings"
      : (memory?.lastPage("settings") ?? "/settings");

  const { ref: scrollRef, edges } = useAreaScroll(area, memory);
  // Connect is a top row with no list of its own: while it is open it takes
  // the selection and the panel goes away.
  const onConnect = pathname.startsWith(CONNECT_HREF);
  const shownArea = area;

  return (
    <NavProvider
      collapsed={sidebarState === "collapsed" && !isMobile}
      onNavigate={closeMobileSheet}
      linkAs={SidebarPrefetchLink}
    >
      <Sidebar collapsible="icon">
        {/* The wordmark and the area switch stay put; only the panel's list
          scrolls. The panel starts 8px under the switch. */}
        <SidebarHeader className="pt-3 pb-2 group-data-[collapsible=icon]:pt-2 group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:gap-1">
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
              area={onConnect ? null : shownArea}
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
        {/* The list scrolls inside the panel. A 16px fade at an edge says
          there is more past it, so no row ends in a hard cut. */}
        {onConnect ? (
          // Keeps the footer at the bottom while the panel is gone.
          <div className="flex-1" />
        ) : (
          <NavPanel
            label={AREA_PANEL_LABELS[shownArea]}
            step={AREA_ORDER.indexOf(shownArea)}
            className="mx-2"
          >
            <ScrollFade edge="top" visible={edges.above} />
            <SidebarContent ref={scrollRef}>
              {isAuthenticated && permissionMap && (
                <>
                  {/* The rail's search. Expanded, search sits at the top of the
                chat list. */}
                  <SidebarGroup className="hidden p-0 group-data-[collapsible=icon]:flex">
                    <NavList>
                      <KitNavRow
                        icon={Search}
                        label="Search chats"
                        onClick={openConversationSearch}
                      />
                    </NavList>
                  </SidebarGroup>
                  {shownArea === "chat" && (
                    <SidebarGroup className="p-0">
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
                  <SidebarCommunityLinks className="mt-auto p-0 pt-4" />
                </>
              )}
              {!isAuthenticated && <SidebarCommunityLinks className="p-0" />}
            </SidebarContent>
            <ScrollFade edge="bottom" visible={edges.below} />
          </NavPanel>
        )}
        <SidebarFooter>
          {/* The studio list has its own Guardrails row, so the status row
            stays out of it. */}
          {!docsScreenshotMode && (
            <SidebarWarningsAccordion
              showGuardrailsStatus={shownArea !== "studio"}
            />
          )}
          {isAuthenticated && <SidebarUserRow />}
        </SidebarFooter>
      </Sidebar>
    </NavProvider>
  );
}

// === Internal helpers

const STUDIO_OVERVIEW_HREF = "/studio";

const CONNECT_HREF = "/connection";

/** The areas top to bottom, as the switch shows them. */
const AREA_ORDER: SidebarArea[] = ["chat", "studio", "settings"];

const AREA_PANEL_LABELS: Record<SidebarArea, string> = {
  chat: "Chat",
  studio: "Studio",
  settings: "Workspace settings",
};

/** An onboarding dot at a row's right end, or the rail icon's corner. */
const ROW_DOT_CLASS =
  "absolute inset-y-0 right-2 my-auto group-data-[collapsible=icon]:inset-y-auto group-data-[collapsible=icon]:right-1 group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:my-0 group-data-[collapsible=icon]:ring-2 group-data-[collapsible=icon]:ring-sidebar";

/**
 * New chat, Studio, Settings and Connect. The first three switch the list in
 * the panel below; Connect is a page of its own. Exactly one is selected:
 * grey, strong and semibold. New chat is the chat
 * area's row, so it is selected anywhere in chat, and it always opens a new
 * chat. Up and down arrows move between them. Without Studio or Settings,
 * New chat stands alone.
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
  const onConnect = area === null;
  const onEmptyChat = isEmptyNewChat(pathname);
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
    <NavAreaSwitch
      onKeyDown={onKeyDown}
      className="mt-4 group-data-[collapsible=icon]:mt-0"
    >
      <KitNavRow
        icon={Plus}
        label="New chat"
        href={NEW_CHAT_HREF}
        data-area-row
        variant="area"
        active={area === "chat"}
        current="true"
        hint={<ShortcutHint modifier="alt" letter={SHORTCUT_NEW_CHAT.label} />}
        onClick={(event) => {
          // On an empty chat already: that is the new chat, so stay in it
          // rather than open another. A new-tab click still opens one.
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
              className={ROW_DOT_CLASS}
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
          variant="area"
          active={area === "settings"}
          current="true"
          keepOpen
        />
      )}
      {showConnect && (
        <KitNavRow
          icon={ConnectNavIcon}
          label="Connect"
          href={CONNECT_HREF}
          data-area-row
          variant="area"
          active={onConnect}
          current="page"
          onClick={onConnectVisit}
          adornment={
            <OnboardingDot
              visible={connectDot && !onConnect}
              className={ROW_DOT_CLASS}
            />
          }
        />
      )}
    </NavAreaSwitch>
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
    <SidebarGroup className="p-0">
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

/** A 16px fade from the panel's colour at an edge the list runs past. */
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
        "pointer-events-none absolute inset-x-0 z-10 h-4 from-background to-transparent transition-opacity group-data-[collapsible=icon]:from-sidebar",
        edge === "top" ? "top-0 bg-gradient-to-b" : "bottom-0 bg-gradient-to-t",
        visible ? "opacity-100" : "opacity-0",
      )}
    />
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
