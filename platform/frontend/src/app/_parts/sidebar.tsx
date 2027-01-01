"use client";
import { ChevronLeft, Plus, Search } from "lucide-react";
import React from "react";
import { ChatSidebarSection } from "@/app/_parts/chat-sidebar-section";
import { DesignSwitchRow } from "@/app/_parts/design-switch-row";
import {
  chatNavItems,
  hasOnlyChat,
  mainNavGroups,
  WORKSPACE_SETTINGS_ITEM,
} from "@/app/_parts/main-nav";
import { ShortcutHint } from "@/app/_parts/shortcut-hint";
import {
  sidebarAreaFor,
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
  isInsideLlmProxy,
  isNavItemPermitted,
  type NavGroup,
  withLandingUrl,
} from "@/app/_parts/studio-nav";
import { AppLogo } from "@/components/app-logo";
import {
  NavLabel,
  NavList,
  NavPanel,
  NavProvider,
  NavRow as KitNavRow,
} from "@/components/kit/nav";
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
import { RouteScope, useChatPlacement } from "./chat-placement";
import { useNavPermissionMap } from "./use-settings-area-access";

/**
 * The app sidebar: the wordmark, one list of the product's pages, and at the
 * foot All settings, setup warnings and the user row. Chat and All
 * settings open over the page the reader is on: their own list takes this
 * one's place, and its first row leads back to that page. A reader who has
 * only chat always sees chat's list, with nothing to go back to.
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
  const routeArea = useSidebarArea({
    pathname,
    searchParams,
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

  const groups = React.useMemo(
    () =>
      permissionMap
        ? mainNavGroups
            .map((group) => ({
              ...group,
              items: group.items
                .filter((item) =>
                  item.url === CONNECT_HREF
                    ? showConnect
                    : isNavItemPermitted(item, permissionMap),
                )
                .map((item) => withLandingUrl(item, permissionMap)),
            }))
            .filter((group) => group.items.length > 0)
        : [],
    [permissionMap, showConnect],
  );

  const onlyChat = permissionMap !== null && hasOnlyChat(groups);
  const { placement } = useChatPlacement();
  // Chat that opens with the page has a bar of its own, so the list stays.
  const routeList = placement && routeArea === "chat" ? "main" : routeArea;
  const area = onlyChat && routeList === "main" ? "chat" : routeList;
  const showSettings = permissionMap?.["/settings"] === true;
  const firstPage = groups[0]?.items[0]?.url ?? NEW_CHAT_HREF;

  const { ref: scrollRef, edges } = useAreaScroll(area, memory);
  return (
    <NavProvider
      collapsed={sidebarState === "collapsed" && !isMobile}
      onNavigate={closeMobileSheet}
      linkAs={SidebarPrefetchLink}
    >
      <Sidebar collapsible="icon">
        {/* The wordmark stays put; only the list scrolls. */}
        <SidebarHeader className="pt-3 pb-4 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:pt-2">
          <div className="px-2 group-data-[collapsible=icon]:hidden">
            <SidebarPrefetchLink href="/chat" className="block min-w-0">
              <AppLogo size="wordmark" />
            </SidebarPrefetchLink>
          </div>
          <SidebarPrefetchLink
            href="/chat"
            className="hidden group-data-[collapsible=icon]:flex"
          >
            <img src={appIconLogo} alt="Logo" className="size-7" />
          </SidebarPrefetchLink>
        </SidebarHeader>
        {/* A 16px fade at an edge says there is more past it, so no row ends
          in a hard cut. */}
        <NavPanel
          label={AREA_LABELS[area]}
          step={AREA_ORDER.indexOf(area)}
          plain
          className="mx-2"
        >
          <ScrollFade edge="top" visible={edges.above} />
          <SidebarContent ref={scrollRef}>
            {isAuthenticated && permissionMap && (
              <>
                {/* The rail's search. Expanded, search sits at the top of the
                  chat history. */}
                <SidebarGroup className="hidden p-0 group-data-[collapsible=icon]:flex">
                  <NavList>
                    <KitNavRow
                      icon={Search}
                      label="Search chats"
                      onClick={openConversationSearch}
                    />
                  </NavList>
                </SidebarGroup>
                {area === "settings" && (
                  // One block: the list's own gap would add to the first label's.
                  <div>
                    <NavList>
                      <BackRow
                        label={WORKSPACE_SETTINGS_ITEM.title}
                        href={memory?.lastPage("main") ?? firstPage}
                      />
                    </NavList>
                    <SidebarSettingsList
                      pathname={pathname}
                      permissionMap={permissionMap}
                      collapsed={sidebarState === "collapsed" && !isMobile}
                    />
                  </div>
                )}
                {area === "chat" && (
                  <>
                    <NavList aria-label="Chat">
                      {!onlyChat && (
                        <BackRow
                          label="Chat"
                          href={memory?.pageUnderChat() ?? firstPage}
                        />
                      )}
                      <NewChatRow pathname={pathname} />
                      {chatNavItems
                        .filter((item) =>
                          isNavItemPermitted(item, permissionMap),
                        )
                        .map((item) => (
                          <NavRow
                            key={item.url}
                            item={item}
                            pathname={pathname}
                            searchParams={searchParams}
                            unseenDotKeys={unseenKeys}
                            onDotItemVisit={markSeen}
                          />
                        ))}
                    </NavList>
                    <div className="mt-2 group-data-[collapsible=icon]:hidden">
                      <ChatSidebarSection
                        slots={15}
                        flat
                        fadeIn={chatListFadeIn}
                        searchAction={<SearchChatsAction />}
                      />
                    </div>
                  </>
                )}
                {area === "main" && (
                  <MainList
                    groups={groups}
                    pathname={pathname}
                    searchParams={searchParams}
                    unseenDotKeys={unseenKeys}
                    onDotItemVisit={markSeen}
                  />
                )}
              </>
            )}
            {!isAuthenticated && <SidebarCommunityLinks className="p-0" />}
          </SidebarContent>
          <ScrollFade edge="bottom" visible={edges.below} />
        </NavPanel>
        <SidebarFooter>
          {/* The list has its own Guardrails row, so the status row shows only
            where another list takes its place. */}
          {!docsScreenshotMode && (
            <SidebarWarningsAccordion showGuardrailsStatus={area !== "main"} />
          )}
          {isAuthenticated && showSettings && area !== "settings" && (
            <NavList aria-label={WORKSPACE_SETTINGS_ITEM.title}>
              <KitNavRow
                icon={WORKSPACE_SETTINGS_ITEM.icon}
                label={WORKSPACE_SETTINGS_ITEM.title}
                href="/settings"
                opensList
                // On a phone the sheet stays open to show the list.
                keepOpen
              />
            </NavList>
          )}
          {isAuthenticated && <DesignSwitchRow />}
          {isAuthenticated && <SidebarUserRow />}
        </SidebarFooter>
      </Sidebar>
    </NavProvider>
  );
}

