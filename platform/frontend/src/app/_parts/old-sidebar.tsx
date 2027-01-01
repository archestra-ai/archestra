"use client";

import {
  type LucideIcon,
  MessageCircle,
  PencilRuler,
  Plus,
  Search,
} from "lucide-react";
import React from "react";
import { ChatSidebarSection } from "@/app/_parts/chat-sidebar-section";
import { DesignSwitchRow } from "@/app/_parts/design-switch-row";
import { ShortcutHint } from "@/app/_parts/shortcut-hint";
import { SidebarPrefetchLink } from "@/app/_parts/sidebar-rows";
import {
  openConversationSearch,
  SearchChatsAction,
  SidebarCommunityLinks,
  SidebarUserRow,
} from "@/app/_parts/sidebar-shared";
import {
  chatsNavItems,
  contentNavGroups,
  isNavItemPermitted,
  type NavGroup,
  type NavItem,
  settingsNavItem,
  withLandingUrl,
} from "@/app/_parts/studio-nav";
import { AppLogo } from "@/components/app-logo";
import { OnboardingDot } from "@/components/onboarding-dot";
import { SidebarWarningsAccordion } from "@/components/sidebar-warnings-accordion";
import { Badge } from "@/components/ui/badge";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { SHORTCUT_NEW_CHAT } from "@/consts";
import { useIsAuthenticated } from "@/lib/auth/use-is-authenticated";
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
 * The sidebar of the old design (New design turned off at its foot): an
 * AI/Studio switch over one list. Its rows come from the same `studio-nav`
 * lists as the current sidebar's, so a new page shows in both.
 */
