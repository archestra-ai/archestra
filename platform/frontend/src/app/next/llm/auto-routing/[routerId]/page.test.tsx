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
import { useHasPermissions } from "@/lib/auth/auth.query";
import type {
  AutoRouter,
  AutoRouterUpdate,
  AutoRoutingBackfillState,
  AutoRoutingState,
} from "@/lib/auto-routing.query";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAppearanceSettings,
  useOrganization,
} from "@/lib/organization.query";
import AutoRouterDetailPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/auth/auth.query");

// Radix needs pointer capture and scrolling, which jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const API_ORIGIN = "http://localhost:9000";
const ROUTER_ID = "00000000-0000-4000-8000-0000000000a1";
const ROUTER_URL = `${API_ORIGIN}/api/auto-routing/routers/${ROUTER_ID}`;
const KEY = { id: "00000000-0000-4000-8000-000000000501", name: "Org key" };
const tier = (modelId: string, index: number) => ({
  id: `00000000-0000-4000-8000-00000000010${index}`,
  provider: "anthropic" as const,
  modelId,
  apiKey: KEY,
});

function makeRouter(overrides: Partial<AutoRouter> = {}): AutoRouter {
  return {
    id: ROUTER_ID,
    name: "auto:support",
    enabled: true,
    budgetUsdPerDay: null,
    budgetPreset: "balanced",
    tiers: {
      fast: tier("claude-haiku", 1),
      normal: tier("claude-sonnet", 2),
      smart: tier("claude-opus", 3),
    },
    decisionModel: { apiKeyId: null, model: "jev-1.13.0" },
    learnFromPastSessions: true,
    readsPastSessions: true,
    expectedTrafficFactor: 1,
    traffic: { volumeSource: "live", pastBaseline: null },
    virtualApiKeyIds: [],
    usage: { agentCount: 2, organizationDefault: false },
    generation: 1,
    plannedGeneration: 1,
    status: {
      activePlan: null,
      coldStart: {
        scorerVersionId: "00000000-0000-4000-8000-000000000009",
        sessions: 12,
        required: 100,
        pastSessions: 0,
      },
      lastFitError: null,
      scorer: "ready",
      scorerApiKey: null,
    },
    ...overrides,
  } as AutoRouter;
}

const state: AutoRoutingState = {
  enabled: true,
  eligibleApiKeyIds: [KEY.id],
  decisionProviders: [],
  defaultDecisionModel: "jev-1.13.0",
};

let router: AutoRouter;
let canUpdate: boolean;
const updates: AutoRouterUpdate[] = [];

const server = setupServer(
  http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
    HttpResponse.json(state),
  ),
  http.get(`${API_ORIGIN}/api/auto-routing/routers`, () =>
    HttpResponse.json([router]),
  ),
  http.put(ROUTER_URL, async ({ request }) => {
    const body = (await request.json()) as AutoRouterUpdate;
    updates.push(body);
    router = makeRouter({ ...router, ...body } as Partial<AutoRouter>);
    return HttpResponse.json({ ...router, fit: null });
  }),
  http.get(`${API_ORIGIN}/api/auto-routing/backfill`, () =>
    HttpResponse.json({
      backfill: null,
      scoreOffer: null,
      payer: "ready",
      pastSessionsNeeded: 0,
      history: [],
    } satisfies AutoRoutingBackfillState),
  ),
  http.get(`${API_ORIGIN}/api/llm-models/available`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${API_ORIGIN}/api/llm-models`, () => HttpResponse.json([])),
  http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
    HttpResponse.json([{ ...KEY, provider: "anthropic", scope: "org" }]),
  ),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
beforeEach(() => {
  vi.clearAllMocks();
  router = makeRouter();
  canUpdate = true;
  updates.length = 0;
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useAppearanceSettings).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useAppearanceSettings>);
  vi.mocked(useParams).mockReturnValue({ routerId: ROUTER_ID });
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockImplementation(
    () =>
      ({
        data: canUpdate,
        isPending: false,
      }) as unknown as ReturnType<typeof useHasPermissions>,
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AutoRouterDetailPage />
    </QueryClientProvider>,
  );
}

describe("/next auto router page", () => {
  it("shows the router's name, status and who uses it", async () => {
    renderPage();

    expect(
      await screen.findByRole("textbox", { name: "Name, after auto:" }),
    ).toHaveValue("support");
    expect(screen.getByText("Evaluating")).toBeInTheDocument();
    expect(screen.getByText("Used by 2 agents")).toBeInTheDocument();
    expect(screen.getByText("Learning from sessions")).toBeInTheDocument();
  });

  it("saves only the budget when the budget is edited", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Evaluating");

    const budget = screen.getByRole("region", { name: "Budget" });
    await user.click(budget.querySelector("button") as HTMLButtonElement);
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    expect(screen.getAllByText("Set a daily budget.").length).toBeGreaterThan(
      0,
    );
    await user.type(screen.getByLabelText("Spend up to"), "40");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updates).toEqual([{ budgetPreset: null, budgetUsdPerDay: 40 }]),
    );
  });

  it("refuses a name with characters a model name can't carry", async () => {
    const user = userEvent.setup();
    renderPage();
    const name = await screen.findByRole("textbox", {
      name: "Name, after auto:",
    });

    await user.clear(name);
    await user.type(name, "Support Team");

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(
      screen.getAllByText(
        "Use lowercase letters, numbers, dots, dashes and underscores in the name.",
      ).length,
    ).toBeGreaterThan(0);
  });

  it("shows readers the facts without Edit or Rename", async () => {
    canUpdate = false;
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "auto:support" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("says when the router no longer exists", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/routers`, () =>
        HttpResponse.json([]),
      ),
    );
    renderPage();

    expect(await screen.findByText("Auto router not found")).toBeVisible();
  });

  it("lists what setup is left, in order, with the action for each", async () => {
    router = makeRouter({
      tiers: { ...makeRouter().tiers, smart: null },
      usage: { agentCount: 0, organizationDefault: false },
      status: {
        ...makeRouter().status,
        scorer: "no_jev_key",
      },
    } as Partial<AutoRouter>);
    renderPage();

    const setup = await screen.findByRole("region", {
      name: "Complete setup",
    });
    expect(setup).toHaveTextContent(
      /Connect Jev.*Choose models.*2 of 3 set.*Use it/,
    );
    // Auto routing is on, so that step is done and hidden.
    expect(within(setup).queryByText("Turn on auto routing")).toBeNull();
    expect(
      within(setup).getByRole("link", {
        name: "Add an organization-wide Jev key",
      }),
    ).toHaveAttribute(
      "href",
      "/next/llm/model-providers?create=jev&access=organization",
    );
    expect(
      within(setup).getByRole("button", { name: "Choose models" }),
    ).toBeVisible();
    expect(
      within(setup).getByRole("link", { name: "Set the organization default" }),
    ).toHaveAttribute("href", "/settings/agents");
  });

  it("leaves Complete setup out once the router is set up and used", async () => {
    renderPage();

    await screen.findByText("Evaluating");
    expect(screen.queryByRole("region", { name: "Complete setup" })).toBeNull();
  });

  it("titles the bare auto router auto, not an example name", async () => {
    router = makeRouter({ name: "auto" });
    renderPage();

    const name = await screen.findByRole("textbox", {
      name: "Name, after auto",
    });
    expect(name).toHaveValue("");
    expect(name).not.toHaveAttribute("placeholder", "support");
  });
});
