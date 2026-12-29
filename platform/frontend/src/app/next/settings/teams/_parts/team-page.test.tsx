import type { archestraApiTypes } from "@archestra/shared";
import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useMemberSearch } from "@/lib/member.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useRoles } from "@/lib/role.query";
import { teamEditGrants } from "@/lib/teams/team-access.test-data";
import { TeamPage } from "./team-page";

type Team = archestraApiTypes.GetTeamResponses["200"];

const { useTeamsMock } = vi.hoisted(() => ({ useTeamsMock: vi.fn() }));

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/member.query");
vi.mock("@/lib/hooks/use-iac-managed-lock");
vi.mock("sonner");
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));
vi.mock("@/lib/teams/team.query", () => ({ useTeams: useTeamsMock }));
vi.mock("@/components/resource-access-section", () => ({
  ResourceAccessSection: () => <div data-testid="access" />,
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  addTeamMember: vi.fn(),
  createTeam: vi.fn(),
  deleteTeam: vi.fn(),
  getTeamMembersPage: vi.fn(),
  removeTeamMember: vi.fn(),
  updateTeam: vi.fn(),
}));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const push = vi.fn();
const replace = vi.fn();
let search = new URLSearchParams();

const team = {
  id: "team-1",
  name: "Platform",
  description: "",
  labels: [],
  roles: ["member"],
  parentId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
} as unknown as Team;

const teams = [
  { id: "team-1", name: "Platform", parentId: null },
  { id: "team-2", name: "Infra", parentId: "team-1" },
  { id: "team-3", name: "Sales", parentId: null },
];

// The paged member endpoint, answered from a roster as the server does.
function serveMembers(
  roster: { userId: string; name: string; email: string }[],
) {
  vi.mocked(archestraApiSdk.getTeamMembersPage).mockImplementation((async ({
    query,
  }: {
    query?: {
      limit?: number;
      offset?: number;
      search?: string;
      userIds?: string[];
    };
  }) => {
    const limit = query?.limit ?? 20;
    const offset = query?.offset ?? 0;
    const matches = roster.filter(
      (member) =>
        (!query?.search ||
          member.name.toLowerCase().includes(query.search.toLowerCase())) &&
        (!query?.userIds || query.userIds.includes(member.userId)),
    );
    return {
      data: {
        data: matches.slice(offset, offset + limit),
        pagination: { total: matches.length },
      },
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  }) as any);
}

function roster(size: number) {
  return Array.from({ length: size }, (_, index) => {
    const n = String(index + 1).padStart(2, "0");
    return {
      userId: `u-${n}`,
      name: `Member ${n}`,
      email: `m${n}@example.com`,
    };
  });
}

function renderPage(props: { team?: Team } = { team }) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamPage {...props} />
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
  vi.mocked(useSearchParams).mockImplementation(
    () => search as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
    typeof useAllPermissions
  >);
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants("team-1"));
  vi.mocked(useEnterpriseFeature).mockReturnValue(false);
  vi.mocked(useIacManagedLockReason).mockReturnValue(undefined);
  vi.mocked(useRoles).mockReturnValue({
    data: [
      {
        id: "r-m",
        role: "member",
        name: "member",
        predefined: true,
        permission: {},
      },
      {
        id: "r-a",
        role: "admin",
        name: "admin",
        predefined: true,
        permission: {},
      },
    ],
    isPending: false,
  } as unknown as ReturnType<typeof useRoles>);
  vi.mocked(useMemberSearch).mockReturnValue({
    users: [
      { userId: "u-03", name: "Member 03", email: "m03@example.com" },
      { userId: "u-99", name: "Nadia Okafor", email: "nadia@example.com" },
    ],
    isSearching: false,
    onSearchQueryChange: vi.fn(),
    emptyMessage: "",
    // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
  } as any);
  useTeamsMock.mockReturnValue({ data: teams });
  serveMembers(roster(3));
  for (const method of [
    "addTeamMember",
    "removeTeamMember",
    "updateTeam",
    "deleteTeam",
  ] as const)
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
    vi.mocked(archestraApiSdk[method]).mockResolvedValue({ data: {} } as any);
  vi.mocked(archestraApiSdk.createTeam).mockResolvedValue({
    data: { id: "team-new" },
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
});

