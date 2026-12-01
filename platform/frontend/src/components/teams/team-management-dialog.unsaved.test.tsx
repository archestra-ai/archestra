import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature, useFeature } from "@/lib/config/config.query";
import { useMemberSearch } from "@/lib/member.query";
import { useRoles } from "@/lib/role.query";
import { TeamManagementDialog } from "./team-management-dialog";

const { useTeamSyncIdentityProviderOptionsMock } = vi.hoisted(() => ({
  useTeamSyncIdentityProviderOptionsMock: vi.fn(),
}));

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/auth/identity-provider.query.ee", () => ({
  useTeamSyncIdentityProviderOptions: useTeamSyncIdentityProviderOptionsMock,
}));
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/member.query");
vi.mock("@/lib/config/config", () => ({
  default: { enterpriseFeatures: { core: false } },
}));
vi.mock("@/lib/teams/team.query", () => ({
  useTeams: () => ({ data: [] }),
}));

// Escape, a click outside, the X, Cancel, and in-dialog links must never drop
// unsaved edits in "Create Team" without asking first.
describe("TeamManagementDialog — unsaved work", () => {
  const onOpenChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
      typeof useAllPermissions
    >);
    vi.mocked(useRoles).mockReturnValue({
      data: [],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    vi.mocked(useFeature).mockReturnValue(
      false as ReturnType<typeof useFeature>,
    );
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    useTeamSyncIdentityProviderOptionsMock.mockReturnValue({ data: [] });
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
  });

  function renderInRouter() {
    return render(
      <MemoryRouter initialEntries={["/settings/teams"]}>
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <Routes>
            <Route
              path="/settings/teams"
              element={
                <>
                  <div>Teams page</div>
                  <TeamManagementDialog
                    mode="create"
                    open
                    onOpenChange={onOpenChange}
                  />
                </>
              }
            />
            <Route
              path="/settings/identity-providers"
              element={<div>Identity Providers page</div>}
            />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const pressEscape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

  it("asks before Escape or Cancel drops a typed team name, and keeps it on Keep editing", async () => {
    renderInRouter();
    const name = screen.getByLabelText(/Team name/);
    await userEvent.type(name, "Platform");

    pressEscape();
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(name).toHaveValue("Platform");

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Discard" }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes at once when nothing was typed, or only spaces", async () => {
    renderInRouter();
    await userEvent.type(screen.getByLabelText(/Team name/), "   ");

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });

  it("asks before 'Add an identity provider' leaves a dirty Create team dialog, keeps input on Keep editing, and navigates on Discard", async () => {
    const user = userEvent.setup();
    renderInRouter();

    await user.type(screen.getByLabelText(/Team name/), "Platform");

    const progress = screen.getByRole("navigation", { name: "Progress" });
    await user.click(
      within(progress).getByRole("button", { name: "Team Sync" }),
    );
    const idpLink = await screen.findByRole("link", {
      name: "Add an identity provider",
    });

    await user.click(idpLink);
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Identity Providers page"),
    ).not.toBeInTheDocument();

    // Keep editing preserves the dialog and typed inputs across steps.
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    await user.click(within(progress).getByRole("button", { name: "Team" }));
    expect(screen.getByLabelText(/Team name/)).toHaveValue("Platform");

    // Clicking the link again and choosing Discard closes the dialog and navigates.
    await user.click(
      within(progress).getByRole("button", { name: "Team Sync" }),
    );
    await user.click(
      await screen.findByRole("link", { name: "Add an identity provider" }),
    );
    await user.click(await screen.findByRole("button", { name: "Discard" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(
      await screen.findByText("Identity Providers page"),
    ).toBeInTheDocument();
  });

  it("navigates immediately on 'Add an identity provider' when no input was entered", async () => {
    const user = userEvent.setup();
    renderInRouter();

    const progress = screen.getByRole("navigation", { name: "Progress" });
    await user.click(
      within(progress).getByRole("button", { name: "Team Sync" }),
    );
    await user.click(
      await screen.findByRole("link", { name: "Add an identity provider" }),
    );

    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    expect(
      await screen.findByText("Identity Providers page"),
    ).toBeInTheDocument();
  });
});
