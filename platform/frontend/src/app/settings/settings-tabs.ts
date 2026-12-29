import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import {
  AppWindow,
  BookOpen,
  Bot,
  Boxes,
  Brain,
  Cable,
  Fingerprint,
  FolderOpen,
  HardDrive,
  KeyRound,
  Library,
  Lock,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  Palette,
  Plug,
  ShieldUser,
  Type,
  UserCog,
  Users,
  UsersRound,
} from "lucide-react";
import { OpenAppaIcon } from "@/components/openappa-icon";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useSecretsType } from "@/lib/secrets.query";

type SettingsIcon = typeof Palette;

/** A row of the sidebar's Settings list. */
export interface SettingsSidebarRow {
  label: string;
  href: string;
  Icon: SettingsIcon;
  /**
   * The settings tab whose permission gates the row. Branding, Appearance and
   * Chat are three pages of one tab (`/settings/appearance`).
   */
  tab: string;
  /** What the page sets, in a few words, for the Settings overview. */
  summary: string;
  /** Pages shown indented under the row while one of them is open. */
  subPages?: "agents" | "identity-providers" | "messaging-channels";
}

export interface SettingsSidebarGroup {
  label: string;
  rows: SettingsSidebarRow[];
}

/**
 * Every settings page, grouped as the sidebar lists them. Each tab of
 * `useSettingsTabs` has at least one row here (`settings-tabs.test.tsx`
 * checks), so moving the list into the sidebar loses no page.
 */
export const SETTINGS_SIDEBAR_GROUPS: SettingsSidebarGroup[] = [
  {
    label: "Organization",
    rows: [
      {
        label: "Branding",
        href: "/settings/appearance/branding",
        Icon: Type,
        tab: "/settings/appearance",
        summary: "Name, logos and color theme",
      },
      {
        label: "Appearance",
        href: "/settings/appearance/other",
        Icon: Palette,
        tab: "/settings/appearance",
        summary: "Onboarding guide and site announcement",
      },
      row(
        "Auth",
        "/settings/auth",
        Lock,
        "Sessions, tokens, two-factor and default roles",
      ),
      row(
        "Service accounts",
        "/settings/service-accounts",
        Bot,
        "Identities for automation, with their own keys",
      ),
      row(
        "OAuth clients",
        "/settings/oauth-clients",
        ShieldUser,
        "Apps that call the gateways and proxy",
      ),
    ],
  },
  {
    label: "People",
    rows: [
      row(
        "Users",
        "/settings/users",
        Users,
        "People, their roles and invitations",
      ),
      row(
        "Teams",
        "/settings/teams",
        UsersRound,
        "Groups of people that share access",
      ),
      row(
        "Roles",
        "/settings/roles",
        UserCog,
        "Custom roles and their permissions",
      ),
      {
        ...row(
          "Identity providers",
          "/settings/identity-providers",
          Fingerprint,
          "Single sign-on and workload identity",
        ),
        subPages: "identity-providers",
      },
    ],
  },
  {
    label: "Chat and apps",
    rows: [
      {
        label: "Chat",
        href: "/settings/appearance/chat",
        Icon: MessageCircle,
        tab: "/settings/appearance",
        summary: "Prompts, links and support message in chat",
      },
      row(
        "Connect page",
        "/settings/connection",
        Cable,
        "Clients and defaults the Connect page offers",
      ),
      row(
        "Apps",
        "/settings/apps",
        AppWindow,
        "How apps behave when agents make them",
      ),
      {
        ...row(
          "Messaging channels",
          "/settings/messaging-channels",
          MessagesSquare,
          "Chat apps where agents answer",
        ),
        subPages: "messaging-channels",
      },
    ],
  },
  {
    label: "Platform",
    rows: [
      {
        ...row(
          "Agents",
          "/settings/agents",
          MessageSquare,
          "Default model and agent, browser, runtimes",
        ),
        subPages: "agents",
      },
      row(
        "Guardrails",
        "/settings/guardrails",
        OpenAppaIcon,
        "How the tool-call policy is enforced",
      ),
      row(
        "LLM",
        "/settings/llm",
        Brain,
        "Model providers and LLM Proxy access",
      ),
      row("MCP", "/settings/mcp", Plug, "How MCP servers are added and run"),
      row(
        "Skills",
        "/settings/skills",
        BookOpen,
        "How skills are found and added",
      ),
      row(
        "Knowledge",
        "/settings/knowledge",
        Library,
        "Embedding, reranking and search defaults",
      ),
    ],
  },
  {
    label: "Infrastructure",
    rows: [
      row(
        "Files",
        "/settings/files",
        FolderOpen,
        "Uploads in chat and where files are stored",
      ),
      row(
        "Credentials",
        "/settings/credentials",
        KeyRound,
        "Saved credentials for agents, servers and skills",
      ),
      row(
        "Secrets",
        "/settings/secrets",
        KeyRound,
        "Organization secrets in Vault",
      ),
      row(
        "Environments",
        "/settings/environments",
        Boxes,
        "Namespaces, network egress and access",
      ),
      row(
        "Blob providers",
        "/settings/blob-providers",
        HardDrive,
        "Buckets for exports and archived logs",
      ),
    ],
  },
];

/**
 * The sidebar's Settings groups, with the rows the reader may open: the same
 * gates as `useSettingsTabs` (permissions, Guardrails on, Secrets on Vault).
 * Empty groups are left out.
 */
export function useSettingsSidebarGroups({
  enabled = true,
}: {
  enabled?: boolean;
} = {}): SettingsSidebarGroup[] {
  const tabs = useSettingsTabs({ enabled });
  const permitted = new Set(tabs.map((tab) => tab.href));
  return SETTINGS_SIDEBAR_GROUPS.map((group) => ({
    ...group,
    rows: group.rows.filter((r) => permitted.has(r.tab)),
  })).filter((group) => group.rows.length > 0);
}

