import { archestraApiSdk, DEFAULT_ADMIN_EMAIL } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_SIDEBAR_GROUPS,
  useSettingsSidebarGroups,
} from "@/app/settings/settings-tabs";
import {
  useDefaultCredentialsEnabled,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useChatOpsStatus } from "@/lib/chatops/chatops.query";
import { useIncomingEmailStatus } from "@/lib/chatops/incoming-email.query";
import {
  useConfig,
  useDisableBasicAuth,
  useDisableInvitations,
  useEnterpriseFeature,
} from "@/lib/config/config.query";
import { useHasAnyApiKey } from "@/lib/llm-provider-api-keys.query";
import {
  useInvitationsPaginated,
  useMembersPaginated,
} from "@/lib/member.query";
import { usePathname } from "@/lib/navigation";
import { useAppearanceSettings } from "@/lib/organization.query";
import NextSettingsOverviewPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/llm-provider-api-keys.query");
vi.mock("@/lib/member.query");
vi.mock("@/lib/chatops/chatops.query");
vi.mock("@/lib/chatops/incoming-email.query");
vi.mock("@/lib/integration-overrides", () => ({
  useMessagingChannelCatalog: () => ({ isHidden: () => false }),
}));
vi.mock("@/app/settings/settings-tabs", async (importActual) => ({
  ...(await importActual<typeof import("@/app/settings/settings-tabs")>()),
  useSettingsSidebarGroups: vi.fn(),
}));
vi.mock("@/app/_parts/use-settings-area-access", () => ({
  useNavPermissionMap: () => ({
    "/settings": true,
    "/registries/agents": true,
    "/registries/skills": true,
    "/registries/mcp": true,
    "/openappa": true,
    "/knowledge/knowledge-bases": true,
    "/audit/logs": true,
  }),
}));
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

/** What the workspace looks like; each test changes what it checks. */
let world: {
  permitted: boolean;
  email: string;
  defaultPassword: boolean;
  hasKey: boolean;
  members: number;
  invitations: number;
  enterprise: boolean;
  slackConfigured: boolean;
  appName: string | null;
};

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NextSettingsOverviewPage />
    </QueryClientProvider>,
  );
}

function setup() {
  return screen.queryByRole("region", { name: "Complete setup" });
}

