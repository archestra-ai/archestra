// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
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
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { RolesList } from "./roles-list.ee";

vi.mock("@/lib/organization.query");

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("sonner");
vi.mock("@/components/roles/built-in-roles-dialog.ee", () => ({
  BuiltInRolesDialog: () => null,
}));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const API = "http://localhost:9000";
const server = setupServer();
const push = vi.fn();
let search = new URLSearchParams();
let names: (string | null)[];
let deleted: string[];

const roles = [
  {
    id: "role-1",
    name: "Reviewer",
    role: "reviewer",
    description: "Reads everything",
    predefined: false,
    permission: { agent: ["read"] },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: null,
  },
  {
    id: "role-2",
    name: "Auditor",
    role: "auditor",
    description: null,
    predefined: false,
    permission: { agent: ["read"], skill: ["read"] },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: null,
  },
];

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
  names = [];
  deleted = [];
  vi.mocked(useRouter).mockReturnValue({ push, replace: push } as never);
  vi.mocked(usePathname).mockReturnValue("/next/settings/roles");
  vi.mocked(useSearchParams).mockImplementation(() => search as never);
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
  server.use(
    http.get(`${API}/api/roles`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      names.push(params.get("name"));
      expect(params.get("kind")).toBe("custom");
      const name = params.get("name")?.toLowerCase() ?? "";
      const data = roles.filter((role) =>
        role.name.toLowerCase().includes(name),
      );
      return HttpResponse.json({
        data,
        pagination: {
          currentPage: 1,
          limit: 100,
          total: data.length,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      });
    }),
    http.delete(`${API}/api/roles/:id`, ({ params }) => {
      deleted.push(String(params.id));
      return HttpResponse.json({ success: true });
    }),
  );
});

function renderList() {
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
      <RolesList
        createButton={<button type="button">Create role</button>}
        debugAction={null}
      />
    </QueryClientProvider>,
  );
}

describe("RolesList", () => {
  it("lists the custom roles with how many permissions each grants", async () => {
    renderList();
    const reviewer = (
      await screen.findByRole("link", { name: /Reviewer/ })
    ).closest("tr") as HTMLElement;
    expect(within(reviewer).getByText(/^1 of \d+$/)).toBeVisible();
    expect(screen.getByRole("link", { name: /Reviewer/ })).toHaveAttribute(
      "href",
      "/next/settings/roles/role-1",
    );
  });

  it("searches the server by name from the URL", async () => {
    search = new URLSearchParams("name=aud");
    renderList();
    expect(await screen.findByRole("link", { name: /Auditor/ })).toBeVisible();
    expect(screen.queryByRole("link", { name: /Reviewer/ })).toBeNull();
    expect(names).toContain("aud");
  });

  it("deletes a role after confirming", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(
      await screen.findByRole("button", { name: "Actions for Reviewer" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => expect(deleted).toEqual(["role-1"]));
  });

  it("opens the built-in roles from the list", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("link", { name: /Reviewer/ });
    await user.click(screen.getByRole("button", { name: /Built-in roles/ }));
    expect(push).toHaveBeenCalledWith(
      expect.stringContaining("role=admin"),
      expect.anything(),
    );
  });

  it("invites a first custom role when there are none", async () => {
    roles.splice(0, roles.length);
    renderList();
    expect(await screen.findByText("No custom roles yet")).toBeVisible();
    expect(screen.getByRole("button", { name: "Create role" })).toBeVisible();
  });
});