/**
 * The sidebar row a settings path selects: the longest matching href, so a
 * record page (`/settings/roles/<id>`) keeps its list lit. The appearance
 * landing page opens Branding.
 */
export function activeSettingsRowHref(
  pathname: string,
  rows: { href: string }[],
): string {
  const path =
    pathname === "/settings/appearance"
      ? "/settings/appearance/branding"
      : pathname;
  return resolveSettingsSection(path, rows);
}

/** `enabled: false` skips the secrets-type lookup until the tabs are shown. */
export function useSettingsTabs({
  enabled = true,
}: {
  enabled?: boolean;
} = {}) {
  const permissionMap = usePermissionMap(requiredPagePermissionsMap);
  const { data: secretsType } = useSecretsType({ enabled });
  const openappaEnabled = useFeature("openappaEnabled");
  return [
    ...(permissionMap?.["/settings/appearance"]
      ? [{ label: "Appearance", href: "/settings/appearance", Icon: Palette }]
      : []),
    ...(permissionMap?.["/settings/auth"]
      ? [{ label: "Auth", href: "/settings/auth", Icon: Lock }]
      : []),
    ...(permissionMap?.["/settings/service-accounts"]
      ? [
          {
            label: "Service accounts",
            href: "/settings/service-accounts",
            Icon: Bot,
          },
        ]
      : []),
    ...(permissionMap?.["/settings/oauth-clients"]
      ? [
          {
            label: "OAuth clients",
            href: "/settings/oauth-clients",
            Icon: ShieldUser,
          },
        ]
      : []),
    ...(permissionMap?.["/settings/agents"]
      ? [{ label: "Agents", href: "/settings/agents", Icon: MessageSquare }]
      : []),
    ...(openappaEnabled && permissionMap?.["/settings/guardrails"]
      ? [
          {
            label: "Guardrails",
            href: "/settings/guardrails",
            Icon: OpenAppaIcon,
          },
        ]
      : []),
    ...(permissionMap?.["/settings/messaging-channels"]
      ? [
          {
            label: "Messaging channels",
            href: "/settings/messaging-channels",
            Icon: MessagesSquare,
          },
        ]
      : []),
    ...(permissionMap?.["/settings/llm"]
      ? [{ label: "LLM", href: "/settings/llm", Icon: Brain }]
      : []),
    ...(permissionMap?.["/settings/mcp"]
      ? [{ label: "MCP", href: "/settings/mcp", Icon: Plug }]
      : []),
    ...(permissionMap?.["/settings/connection"]
      ? [{ label: "Connect page", href: "/settings/connection", Icon: Cable }]
      : []),
    ...(permissionMap?.["/settings/apps"]
      ? [{ label: "Apps", href: "/settings/apps", Icon: AppWindow }]
      : []),
    ...(permissionMap?.["/settings/skills"]
      ? [{ label: "Skills", href: "/settings/skills", Icon: BookOpen }]
      : []),
    ...(permissionMap?.["/settings/knowledge"]
      ? [{ label: "Knowledge", href: "/settings/knowledge", Icon: Library }]
      : []),
    ...(permissionMap?.["/settings/files"]
      ? [{ label: "Files", href: "/settings/files", Icon: FolderOpen }]
      : []),
    ...(permissionMap?.["/settings/environments"]
      ? [{ label: "Environments", href: "/settings/environments", Icon: Boxes }]
      : []),
    ...(permissionMap?.["/settings/users"]
      ? [{ label: "Users", href: "/settings/users", Icon: Users }]
      : []),
    ...(permissionMap?.["/settings/teams"]
      ? [{ label: "Teams", href: "/settings/teams", Icon: UsersRound }]
      : []),
    ...(permissionMap?.["/settings/roles"]
      ? [{ label: "Roles", href: "/settings/roles", Icon: UserCog }]
      : []),
    ...(permissionMap?.["/settings/credentials"]
      ? [
          {
            label: "Credentials",
            href: "/settings/credentials",
            Icon: KeyRound,
          },
        ]
      : []),
    ...(permissionMap?.["/settings/blob-providers"]
      ? [
          {
            label: "Blob providers",
            href: "/settings/blob-providers",
            Icon: HardDrive,
          },
        ]
      : []),
    // Always render the Identity Providers tab when the user has the
    // permission — the destination page handles dimming when the enterprise
    // license is inactive, no need to gate the nav entry as well.
    ...(permissionMap?.["/settings/identity-providers"]
      ? [
          {
            label: "Identity providers",
            href: "/settings/identity-providers",
            Icon: Fingerprint,
          },
        ]
      : []),
    ...(secretsType?.type === "Vault" && permissionMap?.["/settings/secrets"]
      ? [{ label: "Secrets", href: "/settings/secrets", Icon: KeyRound }]
      : []),
  ];
}

/**
 * The settings entry a path belongs to. A detail route like
 * `/settings/service-accounts/<id>` has to keep its parent lit, so the longest
 * matching href wins rather than the first.
 */
export function resolveSettingsSection(
  pathname: string,
  tabs: { href: string }[],
): string {
  return (
    [...tabs]
      .sort((a, b) => b.href.length - a.href.length)
      .find(({ href }) => pathname === href || pathname.startsWith(`${href}/`))
      ?.href ?? ""
  );
}

function row(
  label: string,
  href: string,
  Icon: SettingsIcon,
  summary: string,
): SettingsSidebarRow {
  return { label, href, Icon, tab: href, summary };
}
