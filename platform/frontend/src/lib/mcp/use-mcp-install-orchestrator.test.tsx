import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "@/lib/auth/auth.query";
import { useMcpInstallOrchestrator } from "./use-mcp-install-orchestrator";

const {
  mutateAsyncMock,
  openDialogMock,
  redirectBrowserToUrlMock,
  setOAuthCatalogIdMock,
  setOAuthMcpServerIdMock,
  setOAuthReturnUrlMock,
  setOAuthStateMock,
  setOAuthTeamIdMock,
} = vi.hoisted(() => ({
  mutateAsyncMock: vi.fn(),
  openDialogMock: vi.fn(),
  redirectBrowserToUrlMock: vi.fn(),
  setOAuthCatalogIdMock: vi.fn(),
  setOAuthMcpServerIdMock: vi.fn(),
  setOAuthReturnUrlMock: vi.fn(),
  setOAuthStateMock: vi.fn(),
  setOAuthTeamIdMock: vi.fn(),
}));

const { installMutateAsyncMock, reauthMutateAsyncMock } = vi.hoisted(() => ({
  installMutateAsyncMock: vi.fn(),
  reauthMutateAsyncMock: vi.fn(),
}));

const { issueIndexQueryMock } = vi.hoisted(() => ({
  issueIndexQueryMock: vi.fn((params?: { enabled?: boolean }) => ({
    data:
      params?.enabled === false ? undefined : { catalogItems: [], servers: [] },
  })),
}));

vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useMcpCatalogCredentialPreflight: () => ({ data: [] }),
}));

// The flow loads the item it opens by id; connected installs come from the
// registry's issue index.
vi.mock("@/lib/mcp/mcp-registry.query", () => ({
  fetchInternalMcpCatalogItem: async (_queryClient: unknown, id: string) =>
    id === "catalog-posthog"
      ? {
          id: "catalog-posthog",
          name: "PostHog",
          serverType: "remote",
          oauthConfig: { clientId: "client-123" },
        }
      : id === "catalog-github"
        ? { id: "catalog-github", name: "GitHub", serverType: "remote" }
        : id === "catalog-matlab"
          ? {
              id: "catalog-matlab",
              name: "MATLAB",
              serverType: "desktop_mcp",
              desktopConfig: { command: "matlab-mcp", url: null },
            }
          : null,
  // Like the real query, nothing is returned while it is disabled.
  useMcpRegistryIssueIndex: issueIndexQueryMock,
}));

vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useInstallMcpServer: () => ({
    mutateAsync: installMutateAsyncMock,
    isPending: false,
  }),
  useReauthenticateMcpServer: () => ({
    mutateAsync: reauthMutateAsyncMock,
    isPending: false,
  }),
}));

vi.mock("@/lib/auth/auth.query");

vi.mock("sonner");

vi.mock("@/lib/auth/oauth.query", () => ({
  useInitiateOAuth: () => ({
    mutateAsync: mutateAsyncMock,
  }),
}));

vi.mock("@/lib/hooks/use-dialog", () => ({
  useDialogs: () => ({
    isDialogOpened: () => false,
    openDialog: openDialogMock,
    closeDialog: vi.fn(),
  }),
}));

vi.mock("@/lib/utils/browser-redirect", () => ({
  redirectBrowserToUrl: redirectBrowserToUrlMock,
}));

