"use client";

import {
  AppWindow,
  Bot,
  Boxes,
  CircleDollarSign,
  DoorOpen,
  FolderKanban,
  Gauge,
  Laptop,
  Layers,
  Library,
  type LucideIcon,
  MessageCircle,
  MessagesSquare,
  Network,
  Puzzle,
  Route,
  Settings,
  Shuffle,
  Sparkles,
  Waypoints,
} from "lucide-react";
import type React from "react";
import { McpRegistryAttentionBadge } from "@/components/mcp-registry-attention-badge";
import { NocturneSpinningIcon } from "@/components/nocturne-icon";
import { OpenAppaIcon } from "@/components/openappa-icon";
import type { NavDotKey } from "@/lib/onboarding/nav-onboarding";
import { GUARDRAILS_BETA_TOOLTIP } from "@/lib/openappa-maturity";
import { ConnectNavIcon } from "./connect-nav-icon";
import { getCostControlsNavigationUrl } from "./costs-navigation";
import { getModelProvidersNavigationUrl } from "./model-providers-navigation";

/**
 * What the product's navigation is, separately from any one thing that draws
 * it. The sidebar renders these as rows; the search palette turns the same
 * list into destinations you can jump to by name. It used to keep a list of
 * its own, which had drifted — "Tool Guardrails" where the sidebar said
 * "Guardrails", an entry pointing at the Microsoft Teams tab rather than
 * Messaging Channels, six pages missing outright, and no permission gating at
 * all, so it offered pages the reader could not open.
 */

const AUTO_ROUTING_URL = "/llm/auto-routing";

export interface NavSubItem {
  title: string;
  url: string;
  testId?: string;
  customIsActive?: (pathname: string, searchParams: URLSearchParams) => boolean;
}

export interface NavItem {
  title: string;
  url: string;
  icon: LucideIcon | React.ComponentType<React.SVGProps<SVGSVGElement>>;
  iconClassName?: string;
  /** Extra classes on the row itself, e.g. a destructive tint for a warning state. */
  className?: string;
  testId?: string;
  customIsActive?: (pathname: string, searchParams: URLSearchParams) => boolean;
  onClick?: () => void;
  subItems?: NavSubItem[];
  beta?: boolean;
  /** Onboarding red-dot target; shown while the user hasn't visited the item. */
  dotKey?: NavDotKey;
  /** Chip label shown when `beta` is set; defaults to "New". */
  badgeLabel?: string;
  /** Hover text for the `beta` chip, e.g. what is still unfinished. */
  badgeTooltip?: string;
  /**
   * Trailing live count, e.g. MCP servers needing attention. Rendered as a
   * sibling of the nav link rather than inside it: the badge is itself a link
   * to the filtered list, and an anchor may not contain another anchor.
   */
  countBadge?: React.ReactNode;
  /**
   * Tooltip text for the collapsed icon rail, where the group headings are
   * folded away and a row has only its own name to identify it. Set it where
   * that name is ambiguous without the heading above it — two rows both called
   * "OAuth Clients", a "Files" that could be any of several kinds. Defaults to
   * `title`.
   */
  tooltipLabel?: string;
  /**
   * Pages whose permissions gate this item, for items whose `url` isn't in
   * `requiredPagePermissionsMap` (e.g. a landing page that redirects between
   * differently-gated tabs). Visible when ANY of them is permitted; without
   * this, gating falls back to `url`.
   */
  permissionUrls?: string[];
  /**
   * One of the pages of the row above it, drawn indented under it with no
   * icon, and only while the current page is inside that row's section
   * (`isInsideLlmProxy`). The search palette still lists it as a page.
   */
  nested?: boolean;
  /** Opens a list of its own in place of the sidebar's. */
  opensList?: boolean;
}

export interface NavGroup {
  /** Stable React key, and the group's name in code regardless of its label. */
  id: string;
  /**
   * Section heading above the group's rows (12px, muted). The first group,
   * the studio's own building blocks, has none.
   */
  label?: string;
  items: NavItem[];
}

