import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useIacManagedLabel } from "@/lib/hooks/use-iac-managed-lock";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { teamEditGrants } from "@/lib/teams/team-access.test-data";
import {
  useTeamLabelKeys,
  useTeamLabelValues,
  useTeams,
} from "@/lib/teams/team.query";
import NextTeamsPage from "./page";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");
vi.mock("@/lib/teams/team.query");
vi.mock("sonner");
vi.mock("@/lib/hooks/use-iac-managed-lock", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/hooks/use-iac-managed-lock")
  >()),
  useIacManagedLabel: vi.fn(),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  deleteTeam: vi.fn(),
  bulkDeleteTeams: vi.fn(),
}));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const push = vi.fn();
const replace = vi.fn();
let search = new URLSearchParams();

const teams = [
  {
    id: "team-1",
    name: "Platform",
    description: "Runs the platform",
    parentId: null,
    memberCount: 3,
    labels: [{ key: "env", value: "prod" }],
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "team-2",
    name: "Infra",
    description: null,
    parentId: "team-1",
    // An older backend sends member arrays and no count.
    members: [{ userId: "u-1" }, { userId: "u-2" }],
    labels: [{ key: "managed-by", value: "terraform" }],
    createdAt: "2026-01-02T00:00:00.000Z",
  },
];

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NextTeamsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  search = new URLSearchParams();
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/settings/teams");
  vi.mocked(useSearchParams).mockImplementation(
    () => search as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants());
  vi.mocked(useIacManagedLabel).mockReturnValue({
    key: "managed-by",
    value: "terraform",
  });
  vi.mocked(useTeamLabelKeys).mockReturnValue({ data: [] } as never);
  vi.mocked(useTeamLabelValues).mockReturnValue({ data: [] } as never);
  vi.mocked(useTeams).mockReturnValue({
    data: teams,
    isPending: false,
    isFetching: false,
  } as unknown as ReturnType<typeof useTeams>);
  vi.mocked(archestraApiSdk.deleteTeam).mockResolvedValue({
    data: {},
  } as never);
});

describe("NextTeamsPage", () => {
  it("lists each team with its parent and member count", () => {
    renderPage();
    const rows = screen.getAllByRole("row");
    const infra = rows.find((row) => within(row).queryByText("Infra"));
    const platform = rows.find((row) => within(row).queryByText("Platform"));
    expect(
      within(platform as HTMLElement).getByText("3 members"),
    ).toBeVisible();
    expect(within(platform as HTMLElement).getByText("None")).toBeVisible();
    expect(within(infra as HTMLElement).getByText("2 members")).toBeVisible();
    expect(
      within(infra as HTMLElement).getAllByText("Platform").length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: /Infra/ })).toHaveAttribute(
      "href",
      "/next/settings/teams/team-2",
    );
  });

  it("filters on the server by name and labels from the URL", () => {
    search = new URLSearchParams("search=plat&labels=env%3Aprod");
    renderPage();
    expect(useTeams).toHaveBeenCalledWith({
      name: "plat",
      labels: "env:prod",
      includeMembers: false,
    });
  });

  it("sends an old dialog link to the team's page", () => {
    search = new URLSearchParams("team=team-2&section=team-sync");
    renderPage();
    expect(replace).toHaveBeenCalledWith(
      "/next/settings/teams/team-2?tab=team-sync",
    );
  });

  it("deletes a team after confirming", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      screen.getByRole("button", { name: "Actions for Platform" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(archestraApiSdk.deleteTeam).toHaveBeenCalledWith({
        path: { id: "team-1" },
      }),
    );
  });

  it("refuses to delete a team managed as code", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Actions for Infra" }));
    const item = await screen.findByRole("menuitem", { name: /Delete/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
  });

  it("sends people who can't create teams nowhere", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Create team" }));
    expect(push).not.toHaveBeenCalled();
  });
});
