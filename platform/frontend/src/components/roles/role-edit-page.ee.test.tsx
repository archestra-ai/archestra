import { archestraApiClient } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { toast } from "sonner";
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
import { useRouter, useSearchParams } from "@/lib/navigation";
import { RoleEditPage } from "./role-edit-page.ee";

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsPageHeader: () => vi.fn(),
  useSetSettingsAction: () => vi.fn(),
}));

const API_ORIGIN = "http://localhost:9000";
const server = setupServer();

const roleM02 = {
  id: "role-2",
  name: "M Role 02",
  role: "m_role_02",
  description: "Seeded role 1",
  predefined: false,
  permission: { agent: ["read"], app: ["create"] },
  organizationId: "org-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const roleM03 = {
  ...roleM02,
  id: "role-3",
  name: "M Role 03",
  role: "m_role_03",
};

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as never);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams("from=list") as never,
  );
  vi.mocked(useAllPermissions).mockReturnValue({
    data: predefinedPermissionsMap.admin,
  } as never);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as never);
  server.use(
    http.get(`${API_ORIGIN}/api/roles/:roleId`, ({ params }) =>
      params.roleId === roleM02.id
        ? HttpResponse.json(roleM02)
        : HttpResponse.json(
            {
              error: {
                message: "Role not found",
                type: "api_not_found_error",
              },
            },
            { status: 404 },
          ),
    ),
    http.get(`${API_ORIGIN}/api/roles`, () =>
      HttpResponse.json({
        data: [roleM02, roleM03],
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
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderPage(roleId = roleM02.id) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return render(<RoleEditPage roleId={roleId} />, { wrapper });
}

describe("RoleEditPage", () => {
  it("flags an already-used role name under Name and disables Save changes until changed", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push, replace: vi.fn() } as never);
    const updates: unknown[] = [];
    server.use(
      http.put(`${API_ORIGIN}/api/roles/:roleId`, async ({ request }) => {
        updates.push(await request.json());
        return HttpResponse.json({ ...roleM02, name: "M Role 04" });
      }),
    );
    const user = userEvent.setup();
    renderPage();

    const name = await screen.findByRole("textbox", { name: "Name" });
    await waitFor(() => expect(name).toHaveValue("M Role 02"));
    await user.clear(name);
    await user.type(name, "m role 03");

    await waitFor(() => expect(name).toBeInvalid());
    expect(
      screen.getByText("Name is already in use. Try another one.", {
        selector: '[data-slot="form-message"]',
      }),
    ).toBeVisible();
    expect(name).toHaveAccessibleDescription(
      expect.stringContaining("Name is already in use. Try another one."),
    );
    const disabledSave = screen.getByRole("button", { name: "Save changes" });
    expect(disabledSave).toHaveAttribute("aria-disabled", "true");
    expect(disabledSave).toHaveAccessibleDescription(
      "Name is already in use. Try another one.",
    );

    await user.clear(name);
    await user.type(name, "M Role 04");
    await waitFor(() => expect(name).toBeValid());
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save).toBeEnabled();

    await user.click(save);
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ name: "M Role 04" });
    expect(push).toHaveBeenCalledWith("/settings/roles");
  });

  it("shows a server duplicate-name refusal under Name without firing an error toast", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/roles`, () =>
        HttpResponse.json({
          data: [roleM02],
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
      http.put(`${API_ORIGIN}/api/roles/:roleId`, () =>
        HttpResponse.json(
          {
            error: {
              message: "That role name is already taken",
              type: "api_validation_error",
            },
          },
          { status: 400 },
        ),
      ),
    );
    renderPage();

    const name = await screen.findByRole("textbox", { name: "Name" });
    await waitFor(() => expect(name).toHaveValue("M Role 02"));
    fireEvent.change(name, { target: { value: "M Role 03" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(
      await screen.findByText("Name is already in use. Try another one."),
    ).toBeVisible();
    expect(name).toBeInvalid();
    expect(name).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("renders an Empty state when the role does not exist", async () => {
    renderPage("missing-role");
    expect(await screen.findByText("Role not found")).toBeVisible();
    expect(
      screen.getByText("This role doesn't exist, or was deleted."),
    ).toBeVisible();
  });
});
