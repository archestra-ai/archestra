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
import { Button } from "@/components/ui/button";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { RolesList, RolesTable } from "./roles-list.ee";

const setSettingsAction = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => setSettingsAction,
}));

const API_ORIGIN = "http://localhost:9000";
const server = setupServer();

const noHolders = { users: 0, invitations: 0, teams: 0, serviceAccounts: 0 };
const roles = [
  {
    id: "role-ios",
    name: "iOS devs",
    role: "ios_devs",
    description: null,
    predefined: false,
    permission: { agent: ["read", "create"], skill: ["read"] },
    usage: { users: 2, invitations: 1, teams: 1, serviceAccounts: 0 },
  },
  {
    id: "role-invited",
    name: "Invited only",
    role: "invited_only",
    description: null,
    predefined: false,
    permission: { agent: ["read"] },
    usage: { ...noHolders, invitations: 1 },
  },
  {
    id: "role-unused",
    name: "Unused",
    role: "unused",
    description: null,
    predefined: false,
    permission: { agent: ["read"] },
    usage: noHolders,
  },
];

let listQueries: URLSearchParams[];
let deleted: string[];
let bulkDeleted: string[][];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  listQueries = [];
  deleted = [];
  bulkDeleted = [];
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
  vi.mocked(usePathname).mockReturnValue("/settings/roles");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as never);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: {},
    isPending: false,
  } as never);
  setSettingsAction.mockReset();
  server.use(
    http.get(`${API_ORIGIN}/api/roles`, ({ request }) => {
      listQueries.push(new URL(request.url).searchParams);
      return HttpResponse.json({
        data: roles,
        pagination: {
          currentPage: 1,
          limit: 10,
          total: roles.length,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      });
    }),
    http.delete(`${API_ORIGIN}/api/roles/bulk`, async ({ request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      bulkDeleted.push(ids);
      return HttpResponse.json({
        succeeded: ids.map((id) => ({ id, name: id })),
        failed: [],
      });
    }),
    http.delete(`${API_ORIGIN}/api/roles/:roleId`, ({ params }) => {
      deleted.push(String(params.roleId));
      return HttpResponse.json({ success: true });
    }),
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderTable() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RolesTable />
    </QueryClientProvider>,
  );
}

describe("RolesTable", () => {
  it("lists each role as typed, with its permission count and who holds it", async () => {
    renderTable();
    // The name is the author's text, not rebuilt from the identifier.
    const name = await screen.findByRole("link", { name: "iOS devs" });
    const row = name.closest("tr") as HTMLTableRowElement;
    expect(within(row).getByText("3")).toBeVisible();
    expect(
      within(row).getByText("2 users, 1 pending invitation, 1 team"),
    ).toBeVisible();
    const unused = screen
      .getByRole("link", { name: "Unused" })
      .closest("tr") as HTMLTableRowElement;
    expect(within(unused).getByText("1")).toBeVisible();
    expect(within(unused).getByText("Not used")).toBeVisible();
    expect(listQueries[0].get("withUsage")).toBe("true");
    expect(listQueries[0].get("kind")).toBe("custom");
  });

  it("says who holds a role instead of offering a delete the server would refuse", async () => {
    const user = userEvent.setup();
    renderTable();
    const row = (await screen.findByRole("link", { name: "iOS devs" })).closest(
      "tr",
    ) as HTMLTableRowElement;
    await user.click(within(row).getByRole("button", { name: /Delete role/ }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This role is in use");
    // An invitation cannot be given another role, so the text says to
    // cancel it.
    expect(dialog).toHaveTextContent(
      '"iOS devs" is assigned to 2 users, 1 pending invitation and 1 team. Give its holders another role and cancel the invitation first, then delete this one.',
    );
    expect(
      within(dialog).getByRole("link", { name: "See who holds it" }),
    ).toHaveAttribute("href", "/settings/roles/role-ios");
    expect(
      within(dialog).queryByRole("button", { name: "Delete" }),
    ).not.toBeInTheDocument();
    await user.click(
      within(dialog).getAllByRole("button", { name: "Close" })[0],
    );
    expect(deleted).toEqual([]);
  });

  it("tells a role held only by a pending invitation to cancel the invitation", async () => {
    const user = userEvent.setup();
    renderTable();
    const row = (
      await screen.findByRole("link", { name: "Invited only" })
    ).closest("tr") as HTMLTableRowElement;
    await user.click(within(row).getByRole("button", { name: /Delete role/ }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      '"Invited only" is assigned to 1 pending invitation. Cancel the invitation first, then delete this role.',
    );
    expect(dialog).not.toHaveTextContent("Give them another role");
    // The role's page lists the invitation.
    expect(
      within(dialog).getByRole("link", { name: "See who holds it" }),
    ).toHaveAttribute("href", "/settings/roles/role-invited");
  });

  it("a bulk delete sends only the roles nobody holds and names the ones it keeps", async () => {
    const user = userEvent.setup();
    renderTable();
    await screen.findByRole("link", { name: "iOS devs" });
    await user.click(
      screen.getByRole("checkbox", { name: "Select all roles on this page" }),
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete 1 role? This cannot be undone.");
    expect(dialog).toHaveTextContent(
      '2 roles are in use and stay: "iOS devs" (2 users, 1 pending invitation and 1 team), "Invited only" (1 pending invitation).',
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Delete role" }),
    );
    await waitFor(() => expect(bulkDeleted).toEqual([["role-unused"]]));
  });

  it("a bulk delete of roles that are all in use offers no delete", async () => {
    const user = userEvent.setup();
    renderTable();
    await screen.findByRole("link", { name: "iOS devs" });
    await user.click(screen.getByRole("checkbox", { name: "Select iOS devs" }));
    await user.click(
      screen.getByRole("checkbox", { name: "Select Invited only" }),
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("These roles are in use");
    expect(dialog).toHaveTextContent(
      'Still assigned: "iOS devs" (2 users, 1 pending invitation and 1 team), "Invited only" (1 pending invitation).',
    );
    expect(
      within(dialog).queryByRole("button", { name: /Delete/ }),
    ).not.toBeInTheDocument();
    await user.click(
      within(dialog).getAllByRole("button", { name: "Close" })[0],
    );
    expect(bulkDeleted).toEqual([]);
  });

  it("deletes a role nobody holds after one confirmation", async () => {
    const user = userEvent.setup();
    renderTable();
    const row = (await screen.findByRole("link", { name: "Unused" })).closest(
      "tr",
    ) as HTMLTableRowElement;
    await user.click(within(row).getByRole("button", { name: /Delete role/ }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent('Delete "Unused"? This cannot be undone.');
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleted).toEqual(["role-unused"]));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("keeps every column visible and makes the table horizontally scrollable on narrow screens", async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(360);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      renderTable();
      await screen.findByRole("link", { name: "iOS devs" });

      expect(
        screen
          .getAllByRole("columnheader")
          .slice(1)
          .map((header) => header.textContent),
      ).toEqual(["Name", "Permissions", "Used by", "Actions"]);

      const scrollRegion = screen.getByRole("region", {
        name: "Scrollable table",
      });
      expect(scrollRegion).toHaveAttribute("tabindex", "0");
      expect(scrollRegion.parentElement).toHaveAttribute("data-scroll-right");
      const table = screen.getByRole("table");
      expect(Number.parseFloat(table.style.minWidth)).toBeLessThanOrEqual(540);
      expect(
        screen.getByRole("columnheader", { name: "Permissions" }),
      ).toHaveClass("whitespace-nowrap");
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps current rows and page total steady without spinning search while paging", async () => {
    const user = userEvent.setup();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("name=dev&page=1&pageSize=10") as never,
    );

    const firstPage = Array.from({ length: 10 }, (_, index) => ({
      id: `role-p1-${index}`,
      name: `Dev role ${index + 1}`,
      role: `dev_role_${index + 1}`,
      description: null,
      predefined: false,
      permission: { agent: ["read"] },
      usage: noHolders,
    }));
    const secondPage = Array.from({ length: 8 }, (_, index) => ({
      id: `role-p2-${index}`,
      name: `Dev role ${index + 11}`,
      role: `dev_role_${index + 11}`,
      description: null,
      predefined: false,
      permission: { agent: ["read"] },
      usage: noHolders,
    }));

    let resolveNextPage = () => {};
    server.use(
      http.get(`${API_ORIGIN}/api/roles`, async ({ request }) => {
        const params = new URL(request.url).searchParams;
        listQueries.push(params);
        const offset = Number(params.get("offset") ?? 0);
        const limit = Number(params.get("limit") ?? 10);
        if (offset > 0) {
          await new Promise<void>((resolve) => {
            resolveNextPage = resolve;
          });
        }
        const slice =
          offset > 0
            ? secondPage
            : [...firstPage, ...secondPage].slice(0, limit);
        return HttpResponse.json({
          data: slice,
          pagination: {
            currentPage: Math.floor(offset / limit) + 1,
            limit,
            total: 18,
            totalPages: Math.ceil(18 / limit),
            hasNext: offset + limit < 18,
            hasPrev: offset > 0,
          },
        });
      }),
    );

    renderTable();
    await screen.findByRole("link", { name: "Dev role 1" });
    expect(screen.getAllByText("Page 1 of 2").length).toBeGreaterThan(0);

    const searchBox = screen.getByRole("textbox", {
      name: "Search roles by name",
    });
    expect(searchBox).toHaveAttribute("aria-busy", "false");

    await user.click(
      screen.getAllByRole("button", { name: "Go to next page" })[0],
    );

    // While page 2 is still in flight, page 1 rows stay mounted (no collapse),
    // the footer already reads "Page 2 of 2" (never "Page 2 of 1"), and the
    // search box does not spin as if the user edited the search query.
    expect(screen.getByRole("link", { name: "Dev role 1" })).toBeVisible();
    expect(screen.getAllByText("Page 2 of 2").length).toBeGreaterThan(0);
    expect(screen.queryByText("Page 2 of 1")).toBeNull();
    expect(searchBox).toHaveAttribute("aria-busy", "false");

    resolveNextPage();
    expect(
      await screen.findByRole("link", { name: "Dev role 11" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Dev role 1" }),
    ).not.toBeInTheDocument();
  });
});

describe("RolesList", () => {
  it("keeps Create custom role in the page header without repeating it in the empty state", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/roles`, () =>
        HttpResponse.json({
          data: [
            {
              id: "admin",
              name: "Admin",
              role: "admin",
              description: null,
              predefined: true,
              permission: {},
              usage: noHolders,
            },
          ],
          pagination: {
            currentPage: 1,
            limit: 100,
            total: 1,
            totalPages: 1,
            hasNext: false,
            hasPrev: false,
          },
        }),
      ),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RolesList headerAction={<Button size="sm">View as user</Button>} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("No custom roles yet")).toBeVisible();
    const headerNode = setSettingsAction.mock.calls.findLast(
      ([node]) => node,
    )?.[0];
    render(
      <QueryClientProvider client={queryClient}>
        {headerNode}
      </QueryClientProvider>,
    );
    expect(
      screen.getAllByRole("button", { name: "Create custom role" }),
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: "View as user" })).toBeVisible();
  });
});
