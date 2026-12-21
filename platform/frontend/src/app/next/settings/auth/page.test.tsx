import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const mutateAsync = vi.fn();
let mockOrganization: Record<string, unknown> | null = null;

vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/clients/auth/auth-client");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/navigation");
vi.mock("@/components/remote-user-select", () => ({
  RemoteUserSelect: () => <div data-testid="owner-select" />,
}));
vi.mock("@/lib/role.query", () => ({
  useRoles: vi.fn(() => ({
    data: [
      {
        id: "role-member",
        role: "member",
        name: "member",
        predefined: true,
        permission: {},
      },
      {
        id: "role-admin",
        role: "admin",
        name: "admin",
        predefined: true,
        permission: {},
      },
    ],
    isPending: false,
  })),
}));

import {
  useAllPermissions,
  useHasPermissions,
  useMissingPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import {
  useEnterpriseFeature,
  useSmallTeamTier,
} from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useSearchParams } from "@/lib/navigation";
import {
  useIsGlobalAdmin,
  useOrganization,
  useUpdateAuthSettings,
} from "@/lib/organization.query";
// oxlint-disable-next-line no-restricted-imports -- asserts the dual-licensed RUM teardown; inert without the feature
import { rumClient } from "@/lib/rum.ee";
import NextAuthSettingsPage from "./page";

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <NextAuthSettingsPage />
    </QueryClientProvider>,
  );
}

describe("NextAuthSettingsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1", twoFactorEnabled: true } },
    } as unknown as ReturnType<typeof useSession>);
    mockOrganization = {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
      sessionMaxAgeSeconds: null,
      requireTwoFactor: false,
      defaultMemberRole: null,
    };
    mutateAsync.mockImplementation(async (body: Record<string, unknown>) => ({
      ...mockOrganization,
      ...body,
    }));
    vi.mocked(useOrganization).mockImplementation(
      () =>
        ({
          data: mockOrganization,
          isPending: mockOrganization === null,
        }) as ReturnType<typeof useOrganization>,
    );
    vi.mocked(useIsGlobalAdmin).mockReturnValue({
      isGlobalAdmin: true,
      isLoading: false,
    });
    vi.mocked(useUpdateAuthSettings).mockReturnValue({
      mutateAsync,
      reset: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useUpdateAuthSettings>);
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    vi.mocked(useSmallTeamTier).mockReturnValue(
      undefined as ReturnType<typeof useSmallTeamTier>,
    );
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useMissingPermissions).mockReturnValue(
      [] as unknown as ReturnType<typeof useMissingPermissions>,
    );
    vi.mocked(useAllPermissions).mockReturnValue({
      data: undefined,
    } as ReturnType<typeof useAllPermissions>);
  });

  it("saves a preset OAuth token lifetime", async () => {
    const user = userEvent.setup();
    renderPage();
    const select = screen.getByRole("combobox", {
      name: "OAuth token lifetime",
    });
    expect(select).toHaveTextContent("1 year");
    await user.click(select);
    await user.click(screen.getByRole("option", { name: "7 days" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        oauthAccessTokenLifetimeSeconds: 604_800,
      }),
    );
  });

  it("saves a custom OAuth token lifetime, refusing a fraction", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      screen.getByRole("combobox", { name: "OAuth token lifetime" }),
    );
    await user.click(screen.getByRole("option", { name: "Custom" }));
    const input = screen.getByLabelText("OAuth token lifetime, in seconds");
    await user.clear(input);
    await user.type(input, "12.5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Enter a whole number of seconds."),
    ).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, "123456");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        oauthAccessTokenLifetimeSeconds: 123_456,
      }),
    );
  });

  it("saves every changed field in one request", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      screen.getByRole("combobox", { name: "OAuth token lifetime" }),
    );
    await user.click(screen.getByRole("option", { name: "7 days" }));
    await user.click(
      screen.getByRole("switch", { name: "Require two-factor authentication" }),
    );
    await user.click(
      screen.getByRole("combobox", { name: "Session lifetime" }),
    );
    await user.click(screen.getByRole("option", { name: "24 hours" }));
    await user.click(
      screen.getByRole("combobox", { name: "Default roles for new users" }),
    );
    await user.click(await screen.findByRole("option", { name: /^Admin/ }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      expect(mutateAsync).toHaveBeenCalledWith({
        oauthAccessTokenLifetimeSeconds: 604_800,
        sessionMaxAgeSeconds: 86_400,
        requireTwoFactor: true,
        defaultMemberRole: "member,admin",
      });
    });
  });

  it("saves the managed-as-code label as key:value, and refuses anything else", async () => {
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole("textbox", {
      name: "Managed-as-code label",
    });
    await user.type(input, "managed-by=terraform");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Use key:value, such as managed-by:terraform"),
    ).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, " managed-by : terraform ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        iacManagedLabel: { key: "managed-by", value: "terraform" },
      }),
    );
  });

  it("turns the lock off with the clear button", async () => {
    mockOrganization = {
      ...mockOrganization,
      iacManagedLabel: { key: "managed-by", value: "terraform" },
    };
    const user = userEvent.setup();
    renderPage();
    expect(
      screen.getByRole("textbox", { name: "Managed-as-code label" }),
    ).toHaveValue("managed-by:terraform");
    await user.click(screen.getByRole("button", { name: "Turn off the lock" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ iacManagedLabel: null }),
    );
  });

  it("only lets an administrator change the lock", () => {
    vi.mocked(useIsGlobalAdmin).mockReturnValue({
      isGlobalAdmin: false,
      isLoading: false,
    });
    renderPage();
    expect(
      screen.getByRole("textbox", { name: "Managed-as-code label" }),
    ).toBeDisabled();
  });

  it("discards changes without saving", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      screen.getByRole("combobox", { name: "OAuth token lifetime" }),
    );
    await user.click(screen.getByRole("option", { name: "7 days" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(
      screen.getByRole("combobox", { name: "OAuth token lifetime" }),
    ).toHaveTextContent("1 year");
  });

  it("hides the enterprise-only sections without a license", () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);
    renderPage();
    expect(
      screen.queryByRole("switch", {
        name: "Require two-factor authentication",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Session lifetime" }),
    ).not.toBeInTheDocument();
  });

  it("shows the default lifetime when the organization leaves it out", () => {
    mockOrganization = {};
    renderPage();
    expect(
      screen.getByRole("combobox", { name: "OAuth token lifetime" }),
    ).toHaveTextContent("1 year");
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });

  it("shows no fallback while the organization loads", () => {
    mockOrganization = null;
    renderPage();
    expect(
      screen.queryByRole("combobox", { name: "OAuth token lifetime" }),
    ).not.toBeInTheDocument();
  });

  it("signs a non-enrolled admin out after requiring 2FA, resetting RUM first", async () => {
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1", twoFactorEnabled: false } },
    } as unknown as ReturnType<typeof useSession>);
    Object.defineProperty(window, "location", {
      value: { assign: vi.fn() },
      writable: true,
    });
    const resetSpy = vi.spyOn(rumClient, "reset").mockImplementation(() => {});
    const user = userEvent.setup();
    renderPage();
    await user.click(
      screen.getByRole("switch", { name: "Require two-factor authentication" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({ requireTwoFactor: true });
      expect(window.location.assign).toHaveBeenCalledWith("/auth/sign-in");
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(authClient.signOut).toHaveBeenCalledTimes(1);
    expect(resetSpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(authClient.signOut).mock.invocationCallOrder[0],
    );
    resetSpy.mockRestore();
  });
});
