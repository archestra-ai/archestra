"use client";

import { useQueryClient } from "@tanstack/react-query";
import type React from "react";
import type { NavItem } from "@/app/_parts/studio-nav";
import { preloadAgentsPage } from "@/app/agents/preload";
import { prefetchMcpRegistry } from "@/app/mcp/registry/_parts/prefetch-registry";
import { IntentPrefetchLink } from "@/components/intent-prefetch-link";
import { NavRow as KitNavRow } from "@/components/kit/nav";
import { OnboardingDot } from "@/components/onboarding-dot";
import { prefetchApps } from "@/lib/app.query";
import type { NavDotKey } from "@/lib/onboarding/nav-onboarding";
import { cn } from "@/lib/utils/tailwind";

/**
 * A nav item from `studio-nav` as a kit `NavRow`: active state from the
 * item's own rule, "Beta" as muted text, and the onboarding dot.
 */
export function NavRow({
  item,
  pathname,
  searchParams,
  unseenDotKeys,
  onDotItemVisit,
  trailing,
  nested = false,
  note,
}: {
  item: Pick<
    NavItem,
    | "title"
    | "url"
    | "icon"
    | "iconClassName"
    | "testId"
    | "customIsActive"
    | "beta"
    | "badgeLabel"
    | "badgeTooltip"
    | "dotKey"
    | "tooltipLabel"
    | "opensList"
  >;
  pathname: string;
  searchParams: URLSearchParams;
  unseenDotKeys?: Set<NavDotKey>;
  onDotItemVisit?: (key: NavDotKey) => void;
  /** Beside the link at the row's right end: a count or an action. */
  trailing?: React.ReactNode;
  /** Indented under the row above, with no icon (the rail still shows it). */
  nested?: boolean;
  /** Muted text after the name, e.g. a messaging channel's status. */
  note?: string;
}) {
  const active =
    item.customIsActive?.(pathname, searchParams) ??
    pathname.startsWith(item.url);
  const dotVisible = !!item.dotKey && !!unseenDotKeys?.has(item.dotKey);
  return (
    <KitNavRow
      icon={item.icon}
      iconClassName={item.iconClassName}
      label={item.title}
      tooltip={item.tooltipLabel}
      href={item.url}
      data-testid={item.testId}
      active={active}
      nested={nested}
      opensList={item.opensList}
      note={note ?? (item.beta ? (item.badgeLabel ?? "New") : undefined)}
      noteTooltip={item.beta ? item.badgeTooltip : undefined}
      trailing={trailing}
      onClick={() => {
        if (item.dotKey) onDotItemVisit?.(item.dotKey);
      }}
      adornment={
        item.dotKey ? (
          <OnboardingDot
            visible={dotVisible}
            // Expanded rows align with their label and clear count badges
            // and "Beta".
            // Collapsed rows pin the nudge to the icon's upper-right corner;
            // inset positioning keeps it stable during the scale animation.
            className={cn(
              "absolute inset-y-0 my-auto group-has-data-[sidebar=menu-action]/menu-item:right-8 group-data-[collapsible=icon]:inset-y-auto group-data-[collapsible=icon]:right-1 group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:my-0 group-data-[collapsible=icon]:ring-2 group-data-[collapsible=icon]:ring-sidebar",
              item.beta ? "right-10" : "right-2",
            )}
          />
        ) : undefined
      }
    />
  );
}

/**
 * Sidebar links opt out of viewport prefetch to avoid fetching every visible
 * sidebar route when the app shell mounts. Hover/focus prefetch keeps
 * intentional navigation fast without competing with initial page API
 * requests.
 */
export function SidebarPrefetchLink(
  props: Omit<React.ComponentProps<typeof IntentPrefetchLink>, "onPrefetch">,
) {
  const queryClient = useQueryClient();

  return (
    <IntentPrefetchLink
      {...props}
      onPrefetch={(href) => {
        // Route prefetch doesn't mount client query hooks. Start the matching
        // first page alongside it, not after the destination's JavaScript loads.
        if (href === "/apps") void prefetchApps(queryClient);
        // The route prefetch stops at the Agents page's loading boundary;
        // load its code as well.
        if (href === "/agents") preloadAgentsPage();
        // The registry's payload carries no data on a client navigation, so
        // its first page is fetched here, once.
        if (isRegistryHref(href)) void prefetchMcpRegistry(queryClient, href);
      }}
    />
  );
}

/** A click that follows the link here, not in a new tab or window. */
export function isPlainClick(event: React.MouseEvent) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function isRegistryHref(href: unknown): href is string {
  return (
    typeof href === "string" &&
    (href === "/mcp/registry" || href.startsWith("/mcp/registry?"))
  );
}
