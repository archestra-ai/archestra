// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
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
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useMembersPaginated } from "@/lib/member.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useServiceAccounts } from "@/lib/service-account.query";
import { useTeams } from "@/lib/teams/team.query";
import { RolePage } from "./role-page.ee";

vi.mock("@/lib/organization.query");

type Role = archestraApiTypes.GetRoleResponses["200"];

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/teams/team.query");
vi.mock("@/lib/service-account.query");
vi.mock("@/lib/member.query");
vi.mock("sonner");

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.releasePointerCapture = vi.fn();

const API = "http://localhost:9000";
const server = setupServer();
const push = vi.fn();
let search = new URLSearchParams();
let permitted = true;

const member = {
  id: "member",
  name: "member",
  role: "member",
  description: null,
  predefined: true,
  labels: [],
  permission: { chat: ["read", "create"] },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: null,
} as unknown as Role;
const reviewer = {
  id: "role-1",
  name: "Reviewer",
  role: "reviewer",
  description: "Reads everything, changes nothing.",
  predefined: false,
  labels: [],
  permission: { agent: ["read"], skill: ["read"] },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: null,
} as unknown as Role;
let requests: { method: string; body?: unknown }[];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => server.resetHandlers());
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API });
  search = new URLSearchParams();
  permitted = true;
  requests = [];
  vi.mocked(useRouter).mockReturnValue({ push } as never);
  vi.mocked(useSearchParams).mockImplementation(() => search as never);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: predefinedPermissionsMap.admin,
  } as never);
  vi.mocked(useHasPermissions).mockImplementation(
    () => ({ data: permitted, isPending: false }) as never,
  );
  vi.mocked(useTeams).mockReturnValue({
    data: [
      { id: "t-1", name: "QA team", description: "", roles: ["reviewer"] },
      { id: "t-2", name: "Sales", description: "", roles: ["member"] },
    ],
    isPending: false,
  } as never);
  vi.mocked(useServiceAccounts).mockReturnValue({
    data: [{ id: "sa-1", name: "CI bot", role: "reviewer", disabled: false }],
    isPending: false,
  } as never);
  vi.mocked(useMembersPaginated).mockReturnValue({
    data: {
      data: [
        {
          id: "m-1",
          name: "Rosa Lindqvist",
          email: "rosa@example.com",
          image: null,
        },
      ],
      pagination: { total: 1 },
    },
    isPending: false,
    isFetching: false,
  } as never);
  server.use(
    http.get(`${API}/api/roles`, () =>
      HttpResponse.json({
        data: [member, reviewer],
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
    http.post(`${API}/api/roles`, async ({ request }) => {
      const body = await request.json();
      requests.push({ method: "create", body });
      return HttpResponse.json({ ...reviewer, id: "role-2" });
    }),
    http.put(`${API}/api/roles/:id`, async ({ request }) => {
      const body = await request.json();
      requests.push({ method: "update", body });
      return HttpResponse.json(reviewer);
    }),
    http.patch(`${API}/api/roles/:id`, async ({ request }) => {
      const body = await request.json();
      requests.push({ method: "update", body });
      return HttpResponse.json(reviewer);
    }),
  );
});

function renderPage(role?: Role) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <RolePage role={role} />
    </QueryClientProvider>,
  );
}

describe("RolePage", () => {
  it("creates a role from a copied one with the edited permissions", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(screen.getByPlaceholderText("Role name"), "QA");
    const howToStart = await screen.findByRole("radiogroup", {
      name: "How to start",
    });
    const copy = within(howToStart).getByRole("radio", {
      name: /A custom role/,
    });
    await waitFor(() => expect(copy).toBeEnabled());
    await user.click(copy);
    await user.click(
      screen.getByRole("combobox", { name: "Custom role to copy" }),
    );
    await user.click(await screen.findByRole("option", { name: /Reviewer/ }));

    const agents = screen.getByRole("group", { name: "Agents" });
    expect(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    ).toBeChecked();
    await user.click(
      within(agents).getByRole("checkbox", { name: "Create agents" }),
    );
    expect(screen.getByText(/^3 of \d+ selected$/)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Create role" }));
    await waitFor(() =>
      expect(requests).toEqual([
        {
          method: "create",
          body: {
            name: "QA",
            permission: { agent: ["read", "create"], skill: ["read"] },
            labels: [],
          },
        },
      ]),
    );
    expect(push).toHaveBeenCalledWith("/next/settings/roles/role-2");
  });

  it("won't create a role without a name or a permission", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });
    await user.click(screen.getByRole("button", { name: "Create role" }));
    expect(screen.getAllByText("Enter a name.").length).toBeGreaterThan(0);
    await user.type(screen.getByPlaceholderText("Role name"), "QA");
    await user.click(screen.getByRole("button", { name: "Create role" }));
    expect(
      screen.getAllByText("Grant at least one permission.").length,
    ).toBeGreaterThan(0);
    expect(requests).toEqual([]);
  });

  it("opens on the role a deep link names", async () => {
    search = new URLSearchParams("from=member");
    renderPage();
    const presets = await screen.findByRole("radiogroup", {
      name: "Preset roles",
    });
    expect(
      within(presets).getByRole("radio", { name: /Member/ }),
    ).toBeChecked();
    expect(await screen.findByText(/^2 of \d+ selected$/)).toBeVisible();
  });

  it("edits a custom role in place, sending what changed", async () => {
    const user = userEvent.setup();
    renderPage(reviewer);
    await user.click(
      within(screen.getByRole("group", { name: "Agents" })).getByRole(
        "checkbox",
        { name: "Create agents" },
      ),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(requests).toEqual([
        {
          method: "update",
          body: {
            name: "Reviewer",
            description: "Reads everything, changes nothing.",
            permission: { agent: ["read", "create"], skill: ["read"] },
            labels: [],
          },
        },
      ]),
    );
  });

  it("lists who holds the role: teams, people and service accounts", async () => {
    const user = userEvent.setup();
    renderPage(reviewer);
    expect(await screen.findByText("QA team")).toBeVisible();
    expect(screen.queryByText("Sales")).toBeNull();
    await user.click(screen.getByRole("radio", { name: /People/ }));
    expect(screen.getByText("Rosa Lindqvist")).toBeVisible();
    expect(useMembersPaginated).toHaveBeenCalledWith(
      expect.objectContaining({ role: "reviewer" }),
      { enabled: true },
    );
    await user.click(screen.getByRole("radio", { name: /Service accounts/ }));
    expect(screen.getByText("CI bot")).toBeVisible();
  });

  it("keeps a built-in role read-only, offering a copy", async () => {
    const user = userEvent.setup();
    renderPage(member);
    expect(screen.getByText("Built-in")).toBeVisible();
    expect(screen.queryByPlaceholderText("Role name")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(
      await screen.findByRole("menuitem", { name: /New role from this one/ }),
    );
    expect(push).toHaveBeenCalledWith("/next/settings/roles/new?from=member");
    expect(screen.queryByRole("menuitem", { name: /Delete/ })).toBeNull();
  });

  it("lets a reader without update permission only read a custom role", () => {
    permitted = false;
    renderPage(reviewer);
    expect(screen.getByText("You can view this role")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});