describe("Settings Overview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    world = {
      permitted: true,
      email: DEFAULT_ADMIN_EMAIL,
      defaultPassword: true,
      hasKey: false,
      members: 1,
      invitations: 0,
      enterprise: false,
      slackConfigured: false,
      appName: null,
    };
    vi.mocked(usePathname).mockReturnValue("/next/settings");
    vi.mocked(useSettingsSidebarGroups).mockImplementation(
      () => SETTINGS_SIDEBAR_GROUPS,
    );
    vi.mocked(useHasPermissions).mockImplementation(
      () =>
        ({ data: world.permitted }) as unknown as ReturnType<
          typeof useHasPermissions
        >,
    );
    vi.mocked(useSession).mockImplementation(
      () =>
        ({
          data: { user: { email: world.email } },
          isPending: false,
        }) as unknown as ReturnType<typeof useSession>,
    );
    vi.mocked(useDefaultCredentialsEnabled).mockImplementation(
      () =>
        ({
          data: world.defaultPassword,
          isSuccess: true,
        }) as unknown as ReturnType<typeof useDefaultCredentialsEnabled>,
    );
    vi.mocked(useDisableBasicAuth).mockReturnValue(false);
    vi.mocked(useDisableInvitations).mockReturnValue(false);
    vi.mocked(useEnterpriseFeature).mockImplementation(() => world.enterprise);
    vi.mocked(useConfig).mockReturnValue({
      data: { features: { incomingEmail: { enabled: false } } },
    } as unknown as ReturnType<typeof useConfig>);
    vi.mocked(useHasAnyApiKey).mockImplementation(() => ({
      hasAnyApiKey: world.hasKey,
      isLoading: false,
      isLoadError: false,
      refetch: vi.fn(),
    }));
    vi.mocked(useMembersPaginated).mockImplementation(
      () =>
        ({
          isSuccess: true,
          data: { data: [], pagination: { total: world.members } },
        }) as unknown as ReturnType<typeof useMembersPaginated>,
    );
    vi.mocked(useInvitationsPaginated).mockImplementation(
      () =>
        ({
          isSuccess: true,
          data: { data: [], pagination: { total: world.invitations } },
        }) as unknown as ReturnType<typeof useInvitationsPaginated>,
    );
    vi.mocked(useChatOpsStatus).mockImplementation(
      () =>
        ({
          isSuccess: true,
          data: [{ id: "slack", configured: world.slackConfigured }],
        }) as unknown as ReturnType<typeof useChatOpsStatus>,
    );
    vi.mocked(useIncomingEmailStatus).mockReturnValue({
      isSuccess: false,
    } as unknown as ReturnType<typeof useIncomingEmailStatus>);
    vi.mocked(useAppearanceSettings).mockImplementation(
      () =>
        ({
          isSuccess: true,
          data: { appName: world.appName, logo: null, iconLogo: null },
        }) as unknown as ReturnType<typeof useAppearanceSettings>,
    );
  });

  it("lists what is left, model provider first, its first step primary", () => {
    renderPage();
    const section = setup();
    expect(section).not.toBeNull();
    const links = within(section as HTMLElement).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Add provider",
      "Change password",
      "Invite people",
      "Connect a channel",
      "Set branding",
    ]);
    expect(links[0]).toHaveAttribute("href", "/llm/model-providers");
    expect(links[0]).toHaveAttribute("data-variant", "primary");
    expect(links[1]).toHaveAttribute("data-variant", "secondary");
  });

  it("hides done steps behind Show completed", async () => {
    world.hasKey = true;
    world.invitations = 2;
    world.slackConfigured = true;
    renderPage();
    const section = setup() as HTMLElement;
    expect(
      within(section).queryByText("Add a model provider"),
    ).not.toBeInTheDocument();
    expect(within(section).queryByText("Invite your team")).toBeNull();
    // The first open step is now the primary one.
    expect(
      within(section).getByRole("link", { name: "Change password" }),
    ).toHaveAttribute("data-variant", "primary");

    await userEvent.click(
      within(section).getByRole("button", { name: "Show completed" }),
    );
    expect(within(section).getByText("Add a model provider")).toBeVisible();
    expect(within(section).getByText("Invite your team")).toBeVisible();
    expect(within(section).getAllByText("Done")).toHaveLength(3);
  });

  it("counts another member as the team invited", () => {
    world.members = 3;
    renderPage();
    expect(
      within(setup() as HTMLElement).queryByText("Invite your team"),
    ).toBeNull();
  });

  it("asks for the password change only of the seeded admin", () => {
    world.email = "someone@example.com";
    renderPage();
    expect(screen.queryByText("Change the default admin password")).toBeNull();
    expect(screen.getByText("Add a model provider")).toBeVisible();
  });

  it("counts an app name as branding set", () => {
    world.appName = "Acme";
    renderPage();
    expect(screen.queryByText("Add your name and logo")).toBeNull();
  });

  it("goes away when every step is done", () => {
    Object.assign(world, {
      hasKey: true,
      defaultPassword: false,
      members: 2,
      slackConfigured: true,
      appName: "Acme",
    });
    renderPage();
    expect(setup()).toBeNull();
    // The settings pages are still listed.
    expect(screen.getByRole("link", { name: "Branding" })).toHaveAttribute(
      "href",
      "/settings/appearance/branding",
    );
  });

  it("offers no step to a reader who cannot do any", () => {
    world.permitted = false;
    renderPage();
    expect(setup()).toBeNull();
  });

  it("asks for single sign-on when licensed and no provider is set up", async () => {
    world.enterprise = true;
    const getIdentityProviders = vi
      .spyOn(archestraApiSdk, "getIdentityProviders")
      .mockResolvedValue({ data: [] } as never);
    renderPage();
    expect(await screen.findByText("Set up single sign-on")).toBeVisible();
    expect(getIdentityProviders).toHaveBeenCalled();
    getIdentityProviders.mockRestore();
  });

  it("lists what the sidebar lists, in its groups", () => {
    renderPage();
    const section = (name: string) =>
      within(screen.getByRole("region", { name }))
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]);
    expect(section("Registries")).toEqual([
      ["Agents", "/next/registries/agents"],
      ["Skills", "/next/registries/skills"],
      ["MCPs", "/next/registries/mcp"],
      ["Guardrails", "/openappa"],
      ["Knowledge", "/knowledge/knowledge-bases"],
    ]);
    expect(section("System").map(([label]) => label)).toEqual([
      "Models",
      "Runtimes",
      "Dreamer",
      "Audit logs",
      "Messaging channels",
    ]);
    expect(section("General")[0]).toEqual([
      "Branding",
      "/settings/appearance/branding",
    ]);
    expect(section("People and access").map(([label]) => label)).toContain(
      "Service accounts",
    );
    expect(section("Infrastructure").map(([label]) => label)).toContain(
      "Environments",
    );
  });

  it("says what each entry holds", () => {
    renderPage();
    for (const name of [
      "Registries",
      "System",
      "General",
      "People and access",
      "Infrastructure",
    ]) {
      const region = screen.getByRole("region", { name });
      for (const link of within(region).getAllByRole("link")) {
        const row = link.closest('[data-slot="row-list-item"]');
        expect(row?.textContent?.length).toBeGreaterThan(
          (link.textContent?.length ?? 0) + 5,
        );
      }
    }
  });
});
