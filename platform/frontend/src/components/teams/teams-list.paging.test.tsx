import type { archestraApiTypes } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useTeam,
  useTeamLabelKeys,
  useTeamLabelValues,
  useTeams,
} from "@/lib/teams/team.query";
import { TeamsList } from "./teams-list";

type Team = archestraApiTypes.GetTeamsResponses["200"]["data"][number];

vi.mock("@/lib/navigation");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => vi.fn(),
}));
vi.mock("@/components/delete-confirm-dialog", () => ({
  DeleteConfirmDialog: () => null,
}));
vi.mock("@/components/search-input", () => ({ SearchInput: () => null }));
vi.mock("@/components/table-row-actions", () => ({
  TableRowActions: () => null,
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/teams/team.query");
vi.mock("./team-management-dialog", () => ({
  TeamManagementDialog: () => null,
}));

// The teams table pages in the browser and keeps its page in the URL, so a
// reload, a shared link and the Back button all know the page.
describe("TeamsList — page in the URL", () => {
  const router = { push: vi.fn(), replace: vi.fn() };
  const teams = Array.from({ length: 11 }, (_, index) =>
    makeTeam(`Team ${String(index + 1).padStart(2, "0")}`),
  );

  const renderAt = (query: string) => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(query) as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamsList />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue(
      router as unknown as ReturnType<typeof useRouter>,
    );
    vi.mocked(usePathname).mockReturnValue("/settings/teams");
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useTeam).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useTeam>);
    vi.mocked(useTeamLabelKeys).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useTeamLabelKeys>);
    vi.mocked(useTeamLabelValues).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useTeamLabelValues>);
    vi.mocked(useTeams).mockReturnValue({
      data: teams,
      isLoading: false,
    } as unknown as ReturnType<typeof useTeams>);
  });

  it("shows the page the URL names, and adds a history entry for a page somebody chose", () => {
    renderAt("page=2&pageSize=10");

    expect(screen.getByText("Team 11")).toBeInTheDocument();
    expect(screen.queryByText("Team 01")).toBeNull();

    fireEvent.click(
      screen.getAllByRole("button", { name: "Go to previous page" })[0],
    );

    expect(router.push).toHaveBeenCalledWith(
      "/settings/teams?page=1&pageSize=10",
      { scroll: false },
    );
    expect(router.replace).not.toHaveBeenCalled();
  });

  // Pushed, this trapped the Back button: Back returned to the page that does
  // not exist, which was corrected with another push.
  it("replaces the history entry when the URL names a page past the last one", async () => {
    renderAt("page=999");

    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/settings/teams?page=2&pageSize=10",
        { scroll: false },
      ),
    );
    expect(router.push).not.toHaveBeenCalled();
  });
});

function makeTeam(name: string): Team {
  return {
    id: name,
    name,
    description: null,
    organizationId: "org-1",
    parentId: null,
    createdBy: "user-2",
    createdByServiceAccountId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    roles: [],
    memberCount: 0,
  };
}
