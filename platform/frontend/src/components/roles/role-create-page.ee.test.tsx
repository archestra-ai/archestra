import { archestraApiClient } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
import { RoleCreatePage } from "./role-create-page.ee";

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
// The page hands its step bar to the settings header. Keeping the last one
// lets a test render it and use it.
const stepBar = vi.hoisted(() => ({ current: null as ReactNode }));
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsPageHeader: () => vi.fn(),
  useSetSettingsAction: () => (node: ReactNode) => {
    stepBar.current = node;
  },
}));

const API_ORIGIN = "http://localhost:9000";
const server = setupServer();

const roles = [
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
];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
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
afterEach(() => {
  server.resetHandlers();
  // The wizard's bar watches the rest of a click gesture until the next
  // separate press; end it, so one test's gesture is not open in the next.
  fireEvent.mouseDown(document.body);
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return render(<RoleCreatePage />, { wrapper });
}

describe("RoleCreatePage", () => {
  it("starts from a copied role and creates with the edited permissions", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    let body: unknown;
    server.use(
      http.post(`${API_ORIGIN}/api/roles`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ...roles[1], id: "role-2", name: "QA" });
      }),
    );
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "QA" },
    });
    const howToStart = await screen.findByRole("radiogroup", {
      name: "How to start",
    });
    // Copying is offered once the organization's custom roles have loaded.
    const copy = within(howToStart).getByRole("radio", {
      name: /Copy a custom role/,
    });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);
    const customRoles = screen.getByRole("radiogroup", {
      name: "Custom roles",
    });
    fireEvent.click(
      within(customRoles).getByRole("radio", { name: /Reviewer/ }),
    );
    expect(
      within(customRoles).getByRole("radio", { name: /Reviewer/ }),
    ).toBeChecked();
    expect(screen.getByText(/starts with 2 of \d+ permissions/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    const agents = await screen.findByRole("region", { name: "Agents" });
    expect(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    ).toBeChecked();
    fireEvent.click(
      within(agents).getByRole("checkbox", { name: "Create agents" }),
    );
    expect(screen.getByText("3 permissions selected")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Create role" }));
    await waitFor(() =>
      expect(body).toEqual({
        name: "QA",
        permission: { agent: ["read", "create"], skill: ["read"] },
      }),
    );
    expect(push).toHaveBeenCalledWith("/settings/roles/role-2");
  });

  it("moves to the permissions step without creating the role, by the button or by Enter", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    let created = 0;
    server.use(
      http.post(`${API_ORIGIN}/api/roles`, () => {
        created += 1;
        return HttpResponse.json({ ...roles[1], id: "role-2", name: "QA" });
      }),
    );
    renderPage();
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "QA" } });
    // A copied role grants something, so Create is enabled on the next step.
    const copy = await screen.findByRole("radio", {
      name: /Copy a custom role/,
    });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);
    fireEvent.click(
      within(
        screen.getByRole("radiogroup", { name: "Custom roles" }),
      ).getByRole("radio", { name: /Reviewer/ }),
    );
    expect(screen.getByText("2 permissions selected")).toBeVisible();

    const stepButton = screen.getByRole("button", { name: "Permissions" });
    fireEvent.click(stepButton);
    await screen.findByRole("region", { name: "Agents" });
    // The clicked button has left the page instead of becoming "Create role".
    // A browser runs a click's default action on the clicked element after
    // the handlers; were that element now the submit button, the click would
    // also submit the form and create the role on the spot.
    expect(stepButton).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Permissions" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Create role" })).toBeEnabled();
    expect(created).toBe(0);

    // Enter in the name field submits the form: on the first step that moves
    // on as well, and creates nothing.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const form = screen
      .getByRole("textbox", { name: "Name" })
      .closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    await screen.findByRole("region", { name: "Agents" });
    expect(created).toBe(0);

    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(created).toBe(1));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  });

  it("acts once on a double click on the step button", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "QA" },
    });
    const copy = await screen.findByRole("radio", {
      name: /Copy a custom role/,
    });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);
    fireEvent.click(
      within(
        screen.getByRole("radiogroup", { name: "Custom roles" }),
      ).getByRole("radio", { name: /Reviewer/ }),
    );

    // The pointer stays where it is; the page changes under it.
    const pointer = { clientX: 900, clientY: 400 };
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }), {
      ...pointer,
      detail: 1,
    });
    const agents = await screen.findByRole("region", { name: "Agents" });

    // The second click of the double click lands on what is there now: a
    // permission, or Cancel. Neither acts.
    const createAgents = within(agents).getByRole("checkbox", {
      name: "Create agents",
    });
    fireEvent.click(createAgents, { ...pointer, detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }), {
      ...pointer,
      detail: 3,
    });
    expect(createAgents).not.toBeChecked();
    expect(screen.getByText("2 permissions selected")).toBeVisible();
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();

    // A separate click acts as usual.
    fireEvent.click(createAgents, { clientX: 300, clientY: 200, detail: 1 });
    expect(createAgents).toBeChecked();
    expect(screen.getByText("3 permissions selected")).toBeVisible();
  });

  it("ignores a second click at the same spot that carries no click count", async () => {
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "QA" },
    });
    await screen.findByRole("radiogroup", { name: "How to start" });

    const pointer = { clientX: 900, clientY: 400, detail: 1 };
    const stepButton = screen.getByRole("button", { name: "Permissions" });
    // The pointer is on the button: a click away from it has no spot to
    // compare the next click with.
    vi.spyOn(stepButton, "getBoundingClientRect").mockReturnValue(
      new DOMRect(850, 380, 100, 40),
    );
    fireEvent.click(stepButton, { ...pointer });
    const agents = await screen.findByRole("region", { name: "Agents" });
    // The step button is gone from under the pointer; a permission is there.
    const viewAgents = within(agents).getByRole("checkbox", {
      name: "View agents",
    });
    fireEvent.click(viewAgents, pointer);
    expect(viewAgents).not.toBeChecked();

    // Somewhere else on the page is a click of its own.
    fireEvent.click(viewAgents, { clientX: 300, clientY: 200, detail: 1 });
    expect(viewAgents).toBeChecked();
  });

  it("asks before Cancel drops a started role", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "QA" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard unsaved changes?")).toBeVisible();
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("QA");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    expect(push).toHaveBeenCalledWith("/settings/roles");
  });

  it("leaves an untouched wizard on Cancel without a question", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(push).toHaveBeenCalledWith("/settings/roles");
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });

  it("will not create a role without a name or without any permission", async () => {
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    // The name is checked before the step changes.
    expect(await screen.findByText("Role name is required")).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();

    // The same rule the API applies: a letter or number of any script, and
    // exactly the length the API accepts.
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "🚀 !" } });
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    expect(
      await screen.findByText("Role name must include a letter or number"),
    ).toBeVisible();
    fireEvent.change(name, { target: { value: "N".repeat(51) } });
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    expect(
      await screen.findByText("Role name must be at most 50 characters"),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();

    fireEvent.change(name, { target: { value: "角色" } });
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    await screen.findByRole("region", { name: "Agents" });
    expect(screen.getByRole("button", { name: "Create role" })).toBeDisabled();
  });

  it("checks the name on the step bar's way to the permissions step too", async () => {
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "N".repeat(51) },
    });
    const bar = render(stepBar.current);

    fireEvent.click(
      within(bar.container).getByRole("button", { name: /Permissions/ }),
    );

    expect(
      await screen.findByText("Role name must be at most 50 characters"),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
  });

  it("opens on the preset a deep link names", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("from=member") as never,
    );
    renderPage();
    const presets = await screen.findByRole("radiogroup", {
      name: "Preset roles",
    });
    expect(
      within(presets).getByRole("radio", { name: /Member/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /Start from a preset/ }),
    ).toBeChecked();
  });

  it("starts blank until a custom role is picked, and offers no copy without any", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/roles`, () =>
        HttpResponse.json({
          data: [roles[0]],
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
    renderPage();
    const howToStart = await screen.findByRole("radiogroup", {
      name: "How to start",
    });
    expect(
      within(howToStart).getByRole("radio", { name: /Start blank/ }),
    ).toBeChecked();
    await screen.findByRole("radio", { name: /Start from a preset/ });
    expect(
      within(howToStart).getByRole("radio", {
        name: /Copy a custom role.*No custom roles yet/,
      }),
    ).toBeDisabled();
    expect(screen.getByText("0 permissions selected")).toBeVisible();
  });

  it("keeps the chosen custom role in view while a search filters the rest", async () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      id: `custom-${index}`,
      name: `Custom ${index}`,
      role: `custom_${index}`,
      description: "",
      predefined: false,
      permission: { chat: ["read"] },
    }));
    server.use(
      http.get(`${API_ORIGIN}/api/roles`, () =>
        HttpResponse.json({
          data: [...many, roles[0]],
          pagination: {
            currentPage: 1,
            limit: 100,
            total: 10,
            totalPages: 1,
            hasNext: false,
            hasPrev: false,
          },
        }),
      ),
    );
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("from=custom-7") as never,
    );
    renderPage();
    const customRoles = await screen.findByRole("radiogroup", {
      name: "Custom roles",
    });
    expect(
      within(customRoles).getByRole("radio", { name: /Custom 7/ }),
    ).toBeChecked();

    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search custom roles" }),
      { target: { value: "Custom 2" } },
    );
    expect(
      within(customRoles).getByRole("radio", { name: /Custom 2/ }),
    ).toBeVisible();
    expect(
      within(customRoles).queryByRole("radio", { name: /Custom 3/ }),
    ).toBeNull();
    // Still listed, though it no longer matches: the selection never hides.
    expect(
      within(customRoles).getByRole("radio", { name: /Custom 7/ }),
    ).toBeChecked();
  });

  it("blocks an already-used role name under Name and returns to Details on a server race", async () => {
    renderPage();
    await screen.findByRole("radiogroup", { name: "How to start" });
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "reviewer" } });
    expect(
      await screen.findByText("Name is already in use. Try another one."),
    ).toBeVisible();
    expect(name).toBeInvalid();
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();

    // Another admin creates "QA" while the author is picking permissions.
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
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    const agents = await screen.findByRole("region", { name: "Agents" });
    fireEvent.click(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Create role" }));

    expect(
      await screen.findByText("Name is already in use. Try another one."),
    ).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Name" })).toBeInvalid();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
