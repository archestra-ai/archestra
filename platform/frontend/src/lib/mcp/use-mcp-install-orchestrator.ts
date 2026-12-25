import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import type { LocalServerInstallResult } from "@/app/mcp/registry/_parts/local-server-install-dialog";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import type { NoAuthInstallResult } from "@/app/mcp/registry/_parts/no-auth-install-dialog";
import type { RemoteServerInstallResult } from "@/app/mcp/registry/_parts/remote-server-install-dialog";
import type { McpServerInstallScope } from "@/app/mcp/registry/_parts/select-mcp-server-credential-type-and-teams";
import type { OAuthInstallResult } from "@/components/oauth-confirmation-dialog";
import { useSession } from "@/lib/auth/auth.query";
import {
  clearPendingAfterEnvVars,
  getOAuthPendingAfterEnvVars,
  setOAuthCatalogId,
  setOAuthEnvironmentValues,
  setOAuthIsFirstInstallation,
  setOAuthMcpServerId,
  setOAuthPendingAfterEnvVars,
  setOAuthReturnUrl,
  setOAuthScope,
  setOAuthServerType,
  setOAuthState,
  setOAuthTeamId,
  setOAuthUserConfigValues,
} from "@/lib/auth/oauth-session";
import { useInitiateOAuth } from "@/lib/auth/oauth.query";
import { useDialogs } from "@/lib/hooks/use-dialog";
import { getUsableConnectedCatalogIds } from "@/lib/mcp/connected-catalogs";
import { addDesktopMcpServer } from "@/lib/mcp/desktop-mcp";
import {
  fetchInternalMcpCatalogItem,
  useMcpRegistryIssueIndex,
} from "@/lib/mcp/mcp-registry.query";
import {
  useInstallMcpServer,
  useReauthenticateMcpServer,
} from "@/lib/mcp/mcp-server.query";
import { buildRemoteInstallCredentialPayload } from "@/lib/mcp/remote-install-payload";
import { redirectBrowserToUrl } from "@/lib/utils/browser-redirect";

type DialogKey =
  | "remote-install"
  | "local-install"
  | "oauth"
  | "no-auth"
  | "desktop-install"
  | "manage";

/**
 * @param options.enabled Whether to load the issue index up front. Disabled
 *   callers still work: a trigger loads the catalog item it opens.
 */
