import {
  AppWindow,
  Bot,
  Boxes,
  CircleDollarSign,
  Container,
  Gauge,
  Library,
  type LucideIcon,
  MessageSquare,
  MessagesSquare,
  Network,
  Puzzle,
  Route,
  Sparkles,
  UserCog,
  Waypoints,
} from "lucide-react";
import type React from "react";
import { ConnectNavIcon } from "@/app/_parts/connect-nav-icon";
import {
  isNavItemPermitted,
  type NavItem,
  withLandingUrl,
} from "@/app/_parts/studio-nav";
import { NocturneSpinningIcon } from "@/components/nocturne-icon";
import { OpenAppaIcon } from "@/components/openappa-icon";

/** One thing Archestra does, and the page where it is set up. */
export type StudioOverviewRow = {
  label: string;
  href: string;
  Icon: LucideIcon | React.ComponentType<React.SVGProps<SVGSVGElement>>;
  /** What it does, in at most about ten words. */
  summary: string;
};

export type StudioOverviewGroup = {
  label: string;
  rows: StudioOverviewRow[];
};

/**
 * What Archestra is, as the Studio Overview lists it: grouped by the job,
 * in the order a team takes them up. Each row opens the page where that
 * part is set up.
 */
export const STUDIO_OVERVIEW_GROUPS: Array<{
  label: string;
  rows: Array<StudioOverviewRow & { permissionUrls?: string[] }>;
}> = [
  {
    label: "Connect",
    rows: [
      {
        label: "LLM Proxy",
        href: "/llm/proxy",
        Icon: Network,
        summary: "Apps and agents call any model through one URL",
      },
      {
        label: "MCP Gateways",
        href: "/mcp/gateways",
        Icon: Waypoints,
        summary: "One endpoint that gives agents their tools",
      },
      {
        label: "MCP Registry",
        href: "/mcp/registry",
        Icon: Route,
        summary: "MCP servers Archestra runs, hosts and governs",
      },
      {
        label: "Connect",
        href: "/connection",
        Icon: ConnectNavIcon,
        summary: "Claude Code, Codex and others on people's computers",
      },
    ],
  },
  {
    label: "Build",
    rows: [
      {
        label: "Agents",
        href: "/agents",
        Icon: Bot,
        summary: "Agents with their own prompt, tools and model",
      },
      {
        label: "Skills",
        href: "/skills",
        Icon: Sparkles,
        summary: "Instructions agents load when a task needs them",
      },
      {
        label: "Plugins",
        href: "/plugins",
        Icon: Puzzle,
        summary: "Skills and hooks installed on people's coding agents",
      },
      {
        label: "Apps",
        href: "/apps",
        Icon: AppWindow,
        summary: "Interactive apps that open inside chat",
      },
      {
        label: "Knowledge Base",
        href: "/knowledge/knowledge-bases",
        Icon: Library,
        summary: "Company documents agents search and cite",
      },
    ],
  },
  {
    label: "Run",
    rows: [
      {
        label: "Model providers",
        href: "/llm/model-providers",
        Icon: Boxes,
        summary: "Provider keys and the models chat can use",
        permissionUrls: ["/llm/model-providers", "/llm/models"],
      },
      {
        label: "Agent runtime",
        href: "/settings/agents",
        Icon: Container,
        summary: "Where agents run: sandboxes, browser and runtimes",
      },
      {
        label: "Messaging channels",
        href: "/settings/messaging-channels",
        Icon: MessageSquare,
        summary: "Agents in Slack, Microsoft Teams and email",
      },
    ],
  },
  {
    label: "Control",
    rows: [
      {
        label: "Guardrails",
        href: "/openappa",
        Icon: OpenAppaIcon,
        summary: "The policy every tool call is checked against",
        permissionUrls: ["/openappa", "/openappa/policy"],
      },
      {
        label: "Cost management",
        href: "/llm/limits",
        Icon: Gauge,
        summary: "Spend limits for teams, keys and agents",
        permissionUrls: ["/llm/limits", "/llm/cost-exports"],
      },
      {
        label: "Roles",
        href: "/settings/roles",
        Icon: UserCog,
        summary: "Who may use and change each part",
      },
    ],
  },
  {
    label: "Observe",
    rows: [
      {
        label: "Usage",
        href: "/usage",
        Icon: CircleDollarSign,
        summary: "Tokens and cost by team, agent and model",
      },
      {
        label: "Logs",
        href: "/llm/logs",
        Icon: MessagesSquare,
        summary: "Every model and tool call, as it happened",
      },
      {
        label: "Nocturne",
        href: "/dreamer",
        Icon: NocturneSpinningIcon,
        summary: "Rule and skill changes found in coding sessions",
      },
    ],
  },
];

/**
 * The groups with the rows the reader may open, each going straight to the
 * first page they may see. Empty groups are dropped.
 */
export function visibleStudioOverviewGroups(
  permissionMap: Record<string, boolean>,
  options: { showConnect: boolean },
): StudioOverviewGroup[] {
  return STUDIO_OVERVIEW_GROUPS.map((group) => ({
    label: group.label,
    rows: group.rows
      .filter((row) => row.href !== "/connection" || options.showConnect)
      .filter((row) => isNavItemPermitted(asNavItem(row), permissionMap))
      .map(({ permissionUrls: _, ...row }) => ({
        ...row,
        href: withLandingUrl(asNavItem(row), permissionMap).url,
      })),
  })).filter((group) => group.rows.length > 0);
}

function asNavItem(
  row: StudioOverviewRow & { permissionUrls?: string[] },
): NavItem {
  return {
    title: row.label,
    url: row.href,
    icon: row.Icon,
    permissionUrls: row.permissionUrls,
  };
}
