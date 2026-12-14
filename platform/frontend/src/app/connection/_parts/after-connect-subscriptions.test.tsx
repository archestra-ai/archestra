import { archestraApiClient, type Permissions } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { authQueryKeys } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { adminScopedCapabilitiesSeed, makeSession } from "@/mocks/data/auth";
import { makeLlmProviderApiKey } from "@/mocks/data/llm-keys";
import { CONNECT_CLIENTS } from "../clients";
import { AfterConnectSubscriptions } from "./after-connect-subscriptions";

vi.mock("@/lib/hooks/use-app-name");
vi.mock("sonner");

const origin = "http://localhost:9000";
const claudeUrl = `${origin}/api/agent-runtime/claude-code/account`;
const keysUrl = `${origin}/api/llm-provider-api-keys`;
const server = setupServer();
let queryClient: QueryClient;
/** What the organization's settings answer; the model provider overrides. */
let organization: Record<string, unknown>;
let claudeAccount: Record<string, unknown>;
let keys: ReturnType<typeof makeLlmProviderApiKey>[];
/** Requests the card made, by what they asked for. */
let requests: Record<string, unknown[]>;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
beforeEach(() => {
  organization = {};
  claudeAccount = { state: "disconnected" };
  keys = [];
  requests = {};
  vi.mocked(useAppName).mockReturnValue("Example");
  archestraApiClient.setConfig({ baseUrl: origin });
  server.use(
    http.get(`${origin}/api/organization`, () => {
      record("organization-read");
      return HttpResponse.json(organization);
    }),
    http.get(claudeUrl, () => {
      record("claude-read");
      return HttpResponse.json(claudeAccount);
    }),
    http.post(claudeUrl, () => {
      record("claude-start");
      claudeAccount = {
        state: "awaiting_code",
        flowId: "00000000-0000-4000-8000-000000000001",
        authorizationUrl: "https://claude.ai/oauth/authorize",
      };
      return HttpResponse.json(claudeAccount);
    }),
    http.post(`${claudeUrl}/complete`, () => {
      claudeAccount = { state: "connected" };
      return HttpResponse.json(claudeAccount);
    }),
    http.delete(claudeUrl, () => {
      record("claude-disconnect");
      claudeAccount = { state: "disconnected" };
      return HttpResponse.json(claudeAccount);
    }),
    http.get(keysUrl, () => {
      record("keys-read");
      return HttpResponse.json(keys);
    }),
    // What a connected key's Disconnect asks about before it acts.
    http.get(`${origin}/api/llm-virtual-keys`, () =>
      HttpResponse.json({ data: [], pagination: { total: 0 } }),
    ),
    http.get(`${origin}/api/oauth-clients`, () =>
      HttpResponse.json({ data: [], pagination: { total: 0 } }),
    ),
    // Who may reach a key, which its Manage dialog shows and edits.
    http.get(`${origin}/api/resource-permissions`, () =>
      HttpResponse.json(adminScopedCapabilitiesSeed),
    ),
    http.get(
      `${origin}/api/resource-permissions/:resource/:scope`,
      ({ params }) =>
        HttpResponse.json({
          resource: params.resource,
          scope: params.scope,
          name: "",
          revision: 0,
          actorSubjects: [],
          canShareOrganizationWide: false,
          grants: [],
          inheritedGrants: [],
          effectiveActions: ["read", "use", "update", "delete"],
        }),
    ),
    http.get(
      `${origin}/api/resource-permissions/:resource/:scope/subjects`,
      () => HttpResponse.json([]),
    ),
  );
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  server.resetHandlers();
});

