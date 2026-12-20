"use client";

import {
  MCP_CATALOG_REAUTH_QUERY_PARAM,
  MCP_CATALOG_SERVER_QUERY_PARAM,
} from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  LocalServerInstallDialog,
  type LocalServerInstallResult,
} from "@/app/mcp/registry/_parts/local-server-install-dialog";
import { ManageUsersDialog } from "@/app/mcp/registry/_parts/manage-users-dialog";
import type {
  CatalogItem,
  InstalledServer,
} from "@/app/mcp/registry/_parts/mcp-server-card";
import { ReinstallConfirmationDialog } from "@/app/mcp/registry/_parts/reinstall-confirmation-dialog";
import { decideReinstallDialog } from "@/app/mcp/registry/_parts/reinstall-dialog-decision";
import {
  RemoteServerInstallDialog,
  type RemoteServerInstallResult,
} from "@/app/mcp/registry/_parts/remote-server-install-dialog";
import type { McpServerInstallScope } from "@/app/mcp/registry/_parts/select-mcp-server-credential-type-and-teams";
import type { UseCatalogInstallResult } from "@/app/mcp/registry/_parts/use-catalog-install";
import { OAuthConfirmationDialog } from "@/components/oauth-confirmation-dialog";
import { useSession } from "@/lib/auth/auth.query";
import {
  setOAuthCatalogId,
  setOAuthMcpServerId,
  setOAuthReturnUrl,
  setOAuthScope,
  setOAuthState,
  setOAuthTeamId,
} from "@/lib/auth/oauth-session";
import { useInitiateOAuth } from "@/lib/auth/oauth.query";
import { useDialogs } from "@/lib/hooks/use-dialog";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useReinstallInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import {
  fetchInternalMcpCatalogItem,
  type McpRegistryIssueIndex,
  useInternalMcpCatalogItem,
} from "@/lib/mcp/mcp-registry.query";
import {
  useReauthenticateMcpServer,
  useReinstallMcpServer,
} from "@/lib/mcp/mcp-server.query";
import { buildRemoteInstallCredentialPayload } from "@/lib/mcp/remote-install-payload";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";

export type ReinstallHandler = (
  item: CatalogItem,
  flaggedInstalls?: Array<{ id: string; name: string }>,
  options?: { alsoReinstallCatalog?: boolean },
) => Promise<void>;

/**
 * The registry list's reinstall and re-authentication flows, moved from the
 * old list (`InternalMCPCatalog`) unchanged: which dialog a reinstall needs,
 * the `?reauth=` / `?server=` deep links, OAuth re-authentication, and the
 * `?manageUsers=` connections dialog. Install itself is `useCatalogInstall`;
 * this reuses its polling set so a row shows "Installing…" while it runs.
 */
