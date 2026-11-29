import { archestraApiClient, BUILT_IN_AGENT_IDS } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UIMessage } from "ai";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { StrictMode, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { useChatSession, useGlobalChat } from "@/lib/chat/global-chat.context";
import { authClient } from "@/lib/clients/auth/auth-client";
import { ConnectivityProvider } from "@/lib/config/connectivity";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { makeAgent } from "@/mocks/data/agents";
import { makeSession, makeUserPermissions } from "@/mocks/data/auth";
import { configSeed } from "@/mocks/data/config";
import { makeLlmProviderApiKey } from "@/mocks/data/llm-keys";
import {
  appearanceSettingsSeed,
  organizationDefaultModelSeed,
  organizationSeed,
} from "@/mocks/data/organization";
import { ChatPageContent } from "./page.client";

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clients/auth/auth-client");
// The streaming chat session is the transport boundary: record what the page
// sends instead of opening a stream.
vi.mock("@/lib/chat/global-chat.context", () => ({
  useChatSession: vi.fn(),
  useChatSessionSnapshot: () => null,
  useGlobalChat: vi.fn(),
}));

vi.mock("@/components/chat/chat-messages", () => ({
  ChatMessages: () => null,
}));

const agent = makeAgent({
  name: "APPA Keeper",
  scope: "org",
  builtIn: true,
  builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
  authorId: null,
  modelId: "test-model",
  llmApiKeyId: "test-llm-key",
});
const otherAgent = makeAgent({
  id: "research-agent",
  name: "Research Agent",
  scope: "org",
  modelId: "test-model",
  llmApiKeyId: "test-llm-key",
});
const conversation = {
  id: "configuration-conversation",
  origin: "user",
  agentId: agent.id,
  agent,
  userId: makeSession().user.id,
  modelId: "test-model",
  chatApiKeyId: "test-llm-key",
  title: "Review policy",
  messages: [],
};
const openingPrompt =
  "Review how my policy governs Research gateway (mcp_gateway e8340e76-19fc-444d-ac4e-a817c1e78c3c).";
const createBodies: unknown[] = [];
const sent: UIMessage[] = [];

const server = setupServer(
  http.get("/api/teams", () =>
    HttpResponse.json({ data: [], pagination: { total: 0 } }),
  ),
  http.get("/api/environments", () => HttpResponse.json([])),
  http.get("/api/chat/conversations/:id/openappa-status", () =>
    HttpResponse.json(null),
  ),
  http.get("/health", () => HttpResponse.json({ status: "ok" })),
  http.get("/api/llm-provider-api-keys/available", () => HttpResponse.json([])),
  http.get("/api/agents/:id/tools", () => HttpResponse.json([])),
  http.get("/api/internal_mcp_catalog", () => HttpResponse.json([])),
  http.get("/api/mcp_server", () => HttpResponse.json([])),
  http.get("/api/resource-permissions/conversation/:id", () =>
    HttpResponse.json({ grants: [], inheritedGrants: [] }),
  ),
  http.get("/ready", () => HttpResponse.json({ status: "ok" })),
  http.get("/api/user/permissions", () =>
    HttpResponse.json(
      makeUserPermissions({
        chat: ["read", "create", "update", "delete", "full-view"],
      }),
    ),
  ),
  http.get("/api/resource-permissions", () => HttpResponse.json([])),
  http.get("/api/organization", () => HttpResponse.json(organizationSeed)),
  http.get("/api/organization/default-model", () =>
    HttpResponse.json(organizationDefaultModelSeed),
  ),
  http.get("/api/organization/appearance-settings", () =>
    HttpResponse.json(appearanceSettingsSeed),
  ),
  http.get("/api/llm-provider-api-keys", () =>
    HttpResponse.json([makeLlmProviderApiKey()]),
  ),
  http.get("/api/llm-models/available", () =>
    HttpResponse.json([
      {
        id: "test-model",
        dbId: "test-model",
        displayName: "Test model",
        provider: "anthropic",
        isBest: true,
      },
    ]),
  ),
  http.get("/api/members/default-agent", () =>
    HttpResponse.json({ defaultAgentId: null }),
  ),
  http.get("/api/members/default-model", () => HttpResponse.json(null)),
  http.get("/api/agents/chat-roster", () => HttpResponse.json([agent])),
  http.get(`/api/agents/${agent.id}`, () => HttpResponse.json(agent)),
  http.get("/api/agents/credential-readiness", () => HttpResponse.json([])),
  http.get("/api/chat/conversations", () => HttpResponse.json([])),
  http.get("/api/chat/conversations/:id/files", () => HttpResponse.json([])),
  http.get("/api/config", () =>
    HttpResponse.json({
      ...configSeed,
      features: { ...configSeed.features, openappaEnabled: true },
    }),
  ),
  http.post("/api/chat/conversations", async ({ request }) => {
    createBodies.push(await request.json());
    return HttpResponse.json(conversation);
  }),
  http.get("/api/chat/conversations/:id", () =>
    HttpResponse.json(conversation),
  ),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  createBodies.length = 0;
  sent.length = 0;
  archestraApiClient.setConfig({ baseUrl: window.location.origin });
  vi.mocked(usePathname).mockReturnValue("/chat");
  window.history.replaceState(null, "", "/chat");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams({
      agentId: agent.id,
      user_prompt: openingPrompt,
    }) as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: makeSession(),
    error: null,
  } as Awaited<ReturnType<typeof authClient.getSession>>);
  vi.mocked(useGlobalChat).mockReturnValue({
    animatingTitleIds: new Set<string>(),
  } as unknown as ReturnType<typeof useGlobalChat>);
  vi.mocked(useChatSession).mockImplementation(function useMockSession({
    conversationId,
    initialMessages = [],
  }) {
    const [messages, setMessages] = useState<UIMessage[]>([]);
    if (!conversationId) return null;
    const history = messages.length > 0 ? messages : initialMessages;
    return {
      messages: history,
      status: "ready",
      setMessages,
      sendMessage: (message: Omit<UIMessage, "id">) => {
        const withId = { ...message, id: `m${sent.length}` } as UIMessage;
        sent.push(withId);
        setMessages([...history, withId]);
      },
    } as unknown as ReturnType<typeof useChatSession>;
  });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

