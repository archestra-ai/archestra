import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";

const origin = "http://localhost:9000";
const server = setupServer();
beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  server.listen({ onUnhandledRequest: "error" });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

it("retains selector options when a refetch fails", async () => {
  let failing = false;
  server.use(
    http.get(`${origin}/api/agents/options`, () =>
      failing
        ? HttpResponse.json(
            {
              error: { message: "Temporarily unavailable", type: "api_error" },
            },
            { status: 503 },
          )
        : HttpResponse.json({
            data: [
              { id: "gateway", name: "Gateway", agentType: "mcp_gateway" },
            ],
            pagination: { limit: 1000, hasNext: false, nextCursor: null },
          }),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  // Read `isError` during render: the query only re-renders for the fields a
  // render accessed.
  const { result } = renderHook(
    () => {
      const options = useAgentOptionsByIds({ ids: ["gateway"] });
      return { options, isError: options.isError };
    },
    { wrapper },
  );
  await waitFor(() =>
    expect(result.current.options.data?.[0].name).toBe("Gateway"),
  );
  failing = true;
  await result.current.options.refetch();
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.options.data?.[0].name).toBe("Gateway");
  client.clear();
});
