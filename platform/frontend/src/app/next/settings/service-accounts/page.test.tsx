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
  test,
  vi,
} from "vitest";
import {
  account,
  baseHandlers,
  origin,
} from "@/app/settings/service-accounts/_parts/service-account.test-data";

// Radix pickers use pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");

import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { ServiceAccountPage } from "./_parts/service-account-page";
import NextServiceAccountsPage from "./page";

const updates: unknown[] = [];
const server = setupServer(
  // Before the account's own permissions, whose path this would match.
  http.get(
    `${origin}/api/resource-permissions/serviceAccount/creation-subjects`,
    () => HttpResponse.json([]),
  ),
  ...baseHandlers,
  http.patch(`${origin}/api/service-accounts/:id`, async ({ request }) => {
    updates.push(await request.json());
    return HttpResponse.json({
      ...account,
      tokens: [],
      ...(updates.at(-1) as object),
    });
  }),
  // Pickers on the page (people, agents, label keys) list what they offer.
  http.get(`${origin}/api/*`, () => HttpResponse.json([])),
);
const push = vi.fn();
let searchParams = new URLSearchParams();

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
  updates.length = 0;
  searchParams = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => searchParams as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(usePathname).mockReturnValue("/next/settings/service-accounts");
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  mockGrants([
    { resource: "serviceAccount", action: "update", scope: account.id },
    { resource: "serviceAccount", action: "delete", scope: account.id },
  ]);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: {},
  } as unknown as ReturnType<typeof useAllPermissions>);
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
});

describe("Service accounts list", () => {
  test("links each account to its page", async () => {
    renderWithClient(<NextServiceAccountsPage />);

    expect(
      await screen.findByRole("link", { name: account.name }),
    ).toHaveAttribute("href", `/next/settings/service-accounts/${account.id}`);
  });

  test("shows the first role and the rest behind a count", async () => {
    server.use(
      http.get(`${origin}/api/service-accounts`, () =>
        HttpResponse.json([
          { ...account, role: "member,admin,platform_admin,editor" },
        ]),
      ),
    );
    renderWithClient(<NextServiceAccountsPage />);

    expect(await screen.findByText("+3")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Roles: Member, Admin/)).toBeInTheDocument();
  });

  test("refuses row edits on accounts the user holds no update grant for", async () => {
    mockGrants([
      { resource: "serviceAccount", action: "update", scope: "another" },
    ]);
    const user = userEvent.setup();
    renderWithClient(<NextServiceAccountsPage />);

    await user.click(
      await screen.findByRole("button", {
        name: `Actions for ${account.name}`,
      }),
    );
    expect(screen.getByRole("menuitem", { name: /Disable/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
});

describe("Service account page", () => {
  test("saves a new name from the save bar", async () => {
    const user = userEvent.setup();
    renderWithClient(
      <ServiceAccountPage account={{ ...account, tokens: [] }} />,
    );

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Release bot");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ name: "Release bot" });
    // Unchanged, the team is left out so no team admin right is needed.
    expect(updates[0]).not.toHaveProperty("teamId");
    // The person it acts for is only sent when changed.
    expect(updates[0]).not.toHaveProperty("onBehalfOf");
  });

  test("saves a blank description as cleared", async () => {
    const user = userEvent.setup();
    renderWithClient(
      <ServiceAccountPage
        account={{ ...account, description: "Old note", tokens: [] }}
      />,
    );

    await user.clear(screen.getByRole("textbox", { name: "Description" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ description: null });
  });

  test("says why an account managed as code can't be edited", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    renderWithClient(
      <ServiceAccountPage account={{ ...account, tokens: [] }} />,
    );

    expect(
      screen.getByText("Your role can't change this account."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Name" }),
    ).not.toBeInTheDocument();
  });

  test("gives API keys and federated credentials a tab each", () => {
    renderWithClient(
      <ServiceAccountPage account={{ ...account, tokens: [] }} />,
    );

    expect(screen.getByRole("link", { name: /API keys/ })).toHaveAttribute(
      "href",
      `/next/settings/service-accounts/${account.id}?tab=api-keys`,
    );
    expect(
      screen.getByRole("link", { name: "Federated credentials" }),
    ).toHaveAttribute(
      "href",
      `/next/settings/service-accounts/${account.id}?tab=federated-credentials`,
    );
  });

  test("searches API keys by name or key prefix", async () => {
    searchParams = new URLSearchParams("tab=api-keys");
    const token = (id: string, name: string, tokenStart: string) => ({
      id,
      name,
      tokenStart,
      disabled: false,
      expiresAt: null,
      lastUsedAt: null,
      createdAt: account.createdAt,
    });
    const user = userEvent.setup();
    renderWithClient(
      <ServiceAccountPage
        account={
          {
            ...account,
            tokens: [
              token("t1", "Deploy key", "arch_aaa"),
              token("t2", "Backup key", "arch_bbb"),
            ],
          } as never
        }
      />,
    );

    const table = screen.getByRole("table");
    expect(within(table).getByText("Deploy key")).toBeInTheDocument();
    await user.type(
      screen.getByRole("searchbox", { name: "Search by name or key" }),
      "arch_bbb",
    );
    await waitFor(() =>
      expect(screen.queryByText("Deploy key")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Backup key")).toBeInTheDocument();
  });

  test("goes to the new account's keys once it is created", async () => {
    server.use(
      http.post(`${origin}/api/service-accounts`, async ({ request }) => {
        const body = (await request.json()) as { name: string };
        return HttpResponse.json({ ...account, id: "new-1", name: body.name });
      }),
    );
    const user = userEvent.setup();
    renderWithClient(<ServiceAccountPage />);

    await user.click(
      screen.getByRole("button", { name: "Create service account" }),
    );
    expect(
      (await screen.findAllByText("Enter a name.")).length,
    ).toBeGreaterThan(0);

    await user.type(screen.getByRole("textbox", { name: "Name" }), "CI bot");
    await user.click(
      screen.getByRole("button", { name: "Create service account" }),
    );
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        "/next/settings/service-accounts/new-1?tab=api-keys",
      ),
    );
  });
});

function renderWithClient(ui: React.ReactNode) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}

function mockGrants(
  grants: { resource: string; action: string; scope: string }[],
) {
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: grants,
  } as unknown as ReturnType<typeof useScopedCapabilities>);
}