test("a configuration agent launch uses ordinary creation and chat controls", async () => {
  const user = userEvent.setup();
  // The picker hides the configuration agent itself, so the agent switcher
  // only appears once there is another agent to switch to.
  server.use(
    http.get("/api/agents/chat-roster", () =>
      HttpResponse.json([agent, otherAgent]),
    ),
  );
  renderChat();

  // The opening prompt sends only after the session, agent, model, and
  // conversation-create requests resolve, which can exceed the default 1s
  // under a loaded CI runner.
  await waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
  expect(createBodies).toEqual([
    expect.objectContaining({ agentId: agent.id }),
  ]);
  expect(createBodies[0]).not.toHaveProperty("modelId");
  expect(createBodies[0]).not.toHaveProperty("chatApiKeyId");
  expect(createBodies[0]).not.toHaveProperty("origin");
  expect(`${window.location.pathname}${window.location.search}`).toBe(
    "/chat/configuration-conversation",
  );
  expect(sent[0]).toMatchObject({
    parts: [{ type: "text", text: openingPrompt }],
  });
  expect(screen.getByRole("tab", { name: "Files" })).toBeInTheDocument();
  // The header actions render only after the page settles on the created
  // conversation with its first message, which lags the send on a loaded runner.
  expect(
    await screen.findByRole(
      "button",
      { name: "Chat actions" },
      { timeout: 5000 },
    ),
  ).toBeInTheDocument();
  // A started chat keeps its agent switcher inline in the composer.
  expect(await composerAgentPicker("APPA Keeper")).toBeEnabled();

  await user.type(
    await screen.findByPlaceholderText(
      "Ask a follow-up...",
      {},
      { timeout: 5000 },
    ),
    "Now tighten it{Enter}",
  );
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({
    parts: [{ type: "text", text: "Now tighten it" }],
  });
});

