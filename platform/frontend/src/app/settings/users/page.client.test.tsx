import { E2eTestId } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bulkDeleteMembers: vi.fn(),
  canImpersonate: vi.fn(() => false),
  impersonateUser: vi.fn(),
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
    data: { data: [], pagination: { total: 0 } },
    isPending: false,
    isFetching: false,
  })),
  useCancelInvitationMutation: vi.fn(() => ({ mutateAsync: vi.fn() })),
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
vi.mock("@/lib/role.query", () => ({ useRoles: () => ({ data: [] }) }));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));
vi.mock("@/components/search-input", () => ({
  SearchInput: () => <input aria-label="Search users by name and email" />,
}));
vi.mock("../layout", () => ({ useSetSettingsAction: () => vi.fn() }));

import {
  useAllPermissions,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useDisableInvitations } from "@/lib/config/config.query";
import { type Member, useMembersPaginated } from "@/lib/member.query";
import { useSearchParams } from "@/lib/navigation";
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
    expect(mocks.impersonateUser).toHaveBeenCalledWith(other.userId);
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
    fireEvent.click(screen.getByRole("button", { name: "Remove users" }));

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

  it("hides the tab switcher entirely when invitations are disabled", () => {
    renderPage({ members, total: 1, disableInvitations: true });

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("keeps the users table on invitation links for users with read access only", () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    renderPage({ members, total: 1, searchParams: "tab=invitations" });

    expect(screen.getByText(members[0].email)).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByText("No invitations")).not.toBeInTheDocument();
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
