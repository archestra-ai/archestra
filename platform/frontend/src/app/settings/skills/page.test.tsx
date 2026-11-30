import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The shared save bar asks before a link leaves unsaved edits; it reads the
// router.
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");

import {
  useHasPermissions,
  useMissingPermissions,
} from "@/lib/auth/auth.query";
import {
  useOrganization,
  useUpdateSkillsSettings,
} from "@/lib/organization.query";
import SkillsSettingsPage from "./page";

const mockMutateAsync = vi.fn();

function setPermission(hasPermission: boolean) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: hasPermission,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
}

function setOrganization(
  onlineSkillCatalogEnabled: boolean,
  skillMarketplaceAnonymousAccess = false,
) {
  vi.mocked(useOrganization).mockReturnValue({
    data: { onlineSkillCatalogEnabled, skillMarketplaceAnonymousAccess },
    isPending: false,
  } as ReturnType<typeof useOrganization>);
}

function catalogSwitch() {
  return screen.getByRole("switch", { name: "Online skill catalog" });
}

function marketplaceSelect() {
  return screen.getByRole("combobox", { name: "Skills marketplace access" });
}

async function chooseMarketplaceAccess(option: string) {
  await userEvent.click(marketplaceSelect());
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

function saveButton() {
  return screen.findByRole("button", { name: "Save" });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Radix Select reads these on open; jsdom does not implement them.
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.scrollIntoView = vi.fn();
  setPermission(true);
  setOrganization(true);
  vi.mocked(useUpdateSkillsSettings).mockReturnValue({
    mutateAsync: mockMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateSkillsSettings>);
});

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SkillsSettingsPage />
    </QueryClientProvider>,
  );
}

describe("SkillsSettingsPage", () => {
  it("renders the online catalog setting", () => {
    renderPage();

    expect(screen.getByText("Online skill catalog")).toBeInTheDocument();
    expect(catalogSwitch()).toBeChecked();
  });

  it("reflects a disabled online catalog from the organization", () => {
    setOrganization(false);
    renderPage();

    expect(catalogSwitch()).not.toBeChecked();
  });

  it("disables the control when the user cannot update Skills settings", () => {
    setPermission(false);
    renderPage();

    expect(catalogSwitch()).toBeDisabled();
    expect(marketplaceSelect()).toBeDisabled();
  });

  it("renders the marketplace access setting and reflects anonymous access", () => {
    renderPage();
    expect(screen.getByText("Skills marketplace access")).toBeInTheDocument();
    expect(marketplaceSelect()).toHaveTextContent("Require a token");

    cleanup();
    setOrganization(true, true);
    renderPage();
    expect(marketplaceSelect()).toHaveTextContent("Allow anonymous clones");
  });

  it("shows a loading state instead of the control while the org is pending", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: undefined,
      isPending: true,
    } as ReturnType<typeof useOrganization>);
    renderPage();

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("Online skill catalog")).not.toBeInTheDocument();
  });

  it("sends only the setting that changed, so a save cannot write back one this page only displayed", async () => {
    // What the browser last saw: anonymous access on. Another admin may have
    // turned it off since; saving the catalog switch must not turn it on.
    setOrganization(true, true);
    renderPage();

    await userEvent.click(catalogSwitch());
    await userEvent.click(await saveButton());

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith({
        onlineSkillCatalogEnabled: false,
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("asks before it opens the organization's skills to anonymous clones", async () => {
    mockMutateAsync.mockResolvedValue({});
    renderPage();

    await chooseMarketplaceAccess("Allow anonymous clones");
    await userEvent.click(await saveButton());

    const dialog = await screen.findByRole("dialog", {
      name: "Allow anonymous clones?",
    });
    expect(dialog).toHaveTextContent(
      "Anyone who can reach this deployment will be able to clone the organization-wide skills without signing in.",
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole("button", { name: "Allow anonymous clones" }),
    );

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith({
        skillMarketplaceAnonymousAccess: true,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("saves nothing when the confirmation is cancelled, and keeps the edit", async () => {
    renderPage();

    await chooseMarketplaceAccess("Allow anonymous clones");
    await userEvent.click(await saveButton());
    await screen.findByRole("dialog", { name: "Allow anonymous clones?" });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(marketplaceSelect()).toHaveTextContent("Allow anonymous clones");
  });

  it("requires a token again without asking", async () => {
    setOrganization(true, true);
    renderPage();

    await chooseMarketplaceAccess("Require a token");
    await userEvent.click(await saveButton());

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith({
        skillMarketplaceAnonymousAccess: false,
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