// === Internal helpers

const CONNECT_HREF = "/connection";

/** Each list opens over the ones before it. */
const AREA_ORDER: SidebarArea[] = ["main", "settings", "chat"];

const AREA_LABELS: Record<SidebarArea, string> = {
  main: "Main",
  chat: "Chat",
  settings: "All settings",
};

/** Names the list that is open, and closes it: back to the page under it. */
function BackRow({ label, href }: { label: string; href: string }) {
  return (
    <KitNavRow
      icon={ChevronLeft}
      label={label}
      tooltip={`Close ${label}`}
      href={href}
      heading
      keepOpen
    />
  );
}

function NewChatRow({ pathname }: { pathname: string }) {
  const onEmptyChat = isEmptyNewChat(pathname);
  return (
    <KitNavRow
      icon={Plus}
      label="New chat"
      href={NEW_CHAT_HREF}
      active={onEmptyChat}
      hint={<ShortcutHint modifier="alt" letter={SHORTCUT_NEW_CHAT.label} />}
      onClick={(event) => {
        // On an empty chat already: that is the new chat, so stay in it
        // rather than open another. A new-tab click still opens one.
        if (onEmptyChat && isPlainClick(event)) event.preventDefault();
      }}
    />
  );
}

/**
 * The product's pages in labelled groups. LLM Proxy's own pages show under it
 * only while one of them is open.
 */
function MainList({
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
  const chat = useChatPlacement();
  const pinsFadeIn = useOnce();
  return (
    <SidebarGroup className="p-0">
      {groups.map((group, index) => (
        <React.Fragment key={group.id}>
          {group.label && (
            <NavLabel first={index === 0}>{group.label}</NavLabel>
          )}
          <NavList
            aria-label={group.label ?? "Main"}
            className={cn(
              !group.label && index > 0 && "mt-4",
              // The rail has no labels; a little space keeps groups apart.
              index > 0 && "group-data-[collapsible=icon]:mt-2",
            )}
          >
            {group.items
              .filter((item) => !item.nested || insideLlmProxy)
              .map((item) =>
                item.url === NEW_CHAT_HREF && chat.placement ? (
                  <KitNavRow
                    key={item.url}
                    icon={item.icon}
                    label={item.title}
                    href={chat.chatHref}
                    active={chat.open && chat.pane === null}
                    onClick={(event) => {
                      // The row that opened the chat closes it too.
                      if (!chat.open || !chat.pane || !isPlainClick(event)) {
                        return;
                      }
                      event.preventDefault();
                      chat.close();
                    }}
                  />
                ) : (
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
                ),
              )}
          </NavList>
          {group.items.some((item) => item.url === NEW_CHAT_HREF) &&
            chat.chatRoute &&
            chat.placement && (
              <RouteScope route={chat.chatRoute}>
                <div className="group-data-[collapsible=icon]:hidden">
                  <ChatSidebarSection show="pinned" flat fadeIn={pinsFadeIn} />
                </div>
              </RouteScope>
            )}
        </React.Fragment>
      ))}
    </SidebarGroup>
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

/**
 * The area the sidebar shows: the URL's, or for a page that belongs to none
 * (Personal settings), the last one shown. Each area's page is remembered so
 * its row returns there.
 */
function useSidebarArea({
  pathname,
  searchParams,
  pageHref,
  memory,
}: {
  pathname: string;
  searchParams: URLSearchParams;
  pageHref: string;
  memory: SidebarAreaMemory | null;
}): SidebarArea {
  const routeArea = sidebarAreaFor({
    pathname,
    searchParams,
    last: memory?.lastArea() ?? null,
  });
  const [fallback, setFallback] = React.useState<SidebarArea>(
    () => memory?.lastArea() ?? "main",
  );
  React.useEffect(() => {
    // `/` only forwards to the first page.
    if (routeArea !== "chat" && pathname !== "/") {
      memory?.rememberPageUnderChat(pageHref);
    }
    if (!routeArea) return;
    memory?.rememberArea(routeArea);
    memory?.rememberPage(routeArea, pageHref);
    setFallback(routeArea);
  }, [routeArea, pathname, pageHref, memory]);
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