test("Claude's Connect signs in in the dialog Model Providers opens", async () => {
  const user = userEvent.setup();
  renderCard("claude-code");

  const card = await screen.findByRole("region", {
    name: "Use your Claude subscription",
  });
  // The line says how it connects; the notice under it, as on Model
  // Providers, says which agents can use it.
  expect(card).toHaveTextContent(
    "You sign in with your Claude account, no API key needed.",
  );
  expect(within(card).getByRole("note")).toHaveTextContent(
    "This subscription works only with Claude Code agent runtimes.",
  );
  expect(await within(card).findByText("Not connected")).toBeVisible();

  await user.click(within(card).getByRole("button", { name: "Connect" }));
  const dialog = screen.getByRole("dialog", { name: "Connect Claude Code" });
  expect(
    await within(dialog).findByRole("link", { name: "Open Claude" }),
  ).toHaveAttribute("href", "https://claude.ai/oauth/authorize");
  await user.type(
    within(dialog).getByLabelText("Authorization code"),
    "example-code",
  );
  await user.click(
    within(dialog).getByRole("button", { name: "Complete sign-in" }),
  );

  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  // The same card: its status row says so.
  expect(await within(card).findByText("Connected")).toBeVisible();
  expect(within(card).getByRole("button", { name: "Manage" })).toBeVisible();
});

test("a vendor's card names the subscription once, and its Connect opens the sign-in dialog Model Providers opens", async () => {
  const user = userEvent.setup();
  renderCard("codex");

  const card = await screen.findByRole("region", {
    name: "Use your ChatGPT subscription",
  });
  const connect = await within(card).findByRole("button", {
    name: "Connect",
  });
  // A title, what it is for, its status and its button, each said once.
  expect(card.textContent).toBe(
    [
      "Use your ChatGPT subscription",
      "Close",
      "Chat and Codex agents in Example can use it, no API key needed.",
      "Not connected",
      "Connect",
    ].join(""),
  );
  await user.click(connect);

  const dialog = await screen.findByRole("dialog", {
    name: "Sign in with ChatGPT",
  });
  expect(
    within(dialog).getByRole("button", { name: "Sign in with ChatGPT" }),
  ).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

test("a vendor's card offers Retry, not Connect, while the keys cannot be read", async () => {
  const user = userEvent.setup();
  server.use(
    http.get(keysUrl, () => HttpResponse.json({}, { status: 500 }), {
      once: true,
    }),
  );
  renderCard("codex");

  const card = await screen.findByRole("region", {
    name: "Use your ChatGPT subscription",
  });
  // The subscription may be connected already: a Connect here could add a
  // second key for it.
  expect(
    await within(card).findByText("Could not check connection"),
  ).toBeVisible();
  expect(
    within(card).queryByRole("button", { name: "Connect" }),
  ).not.toBeInTheDocument();
  // The card says so itself; no toast says it again.
  expect(toast.error).not.toHaveBeenCalled();

  await user.click(within(card).getByRole("button", { name: "Retry" }));
  expect(await within(card).findByText("Not connected")).toBeVisible();
  expect(within(card).getByRole("button", { name: "Connect" })).toBeVisible();
});

test("an expired sign-in is renewed in the Reconnect dialog", async () => {
  const user = userEvent.setup();
  keys = [
    makeLlmProviderApiKey({
      id: "copilot-key",
      name: "GitHub Copilot",
      provider: "github-copilot",
      scope: "personal",
      userId: makeSession().user.id,
      requiresReauthentication: true,
    }),
  ];
  renderCard("copilot-cli");

  const card = await screen.findByRole("region", {
    name: "Use your GitHub Copilot subscription",
  });
  expect(await within(card).findByText("Reconnect required")).toBeVisible();
  await user.click(within(card).getByRole("button", { name: "Reconnect" }));

  expect(
    await screen.findByRole("dialog", { name: "Reconnect GitHub Copilot" }),
  ).toBeVisible();
});

test("a connected subscription is managed and disconnected in the dialogs Model Providers uses", async () => {
  const user = userEvent.setup();
  keys = [
    makeLlmProviderApiKey({
      id: "chatgpt-key",
      name: "ChatGPT Subscription",
      provider: "openai",
      scope: "personal",
      userId: makeSession().user.id,
      subscriptionKind: "chatgpt",
    }),
  ];
  // Editing a key takes the right to update keys, as on Model Providers.
  renderCard("codex", {
    permissions: { llmProviderApiKey: ["read", "update"] },
  });

  const card = await screen.findByRole("region", {
    name: "Use your ChatGPT subscription",
  });
  // Manage waits for the right to edit this key, as on Model Providers.
  const manageButton = () =>
    within(card).getByRole("button", { name: "Manage" });
  await waitFor(() =>
    expect(manageButton()).not.toHaveAttribute("aria-disabled"),
  );
  await user.click(manageButton());
  // The subscription's own dialog, as on Model Providers: no API key tab.
  const manage = await screen.findByRole("dialog", { name: "Manage ChatGPT" });
  expect(within(manage).getByLabelText(/^Name/)).toHaveValue(
    "ChatGPT Subscription",
  );
  expect(
    within(manage).queryByRole("tab", { name: "API Key" }),
  ).not.toBeInTheDocument();
  // Its labels stay editable, as they were in "Edit API Key".
  await user.click(within(manage).getByRole("button", { name: /Advanced/ }));
  expect(within(manage).getByText("Labels")).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );

  await user.click(within(card).getByRole("button", { name: "Disconnect" }));

  const dialog = await screen.findByRole("dialog", {
    name: "Disconnect subscription",
  });
  expect(dialog).toHaveTextContent("ChatGPT Subscription");
  expect(
    within(dialog).getByRole("button", { name: "Disconnect" }),
  ).toBeVisible();
});

test.each([
  {
    reason: "the admins turned its subscription off",
    clientId: "codex",
    setup: () => {
      organization = {
        modelProviderOverrides: {
          openai: { plans: { personal: { hidden: true } } },
        },
      };
    },
  },
  {
    reason: "it is Claude's and Agent Runtime is off",
    clientId: "claude-code",
    setup: () => {
      queryClient.setQueryData(["config"], {
        features: { agentRuntime: false },
      });
    },
  },
  {
    reason: "it has no subscription of its own",
    clientId: "cursor",
    setup: () => {},
  },
])("shows nothing for an agent when $reason", async ({ clientId, setup }) => {
  const { container } = renderCard(clientId, { setup });

  // Wait for what decides it.
  await waitFor(() => expect(requests["organization-read"]).toBeDefined());
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(container).toBeEmptyDOMElement();
});

test("a turned-off Claude subscription that is still connected stays, so its owner can disconnect it", async () => {
  const user = userEvent.setup();
  claudeAccount = { state: "connected" };
  renderCard("claude-desktop", {
    setup: () => {
      organization = {
        modelProviderOverrides: {
          anthropic: { plans: { personal: { hidden: true } } },
        },
      };
    },
  });

  const card = await screen.findByRole("region", {
    name: "Use your Claude subscription",
  });
  await user.click(
    await within(card).findByRole("button", { name: "Disconnect" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Disconnect Claude Code",
  });
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));

  // Nothing is left to offer: a new sign-in would be refused.
  await waitFor(() => expect(requests["claude-disconnect"]).toHaveLength(1));
  await waitFor(() =>
    expect(screen.queryByRole("region")).not.toBeInTheDocument(),
  );
});

