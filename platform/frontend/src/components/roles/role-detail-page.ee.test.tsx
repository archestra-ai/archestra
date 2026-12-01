import { archestraApiClient } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SettingsPageHeader } from "@/app/settings/layout";
import {
  useAllPermissions,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { RoleDetailPage } from "./role-detail-page.ee";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
// Invitations are listed by the auth client, not the generated API client.
vi.mock("@/lib/clients/auth/auth-client");

const layout = vi.hoisted(() => ({
  setPageHeader: vi.fn(),
  setActionButton: vi.fn(),
}));
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsPageHeader: () => layout.setPageHeader,
  useSetSettingsAction: () => layout.setActionButton,
}));

const API_ORIGIN = "http://localhost:9000";
const server = setupServer();

const customRole = {
  id: "role-1",
  name: "Reviewer",
  role: "reviewer",
  description: "Reads everything, changes nothing.",
  predefined: false,
  permission: { agent: ["read"], chat: ["read"] },
  organizationId: "org-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const adminRole = {
  ...customRole,
  id: "admin",
  name: "admin",
  role: "admin",
  description: null,
  predefined: true,
  permission: predefinedPermissionsMap.admin,
};

const page = (body: object) => ({
  data: [],
  pagination: {
    currentPage: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
    hasNext: false,
    hasPrev: false,
  },
  ...body,
});

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  layout.setPageHeader.mockClear();
  layout.setActionButton.mockClear();
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: predefinedPermissionsMap.admin,
  } as never);
  server.use(
    http.get(`${API_ORIGIN}/api/roles`, () =>
      HttpResponse.json({
        data: [adminRole, customRole],
        pagination: {
          currentPage: 1,
          limit: 100,
          total: 2,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      }),
    ),
  );
  vi.mocked(useSession).mockReturnValue({
    data: { session: { activeOrganizationId: "org-1" } },
    isPending: false,
  } as never);
  vi.mocked(authClient.organization.listInvitations)
    .mockClear()
    .mockResolvedValue({ data: [] });
  server.use(
    http.get(`${API_ORIGIN}/api/roles/:roleId`, ({ params }) =>
      HttpResponse.json(params.roleId === "admin" ? adminRole : customRole),
    ),
    http.get(`${API_ORIGIN}/api/teams`, () => HttpResponse.json([])),
    http.get(`${API_ORIGIN}/api/service-accounts`, () => HttpResponse.json([])),
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderPage(roleId: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return {
    queryClient,
    ...render(<RoleDetailPage roleId={roleId} />, { wrapper }),
  };
}

/** The header the page last handed the settings layout. */
function lastHeader(): SettingsPageHeader {
  return layout.setPageHeader.mock.lastCall?.[0];
}

/** The page's action buttons, rendered on their own so they can be queried. */
function renderActions(queryClient: QueryClient) {
  const node = layout.setActionButton.mock.lastCall?.[0];
  return render(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
  );
}

describe("RoleDetailPage", () => {
  it("shows the granted permissions of the role", async () => {
    renderPage("role-1");
    const agents = await screen.findByRole("region", { name: "Agents" });
    expect(within(agents).getByText("View agents")).toBeVisible();
    expect(within(agents).queryByText("Create agents")).toBeNull();
    expect(screen.queryByRole("region", { name: "Skills" })).toBeNull();
    expect(lastHeader().documentTitle).toBe("Reviewer");
    expect(lastHeader().description).toBe("Reads everything, changes nothing.");
  });

  it("a custom role's Edit opens the 2-step edit wizard dialog", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    const { queryClient } = renderPage("role-1");
    await screen.findByRole("region", { name: "Agents" });
    const actions = renderActions(queryClient);
    const edit = within(actions.container).getByRole("button", {
      name: "Edit",
    });
    expect(edit).toBeEnabled();
    edit.click();
    const dialog = await screen.findByRole("dialog", {
      name: "Edit custom role",
    });
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue(
      "Reviewer",
    );
    expect(
      within(dialog).getByRole("button", { name: "Details" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Permissions" }),
    ).toBeVisible();
    expect(push).not.toHaveBeenCalled();
  });

  it("a built-in role cannot be edited, only started from", async () => {
    const { queryClient } = renderPage("admin");
    await screen.findByRole("region", { name: "Agents" });
    const actions = renderActions(queryClient);
    expect(
      within(actions.container).getByRole("button", { name: "Edit" }),
    ).toBeDisabled();
    expect(lastHeader().documentTitle).toBe("admin");
    // Built-in roles carry the shared description, not an empty line.
    expect(lastHeader().description).toMatch(/Full access/);
  });

  it("lists the users holding the role directly, above the permissions", async () => {
    let roleFilter: string | null = null;
    server.use(
      http.get(`${API_ORIGIN}/api/members`, ({ request }) => {
        roleFilter = new URL(request.url).searchParams.get("role");
        return HttpResponse.json(
          page({
            data: [
              {
                id: "m1",
                userId: "u1",
                name: "Ada Lovelace",
                email: "ada@example.test",
                image: null,
                role: "reviewer",
                createdAt: "2026-01-01T00:00:00.000Z",
                twoFactorEnabled: false,
              },
            ],
            pagination: {
              currentPage: 1,
              limit: 20,
              total: 1,
              totalPages: 1,
              hasNext: false,
              hasPrev: false,
            },
          }),
        );
      }),
    );
    renderPage("role-1");
    // No team or service account holds it, so the Users tile opens by itself.
    const users = await screen.findByRole("tab", { name: /Users/ });
    await waitFor(() => expect(users).toHaveAttribute("aria-selected", "true"));
    const panel = screen.getByRole("tabpanel");
    await waitFor(() =>
      expect(within(panel).getByText("Ada Lovelace")).toBeVisible(),
    );
    // The API filters by the role's identifier, not its display name.
    expect(roleFilter).toBe("reviewer");
    // Both sections share the page: usage first, then the permissions.
    const usage = screen.getByRole("heading", { name: "Usage" });
    const permissions = screen.getByRole("heading", { name: "Permissions" });
    expect(
      usage.compareDocumentPosition(permissions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole("region", { name: "Agents" })).toBeVisible();
  });

  it("lists the pending invitations that carry the role, counted as the server counts them", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/roles/:roleId`, () =>
        HttpResponse.json({
          ...customRole,
          usage: { users: 0, invitations: 1, teams: 0, serviceAccounts: 0 },
        }),
      ),
      http.get(`${API_ORIGIN}/api/members`, () => HttpResponse.json(page({}))),
    );
    vi.mocked(authClient.organization.listInvitations).mockResolvedValue({
      data: [
        {
          id: "inv-1",
          email: "newcomer@example.test",
          role: "member,reviewer",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          id: "inv-2",
          email: "someone-else@example.test",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          id: "inv-3",
          email: "cancelled@example.test",
          role: "reviewer",
          status: "canceled",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ],
    });
    renderPage("role-1");

    // Only an invitation holds the role, so its tile opens by itself: the
    // delete dialog's "See who holds it" lands on the holder.
    const invitations = await screen.findByRole("tab", {
      name: /Invitations/,
    });
    await waitFor(() =>
      expect(invitations).toHaveAttribute("aria-selected", "true"),
    );
    expect(invitations).toHaveTextContent("1");
    const panel = screen.getByRole("tabpanel");
    const row = await within(panel).findByRole("link", {
      name: /newcomer@example.test/,
    });
    // An invitation is cancelled on the Users page's Invitations tab.
    expect(row).toHaveAttribute(
      "href",
      "/settings/users?tab=invitations&name=newcomer%40example.test",
    );
    expect(within(panel).queryByText("someone-else@example.test")).toBeNull();
    expect(within(panel).queryByText("cancelled@example.test")).toBeNull();
  });

  it("keeps the permissions readable for a viewer who may not list people", async () => {
    // Only the people lists need their own read permissions; the role page
    // itself does not, so it must not ask for them on the viewer's behalf.
    vi.mocked(useHasPermissions).mockImplementation(((permissions: object) => ({
      data: !(
        "team" in permissions ||
        "member" in permissions ||
        "serviceAccount" in permissions
      ),
    })) as never);
    const asked: string[] = [];
    server.events.on("request:start", ({ request }) => {
      asked.push(new URL(request.url).pathname);
    });

    renderPage("role-1");

    expect(
      await screen.findByText(
        "You don't have permission to see who holds this role.",
      ),
    ).toBeVisible();
    expect(await screen.findByRole("region", { name: "Agents" })).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(asked).not.toContain("/api/teams");
    expect(asked).not.toContain("/api/members");
    expect(asked).not.toContain("/api/service-accounts");
    expect(authClient.organization.listInvitations).not.toHaveBeenCalled();
  });

  it("renders immediately with zero skeletons when the role and its usage are already in the list cache", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      [
        "roles",
        "list",
        "paginated",
        { limit: 10, offset: 0, kind: "custom", withUsage: true },
      ],
      {
        data: [
          {
            ...customRole,
            usage: { users: 0, invitations: 0, teams: 0, serviceAccounts: 0 },
          },
        ],
        pagination: {
          currentPage: 1,
          limit: 10,
          total: 1,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      },
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <RoleDetailPage roleId="role-1" />
      </QueryClientProvider>,
    );

    // Synchronous first render: real title, 0 skeletons, and empty holder state immediately.
    expect(lastHeader().documentTitle).toBe("Reviewer");
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(
      0,
    );
    expect(
      screen.getByText("No team passes this role to its members."),
    ).toBeVisible();
  });
});
