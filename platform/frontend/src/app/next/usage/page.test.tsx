import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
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
import { useHasPermissions, usePermissionMap } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextUsagePage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/limits-access");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/config.query")>()),
  useFeature: () => false,
}));
vi.mock("@/lib/integration-overrides", () => ({
  useModelProviderCatalog: () => ({ label: (provider: string) => provider }),
}));
vi.mock("sonner");

describe("Usage on /next", () => {
  it("puts the old page's body under the kit's page bar", async () => {
    show();
    expect(
      screen.getByRole("heading", { level: 1, name: "Usage" }),
    ).toBeVisible();
    // The old page's own title and description are not drawn again.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(
      screen.queryByText(/what your organization spends on models/i),
    ).toBeNull();
    // The body: the explorer's view controls and its table.
    expect(
      await screen.findByRole("button", { name: "Explore example/model-a" }),
    ).toBeVisible();
    // The time range the body puts in the header lands in the bar.
    const bar = screen.getByRole("banner");
    expect(
      within(bar).getByRole("button", { name: "Move range later" }),
    ).toBeVisible();
  });

  it("keeps the old description's links in the bar's menu", async () => {
    const user = userEvent.setup();
    vi.mocked(usePermissionMap).mockReturnValue({ "/llm/models": true });
    show();
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(
      await screen.findByRole("menuitem", { name: /Token prices/ }),
    ).toHaveAttribute("href", "/llm/models");
    expect(
      screen.getByRole("menuitem", { name: /Prometheus metrics/ }),
    ).toHaveAttribute("target", "_blank");
  });

  it("offers Token prices only to a reader who can open Model Settings", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: /Prometheus metrics/ });
    expect(screen.queryByRole("menuitem", { name: /Token prices/ })).toBeNull();
  });
});

// ===

const origin = "http://localhost:9000";
const server = setupServer();
let requests: URL[];
let models: Record<string, unknown>[];
let failing = false;
let client: QueryClient;

const teamAccess = {
  canRead: true,
  isTeamAdmin: false,
  isTeamAdminPending: false,
  isPending: false,
  teams: [],
} as unknown as ReturnType<typeof useTeamLimitAccess>;

function model(name = "example/model-a", cost = 8.25) {
  return {
    model: name,
    requests: 10,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 4000,
    cacheWriteTokens: 0,
    totalTokens: 5200,
    cost,
    percentage: 100,
    timeSeries: [],
  };
}

function show() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NextUsagePage />
    </QueryClientProvider>,
  );
}

const paginated = (data: unknown[]) => ({
  data,
  pagination: {
    currentPage: 1,
    limit: 100,
    total: data.length,
    totalPages: 1,
    hasNext: false,
    hasPrev: false,
  },
});

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => {
  cleanup();
  client?.clear();
  server.resetHandlers();
  vi.restoreAllMocks();
});
beforeEach(() => {
  localStorage.clear();
  requests = [];
  failing = false;
  models = [model()];
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/usage");
  // One object, as the router gives: a new one each render would look like
  // a changed URL every time.
  const search = new URLSearchParams();
  vi.mocked(useSearchParams).mockReturnValue(
    search as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useAppName).mockReturnValue("Example Platform");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
    isLoading: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(usePermissionMap).mockReturnValue({});
  vi.mocked(useTeamLimitAccess).mockReturnValue(teamAccess);
  server.use(
    http.get(`${origin}/api/llm-models/available`, () => HttpResponse.json([])),
    http.get(`${origin}/api/agents`, () => HttpResponse.json(paginated([]))),
    http.get(`${origin}/api/statistics/:kind`, ({ request, params }) => {
      const url = new URL(request.url);
      requests.push(url);
      if (failing)
        return HttpResponse.json(
          { error: { message: "Unavailable" } },
          { status: 500 },
        );
      const previous = url.searchParams.get("timeframe")?.startsWith("custom:");
      switch (params.kind) {
        case "costs":
          return HttpResponse.json({
            models,
            costSavings: {
              totalActualCost: previous ? 5.5 : 8.25,
              totalSubscriptionCost: 14.5,
              timeSeries: [],
            },
            activeUsers: 2,
          });
        case "models":
          return HttpResponse.json(models);
        case "model-usage":
          return HttpResponse.json(
            paginated([
              {
                id: "user-1",
                name: "Ada",
                requests: 3,
                inputTokens: 10,
                outputTokens: 1,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                totalTokens: 11,
                billedCost: 1,
                subscriptionCost: 0,
                timeSeries: [],
              },
            ]),
          );
        case "agent-usage":
          return HttpResponse.json({
            data: [],
            totals: { sessions: 0, toolCalls: 0 },
          });
        default:
          return HttpResponse.json(
            { error: { message: "Unexpected endpoint" } },
            { status: 500 },
          );
      }
    }),
  );
});
