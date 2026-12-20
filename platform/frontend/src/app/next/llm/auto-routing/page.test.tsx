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
import type { AutoRouter } from "@/lib/auto-routing.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAppearanceSettings,
  useOrganization,
} from "@/lib/organization.query";
import NextAutoRoutersPage from "./page";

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

const support = makeRouter();
const ops = makeRouter({
  id: "00000000-0000-4000-8000-0000000000a2",
  name: "auto:ops",
  budgetPreset: null,
  budgetUsdPerDay: 12,
  virtualApiKeyIds: ["key-1"],
  usage: { agentCount: 0, organizationDefault: true },
  status: { ...makeRouter().status, activePlan: { id: "plan-1" } },
} as Partial<AutoRouter>);

let params: URLSearchParams;
const deleted: string[] = [];

const server = setupServer(
  http.get(`${API_ORIGIN}/api/auto-routing/routers`, () =>
    HttpResponse.json([support, ops]),
  ),
  http.delete(`${API_ORIGIN}/api/auto-routing/routers/:id`, ({ params }) => {
    deleted.push(String(params.id));
    return HttpResponse.json({ success: true });
  }),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
beforeEach(() => {
  vi.clearAllMocks();
  deleted.length = 0;
  params = new URLSearchParams();
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useAppearanceSettings).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useAppearanceSettings>);
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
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
      <NextAutoRoutersPage />
    </QueryClientProvider>,
  );
}

describe("/next auto routers list", () => {
  it("lists each router with who uses it, its budget and status", async () => {
    renderPage();

    const row = (await screen.findByRole("link", { name: "auto:ops" })).closest(
      "tr",
    ) as HTMLElement;
    expect(
      within(row).getByText("Organization default and 1 virtual key"),
    ).toBeInTheDocument();
    expect(within(row).getByText("$12.00/day")).toBeInTheDocument();
    expect(within(row).getByText("Active")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "auto:support" })).toHaveAttribute(
      "href",
      `/next/llm/auto-routing/${ROUTER_ID}`,
    );
  });

  it("filters by status from the URL", async () => {
    params = new URLSearchParams("status=evaluating");
    renderPage();

    expect(
      await screen.findByRole("link", { name: "auto:support" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "auto:ops" })).toBeNull();
  });

  it("deletes a router after asking", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("link", { name: "auto:ops" });

    await user.click(
      screen.getByRole("button", { name: "Actions for auto:ops" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete auto:ops?");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleted).toEqual([ops.id]));
  });

  it("lists the setup left before the first router", async () => {
    noRoutersYet({ enabled: false, jevKey: true });
    renderPage();

    const setup = await screen.findByRole("region", {
      name: "Complete setup",
    });
    // The Jev key is there, so the first open step is the router itself.
    expect(within(setup).queryByText("Connect Jev")).toBeNull();
    expect(
      within(setup).getByRole("link", { name: "New auto router" }),
    ).toHaveAttribute("href", "/next/llm/auto-routing/new");
    expect(within(setup).getByText("Turn on auto routing")).toBeVisible();
    expect(
      within(setup).getByRole("link", { name: "Turn it on in Settings" }),
    ).toHaveAttribute("href", "/settings/llm");
    // The steps say it; no separate notice.
    expect(screen.queryByText("Auto routing is off")).toBeNull();
    expect(
      screen.queryByText("Send each session to the right model"),
    ).toBeNull();
  });

  it("asks for an organization-wide Jev key first", async () => {
    noRoutersYet({ enabled: true, jevKey: false });
    renderPage();

    const setup = await screen.findByRole("region", {
      name: "Complete setup",
    });
    expect(
      within(setup).getByRole("link", {
        name: "Add an organization-wide Jev key",
      }),
    ).toHaveAttribute(
      "href",
      "/next/llm/model-providers?create=jev&access=organization",
    );
  });

  it("explains auto routing to readers when there are no routers yet", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    noRoutersYet({ enabled: false, jevKey: false });
    renderPage();

    expect(
      await screen.findByText("Send each session to the right model"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Auto routing is off")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Complete setup" })).toBeNull();
  });
});

function noRoutersYet({
  enabled,
  jevKey,
}: {
  enabled: boolean;
  jevKey: boolean;
}) {
  server.use(
    http.get(`${API_ORIGIN}/api/auto-routing/routers`, () =>
      HttpResponse.json([]),
    ),
    http.get(`${API_ORIGIN}/api/auto-routing/state`, () =>
      HttpResponse.json({
        enabled,
        eligibleApiKeyIds: [],
        decisionProviders: [
          {
            provider: "jev",
            apiKeys: jevKey ? [{ id: "jev-key", name: "Jev" }] : [],
          },
        ],
        defaultDecisionModel: "jev-1.13.0",
      }),
    ),
  );
}
