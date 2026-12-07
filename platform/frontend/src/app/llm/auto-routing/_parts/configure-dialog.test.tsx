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
  it,
  vi,
} from "vitest";
import type {
  AutoRouter,
  AutoRouterCreate,
  AutoRoutingState,
} from "@/lib/auto-routing.query";
import { useFeature } from "@/lib/config/config.query";
import {
  useAppearanceSettings,
  useOrganization,
} from "@/lib/organization.query";
import { ConfigureAutoRoutingDialog } from "./configure-dialog";

vi.mock("sonner");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/config/config.query");

// Radix Select and Popover need pointer capture and scrolling, which jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const API_ORIGIN = "http://localhost:9000";
const KEY = { id: "00000000-0000-4000-8000-000000000501", name: "Org key" };
const GEMINI_KEY = {
  id: "00000000-0000-4000-8000-000000000502",
  name: "Gemini key",
};
const DECISION_MODELS = ["gemini-decision-1", "gemini-decision-2"];
const ROUTER_ID = "00000000-0000-4000-8000-0000000000a1";
const MODELS = {
  fast: "claude-haiku",
  normal: "claude-sonnet",
  smart: "claude-opus",
};
const dbId = (modelId: string) => `db-${modelId}`;

const state: AutoRoutingState = {
  enabled: true,
  eligibleApiKeyIds: [KEY.id],
  decisionProviders: [
    { provider: "jev", apiKeys: [] },
    { provider: "gemini", apiKeys: [GEMINI_KEY] },
  ],
  defaultDecisionModel: "jev-1.13.0",
};

const tier = (modelId: string) => ({
  id: dbId(modelId),
  provider: "anthropic" as const,
  modelId,
  apiKey: KEY,
});

const autoRouter: AutoRouter = {
  id: ROUTER_ID,
  name: "auto",
  enabled: true,
  budgetUsdPerDay: null,
  budgetPreset: "balanced",
  tiers: {
    fast: tier(MODELS.fast),
    normal: tier(MODELS.normal),
    smart: tier(MODELS.smart),
  },
  decisionModel: { apiKeyId: null, model: "jev-1.13.0" },
  learnFromPastSessions: true,
  readsPastSessions: true,
  expectedTrafficFactor: 1,
  traffic: { volumeSource: "live", pastBaseline: null },
  virtualApiKeyIds: [],
  usage: { agentCount: 0, organizationDefault: false },
  generation: 1,
  plannedGeneration: 1,
  status: {
    activePlan: null,
    coldStart: {
      scorerVersionId: "00000000-0000-4000-8000-000000000009",
      sessions: 0,
      required: 100,
      pastSessions: 0,
    },
    lastFitError: null,
    scorer: "ready",
    scorerApiKey: null,
  },
};

const created: AutoRouterCreate[] = [];

const server = setupServer(
  http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
    HttpResponse.json(state),
  ),
  http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
    HttpResponse.json([
      { ...KEY, provider: "anthropic", scope: "org" },
      { ...GEMINI_KEY, provider: "gemini", scope: "org" },
    ]),
  ),
  http.get(`${API_ORIGIN}/api/llm-models`, () =>
    HttpResponse.json([
      ...Object.values(MODELS).map((modelId) => ({
        id: dbId(modelId),
        provider: "anthropic",
        modelId,
        description: modelId,
        ignored: false,
        embeddingDimensions: null,
        outputModalities: ["text"],
        apiKeys: [{ ...KEY, provider: "anthropic", scope: "org" }],
      })),
      // Decision-only models: offered to the decision model, never a tier.
      ...DECISION_MODELS.map((modelId) => ({
        id: dbId(modelId),
        provider: "gemini",
        modelId,
        description: modelId,
        ignored: false,
        embeddingDimensions: null,
        outputModalities: ["decisions"],
        apiKeys: [{ ...GEMINI_KEY, provider: "gemini", scope: "org" }],
      })),
    ]),
  ),
  http.post(`${API_ORIGIN}/api/auto-routing/routers`, async ({ request }) => {
    created.push((await request.json()) as AutoRouterCreate);
    return HttpResponse.json({ ...autoRouter, fit: null });
  }),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
beforeEach(() => {
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useAppearanceSettings).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useAppearanceSettings>);
  vi.mocked(useFeature).mockReturnValue(undefined);
  created.length = 0;
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderDialog(
  router: AutoRouter | null,
  existingNames: string[],
  onOpenChange = vi.fn(),
) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ConfigureAutoRoutingDialog
        router={router}
        existingNames={existingNames}
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );
  return onOpenChange;
}

