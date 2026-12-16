import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { usePivotCube } from "./cost-explorer-data";
import {
  useAppUsage,
  useKpis,
  useSkillUsage,
  useToolCallUsage,
  useUserUsageWithSeries,
} from "./cost-explorer.query";

vi.mock("sonner");
const origin = "http://localhost:9000";
const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const response = (data: unknown[], hasNext = false, limit = 100) => ({
  data,
  totals: { calls: 2, errors: 1 },
  pagination: {
    currentPage: 1,
    limit,
    total: 2,
    totalPages: hasNext ? 2 : 1,
    hasNext,
    hasPrev: false,
  },
});

it("serializes grouped dimensions as a comma list and collects later pages", async () => {
  const offsets: number[] = [];
  server.use(
    http.get(`${origin}/api/statistics/mcp-tool-calls`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get("groupBy")).toBe("day,toolName");
      expect(query.get("limit")).toBe("10000");
      const offset = Number(query.get("offset"));
      offsets.push(offset);
      return HttpResponse.json(
        response(
          [
            {
              day: "2026-01-01",
              toolName: offset ? "second" : "first",
              calls: 1,
              errors: offset ? 1 : 0,
            },
          ],
          offset === 0,
          10_000,
        ),
      );
    }),
  );
  const { result } = renderHook(
    () => useToolCallUsage({ timeframe: "30d", groupBy: ["day", "toolName"] }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.data.map((row) => row.toolName)).toEqual([
    "first",
    "second",
  ]);
  expect(offsets).toEqual([0, 10_000]);
});

