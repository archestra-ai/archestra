"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

let mockOrganization: Record<string, unknown> | null = null;
const mockUpdateSecurityMutateAsync = vi.fn();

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
  useUpdateSecuritySettings,
} from "@/lib/organization.query";

import AppsSettingsPage from "./page";

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AppsSettingsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdateSecurityMutateAsync.mockResolvedValue({});
  mockOrganization = {
    newAppsDisabledByDefault: false,
    newAppsLockedByDefault: false,
  };
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
  vi.mocked(useOrganization).mockImplementation(
    () =>
      ({
        data: mockOrganization,
        isPending: false,
      }) as ReturnType<typeof useOrganization>,
  );
  vi.mocked(useUpdateSecuritySettings).mockReturnValue({
    mutateAsync: mockUpdateSecurityMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateSecuritySettings>);
});

describe("AppsSettingsPage", () => {
  it("reflects the stored defaults", () => {
    mockOrganization = {
      newAppsDisabledByDefault: true,
      newAppsLockedByDefault: false,
    };
    renderPage();

    const [disabled, locked] = screen.getAllByRole("switch");
    expect(disabled).toBeChecked();
    expect(locked).not.toBeChecked();
  });

  it("offers no save until something actually changes", async () => {
    renderPage();

    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await userEvent.click(screen.getAllByRole("switch")[0]);

    expect(
      await screen.findByRole("button", { name: "Save" }),
    ).toBeInTheDocument();
  });

  it("names each switch after its setting", () => {
    renderPage();

    expect(
      screen.getByRole("switch", { name: "Disable new apps by default" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Lock new apps by default" }),
    ).toBeInTheDocument();
  });

  it("sends only the default that changed, so a save cannot write back one this page only displayed", async () => {
    mockOrganization = {
      newAppsDisabledByDefault: false,
      newAppsLockedByDefault: true,
    };
    renderPage();

    await userEvent.click(
      screen.getByRole("switch", { name: "Disable new apps by default" }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateSecurityMutateAsync).toHaveBeenCalledWith({
        newAppsDisabledByDefault: true,
      });
    });
  });

  it("follows a default another admin changed without dropping an edit to the other one", async () => {
    const { rerender } = renderPage();
    const disabled = screen.getByRole("switch", {
      name: "Disable new apps by default",
    });
    const locked = screen.getByRole("switch", {
      name: "Lock new apps by default",
    });
    await userEvent.click(disabled);

    // The read made when the page opened answers: "locked" is on now.
    mockOrganization = {
      newAppsDisabledByDefault: false,
      newAppsLockedByDefault: true,
    };
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <AppsSettingsPage />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(locked).toBeChecked());
    expect(disabled).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(mockUpdateSecurityMutateAsync).toHaveBeenCalledWith({
        newAppsDisabledByDefault: true,
      });
    });
  });

  it("draws no switch before the organization has arrived", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: undefined,
      isPending: true,
    } as ReturnType<typeof useOrganization>);
    renderPage();

    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("restores the stored values on cancel", async () => {
    renderPage();

    await userEvent.click(screen.getAllByRole("switch")[0]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Cancel" }),
    );

    await waitFor(() => {
      expect(screen.getAllByRole("switch")[0]).not.toBeChecked();
    });
    expect(mockUpdateSecurityMutateAsync).not.toHaveBeenCalled();
  });
});
