import {
  ArrowRightLeft,
  Bot,
  ChartNoAxesColumn,
  Coins,
  FileText,
  MessageCircle,
  MonitorSmartphone,
  Moon,
  Network,
  Repeat,
  Route,
  Settings,
  Shield,
  Sparkles,
  UserPlus,
  Waypoints,
} from "lucide-react";
import {
  chatsNavItems,
  contentNavGroups,
  type NavGroup,
  type NavItem,
} from "@/app/_parts/studio-nav";

/**
 * The sidebar's rows, for the cloud app and for the local app. The search
 * palette lists every page (`studio-nav`), the ones without a row included.
 */

/** Pages that are planned but not built: they open a placeholder. */
export const PLACEHOLDER_PAGES = {
  handOffs: {
    title: "Hand-offs",
    url: "/next/hand-offs",
    icon: ArrowRightLeft,
  },
  recurrentTasks: {
    title: "Recurrent tasks",
    url: "/next/recurrent-tasks",
    icon: Repeat,
  },
  tokenSaving: {
    title: "Token saving",
    url: "/next/token-saving",
    icon: Coins,
  },
  agentsMd: { title: "AGENTS.md", url: "/next/agents-md", icon: FileText },
} satisfies Record<string, NavItem>;

export const DEPLOY_FOR_TEAM_ITEM: NavItem = {
  title: "Deploy for my team",
  url: "/deploy-for-my-team",
  icon: UserPlus,
};

export const WORKSPACE_SETTINGS_ITEM = {
  title: "All settings",
  icon: Settings,
};

export const mainNavGroups: NavGroup[] = [
  {
    id: "main",
    items: [
      row("Dreamer", "/nocturne", Moon),
      placeholderRow(PLACEHOLDER_PAGES.handOffs),
      placeholderRow(PLACEHOLDER_PAGES.recurrentTasks),
      placeholderRow(PLACEHOLDER_PAGES.tokenSaving),
      row("Usage", "/usage", ChartNoAxesColumn),
      { ...row("Chat", "/chat", MessageCircle), opensList: true },
    ],
  },
  {
    id: "ai-assets",
    label: "My assets",
    items: [
      row("Agents", "/agents", Bot),
      row("Skills & Prompts", "/skills", Sparkles),
      {
        ...row("MCPs", "/mcp/registry", Route),
        dotKey: "nav:mcp-registry",
        countBadge: studioItem("/mcp/registry").countBadge,
      },
      placeholderRow(PLACEHOLDER_PAGES.agentsMd),
    ],
  },
  {
    id: "safety",
    label: "Safety",
    items: [
      {
        ...row("Guardrails", "/openappa", Shield),
        permissionUrls: studioItem("/openappa").permissionUrls,
        dotKey: "nav:guardrails",
      },
    ],
  },
  {
    id: "connect",
    label: "Connect",
    items: [
      {
        ...row("Devices", "/connection", MonitorSmartphone),
        dotKey: "nav:connect",
      },
      row("LLM Proxy", "/llm/proxy", Network),
      // LLM Proxy's own pages, shown under it while one of them is open.
      ...contentNavGroups.flatMap((group) =>
        group.items.filter((item) => item.nested),
      ),
      row("MCP Gateway", "/mcp/gateways", Waypoints),
    ],
  },
];

/** Rows above the chat history: what a chat works with. */
export const chatNavItems: NavItem[] = [
  ...chatsNavItems.filter(
    (item) => item.url === "/projects" || item.url === "/apps",
  ),
  row("Skills & Prompts", "/skills", Sparkles),
];

/**
 * Whether the reader has only chat: every other row they see is one that is
 * open to everyone.
 */
export function hasOnlyChat(groups: NavGroup[]): boolean {
  return groups
    .flatMap((group) => group.items)
    .every((item) => OPEN_TO_EVERYONE.includes(item.url));
}

/**
 * The local app's rows. It serves Nocturne only, so the other rows open a
 * placeholder at their own address.
 */
export const localNavGroups: NavGroup[] = [
  {
    id: "main",
    items: [
      row("Dreamer", "/nocturne", Moon),
      localRow(PLACEHOLDER_PAGES.handOffs),
      localRow(PLACEHOLDER_PAGES.recurrentTasks),
      localRow(PLACEHOLDER_PAGES.tokenSaving),
    ],
  },
  {
    id: "ai-assets",
    label: "My assets",
    items: [
      row("Agents", "/agents", Bot),
      row("Skills & Prompts", "/skills", Sparkles),
      row("MCPs", "/mcp/registry", Route),
      localRow(PLACEHOLDER_PAGES.agentsMd),
    ],
  },
  {
    id: "safety",
    label: "Safety",
    items: [row("Guardrails", "/openappa", Shield)],
  },
];

// === Internal helpers

const OPEN_TO_EVERYONE = [
  "/nocturne",
  "/chat",
  ...Object.values(PLACEHOLDER_PAGES).map((page) => page.url),
];

/** A row that is current on its page and the pages under it. */
function row(title: string, url: string, icon: NavItem["icon"]): NavItem {
  return {
    title,
    url,
    icon,
    customIsActive: (pathname) =>
      pathname === url || pathname.startsWith(`${url}/`),
  };
}

/** The sidebar reads a `/next` page's path without its prefix. */
function placeholderRow(item: NavItem): NavItem {
  return {
    ...item,
    customIsActive: (pathname) => pathname === withoutNext(item.url),
  };
}

function localRow(item: NavItem): NavItem {
  return row(item.title, withoutNext(item.url), item.icon);
}

function withoutNext(url: string) {
  return url.replace(/^\/next/, "");
}

function studioItem(url: string): NavItem {
  const item = contentNavGroups
    .flatMap((group) => group.items)
    .find((candidate) => candidate.url === url);
  if (!item) throw new Error(`No studio page at ${url}`);
  return item;
}
