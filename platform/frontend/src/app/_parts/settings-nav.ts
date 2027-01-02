import {
  AppWindow,
  Bot,
  Boxes,
  Building2,
  ChartNoAxesColumn,
  Database,
  FolderKanban,
  Library,
  type LucideIcon,
  MessagesSquare,
  Moon,
  Route,
  ScrollText,
  Server,
  Shield,
  Sparkles,
  Users,
} from "lucide-react";

/**
 * The sidebar's All settings list. A row stands for one page, or for
 * several that belong together: those show indented under it while one of them
 * is open, or always in an `alwaysOpen` group. Names, icons and permissions of
 * the pages themselves are in `settings-tabs`.
 */
export interface SettingsNavRow {
  label: string;
  icon: LucideIcon;
  /**
   * What is there, in a few words, for the Settings overview. Left out in an
   * `alwaysOpen` group, whose pages are listed there one by one.
   */
  summary?: string;
  /** The row's pages; it opens the first one the reader may see. */
  pages: string[];
}

export const SETTINGS_NAV_GROUPS: {
  label: string;
  /** Every row lists its pages, open or not. */
  alwaysOpen?: boolean;
  rows: SettingsNavRow[];
}[] = [
  {
    label: "Registries",
    rows: [
      {
        label: "Agents",
        icon: Bot,
        summary: "Every agent, default model and browser",
        pages: ["/registries/agents", "/settings/agents"],
      },
      {
        label: "Skills",
        icon: Sparkles,
        summary: "Every skill, and how skills are added",
        pages: ["/registries/skills", "/settings/skills"],
      },
      {
        label: "MCPs",
        icon: Route,
        summary: "Every MCP server, and how servers are run",
        pages: ["/registries/mcp", "/settings/mcp"],
      },
      {
        label: "Projects",
        icon: FolderKanban,
        summary: "Every project",
        pages: ["/registries/projects"],
      },
      {
        label: "Apps",
        icon: AppWindow,
        summary: "Every app",
        pages: ["/registries/apps"],
      },
      {
        label: "Guardrails",
        icon: Shield,
        summary: "The tool-call policy, and how it is enforced",
        pages: ["/openappa", "/settings/guardrails"],
      },
      {
        label: "Knowledge",
        icon: Library,
        summary: "Knowledge bases and search defaults",
        pages: ["/knowledge/knowledge-bases", "/settings/knowledge"],
      },
    ],
  },
  {
    label: "System",
    rows: [
      {
        label: "Models",
        icon: Boxes,
        summary: "Model providers and LLM Proxy access",
        pages: ["/settings/llm"],
      },
      {
        label: "Runtimes",
        icon: Server,
        summary: "Where agents run",
        pages: ["/settings/agents/runtimes"],
      },
      {
        label: "Dreamer",
        icon: Moon,
        summary: "What Dreamer reviews and when",
        pages: ["/nocturne?tab=settings"],
      },
      {
        label: "Audit logs",
        icon: ScrollText,
        summary: "Changes, model requests and tool calls",
        pages: ["/audit/logs", "/llm/logs", "/mcp/logs", "/consults/logs"],
      },
      {
        label: "Usage",
        icon: ChartNoAxesColumn,
        summary: "Spend, adoption and activity",
        pages: ["/usage"],
      },
      {
        label: "Messaging channels",
        icon: MessagesSquare,
        summary: "Chat apps where agents answer",
        pages: ["/settings/messaging-channels"],
      },
    ],
  },
  {
    label: "Workspace",
    alwaysOpen: true,
    rows: [
      {
        label: "General",
        icon: Building2,
        pages: [
          "/settings/appearance/branding",
          "/settings/appearance/other",
          "/settings/appearance/chat",
          "/settings/connection",
          "/settings/apps",
        ],
      },
      {
        label: "People and access",
        icon: Users,
        pages: [
          "/settings/users",
          "/settings/teams",
          "/settings/roles",
          "/settings/identity-providers",
          "/settings/auth",
          "/settings/service-accounts",
          "/settings/oauth-clients",
        ],
      },
      {
        label: "Infrastructure",
        icon: Database,
        pages: [
          "/settings/environments",
          "/settings/files",
          "/settings/credentials",
          "/settings/secrets",
          "/settings/blob-providers",
        ],
      },
    ],
  },
];