export function OldAppSidebar() {
  // A redesigned page under /next selects its old page's item.
  const pathname = sidebarPathname(usePathname());
  const searchParams = useSearchParams();
  const isAuthenticated = useIsAuthenticated();
  const docsScreenshotMode = useDocsScreenshotMode();
  const permissionMap = useNavPermissionMap();
  const appIconLogo = useAppIconLogo();
  const { visible: showConnect } = useConnectNavigation();

  const [sidebarMode, pickSidebarMode] = useSidebarMode(pathname);
  const chatListFadeIn = useOnce();
  // Onboarding red dots: unseen nav items for this user (RBAC/flag filtered).
  const onboarding = useNavOnboarding();
  const { markSeen } = onboarding;
  // Screenshots show the steady-state shell, not a first visit's dots.
  const unseenKeys = docsScreenshotMode
    ? NO_UNSEEN_KEYS
    : onboarding.unseenKeys;
  const showChatsDot = !docsScreenshotMode && onboarding.showChatsDot;
  const showStudioDot = !docsScreenshotMode && onboarding.showStudioDot;

  // Connect respects both organization visibility and the user's permissions.
  const filteredChatsNavItems = React.useMemo(
    () =>
      chatsNavItems.filter((item) => item.url !== "/connection" || showConnect),
    [showConnect],
  );
  const studioGroups = React.useMemo(
    () =>
      permissionMap
        ? oldStudioGroups().map((group) => ({
            ...group,
            items: group.items.map((item) =>
              withLandingUrl(item, permissionMap),
            ),
          }))
        : [],
    [permissionMap],
  );

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="pt-3 group-data-[collapsible=icon]:pt-2 group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:gap-1">
        {/* 12px above the wordmark and 12px down to the switch below it
            (4px here plus the header's 8px gap). */}
        <div className="pb-1 group-data-[collapsible=icon]:hidden">
          <SidebarPrefetchLink href="/chat" className="block min-w-0">
            <AppLogo size="compact" />
          </SidebarPrefetchLink>
        </div>
        <SidebarPrefetchLink
          href="/chat"
          className="hidden group-data-[collapsible=icon]:flex"
        >
          <img src={appIconLogo} alt="Logo" className="size-7" />
        </SidebarPrefetchLink>
        {isAuthenticated && permissionMap && (
          <SidebarModeToggle
            mode={sidebarMode}
            onPick={pickSidebarMode}
            modeDots={{ chats: showChatsDot, studio: showStudioDot }}
          />
        )}
      </SidebarHeader>
      {/* The nav scrolls under the footer; the fade keeps the last row from
          ending in a hard cut. It takes its own space at the end, so it covers
          nothing once scrolled to the bottom or when nothing overflows. The
          top fade overlaps the first rows (negative margin) so rows scrolling
          under the header soften the same way. */}
      <SidebarContent
        className={cn(
          "relative",
          // The chat list scrolls and fades on its own; this fade would only
          // add a blank band between it and the footer.
          sidebarMode !== "chats" &&
            "before:pointer-events-none before:sticky before:top-0 before:z-10 before:-mb-4 before:block before:h-4 before:shrink-0 before:bg-gradient-to-b before:from-sidebar before:to-transparent before:content-[''] after:pointer-events-none after:sticky after:bottom-0 after:-mt-2 after:block after:h-4 after:shrink-0 after:bg-gradient-to-t after:from-sidebar after:to-transparent after:content-['']",
        )}
      >
        {isAuthenticated &&
          permissionMap &&
          (sidebarMode === "chats" ? (
            <>
              <NavPrimary
                items={filteredChatsNavItems}
                groups={[]}
                pathname={pathname}
                searchParams={searchParams}
                permissionMap={permissionMap}
                unseenDotKeys={unseenKeys}
                onDotItemVisit={markSeen}
              />
              {/* Keep sessions scrollable while the navigation and community
                  links stay in place. The bottom fade hints at more sessions. */}
              <SidebarGroup className="min-h-0 flex-1 overflow-hidden p-0 after:pointer-events-none after:absolute after:right-2.5 after:bottom-0 after:left-0 after:z-10 after:h-4 after:bg-gradient-to-t after:from-sidebar after:to-transparent">
                {/* group-data-[collapsible=icon]:overflow-hidden keeps this
                    scroller out of the tab order while collapsed — Chrome makes
                    scrollable containers keyboard-focusable, which otherwise
                    leaves an invisible tab stop on the icon rail (WCAG 2.4.3). */}
                <SidebarGroupContent className="min-h-0 flex-1 overflow-y-auto group-data-[collapsible=icon]:overflow-hidden pb-4 [scrollbar-gutter:stable] scrollbar-sidebar">
                  <ChatSidebarSection
                    slots={15}
                    flat
                    fadeIn={chatListFadeIn}
                    searchAction={<SearchChatsAction />}
                  />
                </SidebarGroupContent>
              </SidebarGroup>
              <SidebarCommunityLinks className="mt-auto" />
            </>
          ) : (
            <>
              <NavPrimary
                items={[]}
                groups={studioGroups}
                pathname={pathname}
                searchParams={searchParams}
                permissionMap={permissionMap}
                unseenDotKeys={unseenKeys}
                onDotItemVisit={markSeen}
              />
              <SidebarCommunityLinks className="mt-auto" />
            </>
          ))}
        {!isAuthenticated && <SidebarCommunityLinks />}
      </SidebarContent>
      <SidebarFooter>
        {/* The studio nav has its own Guardrails row, so the status row
            stays out of it. */}
        {!docsScreenshotMode && (
          <SidebarWarningsAccordion
            showGuardrailsStatus={sidebarMode !== "studio"}
          />
        )}
        {isAuthenticated && <DesignSwitchRow />}
        {isAuthenticated && <SidebarUserRow />}
      </SidebarFooter>
    </Sidebar>
  );
}

// === Internal helpers

/**
 * The studio rows as the old sidebar grouped them: no headings, Knowledge in
 * a group of its own before Insights, and Settings as the last row.
 */