test.each(["plain chat", "configuration launch"])(
  "a new %s lets the user switch away from the configuration agent",
  async (launch) => {
    const user = userEvent.setup();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        launch === "configuration launch" ? { agentId: agent.id } : {},
      ) as unknown as ReturnType<typeof useSearchParams>,
    );
    server.use(
      http.get("/api/agents/chat-roster", () =>
        HttpResponse.json([agent, otherAgent]),
      ),
      http.get(`/api/agents/${otherAgent.id}`, () =>
        HttpResponse.json(otherAgent),
      ),
    );
    renderChat();

    await user.click(
      await screen.findByRole("combobox", {
        name:
          launch === "configuration launch" ? "APPA Keeper" : "Research Agent",
      }),
    );
    expect(
      await screen.findByRole("option", { name: /APPA Keeper/ }),
    ).toBeInTheDocument();
    await user.click(
      await screen.findByRole("option", { name: /Research Agent/ }),
    );
    expect(
      await screen.findByRole("combobox", { name: "Research Agent" }),
    ).toBeEnabled();
    expect(createBodies).toHaveLength(0);
  },
);

test("a fresh stack selects My Assistant while offering APPA Keeper in the picker", async () => {
  const user = userEvent.setup();
  const personal = makeAgent({
    id: "personal-assistant",
    name: "My Assistant",
    scope: "personal",
    authorId: makeSession().user.id,
    modelId: "test-model",
    llmApiKeyId: "test-llm-key",
  });
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get("/api/agents/chat-roster", () =>
      HttpResponse.json([agent, otherAgent, personal]),
    ),
    http.get(`/api/agents/${personal.id}`, () => HttpResponse.json(personal)),
  );
  renderChat();
  await user.click(
    await screen.findByRole("combobox", { name: "My Assistant" }),
  );
  expect(
    await screen.findByRole("option", { name: /APPA Keeper/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("option", { name: /My Assistant/ }),
  ).toBeInTheDocument();
  expect(createBodies).toHaveLength(0);
});

test("an ordinary launch ready on mount creates and sends once under StrictMode", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(["config"], configSeed);
  render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ConnectivityProvider>
          <ChatPageContent />
        </ConnectivityProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  // Match the async session/agent/model bootstrap budget of the launch test above.
  await waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
  expect(createBodies).toHaveLength(1);
  expect(createBodies[0]).toMatchObject({ agentId: agent.id });
  expect(createBodies[0]).not.toHaveProperty("modelId");
  expect(window.location.pathname).toBe("/chat/configuration-conversation");
});

test("a saved configuration-agent conversation accepts a normal follow-up without a launch URL", async () => {
  const user = userEvent.setup();
  vi.mocked(usePathname).mockReturnValue(`/chat/${conversation.id}`);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  const updates: unknown[] = [];
  server.use(
    http.get("/api/agents/chat-roster", () =>
      HttpResponse.json([agent, otherAgent]),
    ),
    http.get(`/api/agents/${otherAgent.id}`, () =>
      HttpResponse.json(otherAgent),
    ),
    http.patch("/api/chat/conversations/:id", async ({ request }) => {
      const body = (await request.json()) as { agentId?: string };
      if (body.agentId) updates.push(body);
      return HttpResponse.json({
        ...conversation,
        ...body,
        agent: body.agentId === otherAgent.id ? otherAgent : agent,
      });
    }),
    http.get("/api/chat/conversations/:id", () =>
      HttpResponse.json({
        ...conversation,
        messages: [
          {
            id: "saved-user",
            role: "user",
            parts: [{ type: "text", text: openingPrompt }],
          },
          {
            id: "saved-assistant",
            role: "assistant",
            parts: [{ type: "text", text: "The gateway has three tools." }],
          },
        ],
      }),
    ),
  );
  renderChat(conversation.id);
  const composer = await screen.findByPlaceholderText("Ask a follow-up...");
  expect(sent).toHaveLength(0);
  await user.type(composer, "Now tighten it{Enter}");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(createBodies).toHaveLength(0);
  expect(sent[0]).toMatchObject({
    parts: [{ type: "text", text: "Now tighten it" }],
  });
  await user.click(await composerAgentPicker("APPA Keeper"));
  await user.click(
    await screen.findByRole("option", { name: /Research Agent/ }),
  );
  await waitFor(() =>
    expect(updates).toEqual([
      expect.objectContaining({ agentId: otherAgent.id }),
    ]),
  );
});

