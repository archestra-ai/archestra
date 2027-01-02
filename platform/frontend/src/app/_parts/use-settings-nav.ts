import { allGuardrailsUrl } from "@/app/_parts/main-nav";
import {
  SETTINGS_NAV_GROUPS,
  type SettingsNavRow,
} from "@/app/_parts/settings-nav";
import {
  type SettingsSidebarRow,
  useSettingsSidebarGroups,
} from "@/app/settings/settings-tabs";

export type SettingsPage = {
  label: string;
  /** What marks the page as open; `url` is where its link leads. */
  href: string;
  url: string;
  summary: string;
  Icon: SettingsSidebarRow["Icon"];
  subPages?: "identity-providers" | "messaging-channels";
};

/**
 * All settings as the reader may see them: the groups of
 * `SETTINGS_NAV_GROUPS`, without the pages, rows and groups closed to them.
 * The sidebar and the Settings overview both list these.
 */
export function useSettingsNav(permissionMap: Record<string, boolean>) {
  const pages = useSettingsPages(permissionMap);
  return SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    rows: group.rows
      .map((row) => ({
        ...row,
        pages: row.pages.flatMap((href) => pages.get(href) ?? []),
      }))
      .filter((row) => row.pages.length > 0),
  })).filter((group) => group.rows.length > 0);
}

// === Internal helpers

/** The pages the reader may open, by address. */
function useSettingsPages(
  permissionMap: Record<string, boolean>,
): Map<string, SettingsPage> {
  const settings = useSettingsSidebarGroups().flatMap((group) => group.rows);
  const pages: SettingsPage[] = settings.map(({ subPages, ...row }) => ({
    ...row,
    // Beside the list itself, its settings need no second name.
    label: REGISTRY_SETTINGS.includes(row.href) ? "Settings" : row.label,
    url: row.href,
    subPages: subPages === "agents" ? undefined : subPages,
  }));
  // Runtimes is a page of the agent settings, with the same readers.
  if (settings.some((row) => row.href === "/settings/agents")) {
    pages.push(pageOfRow("Runtimes", "/settings/agents/runtimes"));
  }
  if (permissionMap["/settings"]) {
    pages.push(pageOfRow("Dreamer", "/nocturne?tab=settings"));
  }
  const guardrailsUrl = allGuardrailsUrl(permissionMap);
  if (guardrailsUrl) {
    pages.push({
      ...pageOfRow("All guardrails", "/openappa"),
      url: guardrailsUrl,
    });
  }
  for (const [label, href] of [...REGISTRY_PAGES, ...SYSTEM_PAGES]) {
    if (permissionMap[href]) pages.push(pageOfRow(label, href));
  }
  return new Map(pages.map((entry) => [entry.href, entry]));
}

const REGISTRY_PAGES = [
  ["All agents", "/registries/agents"],
  ["All skills", "/registries/skills"],
  ["All MCP servers", "/registries/mcp"],
  ["All projects", "/registries/projects"],
  ["All apps", "/registries/apps"],
  ["Knowledge bases", "/knowledge/knowledge-bases"],
] as const;

const REGISTRY_SETTINGS = [
  "/settings/agents",
  "/settings/skills",
  "/settings/mcp",
  "/settings/guardrails",
  "/settings/knowledge",
];

const SYSTEM_PAGES = [
  ["Audit", "/audit/logs"],
  ["LLM Proxy", "/llm/logs"],
  ["MCP Gateway", "/mcp/logs"],
  ["Guardrails", "/consults/logs"],
  ["Usage", "/usage"],
] as const;

/** A page with the icon of the row it is listed under. */
function pageOfRow(label: string, href: string): SettingsPage {
  const row = SETTINGS_NAV_GROUPS.flatMap((group) => group.rows).find(
    (candidate: SettingsNavRow) => candidate.pages.includes(href),
  );
  if (!row) throw new Error(`No settings row lists ${href}`);
  return { label, href, url: pageUrl(href), summary: "", Icon: row.icon };
}

/** A registry was built under `/next` and has no old address to redirect. */
function pageUrl(href: string): string {
  return href.startsWith("/registries/") ? `/next${href}` : href;
}
