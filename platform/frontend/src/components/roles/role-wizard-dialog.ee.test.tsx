// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient, type Permissions } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
import { useRouter } from "@/lib/navigation";
import { type EditableRole, RoleWizardDialog } from "./role-wizard-dialog.ee";

Element.prototype.scrollIntoView = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");

const API_ORIGIN = "http://localhost:9000";
const server = setupServer();

const roles: Array<{
  id: string;
  name: string;
  role: string;
  description: string | null;
  predefined: boolean;
  permission: Permissions;
}> = [
  {
    id: "member",
    name: "member",
    role: "member",
    description: null,
    predefined: true,
    permission: { chat: ["read", "create"] },
  },
  {
    id: "role-1",
    name: "Reviewer",
    role: "reviewer",
    description: "Reads everything, changes nothing.",
    predefined: false,
    permission: { agent: ["read"], skill: ["read"] },
  },
  {
    id: "role-3",
    name: "M Role 03",
    role: "m_role_03",
    description: "Seeded role",
    predefined: false,
    permission: { agent: ["read"] },
  },
];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as never);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: predefinedPermissionsMap.admin,
  } as never);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as never);
  server.use(
    http.get(`${API_ORIGIN}/api/roles`, () =>
      HttpResponse.json({
        data: roles,
        pagination: {
          currentPage: 1,
          limit: 100,
          total: roles.length,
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

function renderWizard({
  role = null,
  initialFromRoleId = null,
  onOpenChange = vi.fn(),
}: {
  role?: EditableRole | null;
  initialFromRoleId?: string | null;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return {
    onOpenChange,
    ...render(
      <RoleWizardDialog
        open
        onOpenChange={onOpenChange}
        role={role}
        initialFromRoleId={initialFromRoleId}
      />,
      { wrapper },
    ),
  };
}

describe("RoleWizardDialog", () => {
  it("copies permissions from RolePicker in Start from, edits them on Step 2, and creates the role", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push, replace: vi.fn() } as never);
    let body: unknown;
    server.use(
      http.post(`${API_ORIGIN}/api/roles`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ...roles[1], id: "role-2", name: "QA" });
      }),
    );

    const user = userEvent.setup();
    const { onOpenChange } = renderWizard();

    const dialog = await screen.findByRole("dialog", {
      name: "Create custom role",
    });
    await user.type(
      within(dialog).getByRole("textbox", { name: "Name" }),
      "QA",
    );

    // Open the RolePicker for "Start from" and pick custom role "Reviewer".
    const picker = within(dialog).getByRole("combobox", { name: "Start from" });
    await user.click(picker);
    const customSection = await screen.findByRole("button", {
      name: /Custom roles/,
    });
    await user.click(customSection);
    await user.click(await screen.findByText("Reviewer"));
    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(
        within(dialog).getByText(/2 of \d+ permissions copied/),
      ).toBeVisible(),
    );

    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    const agents = await screen.findByRole("region", { name: "Agents" });
    expect(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    ).toBeChecked();
    await user.click(
      within(agents).getByRole("checkbox", { name: "Create agents" }),
    );
    expect(within(dialog).getByText("3 permissions selected")).toBeVisible();

    await user.click(
      within(dialog).getByRole("button", { name: "Create role" }),
    );
    await waitFor(() =>
      expect(body).toEqual({
        name: "QA",
        permission: { agent: ["read", "create"], skill: ["read"] },
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(push).toHaveBeenCalledWith("/settings/roles/role-2");
  });

  it("advances to Permissions on Next or Enter without creating prematurely, and locks double-submits", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push, replace: vi.fn() } as never);
    let created = 0;
    server.use(
      http.post(`${API_ORIGIN}/api/roles`, () => {
        created += 1;
        return HttpResponse.json({ ...roles[1], id: "role-2", name: "QA" });
      }),
    );

    renderWizard({ initialFromRoleId: "role-1" });
    const dialog = await screen.findByRole("dialog", {
      name: "Create custom role",
    });
    await waitFor(() =>
      expect(within(dialog).getByText("2 permissions selected")).toBeVisible(),
    );

    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "QA" } });

    const nextButton = within(dialog).getByRole("button", { name: "Next" });
    fireEvent.click(nextButton);
    await screen.findByRole("region", { name: "Agents" });
    expect(nextButton).not.toBeInTheDocument();
    expect(created).toBe(0);

    // Go back to Details and press Enter (form submit): moves to Step 2, never creates.
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    const form = name.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    await screen.findByRole("region", { name: "Agents" });
    expect(created).toBe(0);

    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(created).toBe(1));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("validates the role name on Next and stepper clicks, and returns to Details on a server duplicate-name error", async () => {
    renderWizard();
    const dialog = await screen.findByRole("dialog", {
      name: "Create custom role",
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(
      await within(dialog).findByText("Role name is required"),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();

    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "N".repeat(51) } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Permissions" }),
    );
    expect(
      await within(dialog).findByText(
        "Role name must be at most 50 characters",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();

    // Server race: another admin takes "QA" while picking permissions.
    server.use(
      http.post(`${API_ORIGIN}/api/roles`, () =>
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
    fireEvent.change(name, { target: { value: "QA" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));
    const agents = await screen.findByRole("region", { name: "Agents" });
    fireEvent.click(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create role" }),
    );

    expect(
      await within(dialog).findByText(
        "Name is already in use. Try another one.",
      ),
    ).toBeVisible();
    expect(name).toBeInvalid();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("asks before discarding unsaved edits on Cancel, and closes immediately when clean", async () => {
    const user = userEvent.setup();
    const { onOpenChange, unmount } = renderWizard();
    const dialog = await screen.findByRole("dialog", {
      name: "Create custom role",
    });

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    unmount();

    const dirtyClose = vi.fn();
    renderWizard({ onOpenChange: dirtyClose });
    const dirtyDialog = await screen.findByRole("dialog", {
      name: "Create custom role",
    });
    await user.type(
      within(dirtyDialog).getByRole("textbox", { name: "Name" }),
      "Security",
    );
    await user.click(
      within(dirtyDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(await screen.findByText("Discard unsaved changes?")).toBeVisible();
    expect(dirtyClose).not.toHaveBeenCalled();
  });

  it("edits an existing custom role across the 2-step wizard and flags duplicate names inline", async () => {
    const updates: unknown[] = [];
    server.use(
      http.put(`${API_ORIGIN}/api/roles/:roleId`, async ({ request }) => {
        updates.push(await request.json());
        return HttpResponse.json({ ...roles[1], name: "Senior Reviewer" });
      }),
    );

    const user = userEvent.setup();
    const { onOpenChange } = renderWizard({ role: roles[1] });
    const dialog = await screen.findByRole("dialog", {
      name: "Edit custom role",
    });

    const name = within(dialog).getByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Reviewer");
    expect(
      within(dialog).queryByRole("combobox", { name: "Start from" }),
    ).toBeNull();

    await user.clear(name);
    await user.type(name, "m role 03");
    await waitFor(() => expect(name).toBeInvalid());
    const disabledSave = within(dialog).getByRole("button", {
      name: "Save changes",
    });
    expect(disabledSave).toHaveAttribute("aria-disabled", "true");

    await user.clear(name);
    await user.type(name, "Senior Reviewer");
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    const agents = await screen.findByRole("region", { name: "Agents" });
    await user.click(
      within(agents).getByRole("checkbox", { name: "Create agents" }),
    );

    await user.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({
      name: "Senior Reviewer",
      permission: { agent: ["read", "create"], skill: ["read"] },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
