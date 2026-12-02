"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Radix Select uses Popper and pointer capture APIs that jsdom does not provide.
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
let mockOrganizationPending = false;

vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/clients/auth/auth-client");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/navigation");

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
  useOrganization,
  useUpdateAuthSettings,
} from "@/lib/organization.query";
// oxlint-disable-next-line no-restricted-imports -- asserts the dual-licensed RUM teardown; inert without the feature
import { rumClient } from "@/lib/rum.ee";
import AuthSettingsPage from "./page";

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <AuthSettingsPage />
    </QueryClientProvider>,
  );
}

describe("AuthSettingsPage", () => {
  beforeEach(() => {
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1", twoFactorEnabled: true } },
    } as unknown as ReturnType<typeof useSession>);
    vi.clearAllMocks();
    mockOrganization = {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
      sessionMaxAgeSeconds: null,
      requireTwoFactor: false,
      defaultMemberRole: null,
    };
    mockOrganizationPending = false;
    mutateAsync.mockImplementation(async (body: Record<string, unknown>) => ({
      ...mockOrganization,
      ...body,
    }));

    vi.mocked(useOrganization).mockImplementation(
      () =>
        ({
          data: mockOrganization,
          isPending: mockOrganizationPending,
        }) as ReturnType<typeof useOrganization>,
    );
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

  it("submits a preset OAuth token lifetime", async () => {
    const user = userEvent.setup();

    renderPage();

    const select = screen.getByRole("combobox", { name: /token lifetime/i });
    expect(select).toHaveTextContent("1 year");

    await user.click(select);
    await user.click(screen.getByRole("option", { name: "7 days" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({
        oauthAccessTokenLifetimeSeconds: 604_800,
      });
    });
  });

  it("submits a custom OAuth token lifetime entered as a number and a unit", async () => {
    const user = userEvent.setup();

    renderPage();

    await user.click(screen.getByRole("combobox", { name: /token lifetime/i }));
    await user.click(screen.getByRole("option", { name: "Custom lifetime" }));

    // The stored 31,536,000 seconds, in the largest unit that states them.
    const input = screen.getByRole("textbox", { name: "Custom lifetime" });
    expect(input).toHaveValue("365");
    expect(
      screen.getByRole("combobox", { name: "Token lifetime unit" }),
    ).toHaveTextContent("Days");

    await user.clear(input);
    await user.type(input, "0001");
    expect(input).toHaveValue("1");
    expect(
      screen.getByRole("combobox", { name: "Token lifetime unit" }),
    ).toHaveTextContent(/^Day$/);
    await user.clear(input);
    await user.type(input, "90");
    await user.click(
      screen.getByRole("combobox", { name: "Token lifetime unit" }),
    );
    await user.click(screen.getByRole("option", { name: "Minutes" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({
        oauthAccessTokenLifetimeSeconds: 5_400,
      });
    });
  });

  it("lets the custom lifetime be emptied, and states its limits in everyday units", async () => {
    const user = userEvent.setup();

    renderPage();

    await user.click(screen.getByRole("combobox", { name: /token lifetime/i }));
    await user.click(screen.getByRole("option", { name: "Custom lifetime" }));
    const input = screen.getByRole("textbox", { name: "Custom lifetime" });

    await user.clear(input);
    expect(input).toHaveValue("");
    expect(await screen.findByText("Token lifetime is required")).toBeVisible();

    // Only digits are taken: "1e3" is 13 days, not a thousand.
    await user.type(input, "1e3");
    expect(input).toHaveValue("13");

    await user.clear(input);
    await user.type(input, "2");
    await user.click(
      screen.getByRole("combobox", { name: "Token lifetime unit" }),
    );
    await user.click(screen.getByRole("option", { name: "Minutes" }));
    expect(
      await screen.findByText("Token lifetime must be at least 5 minutes"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(
      screen.getByRole("combobox", { name: "Token lifetime unit" }),
    );
    await user.click(screen.getByRole("option", { name: "Days" }));
    await user.clear(input);
    await user.type(input, "366");
    expect(
      await screen.findByText("Token lifetime must be at most 365 days"),
    ).toBeVisible();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("never reads an empty custom session lifetime as no limit", async () => {
    mockOrganization = { ...mockOrganization, sessionMaxAgeSeconds: 5_400 };
    const user = userEvent.setup();

    renderPage();

    // 5,400 seconds is not a preset: it shows as a custom 90 minutes.
    const input = screen.getByRole("textbox", { name: "Custom lifetime" });
    expect(input).toHaveValue("90");
    expect(
      screen.getByRole("combobox", { name: "Session lifetime unit" }),
    ).toHaveTextContent("Minutes");

    await user.clear(input);
    expect(
      await screen.findByText("Session lifetime is required"),
    ).toBeVisible();
    // Nothing to save: an empty box is not a change, least of all "No limit".
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });

  it("saves every dirty auth field in a single PATCH", async () => {
    const user = userEvent.setup();

    renderPage();

    // OAuth token lifetime: 1 year -> 7 days
    await user.click(screen.getByRole("combobox", { name: /token lifetime/i }));
    await user.click(screen.getByRole("option", { name: "7 days" }));

    // Require 2FA: off -> on
    await user.click(
      screen.getByRole("switch", { name: "Require two-factor authentication" }),
    );

    // Session lifetime: no limit -> 24 hours
    await user.click(
      screen.getByRole("combobox", { name: /maximum session lifetime/i }),
    );
    await user.click(screen.getByRole("option", { name: "24 hours" }));

    // Default roles: retain member and add admin. The picker applies each
    // choice at once; Escape closes it.
    await user.click(screen.getByTestId("default-member-role-select"));
    await user.click(screen.getByRole("checkbox", { name: /^Admin/ }));
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Save" }));
    // Requiring 2FA asks first; the one PATCH follows the confirmation.
    await user.click(
      await screen.findByRole("button", { name: "Save and sign members out" }),
    );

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

  it("asks before requiring 2FA, says who is signed out, and saves nothing on Cancel", async () => {
    const user = userEvent.setup();

    renderPage();

    await user.click(screen.getByRole("switch"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Require two-factor authentication?",
    });
    expect(dialog).toHaveTextContent(
      "Saving signs out every member who has not set up two-factor authentication.",
    );
    // This admin is enrolled (see beforeEach).
    expect(dialog).toHaveTextContent(
      "You have set it up, so you stay signed in.",
    );
    expect(mutateAsync).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(mutateAsync).not.toHaveBeenCalled();
    // The edit is still there to save or cancel.
    expect(screen.getByRole("switch")).toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("does not ask when 2FA is switched off or left as it is", async () => {
    mockOrganization = { ...mockOrganization, requireTwoFactor: true };
    const user = userEvent.setup();

    renderPage();

    await user.click(screen.getByRole("switch"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ requireTwoFactor: false }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("discards changes without saving when cancelled", async () => {
    const user = userEvent.setup();

    renderPage();

    await user.click(screen.getByRole("combobox", { name: /token lifetime/i }));
    await user.click(screen.getByRole("option", { name: "7 days" }));

    // Cancel is a native submit button inside the page form; the submit
    // handler must diff the reset values and skip the PATCH entirely.
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument();
    });
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(
      screen.getByRole("combobox", { name: /token lifetime/i }),
    ).toHaveTextContent("1 year");
  });

  it("hides the enterprise-only sections without a license", () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);

    renderPage();

    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: /maximum session lifetime/i }),
    ).not.toBeInTheDocument();
  });

  it("shows the default preset when the organization response is missing the lifetime", () => {
    mockOrganization = {};

    renderPage();

    expect(
      screen.getByRole("combobox", { name: /token lifetime/i }),
    ).toHaveTextContent("1 year");
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });

  it("does not show the one year fallback while the organization is loading", () => {
    mockOrganization = null;
    mockOrganizationPending = true;

    renderPage();

    expect(
      screen.getByRole("combobox", { name: /token lifetime/i }),
    ).not.toHaveTextContent("1 year");
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });

  it("signs the non-enrolled admin out after enforcing 2FA, resetting RUM first", async () => {
    // Enforcing 2FA revokes this admin's own session because they have not
    // enrolled — the page must tear down RUM state and sign out cleanly.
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

    await user.click(screen.getByRole("switch"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "You have not set it up, so you are signed out too.",
    );
    await user.click(
      screen.getByRole("button", { name: "Save and sign members out" }),
    );

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({ requireTwoFactor: true });
      expect(window.location.assign).toHaveBeenCalledWith("/auth/sign-in");
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(authClient.signOut).toHaveBeenCalledTimes(1);
    // The flush inside reset() rides the still-valid session cookie, so it
    // must land before signOut revokes the session.
    expect(resetSpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(authClient.signOut).mock.invocationCallOrder[0],
    );

    resetSpy.mockRestore();
  });
});
