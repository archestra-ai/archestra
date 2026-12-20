import type { Permissions } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_TAB_HREFS } from "@/app/_parts/settings-navigation";
import { authClient } from "@/lib/clients/auth/auth-client";
import { APPEARANCE_PAGES } from "./appearance/_parts/appearance-pages";
import {
  activeSettingsRowHref,
  resolveSettingsSection,
  SETTINGS_SIDEBAR_GROUPS,
  useSettingsSidebarGroups,
  useSettingsTabs,
} from "./settings-tabs";

vi.mock("@/lib/clients/auth/auth-client");

let mockPermissions: Permissions = {};
/** The signed-in actor's per-object grants, as GET /api/resource-permissions returns them. */
let mockCapabilities: unknown[] = [];

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getUserPermissions: vi.fn(() => Promise.resolve({ data: mockPermissions })),
  getScopedCapabilities: vi.fn(() =>
    Promise.resolve({ data: mockCapabilities }),
  ),
  getSecretsType: vi.fn(() => Promise.resolve({ data: { type: "DB" } })),
}));

let mockSecretsType = "DB";
let mockAgentRuntimeEnabled = false;
let mockOpenAppaEnabled = false;

vi.mock("@/lib/secrets.query", () => ({
  useSecretsType: vi.fn(() => ({
    data: { type: mockSecretsType },
  })),
}));

vi.mock("@/lib/config/config.query", () => ({
  useFeature: vi.fn((feature: string) => {
    if (feature === "agentRuntime") return mockAgentRuntimeEnabled;
    if (feature === "openappaEnabled") return mockOpenAppaEnabled;
    return false;
  }),
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPermissions = {};
  mockCapabilities = [];
  mockSecretsType = "DB";
  mockAgentRuntimeEnabled = false;
  mockOpenAppaEnabled = false;

  vi.mocked(authClient.getSession).mockResolvedValue({
    data: {
      user: { id: "test-user", email: "test@example.com" },
      session: { id: "test-session" },
    },
  } as Awaited<ReturnType<typeof authClient.getSession>>);
});

function getTabLabels(tabs: Array<{ label: string }>) {
  return tabs.map((t) => t.label);
}

describe("useSettingsTabs", () => {
  it("shows no tabs without permissions", async () => {
    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(getTabLabels(result.current)).toEqual([]);
    });
  });

  it("shows admin tabs when user has all permissions", async () => {
    mockPermissions = {
      member: ["read"],
      team: ["read"],
      ac: ["read"],
      organizationSettings: ["read"],
      serviceAccount: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Service accounts");
      expect(labels).toContain("Agents");
      expect(labels).toContain("LLM");
      expect(labels).toContain("Users");
      expect(labels).toContain("Teams");
      expect(labels).toContain("Roles");
      expect(labels).toContain("Appearance");
      expect(labels).toContain("Auth");
    });
  });

  it("opens every organization settings tab with organizationSettings:read alone", async () => {
    mockPermissions = {
      organizationSettings: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      for (const label of [
        "Agents",
        "LLM",
        "Messaging channels",
        "Appearance",
        "Auth",
      ]) {
        expect(labels).toContain(label);
      }
    });
  });

  it("shows Service Accounts tab when user has serviceAccount:read permission", async () => {
    mockPermissions = {
      serviceAccount: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Service accounts");
    });
  });

  it("shows Service Accounts tab for someone granted a single account", async () => {
    // The tab asks for the `serviceAccount:read` role action, which a
    // per-object grantee does not hold — after the cutover that action decides
    // nothing on its own. A grant on one account is what opens the tab, or the
    // person is granted an account and then cannot navigate to it.
    mockPermissions = {};
    mockCapabilities = [
      {
        organizationId: "org-1",
        resource: "serviceAccount",
        scope: "11111111-1111-4111-8111-111111111111",
        action: "read",
      },
    ];

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(getTabLabels(result.current)).toContain("Service accounts");
    });
  });

  it("does not show Service Accounts for a grant on some other resource", async () => {
    mockPermissions = {};
    mockCapabilities = [
      {
        organizationId: "org-1",
        resource: "agent",
        scope: "11111111-1111-4111-8111-111111111111",
        action: "read",
      },
    ];

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(getTabLabels(result.current)).not.toContain("Service accounts");
    });
  });

  it("hides LLM tab when user lacks organizationSettings:read permission", async () => {
    mockPermissions = {};

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).not.toContain("LLM");
    });
  });

  it("hides Users tab when user lacks member:read permission", async () => {
    mockPermissions = {
      team: ["read"],
      ac: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).not.toContain("Users");
      expect(labels).toContain("Teams");
      expect(labels).toContain("Roles");
    });
  });

  it("hides Roles tab when user lacks ac:read permission", async () => {
    mockPermissions = {
      member: ["read"],
      team: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Users");
      expect(labels).toContain("Teams");
      expect(labels).not.toContain("Roles");
    });
  });

  it("shows Secrets tab only when using Vault storage and user has permission", async () => {
    mockSecretsType = "Vault";
    mockPermissions = {
      organizationSettings: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Secrets");
    });
  });

  it("hides Secrets tab when using DB storage", async () => {
    mockSecretsType = "DB";
    mockPermissions = {
      organizationSettings: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).not.toContain("Secrets");
    });
  });

  it("shows Identity Providers tab when user has identityProvider:read permission", async () => {
    mockPermissions = {
      identityProvider: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Identity providers");
    });
  });

  it("hides Identity Providers tab when user lacks identityProvider:read permission", async () => {
    mockPermissions = {};

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).not.toContain("Identity providers");
    });
  });

  it("shows Credentials without the runtime flag when user has credential:read permission", async () => {
    mockPermissions = { credential: ["read"] };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Credentials");
    });
  });

  it("hides Credentials when the user lacks credential:read permission", async () => {
    mockPermissions = {};

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).not.toContain("Credentials");
    });
  });

  it("also shows Credentials when Agent Runtime is enabled", async () => {
    mockAgentRuntimeEnabled = true;
    mockPermissions = { credential: ["read"] };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toContain("Credentials");
      expect(labels).not.toContain("GitHub");
    });
  });

  it("maintains correct tab order", async () => {
    mockSecretsType = "Vault";
    mockPermissions = {
      member: ["read"],
      team: ["read"],
      ac: ["read"],
      credential: ["read"],
      identityProvider: ["read"],
      organizationSettings: ["read"],
      serviceAccount: ["read"],
    };

    const { result } = renderHook(() => useSettingsTabs(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      const labels = getTabLabels(result.current);
      expect(labels).toEqual([
        "Appearance",
        "Auth",
        "Service accounts",
        "Agents",
        "Messaging channels",
        "LLM",
        "MCP",
        "Connect page",
        "Apps",
        "Skills",
        "Knowledge",
        "Files",
        "Users",
        "Teams",
        "Roles",
        "Credentials",
        "Blob providers",
        "Identity providers",
        "Secrets",
      ]);
    });
  });
});

