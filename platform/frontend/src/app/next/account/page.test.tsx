import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCredentialsPage } from "@/app/_parts/use-credentials-page";
import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { usePermissionSources } from "@/lib/auth/permission-sources.query";
import {
  useEnterpriseFeature,
  usePublicConfig,
} from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useActiveMemberRole, useOrganization } from "@/lib/organization.query";
import { teamEditGrants } from "@/lib/teams/team-access.test-data";
import { useMyTeams } from "@/lib/teams/team.query";
import { useRotateUserToken, useUserToken } from "@/lib/user-token.query";
import NextAccountPage from "./page";

const updateName = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/auth/permission-sources.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/teams/team.query");
vi.mock("@/lib/user-token.query");
vi.mock("@/app/_parts/use-credentials-page", () => ({
  useCredentialsPage: vi.fn(),
}));
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("@/lib/service-account-delegation.query", () => ({
  DELEGATIONS_SECTION_ID: "acting-on-your-behalf",
  needsYou: () => false,
  useMyDelegations: () => ({ data: [] }),
  useApproveDelegation: () => ({ mutate: vi.fn(), isPending: false }),
  useRevokeDelegation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/auth/two-factor.query", () => ({
  useDisableTwoFactorMutation: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("@/lib/auth/account.query", () => ({
  useUpdateAccountNameMutation: () => ({
    mutateAsync: updateName,
    isPending: false,
  }),
  useChangeAccountPasswordMutation: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <NextAccountPage />
    </QueryClientProvider>,
  );
}

function setSearch(query: string) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>,
  );
}

describe("Personal Settings → Overview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants());
    vi.mocked(useRouter).mockReturnValue({
      replace: vi.fn(),
      push: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(usePathname).mockReturnValue("/next/account");
    setSearch("");
    vi.mocked(useCredentialsPage).mockReturnValue({
      href: "/account/credentials",
    });
    vi.mocked(useSession).mockReturnValue({
      data: {
        user: { id: "u1", name: "Ada", email: "ada@example.com" },
        session: { activeOrganizationId: "org-1" },
      },
      isPending: false,
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useAllPermissions).mockReturnValue({
      data: {},
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAllPermissions>);
    vi.mocked(usePermissionSources).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof usePermissionSources>);
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    vi.mocked(usePublicConfig).mockReturnValue({
      data: { disableBasicAuth: false },
      isLoading: false,
    } as unknown as ReturnType<typeof usePublicConfig>);
    vi.mocked(useOrganization).mockReturnValue({
      data: { requireTwoFactor: false },
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useActiveMemberRole).mockReturnValue({
      data: "member",
      isPending: false,
    } as unknown as ReturnType<typeof useActiveMemberRole>);
    vi.mocked(useMyTeams).mockReturnValue({
      data: [{ id: "t1", name: "Platform", memberCount: 1 }],
      isPending: false,
      isLoadingError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useMyTeams>);
    vi.mocked(useUserToken).mockReturnValue({
      data: { id: "tok-1", tokenStart: "arch_abc" },
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof useUserToken>);
    vi.mocked(useRotateUserToken).mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useRotateUserToken>);
    updateName.mockResolvedValue(true);
  });

  it("shows profile, sign-in and security, and access, in that order", () => {
    renderPage();

    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Profile", "Sign-in and security", "Access"]);
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada");
    expect(screen.getByText("ada@example.com")).toBeVisible();
    expect(screen.getByText("Platform")).toBeVisible();
    expect(screen.getByRole("button", { name: "Change" })).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Two-factor authentication" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Manage" })).toBeVisible();
  });

  it("has Overview, Credentials, API Keys and Sessions as tabs", () => {
    renderPage();

    const tabs = screen.getByRole("navigation", { name: "Personal Settings" });
    expect(
      Array.from(tabs.querySelectorAll("a")).map((a) => a.textContent),
    ).toEqual(["Overview", "Credentials", "API Keys", "Sessions"]);
  });

  it("leaves Credentials out for a reader who uses Settings → Credentials", () => {
    vi.mocked(useCredentialsPage).mockReturnValue({
      href: "/settings/credentials",
    });
    renderPage();

    expect(screen.queryByRole("link", { name: "Credentials" })).toBeNull();
  });

  it("saves a renamed name from the save bar, trimmed", async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "  Ada Lovelace ");
    expect(screen.getByText("1 unsaved change")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(updateName).toHaveBeenCalledWith("Ada Lovelace");
  });

  it("refuses an empty name and says why", async () => {
    const user = userEvent.setup();
    renderPage();

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(updateName).not.toHaveBeenCalled();
    expect(screen.getAllByText("Enter a name.").length).toBeGreaterThan(0);
    expect(name).toHaveFocus();
  });

  it("puts the saved name back on Discard", async () => {
    const user = userEvent.setup();
    renderPage();

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, "x");
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect(name).toHaveValue("Ada");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("hides the password row when the deployment does not use passwords", () => {
    vi.mocked(usePublicConfig).mockReturnValue({
      data: { disableBasicAuth: true },
      isLoading: false,
    } as unknown as ReturnType<typeof usePublicConfig>);
    renderPage();

    expect(screen.queryByText("Password")).toBeNull();
  });

  it("hides two-factor without a license for someone not enrolled", () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);
    renderPage();

    expect(
      screen.queryByRole("switch", { name: "Two-factor authentication" }),
    ).toBeNull();
  });

  it("says two-factor is required when the organization requires it", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: { requireTwoFactor: true },
    } as unknown as ReturnType<typeof useOrganization>);
    renderPage();

    expect(screen.getByText(/Required by your organization/)).toBeVisible();
  });

  it("asks for the password before turning two-factor off", async () => {
    vi.mocked(useSession).mockReturnValue({
      data: {
        user: { id: "u1", name: "Ada", email: "a@x", twoFactorEnabled: true },
        session: { activeOrganizationId: "org-1" },
      },
      isPending: false,
    } as unknown as ReturnType<typeof useSession>);
    const user = userEvent.setup();
    renderPage();

    await user.click(
      screen.getByRole("switch", { name: "Two-factor authentication" }),
    );

    expect(
      await screen.findByRole("dialog", { name: "Turn off two-factor?" }),
    ).toBeVisible();
  });

  it("opens Change password and closes it on Cancel", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByRole("button", { name: "Change" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Change password",
    });
    expect(dialog).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens Change password from the default-credentials deep link", async () => {
    setSearch("highlight=change-password");
    renderPage();

    expect(
      await screen.findByRole("dialog", { name: "Change password" }),
    ).toBeVisible();
  });

  it("opens the gateway token dialog from the Manage token deep link", async () => {
    setSearch("highlight=personal-token");
    renderPage();

    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("sends an old link to its Credentials section on to the Credentials tab", () => {
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    window.history.replaceState(
      null,
      "",
      "/next/account?github=connected#credentials",
    );
    try {
      renderPage();
      expect(replace).toHaveBeenCalledWith(
        "/next/account/credentials?github=connected",
      );
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});
