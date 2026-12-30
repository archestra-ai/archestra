import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteServiceAccountDialog } from "./delete-service-account-dialog";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/auth.query")>()),
  useSession: () => ({ data: { user: { id: "admin-1", name: "Admin" } } }),
}));
const organization = vi.hoisted(() => ({
  current: undefined as { departingMemberOwnerId: string | null } | undefined,
}));
vi.mock("@/lib/organization.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization.query")>()),
  useOrganization: () => ({ data: organization.current }),
}));
vi.mock("@/lib/member-options.query", () => ({
  useMemberOptionsReferences: ({ ids }: { ids: string[] }) => ({
    data: ids.map((id) => ({ id, name: "Configured Owner", email: "" })),
  }),
  useMemberOptionsPage: () => ({ data: undefined, isPending: false }),
}));
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  deleteServiceAccount: vi.fn(),
  getServiceAccountOwnedResources: vi.fn(),
}));

const deleteServiceAccount = vi.mocked(archestraApiSdk.deleteServiceAccount);
const getOwnedResources = vi.mocked(
  archestraApiSdk.getServiceAccountOwnedResources,
);

const account = { id: "account-1", name: "Deploy bot" };

function owns(data: { shared: object[]; deleted: object[] }) {
  getOwnedResources.mockResolvedValue({
    data,
    error: undefined,
  } as unknown as Awaited<
    ReturnType<typeof archestraApiSdk.getServiceAccountOwnedResources>
  >);
}

function renderDialog(onDeleted = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <DeleteServiceAccountDialog
        account={account}
        onOpenChange={vi.fn()}
        onDeleted={onDeleted}
      />
    </QueryClientProvider>,
  );
  return onDeleted;
}

const project = {
  id: "project-1",
  kind: "project",
  name: "Runbooks",
  sharedWith: { organization: false, teams: ["Field team"], people: 0 },
};

const schedule = {
  id: "schedule-1",
  kind: "scheduledTask",
  name: "Nightly report",
  sharedWith: { organization: false, teams: [], people: 0 },
};

describe("DeleteServiceAccountDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    organization.current = undefined;
    deleteServiceAccount.mockResolvedValue({
      data: { success: true },
      error: undefined,
    } as unknown as Awaited<
      ReturnType<typeof archestraApiSdk.deleteServiceAccount>
    >);
  });

  it("lists what moves and what is deleted, and sends the new owner", async () => {
    owns({
      shared: [project, schedule],
      deleted: [
        { kind: "apiKey", count: 2 },
        { kind: "oauthClient", count: 1 },
      ],
    });
    const onDeleted = renderDialog();

    expect(await screen.findByText("Runbooks")).toBeInTheDocument();
    expect(screen.getByText("Field team")).toBeInTheDocument();
    expect(screen.getByText("Moves to")).toHaveTextContent("Moves to you");
    expect(screen.getByText("API keys")).toBeInTheDocument();
    expect(screen.getByText("OAuth client")).toBeInTheDocument();
    // The scheduled task moves, paused, and the picker says so.
    expect(screen.getByText("Nightly report")).toBeInTheDocument();
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(
      screen.getByText(/paused until the new owner turns them back on/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("New owner")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Delete service account" }),
    );

    await waitFor(() =>
      expect(deleteServiceAccount).toHaveBeenCalledWith({
        path: { id: "account-1" },
        query: { newOwnerId: "admin-1" },
      }),
    );
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  });

  it("starts on the organization's configured new owner", async () => {
    organization.current = { departingMemberOwnerId: "owner-9" };
    owns({ shared: [project], deleted: [] });
    renderDialog();

    expect(await screen.findByText("Runbooks")).toBeInTheDocument();
    expect(screen.getByText("Moves to")).toHaveTextContent(
      "Moves to Configured Owner",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Delete service account" }),
    );

    await waitFor(() =>
      expect(deleteServiceAccount).toHaveBeenCalledWith({
        path: { id: "account-1" },
        query: { newOwnerId: "owner-9" },
      }),
    );
  });

  it("asks for no owner when the account created nothing", async () => {
    owns({ shared: [], deleted: [{ kind: "apiKey", count: 1 }] });
    renderDialog();

    expect(await screen.findByText("API key")).toBeInTheDocument();
    expect(screen.queryByLabelText("New owner")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Delete service account" }),
    );

    await waitFor(() =>
      expect(deleteServiceAccount).toHaveBeenCalledWith({
        path: { id: "account-1" },
        query: { newOwnerId: undefined },
      }),
    );
  });
});