test("an agent with a subscription of its own is offered that one only, and the others are not read", async () => {
  renderCard("claude-code");

  await waitFor(() => expect(requests["claude-read"]).toBeDefined());
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(requests["keys-read"]).toBeUndefined();
  expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(1);
  expect(
    screen.queryByText(/ChatGPT|GitHub Copilot|SuperGrok/),
  ).not.toBeInTheDocument();
});

test("someone who may not read provider keys is still offered Claude's subscription, which is not a key", async () => {
  renderCard("claude-code", { permissions: {} });

  expect(await screen.findByRole("button", { name: "Connect" })).toBeVisible();
  expect(requests["keys-read"]).toBeUndefined();
});

function renderCard(
  clientId: string,
  options: { permissions?: Permissions; setup?: () => void } = {},
) {
  const client = CONNECT_CLIENTS.find((candidate) => candidate.id === clientId);
  if (!client) throw new Error(`No Connect client ${clientId}`);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(["config"], { features: { agentRuntime: true } });
  queryClient.setQueryData(authQueryKeys.session(), makeSession());
  queryClient.setQueryData(
    authQueryKeys.userPermissions(),
    options.permissions ?? { llmProviderApiKey: ["read"] },
  );
  options.setup?.();
  return render(
    <QueryClientProvider client={queryClient}>
      <AfterConnectSubscriptions
        client={client}
        titleId="subscriptions-title"
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
}

function record(kind: string) {
  requests[kind] = [...(requests[kind] ?? []), null];
}
