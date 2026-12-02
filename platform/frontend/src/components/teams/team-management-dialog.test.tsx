import type { archestraApiTypes } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useMemberSearch } from "@/lib/member.query";
import { useRoles } from "@/lib/role.query";
import { TeamManagementDialog } from "./team-management-dialog";

type Team = archestraApiTypes.GetTeamResponses["200"];

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));

vi.mock("@/lib/config/config", () => ({
  default: {
    enterpriseFeatures: {
      core: false,
    },
  },
}));

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/member.query");

vi.mock("@/lib/teams/team.query", () => ({
  useTeams: () => ({ data: [] }),
}));

describe("TeamManagementDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
      typeof useAllPermissions
    >);
    vi.mocked(useRoles).mockReturnValue({
      data: [],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
  });

  it("renders a 3-step wizard for team admins and navigates with Next and Back", async () => {
    const user = userEvent.setup();
    renderDialog();

    const progress = screen.getByRole("navigation", { name: "Progress" });
    const teamStep = within(progress).getByRole("button", { name: "Team" });
    const membersStep = within(progress).getByRole("button", {
      name: "Members",
    });
    const syncStep = within(progress).getByRole("button", {
      name: "Team Sync",
    });

    expect(teamStep).toHaveAttribute("aria-current", "step");
    expect(membersStep).toBeEnabled();
    expect(syncStep).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(membersStep).toHaveAttribute("aria-current", "step");

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(syncStep).toHaveAttribute("aria-current", "step");
    expect(
      screen.queryByRole("button", { name: "Next" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(membersStep).toHaveAttribute("aria-current", "step");
  });

  it("keeps a fixed dialog height, pins the stepper outside the scrollable body, and preserves step UI state across step changes", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    const user = userEvent.setup();
    renderDialog();

    const dialogContent = document.body.querySelector(
      '[data-slot="dialog-content"]',
    );
    const dialogBody = document.body.querySelector('[data-slot="dialog-body"]');
    const progress = screen.getByRole("navigation", { name: "Progress" });

    expect(dialogContent).toHaveClass("h-[min(36rem,85dvh)]");
    expect(dialogBody).not.toContainElement(progress);

    await user.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("combobox", { name: "Parent team" })).toBeVisible();

    await user.click(within(progress).getByRole("button", { name: "Members" }));
    await user.click(within(progress).getByRole("button", { name: "Team" }));

    expect(screen.getByRole("combobox", { name: "Parent team" })).toBeVisible();
  });

  it("disables the Team Sync step when the Enterprise license is unavailable", () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);

    renderDialog();

    const syncStep = screen.getByRole("button", { name: "Team Sync" });
    expect(syncStep).toBeDisabled();
    expect(syncStep).toHaveAccessibleDescription("Enterprise license required");
  });
});

function renderDialog() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamManagementDialog open onOpenChange={vi.fn()} team={makeTeam()} />
    </QueryClientProvider>,
  );
}

function makeTeam(): Team {
  return {
    id: "team-a",
    name: "Team A",
    description: null,
    organizationId: "org-1",
    parentId: null,
    createdBy: "user-1",
    createdByServiceAccountId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    roles: [],
    members: [],
  };
}
