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
import { OAuthClientPage } from "./_parts/oauth-client-page";
import NextOauthClientsPage from "./page";

const origin = "http://localhost:9000";
const client = {
  id: "client-1",
  clientId: "oauth_example",
  serviceAccountId: null,
  name: "Combined bot",
  organizationId: "org-1",
  grantType: "client_credentials" as const,
  scopes: ["mcp" as const, "a2a" as const, "llm:proxy" as const],
  allowedGatewayIds: ["agent-1"],
  providerApiKeys: [
    {
      provider: "openai" as const,
      providerApiKeyId: "key-1",
      providerApiKeyName: "Main OpenAI",
    },
  ],
  includeFutureProviders: false,
  modelPoolIds: [],
  autoRouterIds: [],
  redirectUris: [],
  disabled: false,
  authorId: null,
  authorName: null,
  labels: [],
  createdBy: null,
  billingTeam: { id: "team-1", name: "Platform" },
  spendCap: {
    limitId: "cap-1",
    limitValue: 200,
    cleanupInterval: "calendar_month" as const,
    currentUsage: 34,
    estimatedUsage: false,
  },
  a2aTraceMode: "session" as const,
  icon: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};
const page = (data: unknown[]) => ({
  data,
  pagination: {
    currentPage: 1,
    limit: 20,
    total: data.length,
    totalPages: 1,
    hasNext: false,
    hasPrev: false,
  },
});
const listQueries: URLSearchParams[] = [];
const created: unknown[] = [];
const updates: unknown[] = [];
const server = setupServer(
  http.get(`${origin}/api/oauth-clients`, ({ request }) => {
    listQueries.push(new URL(request.url).searchParams);
    return HttpResponse.json(page([client]));
  }),
  http.post(`${origin}/api/oauth-clients`, async ({ request }) => {
    created.push(await request.json());
    return HttpResponse.json({
      ...client,
      id: "new-1",
      clientSecret: "oauth_secret_example",
    });
  }),
  http.put(`${origin}/api/oauth-clients/:id`, async ({ request }) => {
    updates.push(await request.json());
    return HttpResponse.json(client);
  }),
  http.post(`${origin}/api/oauth-clients/:id/rotate-secret`, () =>
    HttpResponse.json({ ...client, clientSecret: "oauth_secret_rotated" }),
  ),
  http.get(`${origin}/api/agents/options`, () =>
    HttpResponse.json({
      data: [{ id: "agent-1", name: "Support agent", agentType: "agent" }],
      pagination: { limit: 1000, hasNext: false, nextCursor: null },
    }),
  ),
  // Pickers on the page (keys, teams, label keys) list what they offer.
  http.get(`${origin}/api/*`, () => HttpResponse.json([])),
);
const push = vi.fn();
const replace = vi.fn();
let searchParams = new URLSearchParams();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "bypass" });
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
beforeEach(() => {
  vi.clearAllMocks();
  listQueries.length = 0;
  created.length = 0;
  updates.length = 0;
  searchParams = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => searchParams as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(usePathname).mockReturnValue("/next/settings/oauth-clients");
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [
      { resource: "oauthClient", action: "update", scope: client.id },
      { resource: "oauthClient", action: "delete", scope: client.id },
    ],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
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

describe("OAuth clients list", () => {
  test("links each client to its page, with its APIs and how it signs in", async () => {
    renderWithClient(<NextOauthClientsPage />);

    const link = await screen.findByRole("link", { name: /Combined bot/ });
    expect(link).toHaveAttribute(
      "href",
      "/next/settings/oauth-clients/client-1",
    );
    const row = link.closest("tr");
    if (!row) throw new Error("Missing row");
    for (const label of ["MCP Gateway", "A2A", "LLM Proxy", "As itself"])
      expect(within(row).getByText(label)).toBeInTheDocument();
  });

  test("sends the filters from the URL to the server, one page at a time", async () => {
    searchParams = new URLSearchParams(
      "capability=mcp&grantType=authorization_code",
    );
    renderWithClient(<NextOauthClientsPage />);

    await screen.findByRole("link", { name: /Combined bot/ });
    const query = listQueries.at(-1);
    expect(query?.get("capability")).toBe("mcp");
    expect(query?.get("grantType")).toBe("authorization_code");
    expect(Number(query?.get("limit"))).toBeLessThanOrEqual(100);
  });

  test("rotates a secret from the row and shows the new one once", async () => {
    const user = userEvent.setup();
    renderWithClient(<NextOauthClientsPage />);

    await user.click(
      await screen.findByRole("button", { name: "Actions for Combined bot" }),
    );
    await user.click(screen.getByRole("menuitem", { name: /Rotate secret/ }));
    await user.click(screen.getByRole("button", { name: "Rotate secret" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Client secret rotated",
    });
    expect(within(dialog).getByText("oauth_secret_rotated")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByText("oauth_secret_rotated")).toBeNull();
  });
});

describe("OAuth client page", () => {
  test("creates a client for its users with its redirect URIs", async () => {
    const user = userEvent.setup();
    renderWithClient(<OAuthClientPage />);

    await user.click(
      screen.getByRole("button", { name: "Create OAuth client" }),
    );
    expect(
      (await screen.findAllByText("Enter a name.")).length,
    ).toBeGreaterThan(0);
    expect(created).toHaveLength(0);

    await user.type(screen.getByRole("textbox", { name: "Name" }), "Web app");
    await user.click(screen.getByRole("radio", { name: /For its users/ }));
    await user.type(
      screen.getByRole("textbox", { name: "Redirect URIs" }),
      "https://app.example.com/callback",
    );
    await user.click(
      screen.getByRole("button", { name: "Create OAuth client" }),
    );

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      name: "Web app",
      grantType: "authorization_code",
      redirectUris: ["https://app.example.com/callback"],
    });
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(
        "/next/settings/oauth-clients/new-1",
      ),
    );
  });

  test("turning on the LLM Proxy brings Models and Budget", async () => {
    const user = userEvent.setup();
    renderWithClient(<OAuthClientPage />);

    expect(screen.queryByRole("region", { name: "Budget" })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: /LLM Proxy/ }));
    expect(screen.getByRole("region", { name: "Models" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Budget" })).toBeVisible();
  });

  test("saves only what changed, nothing that needs its own permission", async () => {
    const user = userEvent.setup();
    renderWithClient(<OAuthClientPage client={client} />);

    // The saved cap reads as spend against it.
    expect(screen.getByText(/spent this month/)).toBeVisible();
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Evals bot (prod)");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ name: "Evals bot (prod)" });
    for (const field of [
      "spendCap",
      "billingTeamId",
      "serviceAccountId",
      "modelPoolIds",
      "autoRouterIds",
    ])
      expect(updates[0]).not.toHaveProperty(field);
  });

  test("shows the client ID and rotates the secret from Credentials", async () => {
    const user = userEvent.setup();
    renderWithClient(<OAuthClientPage client={client} />);

    const credentials = screen.getByRole("region", { name: "Credentials" });
    expect(within(credentials).getByText("oauth_example")).toBeVisible();
    await user.click(
      within(credentials).getByRole("button", { name: /Rotate/ }),
    );
    await user.click(screen.getByRole("button", { name: "Rotate secret" }));
    expect(
      await screen.findByRole("dialog", { name: "Client secret rotated" }),
    ).toBeVisible();
  });

  test("gives federated credentials a tab only to a client that signs in as itself", () => {
    const { unmount } = renderWithClient(<OAuthClientPage client={client} />);
    expect(
      screen.getByRole("link", { name: "Federated credentials" }),
    ).toBeVisible();
    unmount();

    renderWithClient(
      <OAuthClientPage
        client={{
          ...client,
          grantType: "authorization_code",
          redirectUris: ["https://app.example.com/callback"],
        }}
      />,
    );
    expect(
      screen.queryByRole("link", { name: "Federated credentials" }),
    ).toBeNull();
  });
});

function renderWithClient(ui: React.ReactNode) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}
