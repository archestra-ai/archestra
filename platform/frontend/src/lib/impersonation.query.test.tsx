import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImpersonationBanner } from "@/components/impersonation-banner";
import {
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import {
  authQueryKeys,
  useHasPermissions,
  useSession,
} from "@/lib/auth/auth.query";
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

vi.mock("@/lib/auth/auth.query");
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
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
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

  it("confirms dirty Settings edits before returning from impersonation and suppresses the resolved beforeunload guard", async () => {
    await seedPersistedAuthSnapshot();
    let beforeUnloadDefaultPrevented = false;
    const assign = mockNavigation(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      beforeUnloadDefaultPrevented = event.defaultPrevented;
    });
    vi.mocked(useSession).mockReturnValue({
      data: {
        user: {
          id: "member-1",
          name: "Member One",
          email: "member@example.com",
        },
        session: {
          id: "impersonated-session",
          impersonatedBy: "admin-1",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
      },
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    const queryClient = makeClient();
    render(
      <QueryClientProvider client={queryClient}>
        <ImpersonationBanner />
        <SettingsSectionStack>
          <SettingsSaveBar
            hasChanges
            isSaving={false}
            permissions={{ organizationSettings: ["update"] }}
            onSave={vi.fn()}
            onCancel={vi.fn()}
          />
        </SettingsSectionStack>
      </QueryClientProvider>,
    );

    const returnButton = screen.getByRole("button", {
      name: "Return to admin",
    });
    fireEvent.click(returnButton);

    expect(
      screen.getByRole("heading", { name: "Discard unsaved changes?" }),
    ).toBeInTheDocument();
    expect(authClient.$fetch).not.toHaveBeenCalled();
    expectRestoredAuthSnapshot(persistedSession, persistedPermissions);

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(authClient.$fetch).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(returnButton).toBeEnabled();

    fireEvent.click(returnButton);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(authClient.$fetch).toHaveBeenCalledTimes(1);
    expect(beforeUnloadDefaultPrevented).toBe(false);
    expect(returnButton).toBeDisabled();
  });

  it("releases the pending latch, refreshes session queries, and finishes the reload when the document stays active after location.assign", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const cancelNextUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", cancelNextUnload, { once: true });

    const assign = mockNavigation();
    vi.mocked(useSession).mockReturnValue({
      data: {
        user: {
          id: "member-1",
          name: "Member One",
          email: "member@example.com",
        },
        session: {
          id: "impersonated-session",
          impersonatedBy: "admin-1",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
      },
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    const queryClient = makeClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    function DirtyHarness() {
      const [dirty, setDirty] = useState(true);
      return (
        <QueryClientProvider client={queryClient}>
          <ImpersonationBanner />
          <SettingsSectionStack>
            <SettingsSaveBar
              hasChanges={dirty}
              isSaving={false}
              permissions={{ organizationSettings: ["update"] }}
              onSave={vi.fn()}
              onCancel={() => setDirty(false)}
            />
          </SettingsSectionStack>
        </QueryClientProvider>
      );
    }

    try {
      render(<DirtyHarness />);

      const returnButton = screen.getByRole("button", {
        name: "Return to admin",
      });
      fireEvent.click(returnButton);
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));

      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(returnButton).toBeDisabled();

      // No pagehide fired yet: timer releases the button latch without
      // prematurely refetching auth queries on a possibly outgoing page.
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(returnButton).toBeEnabled();
      expect(invalidateSpy).not.toHaveBeenCalled();

      // Returning focus/interaction confirms the document stayed active,
      // refreshing auth queries and arming deferred reload on guard idle.
      fireEvent.focus(window);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: authQueryKeys.all,
      });

      // Clearing the dirty draft finishes the deferred session-boundary reload
      // without sending a duplicate stop-impersonating request.
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      expect(authClient.$fetch).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("beforeunload", cancelNextUnload);
      vi.useRealTimers();
    }
  });

  it("does not refetch auth queries on the outgoing document when a slow navigation commits after the recovery timer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const assign = mockNavigation();
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    const queryClient = makeClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    try {
      const { result } = renderHook(() => useStopImpersonating(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync();
      });
      expect(assign).toHaveBeenCalledWith("/");
      expect(result.current.isPending).toBe(true);

      // Slow `/` response: 2s timer elapses before `pagehide`.
      await act(async () => {
        vi.advanceTimersByTime(2_500);
      });
      expect(result.current.isPending).toBe(false);
      expect(invalidateSpy).not.toHaveBeenCalled();

      // Navigation commits (`pagehide` fires) and removes the one-shot stayed
      // listeners so subsequent events cannot refetch on the departing page.
      window.dispatchEvent(new Event("pagehide"));
      fireEvent.focus(window);
      fireEvent.pointerDown(document.body);
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the pending latch once pagehide confirms the document is unloading", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const assign = mockNavigation(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    vi.mocked(authClient.$fetch).mockResolvedValue({
      data: {},
      error: null,
    } as never);

    try {
      const { result } = renderMutation(() => useStopImpersonating());
      await act(async () => {
        await result.current.mutateAsync();
      });
      expect(assign).toHaveBeenCalledWith("/");
      expect(result.current.isPending).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(result.current.isPending).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
