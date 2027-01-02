import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_SIDEBAR_GROUPS,
  useSettingsSidebarGroups,
} from "@/app/settings/settings-tabs";
import { useSearchParams } from "@/lib/navigation";
import { SETTINGS_NAV_GROUPS } from "./settings-nav";
import { SidebarSettingsList } from "./sidebar-settings-list";

vi.mock("@/lib/navigation");
vi.mock("@/app/settings/settings-tabs", async (importActual) => ({
  ...(await importActual<typeof import("@/app/settings/settings-tabs")>()),
  useSettingsSidebarGroups: vi.fn(),
}));
vi.mock("@/app/settings/messaging-channels/_parts/messaging-providers", () => ({
  useMessagingProviders: () => [
    {
      id: "slack",
      label: "Slack",
      href: "/settings/messaging-channels/slack",
      active: null,
    },
  ],
}));

beforeEach(() => {
  vi.mocked(useSettingsSidebarGroups).mockReturnValue(SETTINGS_SIDEBAR_GROUPS);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
});

const LOGS = {
  "/settings": true,
  "/registries/agents": true,
  "/registries/skills": true,
  "/registries/mcp": true,
  "/knowledge/knowledge-bases": true,
  "/openappa": true,
  "/audit/logs": true,
  "/llm/logs": true,
};

function renderAt(
  path: string,
  permissionMap: Record<string, boolean> = LOGS,
  collapsed = false,
) {
  const [pathname, search] = path.split("?");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(search) as ReturnType<typeof useSearchParams>,
  );
  render(
    <SidebarSettingsList
      pathname={pathname}
      permissionMap={permissionMap}
      collapsed={collapsed}
    />,
  );
}

const rows = () => screen.getAllByRole("link").map((row) => row.textContent);

const currentRow = () =>
  document.querySelector('[aria-current="page"]')?.textContent;

const TOP_ROWS = [
  "Agents",
  "Skills",
  "MCPs",
  "Guardrails",
  "Knowledge",
  "Models",
  "Runtimes",
  "Dreamer",
  "Audit logs",
  "Messaging channels",
  "General",
  "People and access",
  "Infrastructure",
];

const WORKSPACE_ROWS = SETTINGS_NAV_GROUPS.filter(
  (group) => group.label === "Workspace",
).flatMap((group) =>
  group.rows.flatMap((row) => [
    row.label,
    ...row.pages.map(
      (href) =>
        SETTINGS_SIDEBAR_GROUPS.flatMap(({ rows }) => rows).find(
          (page) => page.href === href,
        )?.label,
    ),
  ]),
);

describe("SidebarSettingsList", () => {
  it("lists one row for each subject, and always the pages of Workspace", () => {
    renderAt("/settings");
    expect(rows()).toEqual([...TOP_ROWS.slice(0, 10), ...WORKSPACE_ROWS]);
    expect(currentRow()).toBeUndefined();
  });

  it("keeps the icon rail to one icon for each closed subject", () => {
    renderAt("/settings", LOGS, true);
    expect(rows()).toEqual(TOP_ROWS);
  });

  it("finds a row for every settings page", () => {
    const listed = SETTINGS_NAV_GROUPS.flatMap((group) => group.rows).flatMap(
      (row) => row.pages,
    );
    const pages = SETTINGS_SIDEBAR_GROUPS.flatMap((group) => group.rows);
    expect(listed).toEqual(
      expect.arrayContaining(pages.map((page) => page.href)),
    );
  });

  it("lists a row's pages while one of them is open, and marks that page", () => {
    renderAt("/registries/skills");
    expect(rows()).toEqual([
      "Agents",
      "Skills",
      "All skills",
      "Settings",
      ...TOP_ROWS.slice(2, 10),
      ...WORKSPACE_ROWS,
    ]);
    expect(currentRow()).toBe("All skills");
  });

  it.each([
    ["/settings/skills", "Settings"],
    ["/registries/agents", "All agents"],
    ["/agents/agent-1", "All agents"],
    ["/mcp/registry/server-1", "All MCP servers"],
    ["/openappa/policy", "All guardrails"],
    ["/settings/guardrails", "Settings"],
    ["/settings/agents/runtimes", "Runtimes"],
    ["/nocturne?tab=settings", "Dreamer"],
    ["/llm/logs/1", "LLM Proxy"],
    ["/settings/messaging-channels", "Messaging channels"],
    ["/settings/messaging-channels/slack", "Slack"],
    ["/settings/identity-providers/workload-identity", "Workload identity"],
  ])("marks one row on %s: %s", (path, row) => {
    renderAt(path);
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(currentRow()).toBe(row);
  });

  it("opens the first page of a row that the reader may see", () => {
    renderAt("/settings", { "/llm/logs": true });
    expect(screen.getByRole("link", { name: "Audit logs" })).toHaveAttribute(
      "href",
      "/llm/logs",
    );
  });

  it("shows a member without settings the registries they can read", () => {
    renderAt("/registries/agents", { "/registries/agents": true });
    expect(screen.queryByRole("link", { name: "Dreamer" })).toBeNull();
    expect(screen.getByRole("link", { name: "All agents" })).toBeVisible();
  });

  it("leaves out logs for a reader of none", () => {
    renderAt("/settings", {});
    expect(screen.queryByRole("link", { name: "Audit logs" })).toBeNull();
  });
});
