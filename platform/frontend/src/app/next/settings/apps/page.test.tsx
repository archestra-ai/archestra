import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import NextAppsSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

const mutateAsync = vi.fn();

function setup(canEdit = true) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: canEdit,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextAppsSettingsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mutateAsync.mockResolvedValue({});
  vi.mocked(useOrganization).mockReturnValue({
    data: { newAppsDisabledByDefault: true, newAppsLockedByDefault: false },
    isPending: false,
    isError: false,
  } as ReturnType<typeof useOrganization>);
  vi.mocked(useUpdateSecuritySettings).mockReturnValue({
    mutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateSecuritySettings>);
});

describe("NextAppsSettingsPage", () => {
  it("shows the saved defaults for new apps", () => {
    setup();
    expect(
      screen.getByRole("switch", { name: "Start disabled" }),
    ).toBeChecked();
    expect(
      screen.getByRole("switch", { name: "Start locked" }),
    ).not.toBeChecked();
  });

  it("saves both defaults together", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("switch", { name: "Start locked" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutateAsync).toHaveBeenCalledWith({
      newAppsDisabledByDefault: true,
      newAppsLockedByDefault: true,
    });
  });

  it("discards an edit", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("switch", { name: "Start disabled" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(
      screen.getByRole("switch", { name: "Start disabled" }),
    ).toBeChecked();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("locks the switches for a role that can't change settings", () => {
    setup(false);
    expect(
      screen.getByRole("switch", { name: "Start disabled" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });
});
