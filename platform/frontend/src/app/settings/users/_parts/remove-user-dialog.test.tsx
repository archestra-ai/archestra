import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Member } from "@/lib/member.query";
import { RemoveUserDialog } from "./remove-user-dialog";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", name: "Admin" } } }),
  useHasPermissions: () => ({ data: true, isPending: false }),
}));
vi.mock("@/lib/organization.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization.query")>()),
  useOrganization: () => ({ data: undefined }),
}));
vi.mock("@/lib/member-options.query", () => ({
  useMemberOptionsReferences: () => ({ data: [] }),
  useMemberOptionsPage: () => ({ data: undefined, isPending: false }),
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  bulkDeleteMembers: vi.fn(),
  getMemberOwnedResources: vi.fn(),
  getProjects: vi.fn(),
  getTeams: vi.fn(),
}));

const bulkDeleteMembers = vi.mocked(archestraApiSdk.bulkDeleteMembers);
const getMemberOwnedResources = vi.mocked(
  archestraApiSdk.getMemberOwnedResources,
);

const getProjects = vi.mocked(archestraApiSdk.getProjects);
const getTeams = vi.mocked(archestraApiSdk.getTeams);

const member = {
  id: "member-1",
  userId: "user-1",
  name: "Synthetic Member",
  email: "member@example.com",
} as Member;

function removalResult(
  failed: { kind: "member"; id: string; error: string }[],
) {
  return {
    data: {
      succeeded: failed.length ? [] : [{ kind: "member", id: member.id }],
      failed,
    },
    error: undefined,
  } as unknown as Awaited<ReturnType<typeof archestraApiSdk.bulkDeleteMembers>>;
}

function page<T>(rows: object[]) {
  return {
    data: { data: rows, pagination: { total: rows.length } },
    error: undefined,
  } as unknown as T;
}

function renderDialog(onOpenChange: (open: boolean) => void) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RemoveUserDialog member={member} onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  );
}

describe("RemoveUserDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMemberOwnedResources.mockResolvedValue({
      data: { shared: [], personal: [] },
      error: undefined,
    } as unknown as Awaited<
      ReturnType<typeof archestraApiSdk.getMemberOwnedResources>
    >);
    getProjects.mockResolvedValue(page([]));
    getTeams.mockResolvedValue(page([]));
  });

  it("keeps a failed removal open and retryable, and closes after a later success", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    const onOpenChange = vi.fn();
    bulkDeleteMembers
      .mockResolvedValueOnce(
        removalResult([
          { kind: "member", id: member.id, error: "No longer a member" },
        ]),
      )
      .mockResolvedValueOnce(removalResult([]));
    renderDialog(onOpenChange);

    const remove = await screen.findByRole("button", { name: "Remove user" });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to remove member", {
        description: "No longer a member",
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove user" })).toBeEnabled(),
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove user" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(bulkDeleteMembers).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledWith("Member removed");

    window.removeEventListener("unhandledrejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("lists shared projects as moving, private ones as deleted, and the teams that stay", async () => {
    getProjects.mockResolvedValue(
      page([
        {
          id: "project-1",
          name: "Launch plan",
          visibility: "team",
          shareTeamNames: ["Support"],
          shareUserNames: null,
        },
        { id: "project-2", name: "Private notes", visibility: null },
      ]),
    );
    getTeams.mockResolvedValue(
      page([
        { id: "team-1", name: "Field team", createdBy: member.userId },
        { id: "team-2", name: "Other team", createdBy: "admin-1" },
      ]),
    );
    bulkDeleteMembers.mockResolvedValue(removalResult([]));
    renderDialog(vi.fn());

    expect(await screen.findByText("Launch plan")).toBeInTheDocument();
    expect(screen.getByText("Support")).toBeInTheDocument();
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(screen.queryByText("Private notes")).not.toBeInTheDocument();
    expect(
      await screen.findByText(/stay, with their members and access/),
    ).toHaveTextContent("Field team.");
    expect(screen.queryByText(/Other team/)).not.toBeInTheDocument();
    expect(getProjects).toHaveBeenCalledWith({
      query: expect.objectContaining({ owner: [member.userId] }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove user" }));
    await waitFor(() =>
      expect(bulkDeleteMembers).toHaveBeenCalledWith({
        body: {
          targets: [{ kind: "member", id: member.id }],
          newOwnerId: "admin-1",
        },
      }),
    );
  });
});