it("loads a tool call view of thousands of groups in one request", async () => {
  const groups = Array.from({ length: 2_400 }, (_, i) => ({
    day: "2026-01-01",
    toolName: `tool_${i}`,
    calls: 1,
    errors: 0,
  }));
  let requests = 0;
  server.use(
    http.get(`${origin}/api/statistics/mcp-tool-calls`, ({ request }) => {
      requests++;
      const query = new URL(request.url).searchParams;
      // Like the endpoint: at most 10,000 groups a page.
      const limit = Math.min(Number(query.get("limit")), 10_000);
      const offset = Number(query.get("offset"));
      const data = groups.slice(offset, offset + limit);
      return HttpResponse.json({
        ...response(data, offset + limit < groups.length, limit),
        totals: { calls: groups.length, errors: 0 },
      });
    }),
  );
  const { result } = renderHook(
    () => useToolCallUsage({ timeframe: "30d", groupBy: ["day", "toolName"] }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.data).toHaveLength(groups.length);
  expect(requests).toBe(1);
});

it("handles encrypted tool names and preserves error counts in the explorer", async () => {
  server.use(
    http.get(`${origin}/api/statistics/mcp-tool-calls`, () =>
      HttpResponse.json(
        response([
          {
            day: "2026-01-01",
            mcpServerName: "sample",
            toolName: null,
            calls: 4,
            errors: 2,
          },
        ]),
      ),
    ),
  );
  const { result } = renderHook(
    () =>
      usePivotCube(
        { metric: "toolCalls", group: "tool", split: "none", chart: "bars" },
        "30d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(result.current.total).toBe(4));
  expect(result.current.rows[0].extras).toMatchObject({
    errors: 2,
    errorRate: 0.5,
  });
  expect(result.current.error).toBeUndefined();
});

it("distinguishes app opens from inference and includes all groups", async () => {
  server.use(
    http.get(`${origin}/api/statistics/app-usage`, ({ request }) => {
      expect(new URL(request.url).searchParams.get("groupBy")).toBe(
        "day,appId,userId",
      );
      return HttpResponse.json({
        ...response([
          {
            day: "2026-01-01",
            appId: "sample",
            userId: "person",
            runs: 9,
            toolCalls: 3,
            llmRequests: 2,
            inputTokens: 20,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 30,
            billedCost: 1,
            subscriptionCost: 0,
          },
        ]),
        totals: {
          runs: 9,
          toolCalls: 3,
          llmRequests: 2,
          inputTokens: 20,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 30,
          billedCost: 1,
          subscriptionCost: 0,
        },
      });
    }),
  );
  const { result } = renderHook(
    () =>
      useAppUsage({ timeframe: "30d", groupBy: ["day", "appId", "userId"] }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.data[0]).toMatchObject({
    runs: 9,
    llmRequests: 2,
    toolCalls: 3,
  });
});

it("uses the reported app token total without cache reads instead of adding raw input and output", async () => {
  server.use(
    http.get(`${origin}/api/statistics/app-usage`, () =>
      HttpResponse.json({
        ...response([
          {
            day: "2026-01-01",
            appId: "demo-app",
            appName: "Demo App",
            runs: 1,
            toolCalls: 0,
            llmRequests: 1,
            inputTokens: 900,
            outputTokens: 10,
            cacheReadTokens: 30,
            cacheWriteTokens: 40,
            totalTokens: 80,
            billedCost: 0,
            subscriptionCost: 0,
          },
        ]),
        totals: {
          runs: 1,
          llmRequests: 1,
          inputTokens: 900,
          outputTokens: 10,
          cacheReadTokens: 30,
          cacheWriteTokens: 40,
          totalTokens: 80,
        },
      }),
    ),
  );
  const { result } = renderHook(
    () =>
      usePivotCube(
        { metric: "tokens", group: "app", split: "none", chart: "bars" },
        "30d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(result.current.total).toBe(80));
  expect(result.current.rows[0].total).toBe(80);
  expect(result.current.rows[0].series).toEqual([80]);
});

it("keeps skill reach distinct from activation counts", async () => {
  server.use(
    http.get(`${origin}/api/statistics/skill-usage`, () =>
      HttpResponse.json({
        ...response([
          { skillId: "sample", activations: 7, contextTokens: 300, users: 2 },
        ]),
        totals: { activations: 7, contextTokens: 300, users: 2 },
      }),
    ),
  );
  const { result } = renderHook(
    () => useSkillUsage({ timeframe: "30d", groupBy: ["skillId"] }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.data[0]).toMatchObject({
    activations: 7,
    users: 2,
  });
});

it("fetches every user and requests their per-model series", async () => {
  const offsets: number[] = [];
  server.use(
    http.get(`${origin}/api/statistics/users`, ({ request }) => {
      const q = new URL(request.url).searchParams;
      const offset = Number(q.get("offset"));
      offsets.push(offset);
      expect(q.get("includeModels")).toBe("true");
      expect(q.get("includeModelTimeSeries")).toBe("true");
      return HttpResponse.json(
        response(
          [{ userId: offset ? "second" : "first", requests: 1 }],
          offset === 0,
        ),
      );
    }),
  );
  const { result } = renderHook(
    () => useUserUsageWithSeries({ timeframe: "30d", includeModels: true }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.data).toHaveLength(2);
  expect(offsets).toEqual([0, 100]);
});

it.each([403, 500])(
  "renders a query error rather than reporting no activity for HTTP %s",
  async (status) => {
    server.use(
      http.get(`${origin}/api/statistics/mcp-tool-calls`, () =>
        HttpResponse.json(
          {
            error: { message: "Unavailable", type: "api_authorization_error" },
          },
          { status },
        ),
      ),
    );
    const { result } = renderHook(
      () =>
        usePivotCube(
          {
            metric: "toolCalls",
            group: "server",
            split: "none",
            chart: "bars",
          },
          "30d",
          true,
        ),
      { wrapper },
    );
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.isLoading).toBe(false);
  },
);

it("aligns reported token totals with cache writes and without cache reads or estimated input", async () => {
  server.use(
    http.get(`${origin}/api/statistics/costs`, () =>
      HttpResponse.json({
        activeUsers: 53,
        costSavings: {
          totalActualCost: 1,
          totalSubscriptionCost: 2,
          timeSeries: [],
        },
        models: [
          {
            model: "first",
            requests: 9,
            inputTokens: 90,
            outputTokens: 9,
            cacheReadTokens: 20,
            cacheWriteTokens: 5,
            totalTokens: 104,
            timeSeries: [
              {
                timestamp: "2026-01-01T00:00:00Z",
                requests: 4,
                inputTokens: 40,
                totalTokens: 36,
              },
              {
                timestamp: "2026-01-02T00:00:00Z",
                requests: 5,
                inputTokens: 50,
                totalTokens: 48,
              },
            ],
          },
          {
            model: "second",
            requests: 3,
            inputTokens: 100,
            outputTokens: 3,
            cacheReadTokens: 7,
            cacheWriteTokens: 11,
            totalTokens: 14,
            timeSeries: [
              {
                timestamp: "2026-01-02T00:00:00Z",
                requests: 3,
                inputTokens: 100,
                totalTokens: 14,
              },
            ],
          },
        ],
      }),
    ),
  );
  const { result } = renderHook(
    () => useKpis({ timeframe: "30d", enabled: true }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isUsagePending).toBe(false));
  expect(result.current.people.value).toBe(53);
  expect(result.current.requests).toEqual({ value: 12, series: [4, 8] });
  expect(result.current.tokens).toEqual({ value: 118, series: [36, 62] });
});

it("deduplicates overview and model chart requests without eagerly fetching user details", async () => {
  let requests = 0;
  server.use(
    http.get(`${origin}/api/statistics/costs`, () => {
      requests++;
      return HttpResponse.json({
        activeUsers: 5,
        costSavings: { totalActualCost: 2, timeSeries: [] },
        models: [
          {
            model: "example",
            requests: 3,
            cost: 2,
            inputTokens: 10,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 12,
            timeSeries: [
              { timestamp: "2026-01-01", value: 2, totalTokens: 12 },
            ],
          },
        ],
      });
    }),
  );
  const { result } = renderHook(
    () => ({
      kpis: useKpis({ timeframe: "30d", enabled: true }),
      cube: usePivotCube(
        { metric: "billed", group: "model", split: "none", chart: "bars" },
        "30d",
        true,
      ),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.cube.total).toBe(2));
  expect(result.current.kpis.people.value).toBe(5);
  expect(requests).toBe(1);
});

it("waits for a captured label key before requesting label groups and clears stale groups without a key", async () => {
  const queries: URLSearchParams[] = [];
  const totals = {
    requests: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    billedCost: 2,
    subscriptionCost: 0,
    failedOverAttempts: 0,
  };
  server.use(
    http.get(`${origin}/api/statistics/llm-proxy`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      queries.push(query);
      return HttpResponse.json({
        totals,
        timeSeries: [],
        labels: {
          groups: [{ value: "engineering", ...totals }],
          pagination: { limit: 100, offset: 0, total: 1 },
        },
      });
    }),
  );
  const { result, rerender } = renderHook(
    ({ labelKey }: { labelKey?: string }) =>
      usePivotCube(
        {
          metric: "billed",
          group: "label",
          split: "none",
          chart: "bars",
          labelKey,
        },
        "30d",
        true,
      ),
    { wrapper, initialProps: { labelKey: undefined as string | undefined } },
  );
  expect(result.current.rows).toEqual([]);
  expect(result.current.isLoading).toBe(false);
  expect(result.current.api).toContain("includeLabelKeys=true");
  expect(queries).toEqual([]);

  rerender({ labelKey: "department" });
  await waitFor(() => expect(result.current.total).toBe(2));
  expect(result.current.rows.map((row) => row.label)).toEqual(["engineering"]);
  expect(queries.every((query) => query.get("labelKey") === "department")).toBe(
    true,
  );

  rerender({ labelKey: undefined });
  expect(result.current.rows).toEqual([]);
  expect(result.current.api).not.toContain("labelKey=");
});

it("groups proxy usage by provider key and pool and shows failed-over attempts", async () => {
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    subscriptionCost: 0,
  };
  const queries: URLSearchParams[] = [];
  server.use(
    http.get(`${origin}/api/statistics/llm-proxy`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      queries.push(query);
      const totals = {
        ...usage,
        requests: 4,
        billedCost: 7,
        failedOverAttempts: 1,
      };
      // Each group's trend comes back with the page when asked for.
      const trend = (requests: number) =>
        query.get("includeGroupTimeSeries") === "true"
          ? [
              {
                ...usage,
                timestamp: "2026-01-01T00:00:00.000Z",
                requests,
                billedCost: 0,
                failedOverAttempts: 0,
              },
            ]
          : undefined;
      return HttpResponse.json({
        totals,
        timeSeries: [],
        methods: [],
        credentials: [],
        pagination: { limit: 50, offset: 0, total: 0 },
        providerKeys: query.has("includeProviderKeys")
          ? [
              {
                ...usage,
                providerApiKeyId: "11111111-1111-4111-8111-111111111111",
                providerApiKeyName: "Dedicated",
                provider: "openai",
                requests: 3,
                billedCost: 5,
                failedOverAttempts: 1,
                timeSeries: trend(3),
              },
              {
                ...usage,
                providerApiKeyId: null,
                providerApiKeyName: null,
                provider: null,
                requests: 1,
                billedCost: 2,
                failedOverAttempts: 0,
                timeSeries: trend(1),
              },
            ]
          : undefined,
        modelPools: query.has("includeModelPools")
          ? [
              {
                ...usage,
                modelPoolId: "22222222-2222-4222-8222-222222222222",
                modelPoolName: "gpt-pool",
                requests: 3,
                billedCost: 3,
                failedOverAttempts: 1,
              },
            ]
          : undefined,
      });
    }),
  );
  const byKey = renderHook(
    () =>
      usePivotCube(
        {
          metric: "requests",
          group: "providerKey",
          split: "none",
          chart: "table",
        },
        "30d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(byKey.result.current.total).toBe(4));
  expect(
    byKey.result.current.rows.map((row) => [
      row.label,
      row.total,
      row.extras.failedOver,
    ]),
  ).toEqual([
    ["Dedicated", 3, 1],
    ["No provider key", 1, 0],
  ]);
  expect(byKey.result.current.extraCols.map((col) => col.label)).toEqual([
    "Failed over",
  ]);
  // Every row, the keyless one included, is trended from the one page
  // request rather than a request per row.
  expect(
    byKey.result.current.rows.map((row) => [row.label, row.series]),
  ).toEqual([
    ["Dedicated", [3]],
    ["No provider key", [1]],
  ]);
  expect(queries).toHaveLength(1);
  expect(queries[0].get("includeGroupTimeSeries")).toBe("true");

  const byPool = renderHook(
    () =>
      usePivotCube(
        { metric: "billed", group: "pool", split: "none", chart: "table" },
        "30d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(byPool.result.current.total).toBe(3));
  expect(byPool.result.current.rows[0].label).toBe("gpt-pool");
  // The failed-over column is a request count, so Spend leaves it out.
  expect(byPool.result.current.extraCols).toEqual([]);
});

it("uses the stored net cache savings timeline, including negative buckets", async () => {
  server.use(
    http.get(`${origin}/api/statistics/costs`, () =>
      HttpResponse.json({
        models: [],
        activeUsers: 0,
        costSavings: {
          totalCacheSavings: -1.25,
          totalSavings: 999,
          totalActualCost: 5,
          totalSubscriptionCost: 100,
          totalBaselineCost: 3.75,
          timeSeries: [
            { timestamp: "2026-01-01T00:00:00Z", cacheSavings: -2 },
            { timestamp: "2026-01-02T00:00:00Z", cacheSavings: 0.75 },
          ],
        },
      }),
    ),
  );
  const { result } = renderHook(
    () =>
      usePivotCube(
        {
          metric: "cacheSavings",
          group: "time",
          split: "none",
          chart: "lines",
        },
        "7d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.total).toBe(-1.25);
  expect(result.current.rows[0].series).toEqual([-2, 0.75]);
  expect(result.current.api).toBe("GET /api/statistics/costs?timeframe=7d");
});

it("keeps cache-write totals and timeline distinct from cache reads and processed tokens", async () => {
  server.use(
    http.get(`${origin}/api/statistics/costs`, () =>
      HttpResponse.json({
        models: [
          {
            model: "example",
            cacheReadTokens: 900,
            cacheWriteTokens: 10,
            totalTokens: 110,
            timeSeries: [
              {
                timestamp: "2026-01-01T00:00:00Z",
                cacheReadTokens: 900,
                cacheWriteTokens: 10,
                totalTokens: 110,
              },
            ],
          },
        ],
        activeUsers: 0,
        costSavings: { timeSeries: [] },
      }),
    ),
  );
  const { result } = renderHook(
    () =>
      usePivotCube(
        { metric: "cacheWrite", group: "model", split: "none", chart: "bars" },
        "7d",
        true,
      ),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.total).toBe(10);
  expect(result.current.rows[0].series).toEqual([10]);
});