/** The composer's own agent picker, named after the current agent. */
async function composerAgentPicker(agentName: string) {
  const composer = (
    await screen.findByPlaceholderText("Ask a follow-up...")
  ).closest("form");
  if (!composer) throw new Error("composer form not found");
  return within(composer).findByRole("combobox", { name: agentName });
}

function renderChat(routeConversationId?: string) {
  return render(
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
      <ConnectivityProvider>
        <ChatPageContent routeConversationId={routeConversationId} />
      </ConnectivityProvider>
    </QueryClientProvider>,
  );
}

test("a thin roster waits for selected settings before an automatic chat launch", async () => {
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detailRequests = 0;
  const roster = {
    id: agent.id,
    organizationId: agent.organizationId,
    name: agent.name,
    scope: agent.scope,
    authorId: agent.authorId,
    agentType: agent.agentType,
    builtIn: agent.builtIn,
    builtInAgentConfig: agent.builtInAgentConfig,
    icon: agent.icon,
    description: agent.description,
    runtime: agent.runtime,
    modelId: agent.modelId,
    llmApiKeyId: agent.llmApiKeyId,
  };
  server.use(
    http.get("/api/agents/chat-roster", () => HttpResponse.json([roster])),
    http.get(`/api/agents/${agent.id}`, async () => {
      detailRequests++;
      await ready;
      return HttpResponse.json(agent);
    }),
  );
  renderChat();
  await waitFor(() => expect(detailRequests).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(createBodies).toEqual([]);
  release?.();
  await waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
  expect(createBodies[0]).toMatchObject({ agentId: agent.id });
  expect(createBodies[0]).not.toHaveProperty("modelId");
  expect(createBodies[0]).not.toHaveProperty("chatApiKeyId");
});

test("selected settings provide suggested prompts without loading catalogue-wide prompts", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams({ agentId: otherAgent.id }) as ReturnType<
      typeof useSearchParams
    >,
  );
  let defaultsRequested = 0;
  server.use(
    http.get("/api/agents/chat-roster", () =>
      HttpResponse.json([
        {
          id: otherAgent.id,
          name: otherAgent.name,
          scope: "org",
          authorId: otherAgent.authorId,
          agentType: "agent",
          builtIn: false,
          builtInAgentConfig: null,
          icon: null,
          description: null,
          runtime: null,
          modelId: "test-model",
          llmApiKeyId: "test-llm-key",
        },
      ]),
    ),
    http.get(`/api/agents/${otherAgent.id}`, () =>
      HttpResponse.json({
        ...otherAgent,
        suggestedPrompts: [
          {
            summaryTitle: "Inspect selected agent",
            prompt: "Inspect my selected agent.",
          },
        ],
      }),
    ),
    http.get(`/api/agents/${otherAgent.id}/default-suggested-prompts`, () => {
      defaultsRequested++;
      return HttpResponse.json([]);
    }),
  );
  renderChat();
  expect(
    await screen.findByRole("button", { name: "Inspect selected agent" }),
  ).toBeVisible();
  expect(defaultsRequested).toBe(0);
});

test("selected settings failures hold automatic sends until retry succeeds", async () => {
  let available = false;
  server.use(
    http.get(`/api/agents/${agent.id}`, () => {
      return !available
        ? HttpResponse.json(
            { error: { message: "Settings unavailable", type: "api_error" } },
            { status: 503 },
          )
        : HttpResponse.json(agent);
    }),
  );
  renderChat();
  expect(
    await screen.findByText("Could not load the selected agent’s settings."),
  ).toBeVisible();
  expect(createBodies).toEqual([]);
  available = true;
  await userEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
  await waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
});
