import { archestraApiClient } from "@archestra/shared";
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

Element.prototype.scrollIntoView = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");

import { toast } from "sonner";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { OAuthClientWizardDialog } from "./oauth-client-wizard-dialog";

const origin = "http://localhost:9000";
const created: unknown[] = [];
const updates: unknown[] = [];
const empty = {
  data: [],
  pagination: { limit: 1000, hasNext: false, nextCursor: null },
};

const existingClient = {
  id: "client-1",
  clientId: "oauth_example",
  serviceAccountId: null,
  name: "Evals bot",
  icon: null,
  organizationId: "org-1",
  grantType: "client_credentials",
  scopes: ["llm:proxy"],
  allowedGatewayIds: [],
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
  authorId: null,
  authorName: null,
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
  updatedAt: "2026-09-01T00:00:00.000Z",
};

const server = setupServer(
  http.post(`${origin}/api/oauth-clients`, async ({ request }) => {
    created.push(await request.json());
    return HttpResponse.json({
      id: "client-new",
      clientId: "oauth_example",
      clientSecret: "oauth_secret_example",
      scopes: ["mcp", "a2a"],
    });
  }),
  http.get(`${origin}/api/oauth-clients/client-1`, () =>
    HttpResponse.json(existingClient),
  ),
  http.put(`${origin}/api/oauth-clients/client-1`, async ({ request }) => {
    updates.push(await request.json());
    return HttpResponse.json({
      ...existingClient,
      ...(updates.at(-1) as object),
    });
  }),
  http.get(`${origin}/api/llm-provider-api-keys`, () => HttpResponse.json([])),
  http.get(`${origin}/api/agents/options`, () => HttpResponse.json(empty)),
  http.get(`${origin}/api/oauth-clients/labels/keys`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${origin}/api/teams`, () =>
    HttpResponse.json({
      data: [{ id: "team-1", name: "Platform", memberCount: 0 }],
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
  ...[
    "llm-models/key-model-ids",
    "model-pools",
    "auto-routing/routers/available",
    "auto-routing/routers",
    "service-accounts",
    "limits",
  ].map((path) =>
    http.get(`${origin}/api/${path}`, () => HttpResponse.json([])),
  ),
);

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
  created.length = 0;
  updates.length = 0;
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
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
});

function renderWizard(
  oauthClientId: string | null = null,
  onOpenChange = vi.fn(),
) {
  return {
    onOpenChange,
    ...render(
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
        <OAuthClientWizardDialog
          open
          oauthClientId={oauthClientId}
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("OAuthClientWizardDialog — create mode", () => {
  test("moving between steps never creates the client; Create reveals secret and opens detail page on close", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    const user = userEvent.setup();
    renderWizard();

    const dialog = await screen.findByRole("dialog", {
      name: "Create OAuth client",
    });
    await user.type(
      within(dialog).getByRole("textbox", { name: "Name" }),
      "Web app",
    );
    await user.click(
      within(dialog).getByRole("radio", { name: /For its users/ }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    await user.type(
      await within(dialog).findByRole("textbox", { name: "Redirect URIs" }),
      "https://app.example.com/callback",
    );

    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(
      await within(dialog).findByRole("button", {
        name: "Create OAuth client",
      }),
    ).toBeEnabled();
    expect(created).toHaveLength(0);

    const form = within(dialog)
      .getByRole("button", { name: "Create OAuth client" })
      .closest("form");
    if (!form) throw new Error("Expected create form");
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      name: "Web app",
      grantType: "authorization_code",
      redirectUris: ["https://app.example.com/callback"],
    });

    const createdDialog = await screen.findByRole("dialog", {
      name: "OAuth client created",
    });
    expect(createdDialog).toBeVisible();
    await user.click(
      within(createdDialog).getAllByRole("button", { name: /Done|Close/i })[0],
    );
    expect(push).toHaveBeenCalledWith("/settings/oauth-clients/client-new");
  });

  test("validates missing Details and Access fields inline instead of greying out Next or Create", async () => {
    const user = userEvent.setup();
    renderWizard();

    const dialog = await screen.findByRole("dialog", {
      name: "Create OAuth client",
    });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.click(within(dialog).getByRole("button", { name: "Next" }));

    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription("Name is required");
    expect(name).toHaveFocus();

    // Enter with a valid name moves to Access without creating.
    await user.type(name, "Evals bot{Enter}");
    expect(
      await within(dialog).findByRole("heading", { name: "Access" }),
    ).toBeVisible();
    expect(created).toHaveLength(0);

    // Clicking Create with no gateway selected highlights Gateways and agents.
    await user.click(
      within(dialog).getByRole("button", { name: "Create OAuth client" }),
    );
    const gateways = await within(dialog).findByRole("group", {
      name: "Gateways and agents",
    });
    expect(gateways).toHaveAccessibleDescription(
      "Select at least one gateway or agent",
    );
    expect(created).toHaveLength(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  test("names the advanced section on Step 2 after what it holds", async () => {
    const user = userEvent.setup();
    renderWizard();

    const dialog = await screen.findByRole("dialog", {
      name: "Create OAuth client",
    });
    await user.type(
      within(dialog).getByRole("textbox", { name: "Name" }),
      "Web app",
    );
    await user.click(
      within(dialog).getByRole("radio", { name: /For its users/ }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(
      await within(dialog).findByRole("heading", { name: "Labels" }),
    ).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    await user.click(within(dialog).getByRole("radio", { name: /As itself/ }));
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(
      await within(dialog).findByRole("heading", {
        name: "Identity and labels",
      }),
    ).toBeVisible();
  });
});

describe("OAuthClientWizardDialog — edit mode", () => {
  test("loads client details and budget across the 2-step wizard, saves only changed fields, and closes", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderWizard("client-1");

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Evals bot",
    });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Evals bot");
    expect(within(dialog).getByText("No changes yet")).toBeVisible();

    // Check Step 2 holds the loaded Spend cap ($200).
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(
      within(dialog).getByRole("textbox", { name: "Spend cap in dollars" }),
    ).toHaveValue("200");

    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    await user.clear(name);
    await user.type(name, "Evals bot (prod)");
    await user.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ name: "Evals bot (prod)" });
    expect(updates[0]).not.toHaveProperty("spendCap");
    expect(updates[0]).not.toHaveProperty("billingTeamId");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("returns to Details and focuses Name on a server duplicate-name conflict without toasting", async () => {
    server.use(
      http.put(`${origin}/api/oauth-clients/client-1`, () =>
        HttpResponse.json(
          {
            error: {
              message: 'An OAuth client named "Support bot" already exists',
              type: "api_conflict_error",
            },
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWizard("client-1");

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Evals bot",
    });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Support bot");
    await user.click(within(dialog).getByRole("button", { name: "Next" }));
    await user.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() =>
      expect(name).toHaveAccessibleDescription(
        "Name is already in use. Try another one.",
      ),
    );
    expect(name).toBeInvalid();
    expect(name).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
