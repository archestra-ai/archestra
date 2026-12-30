import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bulkDeleteMembers: vi.fn(),
  canImpersonate: vi.fn(() => false),
  impersonateUser: vi.fn(),
  invitations: [] as unknown[],
}));

vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/member.query", () => ({
  memberOwnedResourcesQuery: (userId: string) => ({
    queryKey: ["member-owned-resources", userId],
    queryFn: async () => ({ shared: [], personal: [], blockedReason: null }),
  }),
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
  useCancelInvitationMutation: vi.fn(() => ({ mutate: vi.fn() })),
  useCreateInvitation: vi.fn(() => ({ mutateAsync: vi.fn() })),
  useRemoveMember: vi.fn(() => ({ mutateAsync: vi.fn() })),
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
vi.mock("@/lib/role.query", () => ({
  useRoles: () => ({ data: [], isPending: false }),
}));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));

import {
  useAllPermissions,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useDisableInvitations } from "@/lib/config/config.query";
import { type Member, useMembersPaginated } from "@/lib/member.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useActiveOrganizationId,
  useDeletePendingSignupMember,
  useMemberSignupStatus,
  useOrganization,
} from "@/lib/organization.query";
import NextUsersPage from "./page";

const CURRENT_USER_ID = "user-current";
const PAGE_SIZE = 20;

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

/** A member who was auto-provisioned and never completed signup. */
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
    data: isPending ? undefined : { data: members, pagination: { total } },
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
      <NextUsersPage />
    </QueryClientProvider>,
  );
}

function usersTable() {
  return within(screen.getByRole("region", { name: "Users" })).getByRole(
    "table",
  );
}

function bodyRows() {
  const [, body] = within(usersTable()).getAllByRole("rowgroup");
  return within(body).getAllByRole("row");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invitations = [];
  mocks.canImpersonate.mockReturnValue(false);
  vi.mocked(usePathname).mockReturnValue("/next/settings/users");
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: CURRENT_USER_ID } },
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

describe("Users", () => {
  it("shows a loading status instead of a blank list while members are pending", () => {
    renderPage({ members: [], total: 0, isPending: true });

    expect(screen.getByRole("status")).toHaveTextContent("Loading users…");
  });

  it("offers view-as for every listed member except the caller", async () => {
    mocks.canImpersonate.mockReturnValue(true);
    const self = { ...makeMember(1), userId: CURRENT_USER_ID };
    const other = makeMember(2);
    renderPage({ members: [self, other], total: 2 });

    await userEvent.click(
      screen.getByRole("button", { name: `Actions for ${self.email}` }),
    );
    expect(
      screen.queryByRole("menuitem", { name: "View as user" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Remove user/ }),
    ).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");

    await userEvent.click(
      screen.getByRole("button", { name: `Actions for ${other.email}` }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "View as user" }),
    );
    expect(mocks.impersonateUser).toHaveBeenCalledWith(other.userId);
  });

  it("submits accepted and pending users in one mixed bulk request", async () => {
    const accepted = makeMember(1);
    const pending = makeMember(2);
    renderPage({
      members: [accepted, pending],
      total: 2,
      pendingSignupMembers: [pendingSignupFor(pending)],
    });

    await userEvent.click(screen.getByLabelText(`Select ${accepted.email}`));
    await userEvent.click(screen.getByLabelText(`Select ${pending.email}`));
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove users" }));

    expect(mocks.bulkDeleteMembers).toHaveBeenCalledWith(
      [
        { kind: "member", id: accepted.id },
        { kind: "pendingSignup", id: pending.userId },
      ],
      expect.any(Object),
    );
  });

  it("counts a pending-signup member once, so a full page is not followed by an empty one", () => {
    const members = Array.from({ length: PAGE_SIZE }, (_, i) =>
      makeMember(i + 1),
    );
    renderPage({
      members,
      total: PAGE_SIZE,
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
    const members = Array.from({ length: 4 }, (_, i) => makeMember(i + 21));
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

describe("Users: invitations", () => {
  const members = [makeMember(1)];
  const invitation = {
    id: "invitation-9",
    email: "new-person@example.test",
    role: "member",
    status: "pending",
    expiresAt: "2099-01-01T00:00:00.000Z",
    organizationId: "org-1",
    inviterId: CURRENT_USER_ID,
  };

  it("offers Invite user when the deployment allows invitations", () => {
    renderPage({ members, total: 1 });

    expect(
      screen.getByRole("button", { name: "Invite user" }),
    ).toBeInTheDocument();
  });

  it("hides Invite user when invitations are disabled", () => {
    renderPage({ members, total: 1, disableInvitations: true });

    expect(
      screen.queryByRole("button", { name: "Invite user" }),
    ).not.toBeInTheDocument();
  });

  it("lists open invitations below the users, and none when there are none", () => {
    renderPage({ members, total: 1 });
    expect(
      screen.queryByRole("region", { name: "Invitations" }),
    ).not.toBeInTheDocument();
  });

  it("shows an open invitation with a way to cancel it", () => {
    mocks.invitations = [invitation];
    renderPage({ members, total: 1 });

    const section = screen.getByRole("region", { name: "Invitations" });
    expect(within(section).getByText(invitation.email)).toBeInTheDocument();
    expect(
      within(section).getByRole("button", {
        name: `Cancel the invitation for ${invitation.email}`,
      }),
    ).toBeInTheDocument();
  });
});
