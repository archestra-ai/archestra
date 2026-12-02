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
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: vi.fn(() => () => undefined),
}));

import { toast } from "sonner";
import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import {
  account,
  baseHandlers,
  origin,
} from "./_parts/service-account.test-data";
import ServiceAccountsSettingsPage from "./page";

const server = setupServer(...baseHandlers);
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
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(usePathname).mockReturnValue("/settings/service-accounts");
  vi.mocked(useRouter).mockReturnValue({
    push,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  mockServiceAccountGrants([
    { resource: "serviceAccount", action: "update", scope: account.id },
  ]);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: {},
  } as unknown as ReturnType<typeof useAllPermissions>);
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
});

test("opens an account's page from its row and its editor dialog from the pencil", async () => {
  const user = userEvent.setup();
  renderPage();

  await user.click(await screen.findByText("Never used"));
  expect(push).toHaveBeenCalledWith(`/settings/service-accounts/${account.id}`);

  push.mockClear();
  await user.click(
    screen.getByRole("button", {
      name: "Edit service account Automation worker",
    }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Edit service account",
  });
  expect(within(dialog).getByLabelText("Display name")).toHaveValue(
    "Automation worker",
  );
  expect(push).not.toHaveBeenCalled();
});

test("marks an account that has a description and reveals it on hover", async () => {
  server.use(
    http.get(`${origin}/api/service-accounts`, () =>
      HttpResponse.json([
        { ...account, description: "Posts release notes to the team channel" },
        { ...account, id: "account-2", name: "Plain account" },
      ]),
    ),
  );
  const user = userEvent.setup();
  renderPage();

  const note = await screen.findByRole("button", {
    name: "Description: Posts release notes to the team channel",
  });
  // Only the account that has one is marked.
  expect(screen.getAllByRole("button", { name: /^Description:/ })).toHaveLength(
    1,
  );
  await user.hover(note);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Posts release notes to the team channel",
  );
  // Hovering or clicking the note does not open the account.
  await user.click(note);
  expect(push).not.toHaveBeenCalled();
});

test("summarizes multiple roles and reveals the full assignment in a tooltip", async () => {
  server.use(
    http.get(`${origin}/api/service-accounts`, () =>
      HttpResponse.json([
        { ...account, role: "member,admin,platform_admin,editor" },
      ]),
    ),
  );
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServiceAccountsSettingsPage />
    </QueryClientProvider>,
  );
  const roles = await screen.findByRole("list", { name: "Roles" });
  expect(roles).toHaveTextContent("MemberAdmin+2");
  expect(within(roles).queryByText("Editor")).toBeNull();
  // The rest unfold in the cell: nothing floats over the table.
  await user.click(
    within(roles).getByRole("button", { name: "Show 2 more roles" }),
  );
  for (const name of ["Member", "Admin", "Platform Admin", "Editor"])
    expect(within(roles).getByText(name)).toBeVisible();
  expect(screen.queryByRole("tooltip")).toBeNull();
});

test("offers row edits only on accounts the user holds an update grant for", async () => {
  mockServiceAccountGrants([
    { resource: "serviceAccount", action: "update", scope: "another-account" },
  ]);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServiceAccountsSettingsPage />
    </QueryClientProvider>,
  );

  expect(await screen.findByText("Automation worker")).toBeInTheDocument();
  expect(
    screen.queryByRole("button", {
      name: "Edit service account Automation worker",
    }),
  ).not.toBeInTheDocument();
});

test("asks before disabling an account, then says it is disabled", async () => {
  const requests: unknown[] = [];
  server.use(
    http.patch(`${origin}/api/service-accounts/bulk`, async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json({ succeeded: [account.id], failed: [] });
    }),
  );
  const user = userEvent.setup();
  renderPage();

  await user.click(
    await screen.findByRole("button", {
      name: "Disable service account Automation worker",
    }),
  );
  // One click only asks; nothing is sent yet.
  const dialog = await screen.findByRole("dialog", {
    name: "Disable service account",
  });
  expect(dialog).toHaveTextContent('Disable "Automation worker"?');
  expect(requests).toHaveLength(0);

  await user.click(within(dialog).getByRole("button", { name: "Disable" }));
  await waitFor(() =>
    expect(requests).toEqual([{ ids: [account.id], disabled: true }]),
  );
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith("Disabled 1 service account"),
  );
});

test("names the account in the delete confirmation", async () => {
  mockServiceAccountGrants([
    { resource: "serviceAccount", action: "delete", scope: account.id },
  ]);
  const user = userEvent.setup();
  renderPage();

  await user.click(
    await screen.findByRole("button", {
      name: "Delete service account Automation worker",
    }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Delete service account" }),
  ).toHaveTextContent(
    'Delete "Automation worker"? Its API keys stop working immediately. To stop it reversibly, disable it instead.',
  );
});

test("does not advise disabling an account that is disabled already", async () => {
  mockServiceAccountGrants([
    { resource: "serviceAccount", action: "delete", scope: account.id },
  ]);
  server.use(
    http.get(`${origin}/api/service-accounts`, () =>
      HttpResponse.json([{ ...account, disabled: true }]),
    ),
  );
  const user = userEvent.setup();
  renderPage();

  await user.click(
    await screen.findByRole("button", {
      name: "Delete service account Automation worker",
    }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Delete service account",
  });
  expect(dialog).toHaveTextContent(
    'Delete "Automation worker"? Its API keys stop working immediately.',
  );
  expect(dialog).not.toHaveTextContent("disable it instead");
});

test("counts keys as a number and says how many of them are active", async () => {
  server.use(
    http.get(`${origin}/api/service-accounts`, () =>
      HttpResponse.json([
        { ...account, tokenCount: 2, activeTokenCount: 1 },
        {
          ...account,
          id: "account-3",
          name: "Keys all off",
          tokenCount: 2,
          activeTokenCount: 0,
        },
        {
          ...account,
          id: "account-2",
          name: "No keys yet",
          tokenCount: 0,
          activeTokenCount: 0,
        },
      ]),
    ),
  );
  renderPage();

  const partly = (await screen.findByText("Automation worker")).closest("tr");
  expect(partly).toHaveTextContent("1 of 2 active");
  // The status and the count use one word for a key that works.
  const none = screen.getByText("Keys all off").closest("tr");
  expect(none).toHaveTextContent("No active key");
  expect(none).toHaveTextContent("0 of 2 active");
  const empty = screen.getByText("No keys yet").closest("tr");
  // One word for "has no keys": the status. The count is a count.
  expect(empty).toHaveTextContent("No keys");
  expect(empty).not.toHaveTextContent("None");
});

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServiceAccountsSettingsPage />
    </QueryClientProvider>,
  );
}

function mockServiceAccountGrants(
  grants: { resource: string; action: string; scope: string }[],
) {
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: grants,
  } as unknown as ReturnType<typeof useScopedCapabilities>);
}
