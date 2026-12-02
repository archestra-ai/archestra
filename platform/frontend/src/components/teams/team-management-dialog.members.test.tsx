import type { archestraApiTypes } from "@archestra/shared";
import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature, useFeature } from "@/lib/config/config.query";
import { useMemberSearch } from "@/lib/member.query";
import { useRoles } from "@/lib/role.query";
import { TeamManagementDialog } from "./team-management-dialog";

type Team = archestraApiTypes.GetTeamsResponses["200"]["data"][number];

const { useTeamsMock, useTeamSyncIdentityProviderOptionsMock } = vi.hoisted(
  () => ({
    useTeamsMock: vi.fn(),
    useTeamSyncIdentityProviderOptionsMock: vi.fn(),
  }),
);

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/member.query");
vi.mock("@/lib/config/config", () => ({
  default: { enterpriseFeatures: { core: false } },
}));
vi.mock("@/lib/teams/team.query", () => ({
  useTeams: useTeamsMock,
}));
vi.mock("@/lib/auth/identity-provider.query.ee", () => ({
  useTeamSyncIdentityProviderOptions: useTeamSyncIdentityProviderOptionsMock,
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  addTeamMember: vi.fn(),
  addTeamExternalGroup: vi.fn(),
  getTeamExternalGroups: vi.fn(),
  getTeamMembers: vi.fn(),
  getTeamMembersPage: vi.fn(),
  removeTeamMember: vi.fn(),
  updateTeamMember: vi.fn(),
  updateTeam: vi.fn(),
  createTeam: vi.fn(),
}));

const team = {
  id: "team-1",
  name: "Platform Engineering",
  description: "",
  labels: [],
} as unknown as Team;

// The role trigger's accessible name does not include its rendered value
// (Radix SelectValue), so locate it by its visible content instead.
async function findRoleTrigger(label: RegExp) {
  return await waitFor(() => {
    const trigger = screen
      .getAllByRole("combobox")
      .find((el) => label.test(el.textContent ?? ""));
    if (!trigger) throw new Error(`No combobox showing ${label}`);
    return trigger;
  });
}

// The summary line ("45 members · 1 admin · …") spans several elements.
async function findSummary(text: RegExp) {
  return await screen.findByText(
    (_, element) =>
      element?.tagName === "P" &&
      text.test((element.textContent ?? "").replace(/\s*·\s*/g, " · ")),
  );
}

async function setupUserEvent() {
  // Radix Select relies on pointer-capture + scrollIntoView, which jsdom
  // does not implement.
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  const { default: userEvent } = await import("@testing-library/user-event");
  return userEvent.setup();
}