describe("TeamPage", () => {
  it("creates a team and opens its members", async () => {
    const user = userEvent.setup();
    renderPage({});
    await user.click(screen.getByRole("button", { name: "Create team" }));
    expect(await screen.findAllByText("Enter a name.")).not.toHaveLength(0);
    expect(archestraApiSdk.createTeam).not.toHaveBeenCalled();

    await user.type(screen.getByPlaceholderText("Team name"), "Design");
    await user.type(
      screen.getByRole("textbox", { name: "Description" }),
      "Makes things",
    );
    await user.click(screen.getByRole("button", { name: "Create team" }));
    await waitFor(() =>
      expect(archestraApiSdk.createTeam).toHaveBeenCalledWith({
        body: {
          name: "Design",
          description: "Makes things",
          roles: [],
          parentId: null,
          labels: [],
        },
      }),
    );
    expect(push).toHaveBeenCalledWith(
      "/next/settings/teams/team-new?tab=members",
    );
  });

  it("sends only what changed: a rename leaves roles and parent out", async () => {
    const user = userEvent.setup();
    renderPage();
    const name = screen.getByPlaceholderText("Team name");
    await user.clear(name);
    await user.type(name, "Platform Eng");
    expect(screen.getByText("Name")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(archestraApiSdk.updateTeam).toHaveBeenCalledWith({
        path: { id: "team-1" },
        body: { name: "Platform Eng", description: undefined, labels: [] },
      }),
    );
  });

  it("offers as parents only teams that aren't this one or under it", async () => {
    const user = userEvent.setup();
    vi.mocked(useScopedCapabilities).mockReturnValue(
      teamEditGrants("team-1", "team-2", "team-3"),
    );
    renderPage();
    await user.click(
      screen.getByRole("button", { name: /Put under another team/ }),
    );
    await user.click(screen.getByRole("combobox", { name: "Parent team" }));
    expect(await screen.findByRole("option", { name: "Sales" })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Infra/ })).toBeNull();
    expect(screen.queryByRole("option", { name: "Platform" })).toBeNull();
  });

  it("stages member changes across pages and saves them together", async () => {
    search = new URLSearchParams("tab=members");
    serveMembers(roster(25));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Member 01");
    await user.click(
      screen.getByRole("button", { name: "Remove Member 01 from the team" }),
    );
    await user.click(screen.getAllByRole("button", { name: /next page/i })[0]);
    await screen.findByText("Member 21");
    await user.click(
      screen.getByRole("button", { name: "Remove Member 21 from the team" }),
    );
    await user.click(
      screen.getAllByRole("button", { name: /previous page/i })[0],
    );
    await screen.findByText("Member 02");
    expect(screen.queryByText("Member 01")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-01" },
      });
      expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-21" },
      });
    });
    expect(archestraApiSdk.updateTeam).not.toHaveBeenCalled();
  });

  it("adds people, leaving out those already on the team", async () => {
    search = new URLSearchParams("tab=members");
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Member 01");
    await user.click(screen.getByRole("button", { name: /Add members/ }));
    const existing = await screen.findByRole("menuitemcheckbox", {
      name: /Member 03/,
    });
    await waitFor(() =>
      expect(existing).toHaveAttribute("aria-checked", "true"),
    );
    await user.click(existing);
    await user.click(
      screen.getByRole("menuitemcheckbox", { name: /Nadia Okafor/ }),
    );
    await user.keyboard("{Escape}");
    expect(screen.getByText("Not saved")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(archestraApiSdk.addTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1" },
        body: { userId: "u-99" },
      }),
    );
    expect(archestraApiSdk.addTeamMember).toHaveBeenCalledTimes(1);
  });

  it("shows a team its reader can't manage read-only", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants());
    renderPage();
    expect(screen.getByText("You can view this team")).toBeVisible();
    expect(screen.queryByPlaceholderText("Team name")).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Description" }),
    ).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: /Add label/ })).toBeNull();
  });

  it("keeps a team managed as code read-only", () => {
    vi.mocked(useIacManagedLockReason).mockReturnValue(
      "Managed as code (managed-by: terraform)",
    );
    renderPage();
    expect(screen.getByText(/Managed as code/)).toBeVisible();
    expect(screen.queryByPlaceholderText("Team name")).toBeNull();
  });
});
