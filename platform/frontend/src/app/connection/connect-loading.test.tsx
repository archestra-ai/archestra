import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { fetchAllSkills } from "@/lib/skills/skill.query";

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

it("loads complete skill metadata without requesting manifest bodies on any page", async () => {
  const offsets: number[] = [];
  server.use(
    http.get(`${origin}/api/skills`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      expect(params.get("includeContent")).toBe("false");
      const offset = Number(params.get("offset"));
      offsets.push(offset);
      return HttpResponse.json({
        data: Array.from({ length: offset === 0 ? 100 : 1 }, (_, index) => ({
          id: `skill-${offset + index}`,
          name: `skill-${offset + index}`,
          description: "Summary",
          scope: "org",
          usageCount: 1,
          authorId: null,
          authorName: null,
          teams: [],
          users: [],
          content: "",
        })),
      });
    }),
  );
  const skills = await fetchAllSkills();
  expect(skills).toHaveLength(101);
  expect(skills[100]).toMatchObject({
    id: "skill-100",
    name: "skill-100",
    description: "Summary",
  });
  expect(offsets).toEqual([0, 100]);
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
