import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authQueryKeys } from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import {
  clearPersistedQueryCache,
  PERSISTED_QUERY_META,
  restorePersistedQueryCache,
  syncPersistedQueryCacheScope,
} from "@/lib/query-persistence";
import {
  useImpersonateUser,
  useStopImpersonating,
} from "./impersonation.query";

vi.mock("@/lib/clients/auth/auth-client");
vi.mock("sonner");

const originalLocation = window.location;
const persistedSession = {
  user: { id: "admin-1", email: "admin@example.com" },
  session: { id: "admin-session" },
};
const persistedPermissions = { member: ["impersonate"] };

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function renderMutation<T>(hook: () => T) {
  const queryClient = makeClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return renderHook(hook, { wrapper });
}

async function seedPersistedAuthSnapshot() {
  const client = makeClient();
  await client.fetchQuery({
    queryKey: authQueryKeys.session(),
    queryFn: async () => persistedSession,
    meta: PERSISTED_QUERY_META,
  });
  await client.fetchQuery({
    queryKey: authQueryKeys.userPermissions(),
    queryFn: async () => persistedPermissions,
    meta: PERSISTED_QUERY_META,
  });
  syncPersistedQueryCacheScope(client, "admin-1:org-1");

  expectRestoredAuthSnapshot(persistedSession, persistedPermissions);
}

function expectRestoredAuthSnapshot(
  session: typeof persistedSession | undefined,
  permissions: typeof persistedPermissions | undefined,
) {
  const restored = makeClient();
  restorePersistedQueryCache(restored);

  expect(restored.getQueryData(authQueryKeys.session())).toEqual(session);
  expect(restored.getQueryData(authQueryKeys.userPermissions())).toEqual(
    permissions,
  );
}

function mockNavigation(onAssign?: () => void) {
  const assign = vi.fn(onAssign);
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, assign },
  });
  return assign;
}

describe("impersonation cache boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPersistedQueryCache();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    clearPersistedQueryCache();
    window.sessionStorage.clear();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("removes persisted auth before reloading into an impersonated session", async () => {
    await seedPersistedAuthSnapshot();
    const assign = mockNavigation(() => {
      expectRestoredAuthSnapshot(undefined, undefined);
    });
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    const { result } = renderMutation(() => useImpersonateUser());
    await act(async () => {
      await result.current.mutateAsync("member-1");
    });

    expect(assign).toHaveBeenCalledWith("/");
    // Stays pending after settling to `success` until `location.assign`
    // unloads the page, with no pre-unload toast flashing in the outgoing doc.
    await waitFor(() => expect(result.current.status).toBe("success"));
    expect(result.current.isPending).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(authClient.$fetch).toHaveBeenCalledWith("/admin/impersonate-user", {
      method: "POST",
      body: { userId: "member-1" },
    });
  });

  it("keeps persisted auth when impersonation fails", async () => {
    await seedPersistedAuthSnapshot();
    mockNavigation();
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: null,
      error: new Error("Impersonation denied"),
    } as never);

    const { result } = renderMutation(() => useImpersonateUser());
    await act(async () => {
      await expect(result.current.mutateAsync("member-1")).rejects.toThrow(
        "Impersonation denied",
      );
    });

    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.isPending).toBe(false);
    expectRestoredAuthSnapshot(persistedSession, persistedPermissions);
  });

  it("removes persisted auth before reloading into the admin session", async () => {
    await seedPersistedAuthSnapshot();
    const assign = mockNavigation(() => {
      expectRestoredAuthSnapshot(undefined, undefined);
    });
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    const { result } = renderMutation(() => useStopImpersonating());
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(assign).toHaveBeenCalledWith("/");
    await waitFor(() => expect(result.current.status).toBe("success"));
    expect(result.current.isPending).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    // With a JSON body: a body-less POST from a page whose address has a
    // query string is refused (see useStopImpersonating).
    expect(authClient.$fetch).toHaveBeenCalledWith(
      "/admin/stop-impersonating",
      { method: "POST", body: {} },
    );
  });

  it("keeps persisted auth when returning to the admin session fails", async () => {
    await seedPersistedAuthSnapshot();
    mockNavigation();
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: null,
      error: new Error("Return denied"),
    } as never);

    const { result } = renderMutation(() => useStopImpersonating());
    await act(async () => {
      await expect(result.current.mutateAsync()).rejects.toThrow(
        "Return denied",
      );
    });

    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.isPending).toBe(false);
    expectRestoredAuthSnapshot(persistedSession, persistedPermissions);
  });
});
