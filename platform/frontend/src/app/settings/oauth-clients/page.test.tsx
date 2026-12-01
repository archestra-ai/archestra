import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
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

Element.prototype.scrollIntoView = vi.fn();

const API_ORIGIN = "http://localhost:9000";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: vi.fn(() => () => undefined),
}));

import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAppearanceSettings,
  useOrganization,
} from "@/lib/organization.query";
import OauthClientsPage from "./page";

const page = (data: unknown[], limit = 20, total = data.length) => ({
  data,
  pagination: {
    currentPage: 1,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
    hasNext: total > limit,
    hasPrev: false,
  },
});
const client = {
  id: "client-1",
  clientId: "oauth_example",
  name: "Combined bot",
  organizationId: "org-1",
  grantType: "client_credentials",
  scopes: ["mcp", "a2a", "llm:proxy"],
  allowedGatewayIds: ["agent-1"],
  providerApiKeys: [
    {
      provider: "openai",
      providerApiKeyId: "key-1",
      providerApiKeyName: "Main OpenAI",
    },
  ],
  includeFutureProviders: false,
  modelPoolIds: [],
  autoRouterIds: [],
  redirectUris: [],
  disabled: false,
  labels: [],
  createdBy: null,
  billingTeam: { id: "team-1", name: "Platform" },
  spendCap: {
    limitId: "cap-1",
    limitValue: 200,
    cleanupInterval: "calendar_month",
    currentUsage: 34,
    estimatedUsage: false,
  },
  createdAt: "2026-09-01T00:00:00.000Z",
};
const requested: string[] = [];
const server = setupServer(
  http.get(`${API_ORIGIN}/api/oauth-clients`, () =>
    HttpResponse.json(page([])),
  ),
  http.get(`${API_ORIGIN}/api/oauth-clients/:id/federated-credentials`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${API_ORIGIN}/api/agents/options`, ({ request }) => {
    expect(new URL(request.url).searchParams.get("ids")).toBe("agent-1");
    return HttpResponse.json({
      data: [{ id: "agent-1", name: "Support agent", agentType: "agent" }],
      pagination: { limit: 1000, hasNext: false, nextCursor: null },
    });
  }),
  http.get(`${API_ORIGIN}/api/oauth-clients/labels/keys`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${API_ORIGIN}/api/teams`, () =>
    HttpResponse.json(
      page([
        { id: "team-1", name: "Platform", description: null, memberCount: 0 },
      ]),
    ),
  ),
  http.get(`${API_ORIGIN}/api/limits`, () => HttpResponse.json([])),
  http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
    HttpResponse.json([]),
  ),
  http.get(
    `${API_ORIGIN}/api/resource-permissions/:resource/:scope/subjects`,
    () =>
      HttpResponse.json([
        {
          subject: { kind: "team", teamId: "team-1" },
          name: "Platform",
        },
      ]),
  ),
  http.get(
    `${API_ORIGIN}/api/resource-permissions/:resource/:scope`,
    ({ params }) => {
      requested.push(`${params.resource}/${params.scope}`);
      return HttpResponse.json({
        resource: params.resource,
        scope: params.scope,
        name: "Combined bot",
        revision: 1,
        grants: [],
        inheritedGrants: [],
        actorSubjects: [],
        effectiveActions: ["read", "update", "manage-permissions"],
      });
    },
  ),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("OauthClientsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usePathname).mockReturnValue("/settings/oauth-clients");
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1" } },
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useAllPermissions).mockReturnValue({
      data: {},
    } as unknown as ReturnType<typeof useAllPermissions>);
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [
        { resource: "oauthClient", scope: "*", action: "read" },
        { resource: "oauthClient", scope: "*", action: "read" },
      ],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    vi.mocked(useOrganization).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useAppearanceSettings).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useAppearanceSettings>);
    vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  });

  it("loads one paginated endpoint and removes the Types filter", async () => {
    let query: URLSearchParams | undefined;
    server.use(
      http.get(`${API_ORIGIN}/api/oauth-clients`, ({ request }) => {
        query = new URL(request.url).searchParams;
        return HttpResponse.json(page([]));
      }),
    );
    renderPage();
    expect(await screen.findByText("No OAuth clients yet")).toBeVisible();
    expect(Number(query?.get("limit"))).toBeLessThanOrEqual(100);
    expect(screen.queryByText("Types")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Couldn't load OAuth clients"),
    ).not.toBeInTheDocument();
  });

  it("renders Edit, Rotate secret, and Delete inline without opening the dialog on row click", async () => {
    const iconClient = { ...client, icon: "🧪" };
    server.use(
      http.get(`${API_ORIGIN}/api/oauth-clients`, () =>
        HttpResponse.json(page([iconClient])),
      ),
      http.get(`${API_ORIGIN}/api/oauth-clients/client-1`, () =>
        HttpResponse.json(iconClient),
      ),
      http.get(`${API_ORIGIN}/api/service-accounts`, () =>
        HttpResponse.json([]),
      ),
      http.get(`${API_ORIGIN}/api/model-pools`, () => HttpResponse.json([])),
      http.get(`${API_ORIGIN}/api/auto-routing/routers/available`, () =>
        HttpResponse.json([]),
      ),
      http.get(`${API_ORIGIN}/api/auto-routing/routers`, () =>
        HttpResponse.json([]),
      ),
      http.get(`${API_ORIGIN}/api/llm-models/key-model-ids`, () =>
        HttpResponse.json([]),
      ),
    );
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    const user = userEvent.setup();
    renderPage();
    const row = (await screen.findByText("Combined bot")).closest("tr");
    if (!row) throw new Error("Missing row");
    for (const label of ["MCP Gateway", "A2A", "LLM Proxy", "As itself"])
      expect(within(row).getByText(label)).toBeVisible();
    // The client's own icon replaces the sign-in mark.
    expect(within(row).getByText("🧪")).toBeVisible();

    // All three row actions are shown directly inline without a '...' menu.
    expect(
      within(row).getByRole("button", { name: "Edit Combined bot" }),
    ).toBeVisible();
    expect(
      within(row).getByRole("button", { name: "Rotate secret Combined bot" }),
    ).toBeVisible();
    expect(
      within(row).getByRole("button", { name: "Delete Combined bot" }),
    ).toBeVisible();
    expect(
      within(row).queryByRole("button", { name: /More actions/i }),
    ).not.toBeInTheDocument();

    // Clicking the table row itself does not open the edit dialog or navigate.
    await user.click(within(row).getByText("A2A"));
    await user.click(within(row).getByText("Combined bot"));
    expect(
      screen.queryByRole("dialog", { name: "Edit Combined bot" }),
    ).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();

    // Clicking Edit opens the wizard dialog.
    await user.click(
      within(row).getByRole("button", { name: "Edit Combined bot" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Edit Combined bot",
    });
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue(
      "Combined bot",
    );
    expect(within(dialog).getByText("oauth_example")).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Details" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Access" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Federated credentials" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Permissions" }),
    ).toBeVisible();
    expect(push).not.toHaveBeenCalled();
  });

  it("loads a capability filter from the URL and keeps combined clients visible", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("capability=mcp") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    let capability: string | null = null;
    server.use(
      http.get(`${API_ORIGIN}/api/oauth-clients`, ({ request }) => {
        capability = new URL(request.url).searchParams.get("capability");
        return HttpResponse.json(page([client]));
      }),
    );
    renderPage();
    expect(await screen.findByText("Combined bot")).toBeVisible();
    expect(capability).toBe("mcp");
    expect(
      screen.getByRole("combobox", { name: "Filter by API access" }),
    ).toHaveTextContent("MCP Gateway");
  });

  it("offers single canonical header actions without repeating Create in the empty table", async () => {
    let headerAction: React.ReactNode = null;
    const { useSetSettingsAction } = await import("@/app/settings/layout");
    vi.mocked(useSetSettingsAction).mockReturnValue((node) => {
      headerAction = node;
    });
    renderPage();
    await screen.findByText("No OAuth clients yet");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        {headerAction}
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    expect(
      screen.getAllByRole("button", { name: "Create OAuth client" }),
    ).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "LLM client permissions" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Permissions" }));
    expect(
      await screen.findByRole("dialog", { name: /Permissions for all/ }),
    ).toBeVisible();
  });
});

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OauthClientsPage />
    </QueryClientProvider>,
  );
}