function renderDialog() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamManagementDialog open onOpenChange={vi.fn()} team={team} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
    typeof useAllPermissions
  >);
  vi.mocked(useRoles).mockReturnValue({
    data: [],
    isPending: false,
  } as unknown as ReturnType<typeof useRoles>);
  vi.mocked(useFeature).mockReturnValue(false as ReturnType<typeof useFeature>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(false);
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
  useTeamsMock.mockReturnValue({ data: [] });
  serveMembers([
    {
      userId: "u-1",
      role: "member",
      name: "Rosa Lindqvist",
      email: "rosa@example.com",
    },
  ]);
  vi.mocked(archestraApiSdk.updateTeam).mockResolvedValue({
    data: team,
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
  vi.mocked(archestraApiSdk.updateTeamMember).mockResolvedValue({
    data: {},
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
  vi.mocked(archestraApiSdk.addTeamMember).mockResolvedValue({
    data: {},
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
  vi.mocked(archestraApiSdk.addTeamExternalGroup).mockResolvedValue({
    data: {},
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
  vi.mocked(archestraApiSdk.getTeamExternalGroups).mockResolvedValue({
    data: [],
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
  vi.mocked(archestraApiSdk.removeTeamMember).mockResolvedValue({
    data: {},
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  } as any);
});

type RosterMember = {
  userId: string;
  role: string;
  name: string;
  email: string;
};

// Serves the paged member endpoint from an in-memory roster the way the
// server does: optional name search, optional user-id filter, then a page.
// `holdSearch` delays answers to searches until it resolves.
function serveMembers(
  roster: RosterMember[],
  { holdSearch }: { holdSearch?: Promise<void> } = {},
) {
  vi.mocked(archestraApiSdk.getTeamMembersPage).mockImplementation((async ({
    query,
  }: {
    query?: {
      limit?: number;
      offset?: number;
      search?: string;
      userIds?: string[];
      role?: string;
    };
  }) => {
    if (query?.search && holdSearch) await holdSearch;
    const limit = query?.limit ?? 20;
    const offset = query?.offset ?? 0;
    const matches = roster.filter(
      (member) =>
        (!query?.search ||
          member.name.toLowerCase().includes(query.search.toLowerCase())) &&
        (!query?.userIds || query.userIds.includes(member.userId)) &&
        (!query?.role || member.role === query.role),
    );
    return {
      data: {
        data: matches.slice(offset, offset + limit),
        pagination: {
          currentPage: Math.floor(offset / limit) + 1,
          limit,
          total: matches.length,
          totalPages: Math.ceil(matches.length / limit),
          hasNext: offset + limit < matches.length,
          hasPrev: offset > 0,
        },
      },
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
  }) as any);
}

function largeRoster(size: number): RosterMember[] {
  return Array.from({ length: size }, (_, index) => {
    const n = String(index + 1).padStart(2, "0");
    return {
      userId: `u-${n}`,
      role: "member",
      name: `Member ${n}`,
      email: `member${n}@example.com`,
    };
  });
}

describe("TeamManagementDialog member roles", () => {
  it("keeps inherited roles visible and reveals parent and labels in Advanced", async () => {
    const user = await setupUserEvent();
    renderDialog();
    expect(
      screen.getByRole("combobox", { name: "Inherited roles" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Label key")).not.toBeVisible();
    expect(
      screen.queryByRole("combobox", { name: "Parent team" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Label key")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Parent team" })).toBeVisible();
  });

  it("offers valid parent paths and excludes the current team's descendants", async () => {
    useTeamsMock.mockReturnValue({
      data: [
        { id: "root", name: "Product", parentId: null },
        { ...team, parentId: "root" },
        { id: "child", name: "Runtime", parentId: team.id },
        { id: "other", name: "Operations", parentId: null },
      ],
    });
    const user = await setupUserEvent();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Advanced" }));
    await user.click(screen.getByRole("combobox", { name: "Parent team" }));

    const listbox = screen.getAllByRole("dialog").at(-1)!;
    expect(
      within(listbox).getByRole("option", { name: "Product" }),
    ).toBeInTheDocument();
    expect(
      within(listbox).getByRole("option", { name: "Operations" }),
    ).toBeInTheDocument();
    expect(
      within(listbox).queryByRole("option", { name: /Runtime/ }),
    ).not.toBeInTheDocument();
  });

  it("shows team Admin and Member roles with their responsibilities", async () => {
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));

    const trigger = await findRoleTrigger(/^Member$/i);
    await user.click(trigger);

    const listbox = await screen.findByRole("listbox");
    expect(
      within(listbox).getByRole("option", { name: "Admin" }),
    ).toBeInTheDocument();
    expect(
      within(listbox).getByRole("option", { name: "Member" }),
    ).toBeInTheDocument();

    expect(
      within(listbox).getByText(/its members and LLM limits/),
    ).toBeInTheDocument();
  });

  it("still sends the stored role value when the new label is chosen", async () => {
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));

    await user.click(await findRoleTrigger(/^Member$/i));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(archestraApiSdk.updateTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-1" },
        body: { role: "admin" },
      });
    });
  });

  it("keeps unlicensed group sync disabled with its reason in the sidebar", async () => {
    const user = await setupUserEvent();
    renderDialog();
    const syncTab = screen.getByRole("button", { name: "Team Sync" });
    expect(syncTab).toBeDisabled();
    expect(syncTab).toHaveAccessibleDescription("Enterprise license required");
    await user.click(syncTab);
    expect(
      screen.getByRole("combobox", { name: "Inherited roles" }),
    ).toBeVisible();
    expect(
      screen.queryByText(/Activate an Enterprise license/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Members" }));
    expect(await findSummary(/^1 member · 0 admins$/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Synced groups/ }),
    ).not.toBeInTheDocument();
  });
});

describe("TeamManagementDialog members of a large team", () => {
  it("pages and searches members on the server instead of loading them all", async () => {
    serveMembers(largeRoster(45));
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));

    expect(await findSummary(/^45 members · 0 admins$/)).toBeInTheDocument();
    expect(await screen.findByText("Member 20")).toBeInTheDocument();
    expect(screen.queryByText("Member 21")).not.toBeInTheDocument();

    await user.click(
      screen.getAllByRole("button", { name: "Go to next page" })[0],
    );
    expect(await screen.findByText("Member 21")).toBeInTheDocument();
    expect(screen.queryByText("Member 20")).not.toBeInTheDocument();

    await user.type(
      screen.getByRole("textbox", { name: "Search members" }),
      "member 4",
    );
    expect(await screen.findByText("Member 45")).toBeInTheDocument();
    expect(screen.queryByText("Member 21")).not.toBeInTheDocument();
    // The summary still describes the whole team, not the search.
    expect(await findSummary(/^45 members/)).toBeInTheDocument();
    expect(archestraApiSdk.getTeamMembers).not.toHaveBeenCalled();
  });

  it("dims the shown members while a search loads", async () => {
    let releaseSearch = () => {};
    serveMembers(largeRoster(45), {
      holdSearch: new Promise<void>((resolve) => {
        releaseSearch = resolve;
      }),
    });
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    expect((await screen.findByText("Member 01")).closest(".opacity-60")).toBe(
      null,
    );

    await user.type(
      screen.getByRole("textbox", { name: "Search members" }),
      "member 4",
    );
    await waitFor(() =>
      expect(screen.getByText("Member 01").closest(".opacity-60")).not.toBe(
        null,
      ),
    );

    releaseSearch();
    const match = await screen.findByText("Member 45");
    expect(match.closest(".opacity-60")).toBe(null);
    expect(screen.queryByText("Member 01")).not.toBeInTheDocument();
  });

  it("keeps member changes staged on other pages and saves them all", async () => {
    serveMembers(largeRoster(45));
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    await screen.findByText("Member 01");

    // Page 1: promote the first member.
    await user.click(await findRoleTrigger(/^Member$/i));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    // Page 2: remove its first member.
    await user.click(
      screen.getAllByRole("button", { name: "Go to next page" })[0],
    );
    await screen.findByText("Member 21");
    await user.click(
      screen.getByRole("button", { name: "Remove from team Member 21" }),
    );
    expect(screen.queryByText("Member 21")).not.toBeInTheDocument();
    expect(await findSummary(/^44 members · 1 admin/)).toBeInTheDocument();
    // The pager repeats it in its (CSS-hidden) mobile layout.
    expect(screen.getAllByText("2 unsaved changes")[0]).toBeInTheDocument();

    // Back on page 1 the promotion is still staged.
    await user.click(
      screen.getAllByRole("button", { name: "Go to previous page" })[0],
    );
    expect(await findRoleTrigger(/^Admin/i)).toBeInTheDocument();
    expect(screen.getByText("Changed")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(archestraApiSdk.updateTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-01" },
        body: { role: "admin" },
      });
      expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-21" },
      });
    });
  });

  it("does not offer a user who is already a member on another page", async () => {
    serveMembers(largeRoster(45));
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [
        { userId: "u-30", name: "Member 30", email: "member30@example.com" },
        { userId: "u-99", name: "Nadia Okafor", email: "nadia@example.com" },
      ],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    await screen.findByText("Member 01");

    await user.click(screen.getByRole("button", { name: "Add members" }));
    // A combobox takes no accessible name from its content.
    await user.click(screen.getByText("Choose people to add"));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: /Member 30/ })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    });
    expect(
      screen.getByRole("option", { name: /Nadia Okafor/ }),
    ).not.toHaveAttribute("aria-disabled", "true");
  });

  it("adds several people at once with the chosen team role", async () => {
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [
        { userId: "u-98", name: "Ola Berg", email: "ola@example.com" },
        { userId: "u-99", name: "Nadia Okafor", email: "nadia@example.com" },
      ],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    await screen.findByText("Rosa Lindqvist");

    await user.click(screen.getByRole("button", { name: "Add members" }));
    await user.click(screen.getByText("Choose people to add"));
    await user.click(await screen.findByRole("option", { name: /Ola Berg/ }));
    await user.click(screen.getByRole("option", { name: /Nadia Okafor/ }));
    await user.keyboard("{Escape}");
    await user.click(
      screen.getByRole("combobox", { name: "Team role for new members" }),
    );
    await user.click(await screen.findByRole("option", { name: /^Admin/ }));
    await user.click(screen.getByRole("button", { name: "Add 2" }));

    expect(screen.getAllByText("New")).toHaveLength(2);
    expect(await findSummary(/^3 members · 2 admins/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      for (const userId of ["u-98", "u-99"]) {
        expect(archestraApiSdk.addTeamMember).toHaveBeenCalledWith(
          expect.objectContaining({
            path: { id: "team-1" },
            body: expect.objectContaining({ userId, role: "admin" }),
          }),
        );
      }
    });
  });
});

