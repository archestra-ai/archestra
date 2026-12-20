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
      },
      {
        label: "Appearance",
        href: "/settings/appearance/other",
        Icon: Palette,
        tab: "/settings/appearance",
      },
      row("Auth", "/settings/auth", Lock),
      row("Service accounts", "/settings/service-accounts", Bot),
      row("OAuth clients", "/settings/oauth-clients", ShieldUser),
      row("Users", "/settings/users", Users),
      row("Teams", "/settings/teams", UsersRound),
      row("Roles", "/settings/roles", UserCog),
      {
        ...row(
          "Identity providers",
          "/settings/identity-providers",
          Fingerprint,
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
      },
      row("Connect page", "/settings/connection", Cable),
      row("Apps", "/settings/apps", AppWindow),
      {
        ...row(
          "Messaging channels",
          "/settings/messaging-channels",
          MessagesSquare,
        ),
        subPages: "messaging-channels",
      },
    ],
  },
  {
    label: "Platform",
    rows: [
      {
        ...row("Agents", "/settings/agents", MessageSquare),
        subPages: "agents",
      },
      row("Guardrails", "/settings/guardrails", OpenAppaIcon),
      row("LLM", "/settings/llm", Brain),
      row("MCP", "/settings/mcp", Plug),
      row("Skills", "/settings/skills", BookOpen),
      row("Knowledge", "/settings/knowledge", Library),
      row("Files", "/settings/files", FolderOpen),
      row("Credentials", "/settings/credentials", KeyRound),
      row("Secrets", "/settings/secrets", KeyRound),
      row("Environments", "/settings/environments", Boxes),
      row("Blob providers", "/settings/blob-providers", HardDrive),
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

function row(label: string, href: string, Icon: SettingsIcon) {
  return { label, href, Icon, tab: href };
}