export function useRegistryReinstall({
  install,
  installedServers,
  issueIndex,
  isIssueIndexError,
}: {
  install: UseCatalogInstallResult;
  /** The installs of the catalog items on the page. */
  installedServers: InstalledServer[] | undefined;
  issueIndex: McpRegistryIssueIndex | undefined;
  isIssueIndexError: boolean;
}): { onReinstall: ReinstallHandler; dialogs: ReactNode } {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const { setInstallingServerIds, setInstallingItemId } = install;
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;

  const reinstallMutation = useReinstallMcpServer();
  const reinstallCatalogMutation = useReinstallInternalMcpCatalogItem();
  const reauthMutation = useReauthenticateMcpServer();
  const initiateOAuthMutation = useInitiateOAuth();
  const [pendingCatalogReinstallId, setPendingCatalogReinstallId] = useState<
    string | null
  >(null);
  const { isDialogOpened, openDialog, closeDialog } = useDialogs<
    "remote-install" | "local-install" | "oauth" | "reinstall"
  >();

  const manageUsersIdFromUrl = searchParams.get("manageUsers");
  const { data: manageCatalogItemFromUrl = null } =
    useInternalMcpCatalogItem(manageUsersIdFromUrl);
  const { entity: manageCatalogItem, close: closeManageDialog } =
    useDialogUrlParam({
      paramName: "manageUsers",
      entityFromUrl: manageCatalogItemFromUrl,
    });

  const [selectedCatalogItem, setSelectedCatalogItem] =
    useState<CatalogItem | null>(null);
  const [catalogItemForReinstall, setCatalogItemForReinstall] =
    useState<CatalogItem | null>(null);
  const [reinstallFlaggedTargets, setReinstallFlaggedTargets] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [localServerCatalogItem, setLocalServerCatalogItem] =
    useState<CatalogItem | null>(null);
  const [reinstallServerId, setReinstallServerId] = useState<string | null>(
    null,
  );
  const [targetServerTeamId, setTargetServerTeamId] = useState<string | null>(
    null,
  );
  const [targetServerScope, setTargetServerScope] = useState<
    McpServerInstallScope | undefined
  >(undefined);
  const [reauthServerId, setReauthServerId] = useState<string | null>(null);

  // `?reauth={catalogId}` with an optional `&server={serverId}`: with a
  // server, straight to re-authentication (tool assignments are kept);
  // without one, the connections dialog through `?manageUsers=`.
  useEffect(() => {
    const reauthCatalogIdParam = searchParams.get(
      MCP_CATALOG_REAUTH_QUERY_PARAM,
    );
    if (!reauthCatalogIdParam) return;
    const serverIdParam = searchParams.get(MCP_CATALOG_SERVER_QUERY_PARAM);
    // The connection's scope and team come from the issue index; resolving
    // before it loads would open a team connection as Personal.
    if (serverIdParam && !issueIndex && !isIssueIndexError) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete(MCP_CATALOG_REAUTH_QUERY_PARAM);
    params.delete(MCP_CATALOG_SERVER_QUERY_PARAM);
    if (!serverIdParam) params.set("manageUsers", reauthCatalogIdParam);
    const newUrl = params.toString()
      ? `${pathname}?${params.toString()}`
      : pathname;
    router.replace(newUrl, { scroll: false });
    if (serverIdParam) {
      void handleDeepLinkReauth(
        reauthCatalogIdParam,
        serverIdParam,
        issueIndex?.servers.find((server) => server.id === serverIdParam),
      );
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- run only on searchParams and issue-index changes, as on the old list
  }, [searchParams, issueIndex, isIssueIndexError]);

  const handleDeepLinkReauth = async (
    catalogId: string,
    serverId: string,
    targetServer: { teamId: string | null; scope: string } | undefined,
  ) => {
    const catalogItem = await fetchInternalMcpCatalogItem(
      queryClient,
      catalogId,
    );
    if (!catalogItem) return;
    setReauthServerId(serverId);
    setTargetServerTeamId(targetServer?.teamId ?? null);
    setTargetServerScope(
      (targetServer as unknown as { scope?: McpServerInstallScope } | undefined)
        ?.scope,
    );
    if (catalogItem.oauthConfig) {
      const hasUserConfig =
        catalogItem.userConfig &&
        Object.keys(catalogItem.userConfig).length > 0;
      if (!hasUserConfig) {
        setOAuthMcpServerId(serverId);
        setOAuthReturnUrl(window.location.href);
        setSelectedCatalogItem(catalogItem);
        openDialog("oauth");
        return;
      }
      setSelectedCatalogItem(catalogItem);
      openDialog("remote-install");
      return;
    }
    if (catalogItem.serverType === "local") {
      setLocalServerCatalogItem(catalogItem);
      openDialog("local-install");
    } else {
      setSelectedCatalogItem(catalogItem);
      openDialog("remote-install");
    }
  };

  const handleReauthOAuthConfirm = async () => {
    if (!selectedCatalogItem) return;
    try {
      const { authorizationUrl, state } =
        await initiateOAuthMutation.mutateAsync({
          catalogId: selectedCatalogItem.id,
          ...(reauthServerId && { serverId: reauthServerId }),
        });
      setOAuthState(state);
      setOAuthCatalogId(selectedCatalogItem.id);
      const scope =
        targetServerScope ?? (targetServerTeamId ? "team" : "personal");
      setOAuthTeamId(scope === "team" ? targetServerTeamId : null);
      setOAuthScope(scope);
      if (reauthServerId) {
        setOAuthMcpServerId(reauthServerId);
        setOAuthReturnUrl(window.location.href);
        setReauthServerId(null);
      } else {
        setOAuthMcpServerId(null);
      }
      window.location.href = authorizationUrl;
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to initiate OAuth flow",
      );
    }
  };

  const handleLocalServerReauthOrReinstallConfirm = async (
    installResult: LocalServerInstallResult,
  ) => {
    if (!localServerCatalogItem) return;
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
      return;
    }
    if (!reinstallServerId) return;
    const targets =
      reinstallFlaggedTargets.length > 0
        ? reinstallFlaggedTargets
        : [{ id: reinstallServerId, name: localServerCatalogItem.name }];
    setInstallingItemId(localServerCatalogItem.id);
    setInstallingServerIds((prev) => {
      const next = new Set(prev);
      for (const target of targets) next.add(target.id);
      return next;
    });
    closeDialog("local-install");
    const catalogItemName = localServerCatalogItem.name;
    setLocalServerCatalogItem(null);
    setReinstallServerId(null);
    setTargetServerTeamId(null);
    setTargetServerScope(undefined);
    try {
      await Promise.all(
        targets.map((target) =>
          reinstallMutation.mutateAsync({
            id: target.id,
            name: catalogItemName,
            environmentValues: installResult.environmentValues,
            userConfigValues: installResult.userConfigValues,
          }),
        ),
      );
      if (pendingCatalogReinstallId) {
        await reinstallCatalogMutation.mutateAsync(pendingCatalogReinstallId);
      }
    } finally {
      setInstallingItemId(null);
      setInstallingServerIds((prev) => {
        const next = new Set(prev);
        for (const target of targets) next.delete(target.id);
        return next;
      });
      setReinstallFlaggedTargets([]);
      setPendingCatalogReinstallId(null);
    }
  };

  const handleRemoteServerReauthOrReinstallConfirm = async (
    catalogItem: CatalogItem,
    result: RemoteServerInstallResult,
  ) => {
    const credentialPayload = buildRemoteInstallCredentialPayload(result);
    if (reauthServerId) {
      await reauthMutation.mutateAsync({
        id: reauthServerId,
        name: catalogItem.name,
        ...credentialPayload,
      });
      closeDialog("remote-install");
      setSelectedCatalogItem(null);
      setReauthServerId(null);
      return;
    }
    if (!reinstallServerId) return;
    const target = reinstallFlaggedTargets.find(
      (each) => each.id === reinstallServerId,
    );
    const targetId = reinstallServerId;
    setInstallingItemId(catalogItem.id);
    setInstallingServerIds((prev) => new Set(prev).add(targetId));
    closeDialog("remote-install");
    setSelectedCatalogItem(null);
    setReinstallServerId(null);
    try {
      await reinstallMutation.mutateAsync({
        id: targetId,
        name: target?.name ?? catalogItem.name,
        ...credentialPayload,
      });
    } finally {
      setInstallingItemId(null);
      setInstallingServerIds((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
    }
  };

  const ownInstallOf = (catalogItem: CatalogItem) =>
    catalogItem.serverType === "local" && currentUserId
      ? installedServers?.find(
          (server) =>
            server.catalogId === catalogItem.id &&
            server.ownerId === currentUserId,
        )
      : installedServers?.find((server) => server.catalogId === catalogItem.id);

  const onReinstall: ReinstallHandler = async (
    catalogItem,
    flaggedInstalls,
    options,
  ) => {
    const flagged =
      flaggedInstalls && flaggedInstalls.length > 0
        ? (installedServers ?? []).filter((server) =>
            flaggedInstalls.some((each) => each.id === server.id),
          )
        : [];
    const installedServer: InstalledServer | undefined =
      flagged.find((server) => server.catalogId === catalogItem.id) ??
      flagged[0] ??
      ownInstallOf(catalogItem);

    if (!installedServer) {
      // A multi-tenant catalog whose shared pod needs a restart can have no
      // install of the viewer's own: the catalog reinstall alone.
      if (options?.alsoReinstallCatalog) {
        setPendingCatalogReinstallId(catalogItem.id);
        setReinstallFlaggedTargets([]);
        setCatalogItemForReinstall(catalogItem);
        openDialog("reinstall");
        return;
      }
      toast.error("Server not found, cannot reinstall");
      return;
    }
    if (options?.alsoReinstallCatalog) {
      setPendingCatalogReinstallId(catalogItem.id);
    }
    setReinstallFlaggedTargets(
      flaggedInstalls && flaggedInstalls.length > 0
        ? flaggedInstalls
        : [{ id: installedServer.id, name: installedServer.name }],
    );

    const hasPromptedUserConfig = Object.values(
      catalogItem.userConfig ?? {},
    ).some((field) => field.promptOnInstallation !== false);
    const dialogTargets = flagged.length > 0 ? flagged : [installedServer];
    const flaggedForDecision = dialogTargets.map((server) => ({
      reinstallRequired: server.reinstallRequired,
      reinstallReason: server.reinstallReason ?? null,
    }));
    const openCollectInput = (kind: "local-install" | "remote-install") => {
      if (kind === "local-install") setLocalServerCatalogItem(catalogItem);
      else setSelectedCatalogItem(catalogItem);
      setReinstallServerId(installedServer.id);
      setTargetServerTeamId(installedServer.teamId ?? null);
      setTargetServerScope(
        (installedServer as unknown as { scope?: McpServerInstallScope }).scope,
      );
      openDialog(kind);
    };

    if (catalogItem.serverType === "local") {
      const hasPromptedEnv =
        !catalogItem.multitenant &&
        (catalogItem.localConfig?.environment?.some(
          (env) => env.promptOnInstallation !== false,
        ) ??
          false);
      if (
        decideReinstallDialog({
          hasPromptedFields: hasPromptedEnv || hasPromptedUserConfig,
          flaggedInstalls: flaggedForDecision,
        }) === "collect-input"
      ) {
        openCollectInput("local-install");
      } else {
        setCatalogItemForReinstall(catalogItem);
        openDialog("reinstall");
      }
    } else if (
      decideReinstallDialog({
        hasPromptedFields: hasPromptedUserConfig,
        flaggedInstalls: flaggedForDecision,
      }) === "collect-input"
    ) {
      openCollectInput("remote-install");
    } else {
      setCatalogItemForReinstall(catalogItem);
      openDialog("reinstall");
    }
  };

  const handleReinstallConfirm = async () => {
    if (!catalogItemForReinstall) return;
    const fallback = ownInstallOf(catalogItemForReinstall);
    const targets: Array<{ id: string; name: string }> =
      reinstallFlaggedTargets.length > 0
        ? reinstallFlaggedTargets
        : fallback
          ? [fallback]
          : [];
    if (targets.length === 0 && !pendingCatalogReinstallId) {
      toast.error("Server not found, cannot reinstall");
      closeDialog("reinstall");
      setCatalogItemForReinstall(null);
      setReinstallFlaggedTargets([]);
      return;
    }
    closeDialog("reinstall");
    setInstallingItemId(catalogItemForReinstall.id);
    setInstallingServerIds((prev) => {
      const next = new Set(prev);
      for (const target of targets) next.add(target.id);
      return next;
    });
    try {
      await Promise.all(
        targets.map((target) =>
          reinstallMutation.mutateAsync({ id: target.id, name: target.name }),
        ),
      );
      if (pendingCatalogReinstallId) {
        await reinstallCatalogMutation.mutateAsync(pendingCatalogReinstallId);
      }
    } finally {
      setInstallingItemId(null);
      setInstallingServerIds((prev) => {
        const next = new Set(prev);
        for (const target of targets) next.delete(target.id);
        return next;
      });
      setCatalogItemForReinstall(null);
      setReinstallFlaggedTargets([]);
      setPendingCatalogReinstallId(null);
    }
  };

  const dialogs = (
    <>
      <RemoteServerInstallDialog
        isOpen={isDialogOpened("remote-install")}
        onClose={() => {
          closeDialog("remote-install");
          setSelectedCatalogItem(null);
          setReauthServerId(null);
          setReinstallServerId(null);
          setTargetServerTeamId(null);
          setTargetServerScope(undefined);
        }}
        onConfirm={handleRemoteServerReauthOrReinstallConfirm}
        catalogItem={selectedCatalogItem}
        isInstalling={reauthMutation.isPending || reinstallMutation.isPending}
        isReauth={!!reauthServerId}
        isReinstall={!!reinstallServerId && !reauthServerId}
        existingTeamId={targetServerTeamId}
        existingScope={targetServerScope}
      />
      <OAuthConfirmationDialog
        open={isDialogOpened("oauth")}
        onOpenChange={(open) => {
          if (!open) closeDialog("oauth");
        }}
        serverName={selectedCatalogItem?.name || ""}
        isReauth
        onConfirm={handleReauthOAuthConfirm}
        onCancel={() => {
          closeDialog("oauth");
          setSelectedCatalogItem(null);
          setReauthServerId(null);
        }}
        catalogId={selectedCatalogItem?.id}
      />
      <ReinstallConfirmationDialog
        isOpen={isDialogOpened("reinstall")}
        onClose={() => {
          closeDialog("reinstall");
          setCatalogItemForReinstall(null);
          setReinstallFlaggedTargets([]);
        }}
        onConfirm={handleReinstallConfirm}
        serverName={catalogItemForReinstall?.name || ""}
        isReinstalling={
          reinstallMutation.isPending || reinstallCatalogMutation.isPending
        }
        targets={reinstallFlaggedTargets}
      />
      {localServerCatalogItem && (
        <LocalServerInstallDialog
          isOpen={isDialogOpened("local-install")}
          onClose={() => {
            closeDialog("local-install");
            setLocalServerCatalogItem(null);
            setReinstallServerId(null);
            setTargetServerTeamId(null);
            setTargetServerScope(undefined);
            setReauthServerId(null);
          }}
          onConfirm={handleLocalServerReauthOrReinstallConfirm}
          catalogItem={localServerCatalogItem}
          isInstalling={reinstallMutation.isPending || reauthMutation.isPending}
          isReinstall={!!reinstallServerId}
          existingTeamId={targetServerTeamId}
          existingScope={targetServerScope}
          isReauth={!!reauthServerId}
        />
      )}
      {manageCatalogItem && (
        <ManageUsersDialog
          isOpen={!!manageCatalogItem}
          onClose={closeManageDialog}
          catalogId={manageCatalogItem.id}
          onAddPersonalConnection={() =>
            install.addPersonalConnection(manageCatalogItem)
          }
          onAddSharedConnection={(teamId) =>
            install.addSharedConnection(manageCatalogItem, teamId)
          }
          onAddOrgConnection={() => install.addOrgConnection(manageCatalogItem)}
        />
      )}
    </>
  );

  return { onReinstall, dialogs };
}
