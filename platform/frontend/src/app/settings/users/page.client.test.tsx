import { E2eTestId } from "@archestra/shared";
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

const mocks = vi.hoisted(() => ({
  bulkDeleteMembers: vi.fn(),
  removeMember: vi.fn(),
  canImpersonate: vi.fn(() => false),
  impersonateUser: vi.fn(),
  copyToClipboard: vi.fn(async () => {}),
  routerPush: vi.fn(),
  invitations: [] as Array<{
    id: string;
    email: string;
    role: string;
    status: string;
    expiresAt: string;
  }>,
  owned: {
    shared: [] as Array<Record<string, unknown>>,
    personal: [] as Array<{
      kind: string;
      count: number;
      items?: Array<{ id: string; name: string; ownerId: string }>;
    }>,
  },
}));

vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/member.query", () => ({
  useAllMatchingMembers: vi.fn(() => ({ data: [], isFetching: false })),
  useBulkDeleteMembers: vi.fn(() => ({
    mutate: mocks.bulkDeleteMembers,
    isPending: false,
  })),
  useMembersPaginated: vi.fn(),
  useInvitationsPaginated: vi.fn(() => ({
    data: {
      data: mocks.invitations,
      pagination: { total: mocks.invitations.length },
    },
    isPending: false,
    isFetching: false,
  })),
  useCancelInvitationMutation: vi.fn(() => ({ mutateAsync: vi.fn() })),
  useRemoveMember: vi.fn(() => ({
    mutate: mocks.removeMember,
    isPending: false,
  })),
  useMembersOwnedResources: vi.fn(() => ({
    data: mocks.owned,
    isPending: false,
    isError: false,
  })),
  useUpdateMemberRole: vi.fn(() => ({
    mutateAsync: vi.fn(),
    isPending: false,
  })),
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/impersonation.query", () => ({
  useCanImpersonate: mocks.canImpersonate,
  useImpersonateUser: () => ({
    mutate: mocks.impersonateUser,
    isPending: false,
  }),
}));
vi.mock("@/lib/role.query", () => ({ useRoles: () => ({ data: [] }) }));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));
vi.mock("@/components/search-input", () => ({
  SearchInput: () => <input aria-label="Search users by name and email" />,
}));
vi.mock("../layout", () => ({ useSetSettingsAction: () => vi.fn() }));
vi.mock("sonner");
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: mocks.copyToClipboard }));
// The new-owner picker pages through the members API; the dialog's choice is
// what is under test, so the picker only shows what it was given.
vi.mock("@/components/remote-user-select", () => ({
  RemoteUserSelect: ({ value }: { value: string }) => (
    <div data-testid="new-owner">{value}</div>
  ),
}));
vi.mock("@/lib/member-options.query", () => ({
  useMemberOptionsReferences: () => ({ data: [] }),
}));

import {
  useAllPermissions,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useDisableInvitations } from "@/lib/config/config.query";
import {
  type Member,
  useMembersPaginated,
  useRemoveMember,
} from "@/lib/member.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useActiveOrganizationId,
  useDeletePendingSignupMember,
  useMemberSignupStatus,
  useOrganization,
} from "@/lib/organization.query";
import UsersPageClient from "./page.client";

const CURRENT_USER_ID = "user-current";
const PAGE_SIZE = 10;

function makeMember(index: number): Member {
  const id = String(index).padStart(2, "0");
  return {
    id: `member-${id}`,
    userId: `user-${id}`,
    name: `Member ${id}`,
    email: `member-${id}@example.test`,
    image: null,
    role: "member",
    createdAt: "2026-01-01T00:00:00.000Z",
    twoFactorEnabled: false,
  } as Member;
}

/**
 * A member who was auto-provisioned and never completed signup. These are rows
 * of the same `member` table the list endpoint paginates, so the signup-status
 * response always describes members the list can also return.
 */
function pendingSignupFor(member: Member) {
  return {
    userId: member.userId,
    name: member.name,
    email: member.email,
    image: null,
    role: member.role,
    provider: "slack",
    scimProvisioned: false,
    invitationId: "invitation-1",
  };
}

