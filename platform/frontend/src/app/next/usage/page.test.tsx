import { archestraApiClient } from "@archestra/shared";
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
import UsagePage from "./page";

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

describe("Usage dashboard", () => {
  it("shows the headline figures against the period before", async () => {
    show();
    const spend = await tile("Billed spend");
    await waitFor(() => expect(within(spend).getByText("$8.25")).toBeVisible());
    // $8.25 now, $5.50 the hour before.
    expect(within(spend).getByText("50% up on previous period")).toBeVisible();
    expect(within(await tile("Requests")).getByText("10")).toBeVisible();
    expect(within(await tile("Active people")).getByText("2")).toBeVisible();
    const previous = requests.find(
      (url) =>
        url.pathname === "/api/statistics/costs" &&
        url.searchParams.get("timeframe")?.startsWith("custom:"),
    );
    expect(previous).toBeDefined();
  });

  it("lists spend by model, and explores a model's people", async () => {
    const user = userEvent.setup();
    show();
    const row = await screen.findByRole("button", {
      name: "Explore example/model-a",
    });
    expect(screen.getByRole("columnheader", { name: /Model/ })).toBeVisible();
    await user.click(row);
    expect(await screen.findByText("Ada")).toBeVisible();
    expect(
      requests
        .find((url) => url.pathname === "/api/statistics/model-usage")
        ?.searchParams.get("model"),
    ).toBe("example/model-a");
    expect(
      screen.getByRole("button", {
        name: "View: Billed spend by person, example/model-a",
      }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: /^View: Billed spend by person/ }),
    );
    await user.click(await screen.findByRole("button", { name: "All models" }));
    expect(
      await screen.findByRole("button", {
        name: "View: Billed spend by model",
      }),
    ).toBeVisible();
  });

  it("switches what it shows from the View panel", async () => {
    const user = userEvent.setup();
    models = [model(), { ...model("example/model-b"), cacheReadTokens: 6000 }];
    show();
    await screen.findByRole("button", { name: "Explore example/model-b" });
    await user.click(
      screen.getByRole("button", { name: "View: Billed spend by model" }),
    );
    await user.click(screen.getByRole("combobox", { name: "Show" }));
    await user.click(
      await screen.findByRole("option", { name: "Cache reads" }),
    );
    expect(
      await screen.findByRole("button", { name: "View: Cache reads by model" }),
    ).toBeVisible();
    // 4,000 + 6,000 cache reads, in the table's foot row.
    expect(await screen.findByText("10,000")).toBeVisible();
  });

  it("compares the rows picked in the table", async () => {
    const user = userEvent.setup();
    models = [model(), model("example/model-b", 2)];
    show();
    await screen.findByRole("button", { name: "Explore example/model-b" });
    const box = screen.getByRole("checkbox", {
      name: "Compare example/model-b in the chart",
    });
    await user.click(box);
    expect(box).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: "Compare all in the chart" }),
    ).toBePartiallyChecked();
  });

  it("offers a retry when usage can't be loaded", async () => {
    failing = true;
    show();
    expect(
      await screen.findByText("Could not load usage statistics"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("shows a team admin their teams' subscription estimate in place of people", async () => {
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !("usage" in (permissions as object)),
          isPending: false,
        }) as ReturnType<typeof useHasPermissions>,
    );
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      ...teamAccess,
      isTeamAdmin: true,
    });
    show();
    expect(await tile("Subscription estimate")).toBeVisible();
    expect(screen.queryByText("Active people")).toBeNull();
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
      <UsagePage />
    </QueryClientProvider>,
  );
}

async function tile(label: string) {
  const term = await screen.findByText(label);
  const box = term.closest<HTMLElement>('[data-slot="dashboard-tile"]');
  if (!box) throw new Error(`No tile ${label}`);
  return box;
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