export function isNavItemPermitted(
  item: NavItem,
  permissionMap: Record<string, boolean>,
): boolean {
  if (item.permissionUrls) {
    // No `?? true` fallback here: these URLs are asserted to be in
    // requiredPagePermissionsMap (or are `/settings`, which
    // `useNavPermissionMap` adds), so a typo should hide the item, not
    // silently show it to everyone.
    return item.permissionUrls.some((url) => permissionMap[url] === true);
  }
  return permissionMap[item.url] ?? true;
}

// Items of the Chats tab (flat list above Recents)
export const chatsNavItems: NavItem[] = [
  {
    title: "New chat",
    url: "/chat",
    icon: MessageCircle,
    customIsActive: (pathname: string) => pathname === "/chat",
  },
  {
    title: "Projects",
    url: "/projects",
    icon: FolderKanban,
    customIsActive: (pathname: string) => pathname.startsWith("/projects"),
    dotKey: "nav:projects",
  },
  {
    title: "Apps",
    url: "/apps",
    icon: AppWindow,
    customIsActive: (pathname: string) => pathname === "/apps",
    beta: true,
    dotKey: "nav:apps",
    badgeLabel: "Beta",
  },
  {
    // Shown only where the deployment turns rooms on (sidebar.tsx).
    title: "Rooms",
    url: "/rooms",
    icon: DoorOpen,
    customIsActive: (pathname: string) => pathname.startsWith("/rooms"),
  },
  {
    title: "Connect",
    url: "/connection",
    icon: ConnectNavIcon,
    customIsActive: (pathname: string) => pathname.startsWith("/connection"),
    dotKey: "nav:connect",
  },
  {
    title: "My AI",
    url: "/my-ai",
    icon: Laptop,
    customIsActive: (pathname: string) => pathname.startsWith("/my-ai"),
  },
];