function renderPage({
  members,
  total,
  pendingSignupMembers = [],
  disableInvitations = false,
  searchParams = "",
  isPending = false,
}: {
  members: Member[];
  total: number;
  pendingSignupMembers?: ReturnType<typeof pendingSignupFor>[];
  disableInvitations?: boolean;
  searchParams?: string;
  isPending?: boolean;
}) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(searchParams) as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useDisableInvitations).mockReturnValue(disableInvitations);
  vi.mocked(useMembersPaginated).mockReturnValue({
    data: {
      data: members,
      pagination: { total },
    },
    isPending,
    isFetching: isPending,
  } as unknown as ReturnType<typeof useMembersPaginated>);
  vi.mocked(useMemberSignupStatus).mockReturnValue({
    data: { pendingSignupMembers },
  } as unknown as ReturnType<typeof useMemberSignupStatus>);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <UsersPageClient />
    </QueryClientProvider>,
  );
}

function bodyRows() {
  const table = screen.getByRole("table");
  const [, body] = within(table).getAllByRole("rowgroup");
  return within(body).getAllByRole("row");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canImpersonate.mockReturnValue(false);
  mocks.invitations = [];
  mocks.owned = { shared: [], personal: [] };
  vi.mocked(useRouter).mockReturnValue({
    push: mocks.routerPush,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/settings/users");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: CURRENT_USER_ID, name: "Current Admin" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
    typeof useAllPermissions
  >);
  vi.mocked(useActiveOrganizationId).mockReturnValue({
    data: "org-1",
    isPending: false,
  });
  vi.mocked(useOrganization).mockReturnValue({
    data: { requireTwoFactor: false },
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useDeletePendingSignupMember).mockReturnValue({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
  } as unknown as ReturnType<typeof useDeletePendingSignupMember>);
});

describe("Users settings — members table", () => {
  it("shows a loading status instead of a blank list while members are pending", () => {
    renderPage({ members: [], total: 0, isPending: true });

    expect(
      screen.getByRole("status", { name: "Loading users…" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("No users yet")).not.toBeInTheDocument();
  });

  it("offers view-as for every listed member except the caller", () => {
    mocks.canImpersonate.mockReturnValue(true);
    const self = { ...makeMember(1), userId: CURRENT_USER_ID };
    const other = makeMember(2);
    renderPage({ members: [self, other], total: 2 });

    expect(
      screen.queryByTestId(
        `${E2eTestId.ImpersonationViewAsButton}-${CURRENT_USER_ID}`,
      ),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByTestId(
        `${E2eTestId.ImpersonationViewAsButton}-${other.userId}`,
      ),
    );
    // One click next to Remove does not switch the session: it asks first.
    expect(mocks.impersonateUser).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(`View the app as ${other.name}?`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(mocks.impersonateUser).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByTestId(
        `${E2eTestId.ImpersonationViewAsButton}-${other.userId}`,
      ),
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "View as user",
      }),
    );
    expect(mocks.impersonateUser).toHaveBeenCalledWith(other.userId);
  });

  it("offers no Remove on your own row, and removes someone else without an unhandled failure", () => {
    const self = { ...makeMember(1), userId: CURRENT_USER_ID };
    const other = makeMember(2);
    renderPage({ members: [self, other], total: 2 });

    // The server refuses removing yourself, so the action is not there.
    expect(
      screen.queryByRole("button", { name: `Remove user ${self.email}` }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `Change roles ${self.email}` }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: `Remove user ${other.email}` }),
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Remove user",
      }),
    );
    // `mutate`, not `mutateAsync`: a refusal ends in the mutation's toast
    // and not in a rejected promise nobody handles.
    expect(mocks.removeMember).toHaveBeenCalledWith(
      { memberId: other.id, newOwnerId: undefined },
      expect.any(Object),
    );
  });

  it("closes the remove dialog after a refusal when the person is already gone, and keeps it otherwise", () => {
    const other = makeMember(2);
    const third = makeMember(3);
    const view = renderPage({ members: [other, third], total: 2 });
    const refresh = (members: Member[]) => {
      vi.mocked(useMembersPaginated).mockReturnValue({
        data: { data: members, pagination: { total: members.length } },
        isPending: false,
        isFetching: false,
      } as unknown as ReturnType<typeof useMembersPaginated>);
      view.rerender(
        <QueryClientProvider client={new QueryClient()}>
          <UsersPageClient />
        </QueryClientProvider>,
      );
    };
    fireEvent.click(
      screen.getByRole("button", { name: `Remove user ${other.email}` }),
    );
    const reset = vi.fn();
    vi.mocked(useRemoveMember).mockReturnValue({
      mutate: mocks.removeMember,
      isPending: false,
      isError: true,
      reset,
    } as unknown as ReturnType<typeof useRemoveMember>);

    // Refused for another reason: the person is still listed, so the dialog
    // stays for a second try.
    refresh([other, third]);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      `Remove ${other.name}`,
    );

    // Refused because someone else removed them first: the list read again
    // no longer has them.
    refresh([third]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(reset).toHaveBeenCalled();
    vi.mocked(useRemoveMember).mockReturnValue({
      mutate: mocks.removeMember,
      isPending: false,
    } as unknown as ReturnType<typeof useRemoveMember>);
  });

  it("sorts on the server by the column and direction in the URL", () => {
    const members = [makeMember(1), makeMember(2)];
    renderPage({
      members,
      total: 2,
      searchParams: "sortBy=createdAt&sortDirection=desc",
    });
    expect(vi.mocked(useMembersPaginated).mock.lastCall?.[0]).toMatchObject({
      sortBy: "createdAt",
      sortDirection: "desc",
    });
    expect(
      screen.getByRole("columnheader", { name: /Joined/ }),
    ).toHaveAttribute("aria-sort", "descending");

    fireEvent.click(screen.getByRole("button", { name: "User" }));
    expect(mocks.routerPush.mock.lastCall?.[0]).toBe(
      "/settings/users?sortBy=name&sortDirection=asc&page=1",
    );
  });

  it("falls back to names A to Z for a sort column the URL cannot name", () => {
    renderPage({
      members: [makeMember(1)],
      total: 1,
      searchParams: "sortBy=password&sortDirection=desc",
    });
    expect(vi.mocked(useMembersPaginated).mock.lastCall?.[0]).toMatchObject({
      sortBy: "name",
      sortDirection: "asc",
    });
  });

  it("offers Clear in the filter bar whenever search or role filters are active", () => {
    renderPage({
      members: [makeMember(1)],
      total: 20,
      searchParams: "name=zoe&role=editor&page=2",
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(mocks.routerPush).toHaveBeenCalledWith("/settings/users?page=1", {
      scroll: false,
    });
  });

  it("submits accepted and pending users in one mixed bulk request", () => {
    const accepted = makeMember(1);
    const pending = makeMember(2);
    renderPage({
      members: [accepted, pending],
      total: 2,
      pendingSignupMembers: [pendingSignupFor(pending)],
    });

    fireEvent.click(screen.getByLabelText(`Select ${accepted.email}`));
    fireEvent.click(screen.getByLabelText(`Select ${pending.email}`));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove 2 users" }));

    expect(mocks.bulkDeleteMembers).toHaveBeenCalledWith(
      {
        targets: [
          { kind: "member", id: accepted.id },
          { kind: "pendingSignup", id: pending.userId },
        ],
        // They share nothing, so there is nothing to hand over.
        newOwnerId: undefined,
      },
      expect.any(Object),
    );
  });

  it("asks a bulk remove for the new owner and previews what moves and what is deleted", () => {
    const first = makeMember(1);
    const second = makeMember(2);
    mocks.owned = {
      shared: [
        {
          id: "agent-1",
          kind: "agent",
          name: "Support triage",
          sharedWith: {
            organization: true,
            teams: [],
            people: 0,
            leavingPeople: 0,
          },
        },
        {
          // The first shares it with the second and one colleague who stays.
          id: "agent-2",
          kind: "agent",
          name: "Release notes",
          sharedWith: {
            organization: false,
            teams: [],
            people: 1,
            leavingPeople: 1,
          },
        },
        {
          // The first shares it with the second alone.
          id: "skill-1",
          kind: "skill",
          name: "Pair notes",
          sharedWith: {
            organization: false,
            teams: [],
            people: 0,
            leavingPeople: 1,
          },
        },
      ],
      personal: [{ kind: "skill", count: 3 }],
    };
    renderPage({ members: [first, second], total: 2 });

    fireEvent.click(screen.getByLabelText(`Select ${first.email}`));
    fireEvent.click(screen.getByLabelText(`Select ${second.email}`));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Remove 2 users");
    // The same preview a single remove shows.
    expect(dialog).toHaveTextContent("Moves to you");
    expect(dialog).toHaveTextContent("Support triage");
    // Someone removed in the same batch is not counted among a resource's
    // users: only the colleague who stays is.
    expect(
      within(dialog).getByText("Release notes").closest("li"),
    ).toHaveTextContent("1 person");
    expect(
      within(dialog).getByText("Pair notes").closest("li"),
    ).toHaveTextContent("Only people you are removing");
    expect(dialog).toHaveTextContent("Deleted");
    expect(dialog).toHaveTextContent("Skills");
    // Starts on you, never on someone being removed.
    expect(within(dialog).getByTestId("new-owner")).toHaveTextContent(
      CURRENT_USER_ID,
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove 2 users" }),
    );
    expect(mocks.bulkDeleteMembers).toHaveBeenCalledWith(
      {
        targets: [
          { kind: "member", id: first.id },
          { kind: "member", id: second.id },
        ],
        newOwnerId: CURRENT_USER_ID,
      },
      expect.any(Object),
    );
  });

  it("names a single personal resource immediately and links directly to inspect it", () => {
    const member = makeMember(2);
    mocks.owned = {
      shared: [],
      personal: [
        {
          kind: "agent",
          count: 1,
          items: [
            {
              id: "agent-personal-1",
              name: "My Assistant",
              ownerId: member.userId,
            },
          ],
        },
      ],
    };
    renderPage({ members: [member], total: 1 });

    fireEvent.click(
      screen.getByRole("button", { name: `Remove user ${member.email}` }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Deleted permanently with this user");
    expect(dialog).toHaveTextContent("1 item");
    expect(dialog).toHaveTextContent("Agents(1)");
    const itemLink = within(dialog).getByRole("link", {
      name: /Inspect My Assistant/,
    });
    expect(itemLink).toBeVisible();
    expect(itemLink).toHaveAttribute("href", "/agents/agent-personal-1");
    expect(itemLink).toHaveAttribute("target", "_blank");

    const listLink = within(dialog).getByRole("link", {
      name: "View in Agents",
    });
    expect(listLink).toHaveAttribute(
      "href",
      `/agents?access=${encodeURIComponent("mine,shared,org,others")}&owner=${member.userId}`,
    );
  });

  it("collapses large resource sets by default, filters them by name, and links overflow past 100 items", () => {
    const member = makeMember(2);
    const twentyAgents = Array.from({ length: 20 }, (_, index) => ({
      id: `agent-${index + 1}`,
      name: `Ops Bot ${String(index + 1).padStart(2, "0")}`,
      ownerId: member.userId,
    }));
    const hundredSkills = Array.from({ length: 100 }, (_, index) => ({
      id: `skill-${index + 1}`,
      name:
        index === 42
          ? "Invoice reconciler"
          : `Runbook ${String(index + 1).padStart(3, "0")}`,
      ownerId: member.userId,
    }));
    mocks.owned = {
      shared: [],
      personal: [
        { kind: "agent", count: 20, items: twentyAgents },
        { kind: "skill", count: 140, items: hundredSkills },
      ],
    };
    renderPage({ members: [member], total: 1 });

    fireEvent.click(
      screen.getByRole("button", { name: `Remove user ${member.email}` }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("160 items");
    // Starts collapsed when counts reach tens or hundreds.
    const detailsList = Array.from(dialog.querySelectorAll("details"));
    expect(detailsList).toHaveLength(2);
    expect(detailsList.every((el) => !el.open)).toBe(true);

    // Expand all reveals both groups and shows the 100-item preview cap notice.
    fireEvent.click(within(dialog).getByRole("button", { name: "Expand all" }));
    expect(detailsList.every((el) => el.open)).toBe(true);
    expect(dialog).toHaveTextContent("Showing first 100 of 140");
    expect(
      within(dialog).getByRole("link", { name: "View all 140 in Skills" }),
    ).toHaveAttribute(
      "href",
      `/skills?access=${encodeURIComponent("mine,shared,org,others")}&owner=${member.userId}`,
    );

    // Inline filter narrows across groups immediately.
    const filterInput = within(dialog).getByRole("textbox", {
      name: "Filter affected resources",
    });
    fireEvent.change(filterInput, { target: { value: "reconciler" } });
    expect(
      within(dialog).getByRole("link", { name: /Inspect Invoice reconciler/ }),
    ).toHaveAttribute("href", "/skills/skill-43");
    expect(within(dialog).queryByText("Ops Bot 01")).not.toBeInTheDocument();
  });

  it("counts a pending-signup member once, so a full page is not followed by an empty one", () => {
    const members = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeMember(i + 1),
    );

    renderPage({
      members,
      total: PAGE_SIZE,
      // Two of the members on this page have not signed up yet. Counting them
      // as extra rows advertised a second page whose offset lands past the
      // last member, which rendered as "No results".
      pendingSignupMembers: [
        pendingSignupFor(members[0]),
        pendingSignupFor(members[4]),
      ],
    });

    expect(bodyRows()).toHaveLength(PAGE_SIZE);
    expect(screen.getByText("Page 1 of 1")).toBeInTheDocument();
    expect(screen.getAllByText(members[0].email)).toHaveLength(1);
    expect(screen.getAllByText("Pending (Slack)")).toHaveLength(2);
  });

  it("marks a pending-signup member on whatever page they sort onto", () => {
    // Page two of a two-page roster: the pending member is only in this page's
    // slice, and must be recognised here rather than stranded on page one.
    const members = Array.from({ length: 4 }, (_, i) => makeMember(i + 11));

    renderPage({
      members,
      total: PAGE_SIZE + members.length,
      pendingSignupMembers: [pendingSignupFor(members[2])],
      searchParams: "page=2",
    });

    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    const row = screen.getByText(members[2].email).closest("tr");
    expect(row).not.toBeNull();
    expect(
      within(row as HTMLElement).getByText("Pending (Slack)"),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Pending (Slack)")).toHaveLength(1);
  });
});

describe("Users settings — invitations tab", () => {
  const members = [makeMember(1)];

  it("offers the invitations tab when the deployment allows invitations", () => {
    renderPage({ members, total: 1 });

    expect(
      screen.getByRole("tab", { name: "Invitations" }),
    ).toBeInTheDocument();
  });

  it("copies a pending invitation's link again from its row", async () => {
    mocks.invitations = [
      {
        id: "invitation-9",
        email: "ada.lovelace@example.test",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      {
        id: "invitation-old",
        email: "late@example.test",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      },
    ];
    renderPage({ members, total: 1, searchParams: "tab=invitations" });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy invitation link ada.lovelace@example.test",
      }),
    );
    // The link the invite dialog showed: same invitation, email and name.
    expect(mocks.copyToClipboard).toHaveBeenCalledWith(
      `${window.location.origin}/auth/sign-up-with-invitation?invitationId=invitation-9&email=ada.lovelace%40example.test&name=Ada+Lovelace`,
    );
    // An expired invitation's link no longer works, so it is not offered.
    expect(
      screen.getByRole("button", {
        name: "Copy invitation link late@example.test",
      }),
    ).toBeDisabled();
  });

  it("confirms a link copied from a pending-signup row, as the Invitations tab does", async () => {
    const pending = makeMember(2);
    renderPage({
      members: [pending],
      total: 1,
      pendingSignupMembers: [pendingSignupFor(pending)],
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: `Copy invitation link ${pending.email}`,
      }),
    );

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Invitation link copied"),
    );
    expect(mocks.copyToClipboard).toHaveBeenCalledWith(
      expect.stringContaining("invitationId=invitation-1"),
    );
  });

  it("hides the tab switcher entirely when invitations are disabled", () => {
    renderPage({ members, total: 1, disableInvitations: true });

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("falls back to the users tab for a ?tab=invitations link when invitations are disabled", () => {
    renderPage({
      members,
      total: 1,
      disableInvitations: true,
      searchParams: "tab=invitations",
    });

    expect(screen.getByText(members[0].email)).toBeInTheDocument();
    expect(screen.queryByText("No invitations")).not.toBeInTheDocument();
  });
});
