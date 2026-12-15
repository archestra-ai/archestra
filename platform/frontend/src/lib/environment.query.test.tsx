import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  environmentKeys,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useUpdateEnvironment,
} from "./environment.query";
import { guardrailsPolicyEnvironmentsQueryKey } from "./openappa-policy-views";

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

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

test("loads actual dependents and refreshes environment and catalog lists after moving and deleting", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const keys = [
    environmentKeys.list(),
    ["internal-mcp-catalog"],
    ["mcp-catalog"],
    ["mcp-registry"],
    ["mcp-servers"],
    ["apps"],
    ["agents"],
    guardrailsPolicyEnvironmentsQueryKey,
    ["openappa-policy-tests"],
  ];
  keys.forEach((key) => client.setQueryData(key, []));
  let target: string | null = null;
  let dependentRequests = 0;
  server.use(
    http.get(`${origin}/api/environments/source`, () => {
      dependentRequests++;
      return HttpResponse.json({
        dependents: [
          {
            kind: "mcpServer",
            id: "catalog",
            name: "Example tools",
            canReassign: true,
            blockedReason: null,
          },
        ],
        usageLimitCount: 0,
      });
    }),
    http.delete(`${origin}/api/environments/source`, ({ request }) => {
      target = new URL(request.url).searchParams.get("targetEnvironmentId");
      return HttpResponse.json({ success: true });
    }),
  );
  const { result } = renderHook(
    () => ({
      dependents: useEnvironmentDependents("source"),
      deletion: useDeleteEnvironment(),
    }),
    { wrapper: createWrapper(client) },
  );
  await waitFor(() =>
    expect(result.current.dependents.data).toEqual({
      dependents: [
        {
          kind: "mcpServer",
          id: "catalog",
          name: "Example tools",
          canReassign: true,
          blockedReason: null,
        },
      ],
      usageLimitCount: 0,
    }),
  );
  await act(() =>
    result.current.deletion.mutateAsync({
      id: "source",
      targetEnvironmentId: "default",
    }),
  );
  expect(target).toBe("default");
  await waitFor(() => expect(result.current.dependents.isFetching).toBe(false));
  expect(dependentRequests).toBe(1);
  keys.forEach((key) =>
    expect(client.getQueryState(key)?.isInvalidated).toBe(true),
  );
  client.clear();
});

test("a renamed environment refreshes the Guardrails pages that name it", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const keys = [
    environmentKeys.list(),
    guardrailsPolicyEnvironmentsQueryKey,
    ["openappa-policy-tests"],
  ];
  keys.forEach((key) => client.setQueryData(key, []));
  server.use(
    http.patch(`${origin}/api/environments/source`, () =>
      HttpResponse.json({ id: "source", name: "Preprod" }),
    ),
  );
  const { result } = renderHook(() => useUpdateEnvironment(), {
    wrapper: createWrapper(client),
  });
  await act(async () => {
    await result.current.mutateAsync({
      id: "source",
      body: { name: "Preprod" },
    });
  });
  keys.forEach((key) =>
    expect(client.getQueryState(key)?.isInvalidated).toBe(true),
  );
  client.clear();
});

test("a server refusal is an error, not a successful deletion", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const keys = [
    environmentKeys.list(),
    ["mcp-registry"],
    ["mcp-servers"],
    ["apps"],
  ];
  keys.forEach((key) => client.setQueryData(key, []));
  server.use(
    http.delete(`${origin}/api/environments/source`, () =>
      HttpResponse.json(
        {
          error: {
            message: "You cannot move this catalog item.",
            type: "api_authorization_error",
          },
        },
        { status: 403 },
      ),
    ),
  );
  const { result } = renderHook(() => useDeleteEnvironment(), {
    wrapper: createWrapper(client),
  });
  const onSuccess = vi.fn();
  await act(async () => {
    await expect(
      result.current.mutateAsync(
        { id: "source", targetEnvironmentId: "default" },
        { onSuccess },
      ),
    ).rejects.toThrow();
  });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(onSuccess).not.toHaveBeenCalled();
  keys.forEach((key) =>
    expect(client.getQueryState(key)?.isInvalidated).toBe(true),
  );
  client.clear();
});