describe("resolveSettingsSection", () => {
  const tabs = [
    { href: "/settings/users" },
    { href: "/settings/service-accounts" },
    { href: "/settings/teams" },
  ];

  it("matches the section itself", () => {
    expect(resolveSettingsSection("/settings/users", tabs)).toBe(
      "/settings/users",
    );
  });

  it("keeps a detail route on its parent section", () => {
    expect(
      resolveSettingsSection("/settings/service-accounts/abc-123", tabs),
    ).toBe("/settings/service-accounts");
  });

  it("does not match a section that is only a name prefix", () => {
    // "/settings/team" must not light up "/settings/teams".
    expect(resolveSettingsSection("/settings/team", tabs)).toBe("");
  });

  it("returns nothing for a path outside the section list", () => {
    expect(resolveSettingsSection("/account", tabs)).toBe("");
  });
});

describe("the sidebar's settings groups", () => {
  const rows = SETTINGS_SIDEBAR_GROUPS.flatMap((group) => group.rows);

  it("list every settings page, so none is lost with the inner nav", () => {
    const gated = new Set(rows.map((row) => row.tab));
    for (const href of SETTINGS_TAB_HREFS) expect(gated).toContain(href);
    const hrefs = rows.map((row) => row.href);
    for (const page of APPEARANCE_PAGES) {
      expect(hrefs).toContain(`/settings/appearance/${page.id}`);
    }
    // One row per page.
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("group them in five groups of at most six, in sentence case", () => {
    expect(SETTINGS_SIDEBAR_GROUPS.map((group) => group.label)).toEqual([
      "Organization",
      "People",
      "Chat and apps",
      "Platform",
      "Infrastructure",
    ]);
    for (const group of SETTINGS_SIDEBAR_GROUPS) {
      expect(group.rows.length).toBeLessThanOrEqual(6);
    }
    for (const row of rows) {
      expect(row.label.slice(1)).toBe(
        row.label.slice(1).replace(/ [A-Z][a-z]/g, (m) => m.toLowerCase()),
      );
    }
  });

  it("show only the rows the reader may open", async () => {
    mockPermissions = { member: ["read"], team: ["read"] };

    const { result } = renderHook(() => useSettingsSidebarGroups(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(
        result.current.map((group) => [
          group.label,
          group.rows.map((row) => row.label),
        ]),
      ).toEqual([["People", ["Users", "Teams"]]]);
    });
  });

  it("light the row of the open page, its record pages included", () => {
    expect(activeSettingsRowHref("/settings/appearance", rows)).toBe(
      "/settings/appearance/branding",
    );
    expect(activeSettingsRowHref("/settings/appearance/other", rows)).toBe(
      "/settings/appearance/other",
    );
    expect(activeSettingsRowHref("/settings/roles/abc", rows)).toBe(
      "/settings/roles",
    );
    expect(
      activeSettingsRowHref("/settings/messaging-channels/slack", rows),
    ).toBe("/settings/messaging-channels");
  });
});
