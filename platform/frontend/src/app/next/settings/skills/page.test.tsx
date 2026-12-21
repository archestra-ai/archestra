import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useOrganization,
  useUpdateSkillsSettings,
} from "@/lib/organization.query";
import NextSkillsSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

const mutateAsync = vi.fn();

function setup({
  canEdit = true,
  organization = {
    onlineSkillCatalogEnabled: true,
    skillMarketplaceAnonymousAccess: false,
  } as Record<string, unknown> | null,
} = {}) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: canEdit,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useOrganization).mockReturnValue({
    data: organization ?? undefined,
    isPending: !organization,
    isError: false,
  } as ReturnType<typeof useOrganization>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextSkillsSettingsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mutateAsync.mockResolvedValue({});
  vi.mocked(useUpdateSkillsSettings).mockReturnValue({
    mutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateSkillsSettings>);
});

describe("NextSkillsSettingsPage", () => {
  it("shows the saved catalog and marketplace access", () => {
    setup({
      organization: {
        onlineSkillCatalogEnabled: false,
        skillMarketplaceAnonymousAccess: true,
      },
    });
    expect(
      screen.getByRole("switch", { name: "Online catalog" }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("radio", { name: /Allow anonymous clones/ }),
    ).toBeChecked();
  });

  it("saves both settings from one save bar", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("switch", { name: "Online catalog" }));
    await user.click(
      screen.getByRole("radio", { name: /Allow anonymous clones/ }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutateAsync).toHaveBeenCalledWith({
      onlineSkillCatalogEnabled: false,
      skillMarketplaceAnonymousAccess: true,
    });
  });

  it("locks the controls for a role that can't change settings", () => {
    setup({ canEdit: false });
    expect(
      screen.getByText(/can't change organization settings/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Online catalog" }),
    ).toBeDisabled();
  });

  it("shows a placeholder while the organization loads", () => {
    setup({ organization: null });
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });
});
