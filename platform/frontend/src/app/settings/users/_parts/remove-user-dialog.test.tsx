import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Member } from "@/lib/member.query";
import { RemoveUserDialog } from "./remove-user-dialog";

const settings = vi.hoisted(() => ({
  configuredOwnerId: null as string | null,
  members: [] as { id: string; name: string }[],
}));

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", name: "Admin" } } }),
}));
vi.mock("@/lib/organization.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization.query")>()),
  useOrganization: () => ({
    data: { departingMemberOwnerId: settings.configuredOwnerId },
  }),
}));
vi.mock("@/lib/member-options.query", () => ({
  useMemberOptionsReferences: ({ ids }: { ids: string[] }) => ({
    data: settings.members.filter((option) => ids.includes(option.id)),
  }),
  useMemberOptionsPage: () => ({ data: undefined, isPending: false }),
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  bulkDeleteMembers: vi.fn(),
  getMemberOwnedResources: vi.fn(),
}));

const bulkDeleteMembers = vi.mocked(archestraApiSdk.bulkDeleteMembers);
const getMemberOwnedResources = vi.mocked(
  archestraApiSdk.getMemberOwnedResources,
);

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

function ownedResources(data: {
  shared: object[];
  personal: object[];
  blockedReason?: string | null;
  missingPermissions?: string[];
}): Awaited<ReturnType<typeof archestraApiSdk.getMemberOwnedResources>> {
  return { data, error: undefined } as unknown as Awaited<
    ReturnType<typeof archestraApiSdk.getMemberOwnedResources>
  >;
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
    settings.configuredOwnerId = null;
    settings.members = [];
    getMemberOwnedResources.mockResolvedValue({
      data: { shared: [], personal: [] },
      error: undefined,
    } as unknown as Awaited<
      ReturnType<typeof archestraApiSdk.getMemberOwnedResources>
    >);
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

  it("lists the teams they created and what they share as moving to the new owner, and counts what is deleted", async () => {
    getMemberOwnedResources.mockResolvedValue(
      ownedResources({
        shared: [
          {
            id: "project-1",
            kind: "project",
            name: "Launch plan",
            sharedWith: { organization: false, teams: ["Support"], people: 0 },
          },
          {
            id: "team-1",
            kind: "team",
            name: "Field team",
            sharedWith: { organization: false, teams: [], people: 3 },
          },
          {
            id: "team-2",
            kind: "team",
            name: "Solo team",
            sharedWith: { organization: false, teams: [], people: 0 },
          },
        ],
        personal: [{ kind: "project", count: 2 }],
      }),
    );
    bulkDeleteMembers.mockResolvedValue(removalResult([]));
    renderDialog(vi.fn());

    const fieldTeam = (await screen.findByText("Field team")).closest("li");
    expect(fieldTeam).toHaveTextContent("3 members");
    expect(screen.getByText("Solo team").closest("li")).toHaveTextContent(
      "No other members",
    );
    expect(screen.getByText("Launch plan").closest("li")).toHaveTextContent(
      "Support",
    );
    expect(screen.getByText("Moves to").parentElement).toHaveTextContent(
      "Moves to you",
    );
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(screen.getByText("Projects").closest("li")).toHaveTextContent("2");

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

  it("asks for a new owner when the only thing they own is a team they created", async () => {
    getMemberOwnedResources.mockResolvedValue(
      ownedResources({
        shared: [
          {
            id: "team-1",
            kind: "team",
            name: "Field team",
            sharedWith: { organization: false, teams: [], people: 1 },
          },
        ],
        personal: [],
      }),
    );
    renderDialog(vi.fn());

    expect(await screen.findByText("Field team")).toBeInTheDocument();
    expect(screen.getByText("New owner")).toBeInTheDocument();
    expect(screen.getByText("Field team").closest("li")).toHaveTextContent(
      "1 member",
    );
  });

  it("shows why the removal is not allowed under the picker, before anything is tried", async () => {
    getMemberOwnedResources.mockResolvedValue(
      ownedResources({
        shared: [
          {
            id: "team-1",
            kind: "team",
            name: "Field team",
            sharedWith: { organization: false, teams: [], people: 1 },
          },
        ],
        personal: [],
        blockedReason: "Ask an administrator.",
        missingPermissions: [
          "agent:admin",
          "skill:admin",
          "project:admin",
          "team:admin",
          "member:update",
        ],
      }),
    );
    renderDialog(vi.fn());

    expect(
      await screen.findByText(/needs 5 permissions you don't have/),
    ).toBeVisible();
    expect(screen.getByText("agent:admin")).toBeVisible();
    expect(screen.getByText("+1 more")).toBeVisible();
    expect(screen.queryByText("member:update")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove user" })).toBeDisabled();
    expect(bulkDeleteMembers).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("lists the scheduled tasks and webhook triggers that run as them as moving, paused", async () => {
    getMemberOwnedResources.mockResolvedValue(
      ownedResources({
        shared: [
          {
            id: "schedule-1",
            kind: "scheduledTask",
            name: "Nightly report",
            sharedWith: { organization: false, teams: [], people: 0 },
          },
          {
            id: "webhook-1",
            kind: "webhookTrigger",
            name: "Issue opened",
            sharedWith: { organization: false, teams: [], people: 0 },
          },
        ],
        personal: [],
      }),
    );
    renderDialog(vi.fn());

    expect(await screen.findByText("Nightly report")).toBeInTheDocument();
    expect(screen.getByText("Scheduled task")).toBeInTheDocument();
    expect(screen.getByText("Webhook trigger")).toBeInTheDocument();
    expect(screen.getByText("Nightly report").closest("li")).toHaveTextContent(
      "Paused",
    );
    expect(
      screen.getByText(/paused until the new owner turns them back on/),
    ).toBeInTheDocument();
  });

  describe("the new owner it starts on", () => {
    const team = {
      id: "team-1",
      kind: "team",
      name: "Field team",
      sharedWith: { organization: false, teams: [], people: 1 },
    };
    const remove = async () => {
      getMemberOwnedResources.mockResolvedValue(
        ownedResources({ shared: [team], personal: [] }),
      );
      bulkDeleteMembers.mockResolvedValue(removalResult([]));
      renderDialog(vi.fn());
      expect(await screen.findByText("Field team")).toBeInTheDocument();
      const movesTo = screen.getByText("Moves to").textContent;
      fireEvent.click(screen.getByRole("button", { name: "Remove user" }));
      await waitFor(() => expect(bulkDeleteMembers).toHaveBeenCalled());
      return {
        movesTo,
        newOwnerId: bulkDeleteMembers.mock.calls[0]?.[0]?.body?.newOwnerId,
      };
    };

    it("is the organization's configured new owner", async () => {
      settings.configuredOwnerId = "owner-9";
      settings.members = [{ id: "owner-9", name: "Configured Owner" }];

      expect(await remove()).toEqual({
        movesTo: "Moves to Configured Owner",
        newOwnerId: "owner-9",
      });
    });

    it("is you when nothing is configured", async () => {
      expect(await remove()).toEqual({
        movesTo: "Moves to you",
        newOwnerId: "admin-1",
      });
    });

    it("is you when the configured new owner is the person being removed", async () => {
      settings.configuredOwnerId = member.userId;
      settings.members = [{ id: member.userId, name: "Synthetic Member" }];

      expect(await remove()).toEqual({
        movesTo: "Moves to you",
        newOwnerId: "admin-1",
      });
    });

    it("is you when the configured new owner is no longer a member", async () => {
      settings.configuredOwnerId = "gone-1";

      expect(await remove()).toEqual({
        movesTo: "Moves to you",
        newOwnerId: "admin-1",
      });
    });
  });
});