async function chooseTier(
  user: ReturnType<typeof userEvent.setup>,
  label: "Fast" | "Normal" | "Smart",
  modelId: string,
) {
  await user.click(
    await screen.findByRole("button", { name: `${label} provider key` }),
  );
  await user.click(await screen.findByRole("option", { name: /Org key/ }));
  // The model select opens once its key is set.
  const row = screen
    .getByRole("button", {
      name: `${label} provider key`,
    })
    .closest("li");
  if (!row) throw new Error(`${label} row missing`);
  await user.click(within(row).getByRole("combobox"));
  await user.click(
    await screen.findByRole("option", { name: new RegExp(modelId) }),
  );
}

/** The decision section's model select, after its key's models load. */
async function decisionModelSelect() {
  const section = await screen.findByRole("region", {
    name: "Decision model",
  });
  return within(section).getByRole("combobox");
}

describe("ConfigureAutoRoutingDialog", () => {
  it("creates a router with its name, tiers, budget preset and decision model", async () => {
    const user = userEvent.setup();
    const onOpenChange = renderDialog(null, ["auto"]);

    await user.type(await screen.findByLabelText("Name"), "support");
    await chooseTier(user, "Fast", MODELS.fast);
    await chooseTier(user, "Normal", MODELS.normal);
    await chooseTier(user, "Smart", MODELS.smart);
    await user.click(screen.getByRole("radio", { name: /Intelligence/ }));
    await user.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(created).toEqual([
        {
          name: "auto:support",
          budgetPreset: "intelligence",
          tiers: {
            fast: { providerApiKeyId: KEY.id, modelId: dbId(MODELS.fast) },
            normal: { providerApiKeyId: KEY.id, modelId: dbId(MODELS.normal) },
            smart: { providerApiKeyId: KEY.id, modelId: dbId(MODELS.smart) },
          },
          decisionModel: { apiKeyId: null, model: "jev-1.13.0" },
          learnFromPastSessions: true,
          expectedTrafficFactor: 1,
        },
      ]),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("lets the router named auto be renamed like any other", async () => {
    renderDialog(autoRouter, ["auto"]);

    const name = await screen.findByLabelText("Name");

    expect(name).toHaveValue("");
    expect(name).toBeEnabled();
  });

  it("blocks a name another router already has", async () => {
    const user = userEvent.setup();
    renderDialog(null, ["auto", "auto:support"]);

    const name = await screen.findByLabelText("Name");
    await user.type(name, "support");

    expect(name).toHaveAccessibleDescription(
      "Another router is already named auto:support.",
    );
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(created).toEqual([]);
  });

  it("offers the default Jev model on a Jev key before its models are synced", async () => {
    const jevKey = {
      id: "00000000-0000-4000-8000-000000000503",
      name: "Jev key",
    };
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
        HttpResponse.json({
          ...state,
          decisionProviders: [{ provider: "jev", apiKeys: [jevKey] }],
        }),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([
          { ...KEY, provider: "anthropic", scope: "org" },
          { ...jevKey, provider: "jev", scope: "org" },
        ]),
      ),
    );
    const user = userEvent.setup();
    renderDialog(
      {
        ...autoRouter,
        decisionModel: { apiKeyId: jevKey.id, model: "jev-1.13.0" },
      },
      [],
    );

    await user.click(await decisionModelSelect());

    expect(
      await screen.findByRole("option", { name: /jev-1\.13\.0/ }),
    ).toBeInTheDocument();
  });

  it("offers only the decision models of the decision key", async () => {
    const user = userEvent.setup();
    renderDialog(
      {
        ...autoRouter,
        decisionModel: { apiKeyId: GEMINI_KEY.id, model: DECISION_MODELS[0] },
      },
      [],
    );

    await user.click(await decisionModelSelect());

    for (const modelId of DECISION_MODELS) {
      expect(
        await screen.findByRole("option", { name: new RegExp(modelId) }),
      ).toBeInTheDocument();
    }
    expect(
      screen.queryByRole("option", { name: new RegExp(MODELS.fast) }),
    ).not.toBeInTheDocument();
  });

  it("says under the name field what is wrong with the name", async () => {
    const user = userEvent.setup();
    renderDialog(null, []);

    const name = await screen.findByLabelText("Name");
    expect(name).toBeValid();
    await user.type(name, "My Router");

    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(
      "Use lowercase letters, numbers, dots, dashes and underscores in the name.",
    );
  });

  it("warns when a tier's model is served only on the Responses API", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json(
          Object.values(MODELS).map((modelId) => ({
            id: dbId(modelId),
            provider: "anthropic",
            modelId,
            description: modelId,
            ignored: false,
            embeddingDimensions: null,
            supportedEndpoints:
              modelId === MODELS.smart ? ["/responses"] : null,
            apiKeys: [{ ...KEY, provider: "anthropic", scope: "org" }],
          })),
        ),
      ),
    );
    renderDialog(autoRouter, []);

    expect(
      await screen.findByText(
        `${MODELS.smart} is served only on the Responses API`,
      ),
    ).toBeInTheDocument();
    // The picker marks the model itself, on the tier that holds it.
    expect(screen.getAllByText("Responses only")).toHaveLength(1);
  });

  it("warns when a tier's model takes chats and agents off the router", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json([
          {
            id: dbId(MODELS.smart),
            provider: "openai",
            modelId: "gpt-6.1-sol",
            description: "GPT-6.1 Sol",
            ignored: false,
            embeddingDimensions: null,
            supportedEndpoints: null,
            apiKeys: [{ ...KEY, provider: "openai", scope: "org" }],
          },
        ]),
      ),
    );
    renderDialog(autoRouter, []);

    expect(
      await screen.findByText(
        "GPT-6.1 Sol takes tools only on the Responses API",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/chats and agents on the router are not routed/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/requests are refused/)).not.toBeInTheDocument();
  });

  it("warns that routing starts over before the decision model changes", async () => {
    const user = userEvent.setup();
    renderDialog(
      {
        ...autoRouter,
        decisionModel: { apiKeyId: GEMINI_KEY.id, model: DECISION_MODELS[0] },
      },
      [],
    );

    const model = await decisionModelSelect();
    expect(
      screen.queryByTestId("auto-routing-decision-model-change"),
    ).not.toBeInTheDocument();
    await user.click(model);
    await user.click(
      await screen.findByRole("option", {
        name: new RegExp(DECISION_MODELS[1]),
      }),
    );

    expect(
      screen.getByTestId("auto-routing-decision-model-change"),
    ).toHaveTextContent("Routing starts over");
  });

  it("explains the way forward when the only credential is a personal subscription", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
        HttpResponse.json({ ...state, eligibleApiKeyIds: [] }),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([
          {
            id: "00000000-0000-4000-8000-000000000503",
            name: "ChatGPT Subscription",
            provider: "openai",
            scope: "personal",
          },
        ]),
      ),
    );
    renderDialog(null, ["auto"]);

    const notice = await screen.findByTestId("auto-routing-no-org-key");
    await waitFor(() =>
      expect(notice).toHaveTextContent(
        "ChatGPT Subscription is only yours, so it can't run a router.",
      ),
    );
    expect(
      within(notice).getByRole("link", {
        name: "Add OpenAI API key",
      }),
    ).toHaveAttribute(
      "href",
      "/llm/model-providers?create=openai&access=organization",
    );
    for (const tier of ["Fast", "Normal", "Smart"]) {
      expect(
        screen.getByRole("button", { name: `${tier} provider key` }),
      ).toBeDisabled();
    }
    expect(
      await screen.findByText(
        "Add a provider key shared with the whole organization first.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("points to the model providers page when no credential is connected at all", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
        HttpResponse.json({ ...state, eligibleApiKeyIds: [] }),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([]),
      ),
    );
    renderDialog(null, []);

    const notice = await screen.findByTestId("auto-routing-no-org-key");
    expect(notice).not.toHaveTextContent("only yours");
    expect(
      within(notice).getByRole("link", { name: "Add a provider key" }),
    ).toHaveAttribute(
      "href",
      "/llm/model-providers?create=any&access=organization",
    );
  });

  it("does not suggest a Gemini API key while Vertex AI serves Gemini", async () => {
    vi.mocked(useFeature).mockImplementation(
      ((flag: string) =>
        flag === "geminiVertexAiEnabled") as unknown as typeof useFeature,
    );
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
        HttpResponse.json({ ...state, eligibleApiKeyIds: [] }),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([
          {
            ...GEMINI_KEY,
            name: "My Gemini",
            scope: "personal",
            provider: "gemini",
          },
        ]),
      ),
    );
    renderDialog(null, []);

    const notice = await screen.findByTestId("auto-routing-no-org-key");
    await waitFor(() =>
      expect(notice).toHaveTextContent("My Gemini is only yours"),
    );
    expect(
      within(notice).getByRole("link", { name: "Add a provider key" }),
    ).toHaveAttribute(
      "href",
      "/llm/model-providers?create=any&access=organization",
    );
  });

  it("does not claim a missing key when the key list fails to load", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
        HttpResponse.json({ ...state, eligibleApiKeyIds: [] }),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json(
          { error: { message: "boom", type: "api_internal_server_error" } },
          { status: 500 },
        ),
      ),
    );
    renderDialog(null, []);

    expect(await screen.findByLabelText("Name")).toBeInTheDocument();
    // Let the failed request settle before asserting what is absent.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Fast provider key" }),
      ).toBeDisabled(),
    );
    expect(
      screen.queryByTestId("auto-routing-no-org-key"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("No organization key yet"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "Add a provider key shared with the whole organization first.",
      ),
    ).not.toBeInTheDocument();
  });
});