describe("TeamManagementDialog guards and footer", () => {
  const admin = {
    userId: "u-1",
    role: "admin",
    name: "Rosa Lindqvist",
    email: "rosa@example.com",
  };
  const member = {
    userId: "u-2",
    role: "member",
    name: "Tomas Berg",
    email: "tomas@example.com",
  };

  it("holds the last admin in place until someone else is an admin", async () => {
    serveMembers([admin, member]);
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    expect(await findSummary(/^2 members · 1 admin$/)).toBeInTheDocument();

    const removeAdmin = screen.getByRole("button", {
      name: "Remove from team Rosa Lindqvist",
    });
    expect(removeAdmin).toBeDisabled();
    expect(
      screen.getByRole("combobox", {
        name: /Team role for Rosa Lindqvist\. A team needs at least one admin/,
      }),
    ).toBeDisabled();
    // A member is not held.
    expect(
      screen.getByRole("button", { name: "Remove from team Tomas Berg" }),
    ).toBeEnabled();

    // With a second admin staged, the first one can go.
    await user.click(await findRoleTrigger(/^Member$/i));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    expect(await findSummary(/^2 members · 2 admins$/)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Remove from team Rosa Lindqvist" }),
    );
    expect(await findSummary(/^1 member · 1 admin$/)).toBeInTheDocument();
    // Now the promoted member is the last admin.
    expect(
      screen.getByRole("button", { name: "Remove from team Tomas Berg" }),
    ).toBeDisabled();
  });

  it("shows one Close button on a section with nothing to save", async () => {
    const user = await setupUserEvent();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Members" }));
    await screen.findByText("Rosa Lindqvist");

    // The header's X is also named "Close"; the footer adds exactly one.
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Remove from team Rosa Lindqvist" }),
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeVisible();
  });

  it("marks the name field and explains an empty name instead of saving", async () => {
    const user = await setupUserEvent();
    renderDialog();
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    await user.clear(nameField);
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(nameField).toBeInvalid();
    expect(nameField).toHaveAccessibleDescription("Team name is required");
    expect(nameField).toHaveFocus();
    expect(archestraApiSdk.updateTeam).not.toHaveBeenCalled();

    // Typing clears the message.
    await user.type(nameField, "Platform");
    expect(nameField).toBeValid();
  });

  it("does not save from Members while the name was cleared: it shows the name field and why", async () => {
    serveMembers([admin, member]);
    const onOpenChange = vi.fn();
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog open onOpenChange={onOpenChange} team={team} />
      </QueryClientProvider>,
    );
    await user.clear(screen.getByRole("textbox", { name: "Team name" }));
    await user.click(screen.getByRole("button", { name: "Members" }));
    await user.click(
      await screen.findByRole("button", {
        name: "Remove from team Tomas Berg",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    // Back on the Team section, with the cleared name explained in place.
    const nameField = await screen.findByRole("textbox", { name: "Team name" });
    expect(nameField).toBeInvalid();
    expect(nameField).toHaveAccessibleDescription("Team name is required");
    await waitFor(() => expect(nameField).toHaveFocus());
    // Nothing was sent and the dialog did not close on "Team updated".
    expect(archestraApiSdk.removeTeamMember).not.toHaveBeenCalled();
    expect(archestraApiSdk.updateTeam).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    // With the name back, one Save sends the details and the staged change.
    await user.type(nameField, "Platform");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-2" },
      }),
    );
    expect(archestraApiSdk.updateTeam).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ name: "Platform" }),
      }),
    );
  });

  it("saves member changes of a team whose stored name predates the name rule", async () => {
    serveMembers([admin, member]);
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog
          open
          onOpenChange={vi.fn()}
          team={{ ...team, name: "   " }}
        />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Members" }));
    await user.click(
      await screen.findByRole("button", {
        name: "Remove from team Tomas Berg",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    // The untouched name is not this save's business.
    await waitFor(() =>
      expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
        path: { id: "team-1", userId: "u-2" },
      }),
    );
    expect(archestraApiSdk.updateTeam).not.toHaveBeenCalled();
  });

  it("saves the other details of a team whose stored name is blank, and asks for a name without stopping the save", async () => {
    const user = await setupUserEvent();
    const onOpenChange = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog
          open
          onOpenChange={onOpenChange}
          team={{ ...team, name: "   " }}
        />
      </QueryClientProvider>,
    );
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    // The field invites a name; it is not marked as an error.
    expect(nameField).toHaveAccessibleDescription(
      "This team has no name. Enter one to tell it apart in lists.",
    );
    expect(nameField).toBeValid();

    await user.type(
      screen.getByRole("textbox", { name: "Description" }),
      "Edited without a name",
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(archestraApiSdk.updateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            description: "Edited without a name",
          }),
        }),
      ),
    );
    expect(nameField).toBeValid();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("holds a new name of a blank-named team against the name rule", async () => {
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog
          open
          onOpenChange={vi.fn()}
          team={{ ...team, name: "" }}
        />
      </QueryClientProvider>,
    );
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    // A name once typed is a change: the hint gives way, and clearing it
    // again leaves the stored (blank) name, which saves.
    await user.type(nameField, "Platform");
    expect(nameField).not.toHaveAccessibleDescription();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(archestraApiSdk.updateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({ name: "Platform" }),
        }),
      ),
    );
  });

  it("puts a name the server refuses under the name field", async () => {
    vi.mocked(archestraApiSdk.updateTeam).mockResolvedValue({
      error: {
        error: { message: 'A team named "Design" already exists' },
      },
      response: { status: 409 },
      // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
    } as any);
    const user = await setupUserEvent();
    renderDialog();
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    await user.clear(nameField);
    await user.type(nameField, "Design");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(nameField).toHaveAccessibleDescription(
        'A team named "Design" already exists',
      ),
    );
    expect(nameField).toBeInvalid();
  });

  it("toasts a refusal that is not a taken name and leaves the name field alone", async () => {
    // Only "already in use" (409) is about the name; the wording of any
    // other answer does not decide where it is shown.
    vi.mocked(archestraApiSdk.updateTeam).mockResolvedValue({
      error: { error: { message: "Team name rules changed on the server" } },
      response: { status: 400 },
      // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
    } as any);
    const user = await setupUserEvent();
    renderDialog();
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    await user.type(nameField, " 2");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Team name rules changed on the server",
      ),
    );
    expect(nameField).toBeValid();
  });

  it("creates one team when Create team is clicked twice in a row", async () => {
    // The first request is still running when the second click lands.
    let finishCreate: (value: unknown) => void = () => {};
    vi.mocked(archestraApiSdk.createTeam).mockReturnValue(
      new Promise((resolve) => {
        finishCreate = resolve;
        // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
      }) as any,
    );
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog mode="create" open onOpenChange={vi.fn()} />
      </QueryClientProvider>,
    );
    await user.type(
      screen.getByRole("textbox", { name: "Team name" }),
      "Design",
    );
    const form = screen
      .getByRole("textbox", { name: "Team name" })
      .closest("form");
    if (!form) throw new Error("The team dialog has no form");
    // Two submits in the same tick, as a double click delivers them: the
    // button is not disabled yet when the second one arrives.
    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() =>
      expect(archestraApiSdk.createTeam).toHaveBeenCalledTimes(1),
    );
    finishCreate({ data: { ...team, id: "team-2", name: "Design" } });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Team created"),
    );
    expect(archestraApiSdk.createTeam).toHaveBeenCalledTimes(1);
  });

  it("unlocks all 3 wizard steps during Create team, stages members and Team Sync links, and saves everything on Create team", async () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    useTeamSyncIdentityProviderOptionsMock.mockReturnValue({
      data: [{ id: "idp-okta", providerId: "Okta", groupsExpression: null }],
    });
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [
        {
          userId: "u-ada",
          name: "Ada Lovelace",
          email: "ada@example.com",
          role: "member",
        },
      ],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
    vi.mocked(archestraApiSdk.createTeam).mockResolvedValue({
      data: { ...team, id: "team-new", name: "Design" },
      // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
    } as any);

    const onOpenChange = vi.fn();
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog mode="create" open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    );

    const progress = screen.getByRole("navigation", { name: "Progress" });
    expect(
      within(progress).getByRole("button", { name: "Team" }),
    ).toHaveAttribute("aria-current", "step");
    expect(
      within(progress).getByRole("button", { name: "Members" }),
    ).toBeEnabled();
    expect(
      within(progress).getByRole("button", { name: "Team Sync" }),
    ).toBeEnabled();

    // Navigating to Step 2 and clicking Create team without a name returns to Step 1 and focuses Team name.
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(
      within(progress).getByRole("button", { name: "Members" }),
    ).toHaveAttribute("aria-current", "step");
    await user.click(screen.getByRole("button", { name: "Create team" }));
    const nameField = screen.getByRole("textbox", { name: "Team name" });
    expect(nameField).toBeInvalid();
    expect(
      within(progress).getByRole("button", { name: "Team" }),
    ).toHaveAccessibleDescription("1 field to fix");

    // Fill name on Step 1, stage a member on Step 2, stage an Okta group on Step 3, then Create team.
    await user.type(nameField, "Design");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Add members" }));
    await user.click(screen.getByText("Choose people to add"));
    await user.click(
      await screen.findByRole("option", { name: /Ada Lovelace/ }),
    );
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Ada Lovelace")).toBeVisible();
    expect(archestraApiSdk.createTeam).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(
      within(progress).getByRole("button", { name: "Team Sync" }),
    ).toHaveAttribute("aria-current", "step");
    await user.click(
      await screen.findByRole("button", { name: /Link a group/ }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "Group identifier" }),
      "design-leads{Enter}",
    );
    expect(screen.getByText("design-leads")).toBeVisible();
    expect(archestraApiSdk.addTeamExternalGroup).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Create team" }));

    await waitFor(() =>
      expect(archestraApiSdk.createTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({ name: "Design" }),
        }),
      ),
    );
    expect(archestraApiSdk.addTeamMember).toHaveBeenCalledWith({
      path: { id: "team-new" },
      body: { userId: "u-ada", role: "member" },
    });
    expect(archestraApiSdk.addTeamExternalGroup).toHaveBeenCalledWith({
      path: { id: "team-new" },
      body: {
        identityProviderId: "idp-okta",
        groupIdentifier: "design-leads",
        role: "member",
      },
    });
    expect(toast.success).toHaveBeenCalledWith("Team created");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps failed staged Team Sync drafts visible and retryable after team creation succeeds", async () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
    useTeamSyncIdentityProviderOptionsMock.mockReturnValue({
      data: [{ id: "idp-okta", providerId: "Okta", groupsExpression: null }],
    });
    const linkedOnServer: Array<{
      id: string;
      teamId: string;
      identityProviderId: string | null;
      groupIdentifier: string;
      role: "member" | "admin";
      createdAt: string;
    }> = [];
    vi.mocked(archestraApiSdk.getTeamExternalGroups).mockImplementation(
      async () =>
        ({
          data: [...linkedOnServer],
          // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
        }) as any,
    );
    vi.mocked(archestraApiSdk.createTeam).mockResolvedValue({
      data: { ...team, id: "team-partial", name: "Security" },
      // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
    } as any);

    let failSecondGroup = true;
    vi.mocked(archestraApiSdk.addTeamExternalGroup).mockImplementation(
      async ({ body }) => {
        if (body?.groupIdentifier === "sec-oncall" && failSecondGroup) {
          return {
            error: { error: { message: "Temporary IdP timeout" } },
            // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
          } as any;
        }
        linkedOnServer.push({
          id: `grp-${body?.groupIdentifier}`,
          teamId: "team-partial",
          identityProviderId: body?.identityProviderId ?? null,
          groupIdentifier: body?.groupIdentifier ?? "",
          role: (body?.role as "member" | "admin") ?? "member",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        // oxlint-disable-next-line typescript/no-explicit-any -- partial sdk result stub
        return { data: {} } as any;
      },
    );

    const onOpenChange = vi.fn();
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog mode="create" open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    );

    await user.type(
      screen.getByRole("textbox", { name: "Team name" }),
      "Security",
    );
    const progress = screen.getByRole("navigation", { name: "Progress" });
    await user.click(
      within(progress).getByRole("button", { name: "Team Sync" }),
    );

    await user.click(
      await screen.findByRole("button", { name: /Link a group/ }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "Group identifier" }),
      "sec-admins{Enter}",
    );
    await user.click(
      await screen.findByRole("button", { name: /Link a group/ }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "Group identifier" }),
      "sec-oncall{Enter}",
    );

    await user.click(screen.getByRole("button", { name: "Create team" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to link 1 group: Temporary IdP timeout",
      ),
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    // Both the persisted server group and the failed staged draft remain visible,
    // and Save changes stays available right on Team Sync for retry.
    expect(await screen.findByText("sec-admins")).toBeVisible();
    expect(screen.getByText("sec-oncall")).toBeVisible();
    expect(
      within(progress).getByRole("button", { name: "Team Sync" }),
    ).toHaveAccessibleDescription("1 failed");

    const retryButton = screen.getByRole("button", { name: "Save changes" });
    expect(retryButton).toBeEnabled();

    failSecondGroup = false;
    vi.mocked(archestraApiSdk.addTeamExternalGroup).mockClear();
    await user.click(retryButton);

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Team updated"),
    );
    // Retries only the failed staged group without recreating the team or
    // replaying already-linked groups.
    expect(archestraApiSdk.createTeam).toHaveBeenCalledTimes(1);
    expect(archestraApiSdk.addTeamExternalGroup).toHaveBeenCalledTimes(1);
    expect(archestraApiSdk.addTeamExternalGroup).toHaveBeenCalledWith({
      path: { id: "team-partial" },
      body: {
        identityProviderId: "idp-okta",
        groupIdentifier: "sec-oncall",
        role: "member",
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("saves detail edits made on Step 1 alongside member changes when submitted from Step 2", async () => {
    serveMembers([admin, member]);
    const onOpenChange = vi.fn();
    const user = await setupUserEvent();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog open onOpenChange={onOpenChange} team={team} />
      </QueryClientProvider>,
    );

    const nameField = screen.getByRole("textbox", { name: "Team name" });
    await user.clear(nameField);
    await user.type(nameField, "Platform Core");

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: "Members" })).toHaveAttribute(
      "aria-current",
      "step",
    );

    await user.click(
      await screen.findByRole("button", {
        name: "Remove from team Tomas Berg",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(archestraApiSdk.updateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          path: { id: "team-1" },
          body: expect.objectContaining({ name: "Platform Core" }),
        }),
      ),
    );
    expect(archestraApiSdk.removeTeamMember).toHaveBeenCalledWith({
      path: { id: "team-1", userId: "u-2" },
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
