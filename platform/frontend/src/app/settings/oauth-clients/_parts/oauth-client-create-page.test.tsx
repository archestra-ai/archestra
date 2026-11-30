import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => () => undefined,
  useSetSettingsPageHeader: () => () => undefined,
}));

import { toast } from "sonner";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { OAuthClientCreatePage } from "./oauth-client-create-page";

const origin = "http://localhost:9000";
const created: unknown[] = [];
const empty = {
  data: [],
  pagination: { limit: 1000, hasNext: false, nextCursor: null },
};
const server = setupServer(
  http.post(`${origin}/api/oauth-clients`, async ({ request }) => {
    created.push(await request.json());
    return HttpResponse.json({
      id: "client-1",
      clientId: "oauth_example",
      clientSecret: "oauth_secret_example",
      scopes: ["mcp", "a2a"],
    });
  }),
  http.get(`${origin}/api/llm-provider-api-keys`, () => HttpResponse.json([])),
  http.get(`${origin}/api/agents/options`, () => HttpResponse.json(empty)),
  http.get(`${origin}/api/oauth-clients/labels/keys`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${origin}/api/teams`, () =>
    HttpResponse.json({
      data: [],
      pagination: {
        currentPage: 1,
        limit: 100,
        total: 0,
        totalPages: 0,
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
  ].map((path) =>
    http.get(`${origin}/api/${path}`, () => HttpResponse.json([])),
  ),
  http.get(`${origin}/api/limits`, () => HttpResponse.json([])),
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

test("moving between steps never creates the client; only Create does", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientCreatePage />
    </QueryClientProvider>,
  );

  await user.type(screen.getByRole("textbox", { name: "Name" }), "Web app");
  await user.click(screen.getByRole("radio", { name: /For its users/ }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  await user.type(
    await screen.findByRole("textbox", { name: "Redirect URIs" }),
    "https://app.example.com/callback",
  );

  // Back and forward again with every field filled: the Access click must
  // not land on the Create button that takes its place.
  await user.click(screen.getByRole("button", { name: "Details" }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(
    await screen.findByRole("button", { name: "Create OAuth client" }),
  ).toBeEnabled();
  expect(created).toHaveLength(0);

  const form = screen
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
  expect(
    await screen.findByRole("dialog", { name: "OAuth client created" }),
  ).toBeVisible();
  expect(created).toHaveLength(1);
});

test("says which field is missing instead of greying out the way to Access", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientCreatePage />
    </QueryClientProvider>,
  );

  const name = screen.getByRole("textbox", { name: "Name" });
  const next = screen.getByRole("button", { name: "Access" });
  expect(next).toBeEnabled();
  await user.click(next);

  // Still on Details, with the name marked and explained.
  expect(name).toBeInvalid();
  expect(name).toHaveAccessibleDescription("Name is required");
  expect(name).toHaveFocus();
  expect(screen.queryByRole("textbox", { name: "Redirect URIs" })).toBeNull();

  // Typing clears the message; unticking every capability raises the other.
  await user.type(name, "Web app");
  expect(name).toBeValid();
  await user.click(screen.getByRole("checkbox", { name: /MCP Gateway/ }));
  await user.click(screen.getByRole("checkbox", { name: /A2A/ }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(
    await screen.findByText("Select at least one capability"),
  ).toBeVisible();

  await user.click(screen.getByRole("checkbox", { name: /MCP Gateway/ }));
  await waitFor(() =>
    expect(screen.queryByText("Select at least one capability")).toBeNull(),
  );
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(await screen.findByRole("heading", { name: "Access" })).toBeVisible();
});

test("Enter in the name field asks for the next step; it never creates from Details", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientCreatePage />
    </QueryClientProvider>,
  );

  // With nothing typed, Enter answers like the Access button: it stays and
  // says what is missing.
  const name = screen.getByRole("textbox", { name: "Name" });
  await user.type(name, "{Enter}");
  await waitFor(() =>
    expect(name).toHaveAccessibleDescription("Name is required"),
  );
  expect(screen.queryByRole("heading", { name: "Access" })).toBeNull();

  // With a name, it moves on. Nothing is sent: the access fields that the
  // API would refuse the client for have not been shown yet.
  await user.type(name, "Web app{Enter}");
  expect(await screen.findByRole("heading", { name: "Access" })).toBeVisible();
  expect(created).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();
});

test("Create says which access field is missing instead of being greyed out", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientCreatePage />
    </QueryClientProvider>,
  );

  // A client that signs in as itself, for MCP, A2A and LLM Proxy.
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Evals bot");
  await user.click(screen.getByRole("checkbox", { name: /LLM Proxy/ }));
  await waitFor(() =>
    expect(screen.getByRole("checkbox", { name: /LLM Proxy/ })).toBeChecked(),
  );
  await user.click(screen.getByRole("button", { name: "Access" }));

  const create = await screen.findByRole("button", {
    name: "Create OAuth client",
  });
  expect(create).toBeEnabled();
  await user.click(create);

  // Each field that still needs something says so, and nothing is sent.
  const gateways = await screen.findByRole("group", {
    name: "Gateways and agents",
  });
  expect(gateways).toHaveAccessibleDescription(
    "Select at least one gateway or agent",
  );
  expect(
    screen.getByRole("group", { name: "LLM provider access" }),
  ).toHaveAccessibleDescription("Add at least one LLM API key");
  // Focus is in the first of them, so the reason is under the cursor.
  expect(gateways).toContainElement(document.activeElement as HTMLElement);
  expect(created).toHaveLength(0);
  expect(toast.error).not.toHaveBeenCalled();

  // Changing what the client is drops the reasons that no longer hold.
  await user.click(screen.getByRole("button", { name: "Details" }));
  await user.click(screen.getByRole("radio", { name: /For its users/ }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(screen.queryByText("Select at least one gateway or agent")).toBeNull();
  expect(screen.queryByText("Add at least one LLM API key")).toBeNull();

  // A client for its users needs a redirect URI; typing one clears the
  // reason and Create goes through.
  const redirectUris = await screen.findByRole("textbox", {
    name: "Redirect URIs",
  });
  await user.click(screen.getByRole("button", { name: "Create OAuth client" }));
  await waitFor(() =>
    expect(redirectUris).toHaveAccessibleDescription(
      "Add at least one redirect URI",
    ),
  );
  expect(redirectUris).toBeInvalid();
  await waitFor(() => expect(redirectUris).toHaveFocus());
  expect(created).toHaveLength(0);

  await user.type(redirectUris, "https://app.example.com/callback");
  expect(redirectUris).toBeValid();
  await user.click(screen.getByRole("button", { name: "Create OAuth client" }));
  await waitFor(() => expect(created).toHaveLength(1));
});

test("names the last section after what it holds", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientCreatePage />
    </QueryClientProvider>,
  );

  // A client that signs in for its users, without LLM Proxy, has only labels.
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Web app");
  await user.click(screen.getByRole("radio", { name: /For its users/ }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(await screen.findByRole("heading", { name: "Labels" })).toBeVisible();
  expect(screen.getByText("Optional. Labels for filtering.")).toBeVisible();
  // Read as text (copied, or by a screen reader) the help keeps its spaces.
  expect(screen.getByText(/The URL must match the/)).toHaveTextContent(
    "must match the redirect_uri sent by the application",
  );
  expect(screen.queryByText(/service account/i)).toBeNull();

  // One that signs in as itself has a service account, but no budget
  // without LLM Proxy.
  await user.click(screen.getByRole("button", { name: "Details" }));
  await user.click(screen.getByRole("radio", { name: /As itself/ }));
  await user.click(screen.getByRole("button", { name: "Access" }));
  expect(
    await screen.findByRole("heading", { name: "Identity and labels" }),
  ).toBeVisible();
});