function oldStudioGroups(): NavGroup[] {
  const isKnowledge = (item: NavItem) => item.url.startsWith("/knowledge");
  const groups = contentNavGroups.map((group) => ({
    id: group.id,
    items: group.items.filter((item) => !isKnowledge(item)),
  }));
  const knowledge = {
    id: "knowledge",
    items: contentNavGroups.flatMap((group) => group.items.filter(isKnowledge)),
  };
  const insights = groups.findIndex((group) => group.id === "insights");
  return [
    ...groups.slice(0, insights),
    knowledge,
    ...groups.slice(insights),
    { id: "platform", items: [settingsNavItem] },
  ];
}

type SidebarMode = "chats" | "studio";

const SIDEBAR_MODE_STORAGE_KEY = "archestra-sidebar-mode";

/** Which tab a route belongs to; null = no opinion (keep the current tab). */
function routeSidebarMode(pathname: string): SidebarMode | null {
  const chatPrefixes = [
    "/chat",
    "/projects",
    "/apps",
    "/rooms",
    "/my-ai",
    "/connection",
  ];
  if (
    chatPrefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`))
  ) {
    return "chats";
  }
  const studioPrefixes = [
    "/agents",
    "/a2a",
    "/skills",
    "/plugins",
    "/mcp",
    "/openappa",
    "/llm",
    "/knowledge",
    "/audit",
    "/usage",
    "/consults",
    "/nocturne",
    "/logs",
  ];
  if (
    studioPrefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`))
  ) {
    return "studio";
  }
  return null;
}

/**
 * Chats/Studio tab state: explicit picks persist, and navigation that
 * clearly belongs to one tab (deep links included) switches to it.
 */
function useSidebarMode(pathname: string) {
  const [mode, setMode] = React.useState<SidebarMode>(
    () => routeSidebarMode(pathname) ?? "chats",
  );

  React.useEffect(() => {
    const stored = window.localStorage.getItem(SIDEBAR_MODE_STORAGE_KEY);
    if (
      (stored === "chats" || stored === "studio") &&
      routeSidebarMode(window.location.pathname) === null
    ) {
      setMode(stored);
    }
  }, []);

  React.useEffect(() => {
    const routeMode = routeSidebarMode(pathname);
    if (routeMode) setMode(routeMode);
  }, [pathname]);

  const pick = React.useCallback((next: SidebarMode) => {
    setMode(next);
    window.localStorage.setItem(SIDEBAR_MODE_STORAGE_KEY, next);
  }, []);

  return [mode, pick] as const;
}