export const contentNavGroups: NavGroup[] = [
  {
    id: "agents",
    items: [
      {
        title: "Agents",
        url: "/agents",
        icon: Bot,
        customIsActive: (pathname: string) => pathname.startsWith("/agents"),
      },
      {
        // Directly under Agents: it is the agents' own boundary, and the
        // reader who is giving an agent tools is the one who sets it.
        // Named for what the reader does there, not for the engine behind it.
        title: "Guardrails",
        url: "/openappa",
        permissionUrls: ["/openappa", "/openappa/policy"],
        icon: OpenAppaIcon,
        customIsActive: (pathname: string) => pathname.startsWith("/openappa"),
        beta: true,
        badgeLabel: "Beta",
        badgeTooltip: GUARDRAILS_BETA_TOOLTIP,
        dotKey: "nav:guardrails",
      },
      {
        title: "Skills",
        url: "/skills",
        icon: Sparkles,
        customIsActive: (pathname: string) => pathname.startsWith("/skills"),
      },
      {
        title: "Plugins",
        url: "/plugins",
        icon: Puzzle,
        customIsActive: (pathname: string) => pathname.startsWith("/plugins"),
      },
      {
        // Knowledge Bases, Connectors and Files share a tab bar
        // (KnowledgePageLayout), so one row covers all three.
        title: "Knowledge Base",
        url: "/knowledge/knowledge-bases",
        icon: Library,
        customIsActive: (pathname: string) => pathname.startsWith("/knowledge"),
      },
    ],
  },
  {
    id: "mcp",
    label: "MCP",
    items: [
      {
        title: "MCP Registry",
        url: "/mcp/registry",
        icon: Route,
        customIsActive: (pathname: string) =>
          pathname.startsWith("/mcp/registry"),
        dotKey: "nav:mcp-registry",
        countBadge: <McpRegistryAttentionBadge />,
      },
      {
        title: "MCP Gateways",
        url: "/mcp/gateways",
        icon: Waypoints,
        customIsActive: (pathname: string) =>
          pathname.startsWith("/mcp/gateways"),
      },
    ],
  },
  {
    id: "llm",
    label: "LLM",
    items: [
      {
        // Subscriptions & API Keys and Models share a tab bar, so one row
        // covers both; `getModelProvidersNavigationUrl` opens the first one
        // the reader may see.
        title: "Model providers",
        url: "/llm/model-providers",
        icon: Boxes,
        customIsActive: (pathname: string) =>
          pathname.startsWith("/llm/model-providers") ||
          pathname.startsWith("/llm/models"),
        permissionUrls: ["/llm/model-providers", "/llm/models"],
        // The dot covers both tabs (see DOTTED_NAV_ITEMS).
        dotKey: "nav:model-providers",
      },
      {
        title: "LLM Proxy",
        url: "/llm/proxy",
        icon: Network,
        // Virtual keys live on the LLM Proxy page, so their pages select it.
        customIsActive: (pathname: string) =>
          pathname === "/llm/proxy" || pathname.startsWith("/llm/proxy/"),
      },
      {
        title: "Model pools",
        url: "/llm/model-pools",
        icon: Layers,
        customIsActive: (pathname: string) =>
          pathname.startsWith("/llm/model-pools"),
        beta: true,
        badgeLabel: "Beta",
        nested: true,
      },
      {
        title: "Auto routing",
        url: AUTO_ROUTING_URL,
        icon: Shuffle,
        customIsActive: (pathname: string) =>
          pathname.startsWith(AUTO_ROUTING_URL),
        beta: true,
        badgeLabel: "Beta",
        nested: true,
      },
      {
        // Limits and FinOps Export share a tab bar, so one row covers both;
        // `getCostControlsNavigationUrl` opens the first one the reader may
        // see.
        title: "Cost management",
        url: "/llm/limits",
        icon: Gauge,
        customIsActive: (pathname: string) =>
          pathname === "/llm/limits" ||
          pathname.startsWith("/llm/cost-exports"),
        permissionUrls: ["/llm/limits", "/llm/cost-exports"],
        nested: true,
      },
    ],
  },
  {
    // Looking back at what happened: what was used and what it cost, and
    // every event.
    id: "insights",
    label: "Insights",
    items: [
      {
        title: "Usage",
        url: "/usage",
        icon: CircleDollarSign,
        customIsActive: (pathname: string) => pathname.startsWith("/usage"),
      },
      {
        title: "Logs",
        url: "/llm/logs",
        icon: MessagesSquare,
        customIsActive: (pathname: string) =>
          pathname.startsWith("/llm/logs") ||
          pathname.startsWith("/mcp/logs") ||
          pathname.startsWith("/audit/logs") ||
          pathname.startsWith("/consults/logs"),
      },
      {
        title: "Nocturne",
        url: "/nocturne",
        icon: NocturneSpinningIcon,
        customIsActive: (pathname: string) => pathname.startsWith("/nocturne"),
      },
    ],
  },
];

/**
 * All settings as one destination, for the search palette. The sidebar
 * has its own Settings row, which lists the settings pages themselves.
 */
export const settingsNavItem: NavItem = {
  title: "Settings",
  url: "/settings",
  icon: Settings,
  // /settings is a landing page that forwards to the first permitted tab.
  // Whether the reader sees the area at all is its own rule
  // (`canSeeSettingsArea`), which the navigation permission map carries under
  // this key.
  permissionUrls: ["/settings"],
};

/** Whether the page is one of LLM Proxy's, so its sub-rows show. */
export function isInsideLlmProxy(pathname: string): boolean {
  return LLM_PROXY_PAGE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

const LLM_PROXY_PAGE_PREFIXES = [
  "/llm/proxy",
  "/llm/model-pools",
  AUTO_ROUTING_URL,
  "/llm/limits",
  "/llm/cost-exports",
];

/**
 * Rows whose first page depends on what the reader may open: they go
 * straight to it rather than through a landing page that forwards.
 */
export function withLandingUrl(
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