vi.mock("@/lib/auth/oauth-session", () => ({
  clearPendingAfterEnvVars: vi.fn(),
  getOAuthPendingAfterEnvVars: vi.fn(() => false),
  setOAuthCatalogId: setOAuthCatalogIdMock,
  setOAuthEnvironmentValues: vi.fn(),
  setOAuthIsFirstInstallation: vi.fn(),
  setOAuthMcpServerId: setOAuthMcpServerIdMock,
  setOAuthPendingAfterEnvVars: vi.fn(),
  setOAuthReturnUrl: setOAuthReturnUrlMock,
  setOAuthScope: vi.fn(),
  setOAuthServerType: vi.fn(),
  setOAuthState: setOAuthStateMock,
  setOAuthTeamId: setOAuthTeamIdMock,
  setOAuthUserConfigValues: vi.fn(),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

describe("useMcpInstallOrchestrator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "test-user" } },
    } as unknown as ReturnType<typeof useSession>);
    mutateAsyncMock.mockResolvedValue({
      authorizationUrl: "https://posthog.example.com/oauth/authorize",
      state: "oauth-state-123",
    });
  });

  it("loads no issue index while disabled, and a trigger still opens its dialog", async () => {
    const { result } = renderHook(
      () => useMcpInstallOrchestrator({ enabled: false }),
      { wrapper },
    );
    expect(issueIndexQueryMock).toHaveBeenLastCalledWith({ enabled: false });

    act(() => {
      result.current.triggerInstallByCatalogId("catalog-posthog");
    });

    await waitFor(() => expect(openDialogMock).toHaveBeenCalledTimes(1));
  });

  // A desktop MCP server has no credentials and no scope to ask for: the
  // credential dialogs would offer a team or organization install of a
  // server that only ever runs on its user's own computer.
  it("opens the dialog that adds a desktop MCP server to the user's computer", async () => {
    const { result } = renderHook(() => useMcpInstallOrchestrator(), {
      wrapper,
    });

    act(() => {
      result.current.triggerInstallByCatalogId("catalog-matlab");
    });

    await waitFor(() =>
      expect(openDialogMock).toHaveBeenCalledWith("desktop-install"),
    );
    expect(openDialogMock).toHaveBeenCalledTimes(1);
    expect(result.current.desktopCatalogItem).toMatchObject({
      id: "catalog-matlab",
    });
  });

  it("starts OAuth immediately for pure OAuth re-authentication", async () => {
    const { result } = renderHook(() => useMcpInstallOrchestrator(), {
      wrapper,
    });

    act(() => {
      result.current.triggerReauthByCatalogIdAndServerId(
        "catalog-posthog",
        "server-123",
      );
    });

    await waitFor(() => {
      expect(mutateAsyncMock).toHaveBeenCalledWith({
        catalogId: "catalog-posthog",
        serverId: "server-123",
      });
    });

    expect(openDialogMock).not.toHaveBeenCalled();
    expect(setOAuthStateMock).toHaveBeenCalledWith("oauth-state-123");
    expect(setOAuthCatalogIdMock).toHaveBeenCalledWith("catalog-posthog");
    expect(setOAuthTeamIdMock).toHaveBeenCalledWith(null);
    expect(setOAuthMcpServerIdMock).toHaveBeenCalledWith("server-123");
    expect(setOAuthReturnUrlMock).toHaveBeenCalledWith(window.location.href);
    expect(redirectBrowserToUrlMock).toHaveBeenCalledWith(
      "https://posthog.example.com/oauth/authorize",
    );
  });

  it("captures the return URL when starting OAuth for a first-time install", async () => {
    const { result } = renderHook(() => useMcpInstallOrchestrator(), {
      wrapper,
    });

    // Opening the OAuth confirmation dialog should not start OAuth yet.
    await act(async () => {
      await result.current.triggerInstallByCatalogId("catalog-posthog");
    });
    expect(redirectBrowserToUrlMock).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleOAuthConfirm({
        scope: "personal",
        teamId: null,
      });
    });

    await waitFor(() => {
      expect(mutateAsyncMock).toHaveBeenCalledWith({
        catalogId: "catalog-posthog",
      });
    });

    // First-time installs remember where they started so the callback can
    // return the user there (e.g. a chat conversation) instead of the
    // registry. This is not a re-auth flow, and it says so explicitly: any
    // server ID left behind by an earlier re-authentication in this tab has to
    // be cleared, or the callback would route this install down the re-auth
    // path and never install anything.
    expect(setOAuthReturnUrlMock).toHaveBeenCalledWith(window.location.href);
    expect(setOAuthMcpServerIdMock).toHaveBeenCalledWith(null);
    expect(redirectBrowserToUrlMock).toHaveBeenCalledWith(
      "https://posthog.example.com/oauth/authorize",
    );
  });

  it("surfaces the backend error message when initiating OAuth fails", async () => {
    mutateAsyncMock.mockRejectedValue(new Error("No client ID available"));

    const { result } = renderHook(() => useMcpInstallOrchestrator(), {
      wrapper,
    });

    act(() => {
      result.current.triggerReauthByCatalogIdAndServerId(
        "catalog-posthog",
        "server-123",
      );
    });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("No client ID available");
    });
    expect(redirectBrowserToUrlMock).not.toHaveBeenCalled();
  });
  it("reports a re-authentication once its dialog has saved", async () => {
    const onCredentialsSaved = vi.fn();
    const { result } = renderHook(
      () => useMcpInstallOrchestrator({ onCredentialsSaved }),
      { wrapper },
    );

    await act(async () => {
      await result.current.triggerReauthByCatalogIdAndServerId(
        "catalog-github",
        "server-1",
      );
    });
    expect(openDialogMock).toHaveBeenCalledWith("remote-install");
    expect(onCredentialsSaved).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleRemoteServerInstallConfirm(
        { id: "catalog-github", name: "GitHub" } as Parameters<
          typeof result.current.handleRemoteServerInstallConfirm
        >[0],
        {
          catalogId: "catalog-github",
          metadata: { access_token: "new-token" },
          scope: "personal",
        },
      );
    });

    expect(reauthMutateAsyncMock).toHaveBeenCalledWith({
      id: "server-1",
      name: "GitHub",
      accessToken: "new-token",
    });
    expect(onCredentialsSaved).toHaveBeenCalledOnce();
  });

  it("does not report a re-authentication that failed to save", async () => {
    reauthMutateAsyncMock.mockRejectedValueOnce(new Error("refused"));
    const onCredentialsSaved = vi.fn();
    const { result } = renderHook(
      () => useMcpInstallOrchestrator({ onCredentialsSaved }),
      { wrapper },
    );
    await act(async () => {
      await result.current.triggerReauthByCatalogIdAndServerId(
        "catalog-github",
        "server-1",
      );
    });

    await act(async () => {
      await expect(
        result.current.handleRemoteServerInstallConfirm(
          { id: "catalog-github", name: "GitHub" } as Parameters<
            typeof result.current.handleRemoteServerInstallConfirm
          >[0],
          {
            catalogId: "catalog-github",
            metadata: { access_token: "new-token" },
            scope: "personal",
          },
        ),
      ).rejects.toThrow("refused");
    });

    expect(onCredentialsSaved).not.toHaveBeenCalled();
  });

  it("reports the first credentials of a new connection once they are saved", async () => {
    const onCredentialsSaved = vi.fn();
    const { result } = renderHook(
      () => useMcpInstallOrchestrator({ onCredentialsSaved }),
      { wrapper },
    );

    await act(async () => {
      await result.current.handleRemoteServerInstallConfirm(
        { id: "catalog-github", name: "GitHub" } as Parameters<
          typeof result.current.handleRemoteServerInstallConfirm
        >[0],
        {
          catalogId: "catalog-github",
          metadata: { access_token: "first-token" },
          scope: "personal",
        },
      );
    });

    expect(installMutateAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogId: "catalog-github",
        accessToken: "first-token",
      }),
    );
    expect(reauthMutateAsyncMock).not.toHaveBeenCalled();
    expect(onCredentialsSaved).toHaveBeenCalledOnce();
  });

  it("does not report a new connection that failed to save", async () => {
    installMutateAsyncMock.mockRejectedValueOnce(new Error("refused"));
    const onCredentialsSaved = vi.fn();
    const { result } = renderHook(
      () => useMcpInstallOrchestrator({ onCredentialsSaved }),
      { wrapper },
    );

    await act(async () => {
      await expect(
        result.current.handleRemoteServerInstallConfirm(
          { id: "catalog-github", name: "GitHub" } as Parameters<
            typeof result.current.handleRemoteServerInstallConfirm
          >[0],
          {
            catalogId: "catalog-github",
            metadata: { access_token: "first-token" },
            scope: "personal",
          },
        ),
      ).rejects.toThrow("refused");
    });

    expect(onCredentialsSaved).not.toHaveBeenCalled();
  });
});