export function useMcpInstallOrchestrator(options?: {
  enabled?: boolean;
  /**
   * Called once a dialog opened here has saved credentials: new ones for a
   * connection, or the first ones for a new connection. OAuth leaves the page
   * and comes back instead. A desktop server is not called for: it works only
   * once the user's computer adds it, which its own dialog follows.
   */
  onCredentialsSaved?: () => void;
}) {
  // Every visible install's scope and owner, from the registry's slim issue
  // index; the item a flow opens is loaded by id when it opens.
  const queryClient = useQueryClient();
  const { data: issueIndex } = useMcpRegistryIssueIndex({
    enabled: options?.enabled,
  });
  const installedServers = issueIndex?.servers;
  const installMutation = useInstallMcpServer();
  const reauthMutation = useReauthenticateMcpServer();
  const initiateOAuthMutation = useInitiateOAuth();

  const { data: session } = useSession();
  const currentUserId = session?.user?.id;

  // Catalogs the current user can use a connected server for. An "Authentication
  // Required" install card flips to a connected state once its catalog appears
  // here (the install/reauth mutations and the OAuth callback invalidate the
  // server lists and the issue index, so this refreshes when a connection
  // completes). Scoped to
  // servers the user can actually use — not merely see — so an admin viewing
  // another user's personal install does not falsely resolve the prompt.
  const connectedCatalogIds = useMemo(
    () =>
      getUsableConnectedCatalogIds({
        servers: installedServers,
        currentUserId,
      }),
    [installedServers, currentUserId],
  );

  const { isDialogOpened, openDialog, closeDialog, hasOpenDialog } =
    useDialogs<DialogKey>();

  const [selectedCatalogItem, setSelectedCatalogItem] =
    useState<CatalogItem | null>(null);
  const [localServerCatalogItem, setLocalServerCatalogItem] =
    useState<CatalogItem | null>(null);
  const [noAuthCatalogItem, setNoAuthCatalogItem] =
    useState<CatalogItem | null>(null);
  const [desktopCatalogItem, setDesktopCatalogItem] =
    useState<CatalogItem | null>(null);

  // Manage dialog state
  const [manageCatalogId, setManageCatalogId] = useState<string | null>(null);

  // Re-authentication state
  const [reauthServerId, setReauthServerId] = useState<string | null>(null);

  const findCatalogItem = useCallback(
    (catalogId: string) => fetchInternalMcpCatalogItem(queryClient, catalogId),
    [queryClient],
  );

  const initiateOAuthRedirect = useCallback(
    async (params: {
      catalogItem: CatalogItem;
      scope?: McpServerInstallScope;
      teamId?: string | null;
      reauthServerId?: string | null;
    }) => {
      try {
        const { authorizationUrl, state } =
          await initiateOAuthMutation.mutateAsync({
            catalogId: params.catalogItem.id,
            ...(params.reauthServerId && { serverId: params.reauthServerId }),
          });

        const scope: McpServerInstallScope =
          params.scope ?? (params.teamId ? "team" : "personal");

        setOAuthState(state);
        setOAuthCatalogId(params.catalogItem.id);
        setOAuthTeamId(scope === "team" ? (params.teamId ?? null) : null);
        setOAuthScope(scope);

        if (params.reauthServerId) {
          setOAuthMcpServerId(params.reauthServerId);
          setOAuthReturnUrl(window.location.href);
          setReauthServerId(null);
        } else {
          // A fresh install must state that it is not a re-authentication.
          // Without this, an ID left in session storage by an earlier
          // re-authentication in the same tab makes the callback take the
          // re-auth path and the install never happens.
          setOAuthMcpServerId(null);

          const isFirstInstallation = !installedServers?.some(
            (server) => server.catalogId === params.catalogItem.id,
          );
          setOAuthIsFirstInstallation(isFirstInstallation);
          // Remember where the install was started (e.g. a chat conversation)
          // so the callback can return the user there instead of the registry.
          setOAuthReturnUrl(window.location.href);
        }

        redirectBrowserToUrl(authorizationUrl);
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to initiate OAuth flow",
        );
      }
    },
    [initiateOAuthMutation, installedServers],
  );

  const handleInstallRemoteServer = useCallback(
    (catalogItem: CatalogItem) => {
      const hasUserConfig =
        catalogItem.userConfig &&
        Object.keys(catalogItem.userConfig).length > 0;

      if (!hasUserConfig && catalogItem.oauthConfig) {
        setSelectedCatalogItem(catalogItem);
        openDialog("oauth");
        return;
      }

      setSelectedCatalogItem(catalogItem);
      openDialog("remote-install");
    },
    [openDialog],
  );

  const handleInstallLocalServer = useCallback(
    (catalogItem: CatalogItem) => {
      if (catalogItem.oauthConfig) {
        const promptedEnvVars =
          catalogItem.localConfig?.environment?.filter(
            (env) => env.promptOnInstallation === true,
          ) || [];

        if (promptedEnvVars.length > 0) {
          setLocalServerCatalogItem(catalogItem);
          setOAuthPendingAfterEnvVars(true);
          openDialog("local-install");
        } else {
          setOAuthServerType("local");
          setSelectedCatalogItem(catalogItem);
          openDialog("oauth");
        }
        return;
      }

      // No user config and no oauth → no-auth install
      const hasUserConfig =
        catalogItem.userConfig &&
        Object.keys(catalogItem.userConfig).length > 0;
      const hasPromptedEnvVars =
        catalogItem.localConfig?.environment?.some(
          (env) => env.promptOnInstallation === true,
        ) ?? false;

      if (!hasUserConfig && !hasPromptedEnvVars) {
        setNoAuthCatalogItem(catalogItem);
        openDialog("no-auth");
        return;
      }

      setLocalServerCatalogItem(catalogItem);
      openDialog("local-install");
    },
    [openDialog],
  );

  /** Open the correct install dialog for a given catalog ID */
  const triggerInstallByCatalogId = useCallback(
    async (catalogId: string) => {
      const catalogItem = await findCatalogItem(catalogId);
      if (!catalogItem) return;

      // A desktop MCP server is added to the user's own computer: it has its
      // own dialog, and no scope or credentials to ask for.
      if (catalogItem.serverType === "desktop_mcp") {
        setDesktopCatalogItem(catalogItem);
        openDialog("desktop-install");
      } else if (catalogItem.serverType === "local") {
        handleInstallLocalServer(catalogItem);
      } else {
        handleInstallRemoteServer(catalogItem);
      }
    },
    [
      findCatalogItem,
      handleInstallLocalServer,
      handleInstallRemoteServer,
      openDialog,
    ],
  );

  /** Trigger re-authentication for a specific server, preserving tool assignments */
  const triggerReauthByCatalogIdAndServerId = useCallback(
    async (catalogId: string, serverId: string) => {
      const catalogItem = await findCatalogItem(catalogId);
      if (!catalogItem) return;

      setReauthServerId(serverId);

      if (catalogItem.oauthConfig) {
        // OAuth server: go through OAuth flow with reauth context
        const hasUserConfig =
          catalogItem.userConfig &&
          Object.keys(catalogItem.userConfig).length > 0;

        if (!hasUserConfig) {
          void initiateOAuthRedirect({
            catalogItem,
            reauthServerId: serverId,
          });
          return;
        }

        // OAuth + user config fields: open remote install dialog in reauth mode
        setSelectedCatalogItem(catalogItem);
        openDialog("remote-install");
        return;
      }

      // Non-OAuth servers: open the appropriate dialog in reauth mode
      if (catalogItem.serverType === "local") {
        setLocalServerCatalogItem(catalogItem);
        openDialog("local-install");
      } else {
        setSelectedCatalogItem(catalogItem);
        openDialog("remote-install");
      }
    },
    [findCatalogItem, initiateOAuthRedirect, openDialog],
  );

  // --- Confirm handlers ---

  const handleRemoteServerInstallConfirm = async (
    catalogItem: CatalogItem,
    result: RemoteServerInstallResult,
  ) => {
    const credentialPayload = buildRemoteInstallCredentialPayload(result);

    // If in reauth mode, call reauthenticate endpoint instead of install
    if (reauthServerId) {
      await reauthMutation.mutateAsync({
        id: reauthServerId,
        name: catalogItem.name,
        ...credentialPayload,
      });

      closeDialog("remote-install");
      setSelectedCatalogItem(null);
      setReauthServerId(null);
      options?.onCredentialsSaved?.();
      return;
    }

    await installMutation.mutateAsync({
      name: catalogItem.name,
      catalogId: result.catalogId,
      ...credentialPayload,
      scope: result.scope,
      teamId:
        result.scope === "team" ? (result.teamId ?? undefined) : undefined,
    });
    options?.onCredentialsSaved?.();
  };

  const handleLocalServerInstallConfirm = async (
    installResult: LocalServerInstallResult,
  ) => {
    if (!localServerCatalogItem) return;

    // If in reauth mode, call reauthenticate endpoint instead of install
    if (reauthServerId) {
      await reauthMutation.mutateAsync({
        id: reauthServerId,
        name: localServerCatalogItem.name,
        environmentValues: installResult.environmentValues,
        userConfigValues: installResult.userConfigValues,
      });

      closeDialog("local-install");
      setLocalServerCatalogItem(null);
      setReauthServerId(null);
      options?.onCredentialsSaved?.();
      return;
    }

    if (getOAuthPendingAfterEnvVars() && localServerCatalogItem.oauthConfig) {
      clearPendingAfterEnvVars();
      setOAuthServerType("local");
      if (
        installResult.environmentValues &&
        Object.keys(installResult.environmentValues).length > 0
      ) {
        const secretKeys = new Set(
          (localServerCatalogItem.localConfig?.environment ?? [])
            .filter((e) => e.type === "secret")
            .map((e) => e.key),
        );
        const safeValues = Object.fromEntries(
          Object.entries(installResult.environmentValues).filter(
            ([key]) => !secretKeys.has(key),
          ),
        );
        if (Object.keys(safeValues).length > 0) {
          setOAuthEnvironmentValues(safeValues);
        }
      }
      if (
        installResult.userConfigValues &&
        Object.keys(installResult.userConfigValues).length > 0
      ) {
        setOAuthUserConfigValues({
          values: installResult.userConfigValues,
          userConfig: localServerCatalogItem.userConfig,
        });
      }
      closeDialog("local-install");
      setSelectedCatalogItem(localServerCatalogItem);
      setLocalServerCatalogItem(null);
      openDialog("oauth");
      return;
    }

    await installMutation.mutateAsync({
      name: localServerCatalogItem.name,
      catalogId: installResult.catalogId,
      environmentValues: installResult.environmentValues,
      userConfigValues: installResult.userConfigValues,

      scope: installResult.scope,
      teamId:
        installResult.scope === "team"
          ? (installResult.teamId ?? undefined)
          : undefined,
    });

    closeDialog("local-install");
    setLocalServerCatalogItem(null);
    options?.onCredentialsSaved?.();
  };

  const handleNoAuthConfirm = async (result: NoAuthInstallResult) => {
    if (!noAuthCatalogItem) return;

    await installMutation.mutateAsync({
      name: noAuthCatalogItem.name,
      catalogId: result.catalogId,
      scope: result.scope,
      teamId:
        result.scope === "team" ? (result.teamId ?? undefined) : undefined,
    });
    closeDialog("no-auth");
    setNoAuthCatalogItem(null);
    options?.onCredentialsSaved?.();
  };

  /**
   * Adds a desktop MCP server to the user's computer. Resolves with the
   * installation the Add dialog then follows, or null when it was refused
   * (a toast says why) and the dialog stays for another try.
   */
  const handleDesktopAdd = (
    catalogItem: CatalogItem,
    desktopArguments: string[] | undefined,
  ) =>
    addDesktopMcpServer({
      install: installMutation.mutateAsync,
      catalogItem,
      desktopArguments,
    });

  const handleOAuthConfirm = async (result: OAuthInstallResult) => {
    if (!selectedCatalogItem) return;

    await initiateOAuthRedirect({
      catalogItem: selectedCatalogItem,
      scope: result.scope,
      teamId: result.teamId,
      reauthServerId,
    });
  };

  const handleManageDialogClose = useCallback(() => {
    closeDialog("manage");
    setManageCatalogId(null);
  }, [closeDialog]);

  return {
    // Public API
    triggerInstallByCatalogId,
    triggerReauthByCatalogIdAndServerId,
    connectedCatalogIds,

    // Dialog state (for rendering)
    isDialogOpened,
    hasOpenDialog,
    selectedCatalogItem,
    localServerCatalogItem,
    noAuthCatalogItem,
    desktopCatalogItem,
    manageCatalogId,
    isInstalling: installMutation.isPending || reauthMutation.isPending,
    isReauth: !!reauthServerId,

    // Confirm handlers
    handleRemoteServerInstallConfirm,
    handleLocalServerInstallConfirm,
    handleNoAuthConfirm,
    handleDesktopAdd,
    handleOAuthConfirm,

    // Close handlers
    handleManageDialogClose,
    closeRemoteInstall: () => {
      closeDialog("remote-install");
      setSelectedCatalogItem(null);
      setReauthServerId(null);
    },
    closeLocalInstall: () => {
      closeDialog("local-install");
      setLocalServerCatalogItem(null);
      setReauthServerId(null);
    },
    closeNoAuth: () => {
      closeDialog("no-auth");
      setNoAuthCatalogItem(null);
    },
    closeDesktopInstall: () => {
      closeDialog("desktop-install");
      setDesktopCatalogItem(null);
    },
    closeOAuth: () => {
      closeDialog("oauth");
      setSelectedCatalogItem(null);
      setReauthServerId(null);
    },
    /**
     * Closes whichever install form is open. A host that shows the form
     * inline calls it when it navigates away, so the form doesn't reopen
     * wherever the same orchestrator also renders the modal dialogs.
     */
    closeInstallForms: () => {
      closeDialog("remote-install");
      closeDialog("local-install");
      closeDialog("no-auth");
      closeDialog("desktop-install");
      setSelectedCatalogItem(null);
      setLocalServerCatalogItem(null);
      setNoAuthCatalogItem(null);
      setDesktopCatalogItem(null);
      setReauthServerId(null);
    },
  };
}

export type McpInstallOrchestrator = ReturnType<
  typeof useMcpInstallOrchestrator
>;
