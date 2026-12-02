import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";

// Radix Select uses pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");

import { toast } from "sonner";
import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import {
  type EditableServiceAccount,
  ServiceAccountDialog,
} from "./service-account-dialog";
import { account, baseHandlers, origin } from "./service-account.test-data";

const creates: unknown[] = [];
const updates: unknown[] = [];
const server = setupServer(
  ...baseHandlers,
  http.post(`${origin}/api/service-accounts`, async ({ request }) => {
    creates.push(await request.json());
    return HttpResponse.json({
      ...account,
      id: "created-sa",
      ...(creates.at(-1) as object),
    });
  }),
  http.patch(`${origin}/api/service-accounts/:id`, async ({ request }) => {
    updates.push(await request.json());
    return HttpResponse.json({ ...account, ...(updates.at(-1) as object) });
  }),
);

const push = vi.fn();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
beforeEach(() => {
  vi.clearAllMocks();
  creates.length = 0;
  updates.length = 0;
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: {},
  } as unknown as ReturnType<typeof useAllPermissions>);
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
});

function renderDialog(
  editAccount: EditableServiceAccount | null = account,
  onOpenChange = vi.fn(),
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServiceAccountDialog
        open
        onOpenChange={onOpenChange}
        account={editAccount}
      />
    </QueryClientProvider>,
  );
}

test("creates a service account and opens its detail page", async () => {
  const onOpenChange = vi.fn();
  const user = userEvent.setup();
  renderDialog(null, onOpenChange);

  await user.type(await screen.findByLabelText("Display name"), "CI deployer");
  await user.click(screen.getByRole("button", { name: "Create" }));

  await waitFor(() =>
    expect(creates).toEqual([
      {
        name: "CI deployer",
        description: null,
        icon: null,
        role: "member",
      },
    ]),
  );
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(push).toHaveBeenCalledWith("/settings/service-accounts/created-sa");
});

test("saves a renamed account and closes the dialog", async () => {
  const onOpenChange = vi.fn();
  const user = userEvent.setup();
  renderDialog(account, onOpenChange);

  const name = await screen.findByLabelText("Display name");
  await user.clear(name);
  await user.type(name, "Automation runner");
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() =>
    expect(updates).toEqual([
      {
        name: "Automation runner",
        description: null,
        icon: null,
        role: "member",
        labels: [],
      },
    ]),
  );
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(push).not.toHaveBeenCalled();
});

test("edits the description, and saves a blank one as cleared", async () => {
  const user = userEvent.setup();
  renderDialog({
    ...account,
    description: "Posts deploy notes",
  });

  const description = await screen.findByLabelText(/Description/);
  expect(description).toHaveValue("Posts deploy notes");
  await user.clear(description);
  await user.type(description, "   ");
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() =>
    expect(updates).toEqual([expect.objectContaining({ description: null })]),
  );
});

test("links a service account to a team", async () => {
  const user = userEvent.setup();
  renderDialog(account);

  await user.click(await screen.findByRole("combobox", { name: "Team" }));
  await user.click(await screen.findByRole("option", { name: "Platform" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() =>
    expect(updates).toEqual([
      {
        name: "Automation worker",
        description: null,
        icon: null,
        role: "member",
        teamId: "team-platform",
        labels: [],
      },
    ]),
  );
});

test("saves added labels with the account", async () => {
  const user = userEvent.setup();
  renderDialog(account);

  // Labels wait under Advanced while the account has none.
  await user.click(await screen.findByRole("button", { name: /Advanced/ }));
  await user.type(await screen.findByLabelText("Label key"), "environment");
  await user.type(screen.getByLabelText("Label value"), "preview");
  await user.click(screen.getByRole("button", { name: "Add label" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() =>
    expect(updates).toEqual([
      {
        name: account.name,
        description: null,
        icon: null,
        role: "member",
        labels: [{ key: "environment", value: "preview" }],
      },
    ]),
  );
});

test("places a duplicate service account name under Display name without toasting", async () => {
  server.use(
    http.get(`${origin}/api/service-accounts`, () =>
      HttpResponse.json([
        account,
        { ...account, id: "account-2", name: "Deploy runner" },
      ]),
    ),
    http.patch(`${origin}/api/service-accounts/:id`, () =>
      HttpResponse.json(
        {
          error: {
            message: 'A service account named "Race runner" already exists',
            type: "api_conflict_error",
          },
        },
        { status: 409 },
      ),
    ),
  );
  const user = userEvent.setup();
  renderDialog(account);

  const name = await screen.findByLabelText("Display name");
  await user.clear(name);
  await user.type(name, "deploy runner");
  await waitFor(() => expect(name).toBeInvalid());
  expect(
    screen.getByText("Name is already in use. Try another one.", {
      selector: '[data-slot="form-message"]',
    }),
  ).toBeVisible();
  const disabledSave = screen.getByRole("button", { name: "Save changes" });
  expect(disabledSave).toHaveAttribute("aria-disabled", "true");
  expect(disabledSave).toHaveAccessibleDescription(
    "Name is already in use. Try another one.",
  );

  await user.clear(name);
  await user.type(name, "Race runner");
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(name).toBeInvalid());
  expect(
    screen.getByText("Name is already in use. Try another one.", {
      selector: '[data-slot="form-message"]',
    }),
  ).toBeVisible();
  expect(toast.error).not.toHaveBeenCalled();
});