/** Segmented Chats/Studio control (hidden when the sidebar is collapsed). */
function SidebarModeToggle({
  mode,
  onPick,
  modeDots,
}: {
  mode: SidebarMode;
  onPick: (mode: SidebarMode) => void;
  /** Aggregate onboarding dots: some item in that tab is still unseen. */
  modeDots: Record<SidebarMode, boolean>;
}) {
  const segment = (value: SidebarMode, label: string, Icon: LucideIcon) => (
    <UnstyledButton
      type="button"
      key={value}
      onClick={() => onPick(value)}
      aria-pressed={mode === value}
      className={cn(
        "relative flex flex-1 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-xs transition-colors",
        mode === value
          ? // Light: a raised card on the muted track. Dark: a solid pill.
            "bg-raised font-medium text-foreground shadow-sm dark:bg-sidebar-emphasis dark:text-sidebar"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      <Icon aria-hidden className="h-3.5 w-3.5" />
      {label}
      <OnboardingDot
        visible={modeDots[value]}
        className="absolute right-1 top-1"
      />
    </UnstyledButton>
  );

  return (
    <div
      // oxlint-disable-next-line archestra/use-semantic-elements -- role="group" is the correct ARIA pattern for a segmented toggle; <fieldset> is for form inputs
      role="group"
      aria-label="Sidebar view"
      className="flex gap-0.5 rounded-lg border border-sidebar-border bg-sidebar-track p-px group-data-[collapsible=icon]:hidden"
    >
      {segment("chats", "AI", MessageCircle)}
      {segment("studio", "Studio", PencilRuler)}
    </div>
  );
}

// Primary navigation: renders all items in a single SidebarGroup/SidebarMenu
const NavPrimary = ({
  items,
  groups,
  pathname,
  searchParams,
  permissionMap,
  unseenDotKeys,
  onDotItemVisit,
}: {
  items: NavItem[];
  groups: NavGroup[];
  pathname: string;
  searchParams: URLSearchParams;
  permissionMap: Record<string, boolean>;
  unseenDotKeys: Set<NavDotKey>;
  onDotItemVisit: (key: NavDotKey) => void;
}) => {
  const { isMobile, setOpenMobile } = useSidebar();

  const renderItem = (item: NavItem) => (
    <SidebarMenuItem
      key={item.url}
      className={cn(
        item.nested &&
          // Indented under the row above, on a guide line that runs on
          // through the gaps between nested rows. The icon rail draws it as
          // a row of its own.
          "pl-[26px] before:absolute before:-inset-y-0.5 before:left-4 before:w-px before:bg-sidebar-border group-data-[collapsible=icon]:pl-0 group-data-[collapsible=icon]:before:hidden",
      )}
    >
      <SidebarMenuButton
        asChild
        tooltip={item.tooltipLabel ?? item.title}
        className={cn(item.nested && "h-7", item.className)}
        isActive={
          item.customIsActive?.(pathname, searchParams) ??
          pathname.startsWith(item.url)
        }
      >
        <SidebarPrefetchLink
          href={item.url}
          data-testid={item.testId}
          className={cn(
            "relative",
            // The dot is pinned to the row's right edge, where a badge also
            // ends; pad the row so the badge clears the dot instead of
            // sitting underneath it.
            item.beta &&
              item.dotKey &&
              unseenDotKeys.has(item.dotKey) &&
              "pr-5",
          )}
          onClick={() => {
            if (item.dotKey) onDotItemVisit(item.dotKey);
            if (isMobile) setOpenMobile(false);
          }}
        >
          <item.icon
            className={cn(
              item.nested && "hidden group-data-[collapsible=icon]:block",
              item.iconClassName,
            )}
          />
          <span className="min-w-0 flex-1 truncate">{item.title}</span>
          {item.beta && (
            <NavItemBadge
              label={item.badgeLabel ?? "New"}
              tooltip={item.badgeTooltip}
            />
          )}
          {item.dotKey && (
            <OnboardingDot
              visible={unseenDotKeys.has(item.dotKey)}
              // Expanded rows align with their label and clear count badges.
              // Collapsed rows pin the nudge to the icon's upper-right corner;
              // inset positioning keeps it stable during the scale animation.
              className="absolute inset-y-0 right-2 my-auto group-has-data-[sidebar=menu-action]/menu-item:right-8 group-data-[collapsible=icon]:inset-y-auto group-data-[collapsible=icon]:right-1 group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:my-0 group-data-[collapsible=icon]:ring-2 group-data-[collapsible=icon]:ring-sidebar"
            />
          )}
        </SidebarPrefetchLink>
      </SidebarMenuButton>
      {item.countBadge}
      {item.subItems && item.subItems.length > 0 && (
        <SidebarMenuSub className="mx-0 ml-3.5 px-0 pl-2.5">
          {item.subItems
            .filter((sub) => permissionMap[sub.url] ?? true)
            .map((sub) => (
              <SidebarMenuSubItem key={sub.title}>
                <SidebarMenuSubButton
                  asChild
                  isActive={
                    sub.customIsActive?.(pathname, searchParams) ??
                    pathname.startsWith(sub.url)
                  }
                >
                  <SidebarPrefetchLink
                    href={sub.url}
                    data-testid={sub.testId}
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                    }}
                  >
                    <span>{sub.title}</span>
                  </SidebarPrefetchLink>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  );

  const permittedHeaderItems = items.filter((item) =>
    isNavItemPermitted(item, permissionMap),
  );
  // In Studio mode the header items don't include New Chat, and when collapsed
  // the Chats/Studio toggle is hidden — so surface a collapsed-only New Chat in
  // the icon rail. Skipped when New Chat is already a header item (Chats mode),
  // to avoid a duplicate.
  const hasNewChat = permittedHeaderItems.some((item) => item.url === "/chat");

  return (
    <SidebarGroup>
      <SidebarMenu>
        {!hasNewChat && (
          <SidebarMenuItem className="hidden group-data-[collapsible=icon]:block">
            <SidebarMenuButton
              asChild
              tooltip="New Chat"
              isActive={pathname === "/chat"}
            >
              <SidebarPrefetchLink
                href="/chat"
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                }}
              >
                <MessageCircle />
                <span>New Chat</span>
              </SidebarPrefetchLink>
            </SidebarMenuButton>
          </SidebarMenuItem>
        )}
        {permittedHeaderItems.map((item) =>
          item.url === "/chat" ? (
            // New chat leads the Chats list, above the places it links to.
            // Search sits on the chat list's first group label instead.
            <SidebarNewChatItem key={item.url} />
          ) : (
            renderItem(item)
          ),
        )}
        {/* The rail's search. Expanded, search lives on the chat list's first
            group label, which the rail folds away. */}
        <SidebarMenuItem className="hidden group-data-[collapsible=icon]:block">
          <SidebarMenuButton tooltip="Search" onClick={openConversationSearch}>
            <Search />
            <span>Search</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      {groups
        .map((group) => ({
          group,
          permittedItems: group.items.filter((item) =>
            isNavItemPermitted(item, permissionMap),
          ),
        }))
        .filter(({ permittedItems }) => permittedItems.length > 0)
        .map(({ group, permittedItems }, index) => (
          <React.Fragment key={group.id}>
            {group.label && (
              <SidebarGroupLabel role="heading" aria-level={2}>
                {group.label}
              </SidebarGroupLabel>
            )}
            {/* Each group is its own list under its own heading. The heading's
                own row height is the space between groups; a group without one
                — and the group that renders first, whichever survives the
                permission filter — supplies that space itself. Collapsed to
                the icon rail the headings fold away, so the spacing goes with
                them and the icons keep a single rhythm. */}
            <SidebarMenu
              className={cn(
                !group.label &&
                  index > 0 &&
                  "mt-4 group-data-[collapsible=icon]:mt-0",
              )}
            >
              {permittedItems.map(renderItem)}
            </SidebarMenu>
          </React.Fragment>
        ))}
    </SidebarGroup>
  );
};

const NO_UNSEEN_KEYS: Set<NavDotKey> = new Set();

function NavItemBadge({ label, tooltip }: { label: string; tooltip?: string }) {
  const badge = (
    <Badge
      size="xs"
      variant="outline"
      className="ml-auto shrink-0 border-transparent bg-sidebar-chip text-sidebar-emphasis dark:border-sidebar-emphasis dark:bg-sidebar group-data-[collapsible=icon]:hidden"
    >
      {label}
    </Badge>
  );
  if (!tooltip) return badge;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{badge}</TooltipTrigger>
      <TooltipContent side="right">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The Chats sidebar's first action: an outlined button, set apart from the
 * plain rows below it, with the shortcut that does the same (Alt+N, handled
 * by `useConversationSearch`). In the collapsed rail it is a plain icon like
 * its neighbours. An action rather than a place, so it never shows as the
 * current page.
 */
function SidebarNewChatItem() {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        tooltip="New chat"
        className="h-9 rounded-lg border border-sidebar-raised-edge bg-sidebar-raised font-medium shadow-xs group-data-[collapsible=icon]:border-transparent group-data-[collapsible=icon]:bg-transparent group-data-[collapsible=icon]:shadow-none"
      >
        <SidebarPrefetchLink
          href="/chat"
          onClick={() => {
            if (isMobile) setOpenMobile(false);
          }}
        >
          <Plus />
          <span className="min-w-0 flex-1 truncate">New chat</span>
          <ShortcutHint modifier="alt" letter={SHORTCUT_NEW_CHAT.label} />
        </SidebarPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
