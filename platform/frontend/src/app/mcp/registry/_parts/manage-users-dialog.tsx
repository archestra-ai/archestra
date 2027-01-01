"use client";

import {
  type archestraApiTypes,
  DocsPage,
  E2eTestId,
  getDocsUrl,
  isPlaywrightCatalogItem,
  MCP_CATALOG_REAUTH_QUERY_PARAM,
  MCP_CATALOG_SERVER_QUERY_PARAM,
  type McpDeploymentStatusEntry,
  withSharedMultitenantStatuses,
} from "@archestra/shared";
import { format } from "date-fns/format";
import {
  AlertTriangle,
  Bot,
  Building2,
  Check,
  ChevronsUpDown,
  Laptop,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash,
  Trash2,
  User,
  UserRound,
  Users,
} from "lucide-react";
import { useEffect, useState } from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { ROW_SELECT_CLASS, RowListItem } from "@/components/kit/row-list";
import { Select as KitSelect } from "@/components/kit/select";
import {
  type TableRowAction,
  TableRowActions,
} from "@/components/table-row-actions";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { BulkActionsBar } from "@/components/ui/bulk-actions-bar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogStickyFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useDesktopComputer } from "@/lib/desktop-device.query";
import { DESKTOP_MCP_COPY, desktopMcpCommandOf } from "@/lib/mcp/desktop-mcp";
import { useUpdateInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import { useInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import {
  useDeleteMcpServer,
  useMcpServers,
  useReinstallMcpServer,
} from "@/lib/mcp/mcp-server.query";
import { useCanReauthenticate } from "@/lib/mcp/use-can-reauthenticate";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useRouter } from "@/lib/navigation";
import { useTeamAccess } from "@/lib/teams/team-access";
import { useMyTeams } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { AddServiceAccountDialog } from "./add-service-account-dialog";
import {
  type BulkRemoveConnection,
  BulkRemoveConnectionsDialog,
  type BulkRemoveCopy,
} from "./bulk-remove-connections-dialog";
import { useCanModifyCatalogItem } from "./catalog-edit-access";
import {
  type ConnectionFilter,
  countConnectionFilters,
  type FilterableConnection,
  matchesConnectionFilter,
  matchesConnectionSearch,
} from "./connection-filters";
import { type ConnectionListRow, ConnectionsList } from "./connections-list";
import {
  type DeploymentState,
  DeploymentStatusDot,
  getDeploymentLabel,
  STATE_PRIORITY,
} from "./deployment-status";
import { DesktopMcpArgumentsDialog } from "./desktop-mcp-arguments-dialog";
import {
  desktopRowState,
  hasDesktopTarget,
  ownDesktopComputerLine,
} from "./desktop-mcp-install";
import { DesktopMcpInstallDialog } from "./desktop-mcp-install-dialog";
import { getLocalInstallationCopy } from "./local-installation-copy";
import { usesInstallations } from "./mcp-server-type";
import { personalConnectionsCopy } from "./personal-connections-copy";
import { TestConnectionLogs } from "./test-connection-logs";
import { UninstallServerDialog } from "./uninstall-server-dialog";

type InstalledServer = archestraApiTypes.GetMcpServersResponses["200"][number];

interface ManageUsersDialogProps {
  isOpen: boolean;
  onClose: () => void;
  label?: string;
  catalogId: string;
  /** Called when user wants to add a personal connection. */
  onAddPersonalConnection?: () => void;
  /** Called when user wants to add a team connection for a specific team */
  onAddSharedConnection?: (teamId: string) => void;
  /** Called when user wants to add an organization-wide connection */
  onAddOrgConnection?: () => void;
  /** Deployment statuses keyed by server ID */
  deploymentStatuses?: Record<string, McpDeploymentStatusEntry>;
  /** Called when user clicks a pod name to open the debug dialog */
  onOpenPodLogs?: (serverId: string) => void;
}

export function ManageUsersDialog({
  isOpen,
  onClose,
  label,
  catalogId,
  onAddPersonalConnection,
  onAddSharedConnection,
  onAddOrgConnection,
  deploymentStatuses = {},
  onOpenPodLogs,
}: ManageUsersDialogProps) {
  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent
        className="max-w-5xl h-[85vh] flex flex-col overflow-y-auto"
        data-testid={E2eTestId.ManageCredentialsDialog}
      >
        <ManageUsersContent
          isActive={isOpen}
          onClose={onClose}
          label={label}
          catalogId={catalogId}
          onAddPersonalConnection={onAddPersonalConnection}
          onAddSharedConnection={onAddSharedConnection}
          onAddOrgConnection={onAddOrgConnection}
          deploymentStatuses={deploymentStatuses}
          onOpenPodLogs={onOpenPodLogs}
        />
      </DialogContent>
    </Dialog>
  );
}

interface ManageUsersContentProps {
  isActive: boolean;
  onClose: () => void;
  label?: string;
  catalogId: string;
  onAddPersonalConnection?: () => void;
  onAddSharedConnection?: (teamId: string) => void;
  onAddOrgConnection?: () => void;
  deploymentStatuses?: Record<string, McpDeploymentStatusEntry>;
  onOpenPodLogs?: (serverId: string) => void;
  hideHeader?: boolean;
  bodyTestId?: string;
  /** Whether this catalog is currently being installed. */
  isInstalling?: boolean;
  onReauthenticate?: (server: InstalledServer) => void;
  /**
   * The server is shared with nobody, so the viewer's own installation is
   * the only one that matters: render it as one compact row instead of the
   * tables. The caller decides, because it needs the item's grants.
   */
  personalOnly?: boolean;
  /** Why it can't be installed now, for the viewer or for others (kit). */
  installReasons?: { personal: string | null; shared: string | null };
  /** Where the server's tools are listed; a passed test links to it (kit). */
  toolsHref?: string;
  /** `kit`: the /next server page's list, drawn with the kit. */
  variant?: "default" | "kit";
}

export function ManageUsersContent({
  isActive,
  onClose,
  label,
  catalogId,
  onAddPersonalConnection,
  onAddSharedConnection,
  onAddOrgConnection,
  deploymentStatuses: reportedDeploymentStatuses = {},
  onOpenPodLogs,
  hideHeader = false,
  bodyTestId,
  isInstalling = false,
  onReauthenticate,
  personalOnly = false,
  installReasons,
  toolsHref,
  variant = "default",
}: ManageUsersContentProps) {
  const router = useRouter();
  // This catalog item's installs, narrowed on the server, and the item itself
  // by id: neither needs the organization's full lists.
  const { data: allServersUnfiltered = [], isFetched: serversFetched } =
    useMcpServers({ includeAssignedAgents: false, catalogId });
  const { data: catalogItemById } = useInternalMcpCatalogItem(catalogId);
  // The viewer's own computer, to name it on their row of a desktop MCP
  // server. Another user's computer is not readable here.
  const { name: viewerDeviceName, hasComputer: viewerHasComputer } =
    useDesktopComputer({
      enabled: catalogItemById?.serverType === "desktop_mcp",
    });
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;

  // Get user's teams and permissions for re-authentication checks
  const { data: userTeams } = useMyTeams();
  const teamAccess = useTeamAccess();
  const { data: hasMcpServerCreatePermission } = useHasPermissions({
    mcpServerInstallation: ["create"],
  });
  const { data: hasMcpServerUpdatePermission } = useHasPermissions({
    mcpServerInstallation: ["update"],
  });
  const { data: hasMcpServerAdminPermission } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );

  const allServers = allServersUnfiltered.filter(
    (s) => s.catalogId === catalogId,
  );

  const [serviceAccountDialogOpen, setServiceAccountDialogOpen] =
    useState(false);

  // Use the first server for display purposes
  const firstServer = allServers?.[0];

  // The catalog item for connection labels and add-connection behavior.
  const catalogItem = catalogItemById ?? undefined;
  // Every install on a multitenant item shares one pod, so an install the
  // runtime has no entry for shows the shared pod rather than none.
  const deploymentStatuses = catalogItem?.multitenant
    ? withSharedMultitenantStatuses({
        serverIds: allServers.map((server) => server.id),
        deploymentStatuses: reportedDeploymentStatuses,
      })
    : reportedDeploymentStatuses;

  const canReauthenticate = useCanReauthenticate();

  // Get tooltip message for disabled re-authenticate button
  const getReauthTooltip = (mcpServer: (typeof allServers)[number]): string => {
    if (!hasMcpServerCreatePermission) {
      return "You need MCP server create permission to re-authenticate";
    }
    const scope = resolveServerScope(mcpServer);
    if (scope === "org") {
      return "Only an organization admin can re-authenticate an organization connection";
    }
    if (scope === "personal") {
      return "Only the connection owner can re-authenticate";
    }
    // WHY: Different messages for different failure reasons
    if (!hasMcpServerUpdatePermission) {
      return "You don't have permission to re-authenticate team connections";
    }
    return "You can only re-authenticate connections for teams you are a member of";
  };

  // Check if user can revoke (delete) a credential. Mirrors the backend's
  // assertScopedLifecycleAuthorization:
  // Personal: owner OR mcpServer:update. Team: installation admin OR team
  // admin role OR (mcpServer:update AND membership). Org: installation admin.
  const canRevoke = (mcpServer: (typeof allServers)[number]) => {
    const scope = resolveServerScope(mcpServer);
    if (scope === "org") return !!hasMcpServerAdminPermission;
    if (scope === "personal") {
      return (
        mcpServer.ownerId === currentUserId || !!hasMcpServerUpdatePermission
      );
    }
    if (hasMcpServerAdminPermission) return true;
    if (isCurrentUserTeamAdmin(mcpServer.teamId)) return true;
    if (!hasMcpServerUpdatePermission) return false;
    return userTeams?.some((team) => team.id === mcpServer.teamId) ?? false;
  };

  const isCurrentUserTeamAdmin = (teamId: string | null | undefined) => {
    if (!teamId || !currentUserId) return false;
    return teamAccess.holds(teamId, "update");
  };

  // Get tooltip message for disabled revoke button
  const getRevokeTooltip = (mcpServer: (typeof allServers)[number]): string => {
    const scope = resolveServerScope(mcpServer);
    if (scope === "org") {
      return "Only an organization admin can revoke an organization connection";
    }
    if (scope === "personal") {
      return "Only the connection owner or an editor/admin can revoke";
    }
    if (!hasMcpServerUpdatePermission) {
      return "You don't have permission to revoke team connections";
    }
    return "You can only revoke connections for teams you are a member of";
  };

  const deleteMcpServerMutation = useDeleteMcpServer();
  const reinstallMutation = useReinstallMcpServer();
  const [bulkRemoval, setBulkRemoval] = useState<{
    connections: BulkRemoveConnection[];
    onDone: () => void;
  } | null>(null);
  // The viewer's own desktop MCP installation whose arguments are edited,
  // then the one the Connect dialog follows after a save.
  const [argumentsTarget, setArgumentsTarget] = useState<ServerEntry | null>(
    null,
  );
  const [followServerId, setFollowServerId] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<
    (typeof allServers)[number] | null
  >(null);

  const handleRevoke = async (mcpServer: (typeof allServers)[number]) => {
    // A team or organization connection serves everyone who resolves to it,
    // so removing one is confirmed against the agents it affects first.
    // So is a desktop MCP server: removing it stops it on a computer.
    if (
      resolveServerScope(mcpServer) !== "personal" ||
      mcpServer.serverType === "desktop_mcp"
    ) {
      setUninstallTarget(mcpServer);
      return;
    }
    await deleteMcpServerMutation.mutateAsync({
      id: mcpServer.id,
      name: mcpServer.name,
    });
  };

  const handleReauthenticate = (mcpServer: (typeof allServers)[number]) => {
    if (onReauthenticate) {
      onReauthenticate(mcpServer);
      return;
    }
    const params = new URLSearchParams({
      [MCP_CATALOG_REAUTH_QUERY_PARAM]: catalogId,
      [MCP_CATALOG_SERVER_QUERY_PARAM]: mcpServer.id,
    });
    // The registry owns the complete reauth flow. It handles pure OAuth,
    // OAuth plus setup fields, and non-OAuth credentials without this table
    // guessing from catalog metadata.
    router.push(`/mcp/registry?${params.toString()}`);
  };

  // Close dialog when all credentials are revoked (only after data has loaded),
  // but keep it open if add callbacks are available.
  const hasAddCallbacks =
    !!onAddPersonalConnection ||
    !!onAddSharedConnection ||
    !!onAddOrgConnection;
  useEffect(() => {
    if (isActive && serversFetched && !firstServer && !hasAddCallbacks) {
      onClose();
    }
  }, [isActive, serversFetched, firstServer, onClose, hasAddCallbacks]);

  if (!firstServer && !hasAddCallbacks) {
    return null;
  }

  type Server = (typeof allServers)[number];
  function splitByScope(servers: Server[]) {
    const teamServers = servers.filter(
      (s) => resolveServerScope(s) === "team" && !!s.teamId,
    );
    const orgServers = servers.filter((s) => resolveServerScope(s) === "org");
    const teamsWithConnection = new Set(teamServers.map((s) => s.teamId));
    const myPersonalServer =
      servers.find(
        (s) =>
          resolveServerScope(s) === "personal" && s.ownerId === currentUserId,
      ) ?? null;
    const otherPersonalServers = servers.filter(
      (s) =>
        resolveServerScope(s) === "personal" && s.ownerId !== currentUserId,
    );
    const availableTeamsForShared =
      userTeams?.filter((t) => !teamsWithConnection.has(t.id)) ?? [];
    const hasOrgConnection = orgServers.length > 0;
    return {
      teamServers,
      orgServers,
      myPersonalServer,
      otherPersonalServers,
      availableTeamsForShared,
      hasOrgConnection,
    };
  }

  const getCredentialOwnerName = (mcpServer: Server): string => {
    const scope = resolveServerScope(mcpServer);
    if (scope === "org") return "Organization";
    if (scope === "team") return mcpServer.teamDetails?.name || "Team";
    return mcpServer.ownerEmail || "Deleted user";
  };

  const split = splitByScope(allServers);
  const canonicalStateByPod = computeCanonicalStateByPod(
    allServers,
    deploymentStatuses,
  );

  const personalRows: ConnectionRow[] = [
    ...(split.myPersonalServer
      ? [{ server: split.myPersonalServer, isYou: true } as const]
      : []),
    ...split.otherPersonalServers.map((s) => ({ server: s, isYou: false })),
  ];
  const serviceAccountRows: ConnectionRow[] = [
    ...split.teamServers.map((s) => ({ server: s, isYou: false })),
    ...split.orgServers.map((s) => ({ server: s, isYou: false })),
  ];

  const canAddPersonal =
    hasAddCallbacks && !!onAddPersonalConnection && !split.myPersonalServer;
  const canAddTeam =
    hasAddCallbacks &&
    !!onAddSharedConnection &&
    split.availableTeamsForShared.length > 0;
  const canAddOrg =
    hasAddCallbacks &&
    !!onAddOrgConnection &&
    !split.hasOrgConnection &&
    !!hasMcpServerAdminPermission;
  const isLocalServer = catalogItem?.serverType === "local";
  // A desktop MCP server is installed too, not connected with a credential:
  // it shares the self-hosted wording, without the hosted-instance copy.
  const isDesktopMcp = catalogItem?.serverType === "desktop_mcp";
  // With no command and no URL there is nothing to add to a computer: the
  // section says so instead of offering an Add that the backend refuses.
  const desktopNotSetUp =
    isDesktopMcp && !hasDesktopTarget(catalogItem?.desktopConfig);
  // The viewer changes the arguments they added to the command, for their
  // own installation. An item with no command takes none.
  const desktopCommand = isDesktopMcp
    ? desktopMcpCommandOf(catalogItem?.desktopConfig)
    : null;
  const editDesktopArguments =
    desktopCommand === null ? null : setArgumentsTarget;
  const hasInstallations = usesInstallations(catalogItem?.serverType);
  const installationCopy = getLocalInstallationCopy(
    catalogItem?.multitenant === true,
  );
  const isPersonalOnly =
    catalogItem != null && isPlaywrightCatalogItem(catalogItem.id);
  const canAddServiceAccount = !isPersonalOnly && (canAddTeam || canAddOrg);
  // Without installation update permission the backend refuses team and
  // organization installs, and shared credentials are not the viewer's to
  // pick or inspect, so the view keeps only their own installations.
  const isMemberView = !hasMcpServerUpdatePermission;
  const personalCopy = personalConnectionsCopy({
    serverType: catalogItem?.serverType,
    multitenant: catalogItem?.multitenant === true,
    isMemberView,
    desktopNotSetUp,
  });
  const personalAddLabel = isInstalling
    ? personalCopy.adding
    : personalCopy.add;

  // A member sees only their own installation of a desktop MCP server: one
  // line for their computer says it, where a table would count "0 computers"
  // and claim that no one has added what colleagues did add.
  const ownDesktopRowOnly = isDesktopMcp && isMemberView && !personalOnly;

  const showPersonalGroup = personalRows.length > 0 || canAddPersonal;
  // A desktop MCP server is installed only for the user whose computer runs
  // it, so it has no shared installations.
  const showSharedGroup =
    !isMemberView &&
    !isDesktopMcp &&
    (serviceAccountRows.length > 0 || canAddServiceAccount);
  const showConnectionsTable =
    !personalOnly &&
    !ownDesktopRowOnly &&
    (showPersonalGroup || showSharedGroup);

  const rowProps: RowRenderProps = {
    deploymentStatuses,
    canonicalStateByPod,
    getCredentialOwnerName,
    canReauthenticate,
    getReauthTooltip,
    canRevoke,
    getRevokeTooltip,
    handleReauthenticate,
    handleRevoke,
    isDeleting: deleteMcpServerMutation.isPending,
    onOpenPodLogs,
    showInfrastructure: !isMemberView,
    desktop: isDesktopMcp
      ? {
          viewerDeviceName,
          viewerHasComputer,
          onEditArguments: editDesktopArguments,
        }
      : null,
  };

  /** The same connections as plain rows, for the kit's list. */
  const kitRow = ({ server, isYou }: ConnectionRow): ConnectionListRow => {
    const owner = getCredentialOwnerName(server);
    const scope = resolveServerScope(server);
    const deployment = deploymentStatuses[server.id];
    const needsSignIn = Boolean(server.oauthRefreshError);
    const installStatus = server.localInstallationStatus;
    const failed = installStatus === "error";
    const ownPersonal =
      scope === "personal" && server.ownerId === currentUserId;
    const isInfrastructureVisible = !isMemberView || isYou;
    const failure = (message: string) => (
      <div className="flex flex-col gap-3">
        <p className="wrap-anywhere whitespace-pre-wrap">{message}</p>
        {isLocalServer && isInfrastructureVisible && (
          <TestConnectionLogs
            serverId={server.id}
            serverName={server.name}
            status={deployment}
          />
        )}
      </div>
    );
    return {
      id: server.id,
      owner,
      isYou,
      scope,
      addedAt: server.createdAt,
      createdBy: scope === "personal" ? null : (server.ownerEmail ?? null),
      needsSignIn,
      deviceState: isDesktopMcp
        ? desktopRowState({
            isYou,
            ready:
              installStatus === "success" &&
              !(
                isYou &&
                (viewerHasComputer === false ||
                  viewerHasComputer === "checking")
              ),
            viewerDeviceName,
          })
        : null,
      status: failed
        ? { label: "Connection failed", tone: "destructive" }
        : isDesktopMcp
          ? null
          : installStatus === "pending"
            ? {
                label: isLocalServer ? "Starting…" : "Connecting…",
                tone: "info",
              }
            : installStatus === "discovering-tools"
              ? { label: "Reading tools…", tone: "info" }
              : isLocalServer && deployment && isInfrastructureVisible
                ? deploymentChip(
                    resolveDeploymentState(deployment, canonicalStateByPod),
                  )
                : null,
      problem: failed
        ? failure(server.localInstallationError ?? "Installation failed")
        : null,
      // A failed one has Retry, and one still starting has no answer yet.
      test:
        catalogItem &&
        hasMcpServerCreatePermission &&
        canRevoke(server) &&
        !needsSignIn &&
        !isDesktopMcp &&
        installStatus !== "error" &&
        installStatus !== "pending" &&
        installStatus !== "discovering-tools"
          ? {
              name: server.name,
              catalogId,
              // Not `updatedAt`: reading the tools moves that as well.
              version: JSON.stringify([
                catalogItem.serverUrl,
                catalogItem.localConfig,
                catalogItem.userConfig,
                catalogItem.oauthConfig,
                catalogItem.enterpriseManagedConfig,
                catalogItem.environmentId,
              ]),
              toolsHref,
              failure,
            }
          : null,
      fix: needsSignIn
        ? {
            label: "Reconnect",
            run: () => handleReauthenticate(server),
            disabledReason: canReauthenticate(server)
              ? undefined
              : getReauthTooltip(server),
          }
        : failed && ownPersonal
          ? {
              label: reinstallMutation.isPending ? "Retrying…" : "Retry",
              // Retry reconnects with what the connection already holds.
              // OAuth signs in again, which renews what it holds.
              run: () => {
                if (catalogItem?.oauthConfig && onAddPersonalConnection) {
                  onAddPersonalConnection();
                  return;
                }
                reinstallMutation.mutate({ id: server.id, name: server.name });
              },
            }
          : isDesktopMcp && isYou && installStatus === "pending"
            ? {
                label: "Show progress",
                run: () => setFollowServerId(server.id),
              }
            : null,
      logs:
        deployment?.podName && onOpenPodLogs && isInfrastructureVisible
          ? {
              podName: deployment.podName,
              open: () => onOpenPodLogs(server.id),
            }
          : null,
      editArguments:
        isYou && editDesktopArguments
          ? () => editDesktopArguments(server)
          : null,
      remove: canRevoke(server)
        ? {
            label: isDesktopMcp
              ? isYou
                ? DESKTOP_MCP_COPY.remove
                : DESKTOP_MCP_COPY.removeTheirs
              : isLocalServer
                ? "Uninstall"
                : "Revoke",
            run: () =>
              // The one row of a personal server asks first, as it did.
              personalOnly
                ? setUninstallTarget(server)
                : void handleRevoke(server),
          }
        : null,
    };
  };

  const kitList = () => {
    const ownOnly = personalOnly || ownDesktopRowOnly;
    const rows = ownOnly
      ? personalRows.filter((row) => row.isYou)
      : [...(isMemberView ? [] : serviceAccountRows), ...personalRows];
    return (
      <ConnectionsList
        noun={personalCopy.noun}
        rows={rows.map(kitRow)}
        leading={
          !personalOnly &&
          !isMemberView &&
          catalogItem?.serverType === "remote" ? (
            <AgentAccountRow item={catalogItem} connections={allServers} />
          ) : undefined
        }
        adds={[
          ...(canAddPersonal && !desktopNotSetUp
            ? [
                {
                  label: personalCopy.add,
                  reason: installReasons?.personal,
                  run: () => onAddPersonalConnection?.(),
                },
              ]
            : []),
          ...(showSharedGroup && canAddServiceAccount && !personalOnly
            ? [
                {
                  label: isLocalServer
                    ? "Install for a team or everyone"
                    : "Add a service account",
                  description: isLocalServer
                    ? undefined
                    : "Shared with a team or the organization",
                  reason: installReasons?.shared,
                  run: () => setServiceAccountDialogOpen(true),
                },
              ]
            : []),
        ]}
        adding={isInstalling ? personalCopy.adding : null}
        emptyText={personalCopy.emptyText}
        busy={deleteMcpServerMutation.isPending}
        selectable={!isDesktopMcp && !ownOnly}
        bulkLabel={isLocalServer ? "Uninstall" : "Revoke"}
        onBulkRemove={(chosen, onDone) =>
          setBulkRemoval({
            connections: chosen.map((row) => ({
              id: row.id,
              label: row.owner,
              shared: row.scope !== "personal",
            })),
            onDone,
          })
        }
      />
    );
  };

  return (
    <>
      {!hideHeader && (
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <User className="h-5 w-5" />
            Connections
            <span className="text-muted-foreground font-normal">
              {label || firstServer?.name}
            </span>
          </DialogTitle>
          <DialogDescription className="sr-only">Connections</DialogDescription>
        </DialogHeader>
      )}

      {variant === "kit" ? (
        <div data-testid={bodyTestId}>{kitList()}</div>
      ) : (
        <div
          className={hideHeader ? "space-y-6" : "space-y-6 pb-4"}
          data-testid={bodyTestId}
        >
          {personalOnly ? (
            <OwnConnectionRow
              server={split.myPersonalServer}
              isLocalServer={hasInstallations}
              deploymentState={(() => {
                const status =
                  split.myPersonalServer &&
                  deploymentStatuses[split.myPersonalServer.id];
                return status
                  ? resolveDeploymentState(status, canonicalStateByPod)
                  : null;
              })()}
              installAction={
                onAddPersonalConnection ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isInstalling}
                    onClick={() => onAddPersonalConnection()}
                  >
                    <Plus className="h-4 w-4" />
                    <span>{personalAddLabel}</span>
                  </Button>
                ) : null
              }
              canReauthenticate={canReauthenticate}
              getReauthTooltip={getReauthTooltip}
              onReauthenticate={handleReauthenticate}
              onUninstall={setUninstallTarget}
              isDeleting={deleteMcpServerMutation.isPending}
            />
          ) : null}

          {!personalOnly &&
            !isMemberView &&
            catalogItem?.serverType === "remote" && (
              <AgentConnectionsSection
                item={catalogItem}
                connections={allServers}
              />
            )}

          {ownDesktopRowOnly && catalogItem ? (
            <OwnDesktopComputerRow
              line={ownDesktopComputerLine({
                name: catalogItem.name,
                installation: split.myPersonalServer
                  ? {
                      ready:
                        split.myPersonalServer.localInstallationStatus ===
                        "success",
                    }
                  : null,
                canAdd: !desktopNotSetUp,
                viewerDeviceName,
                hasComputer: viewerHasComputer,
              })}
              onAdd={
                canAddPersonal
                  ? () => {
                      onClose();
                      onAddPersonalConnection?.();
                    }
                  : undefined
              }
              onRemove={() => {
                if (split.myPersonalServer) {
                  setUninstallTarget(split.myPersonalServer);
                }
              }}
              onEditArguments={
                editDesktopArguments && split.myPersonalServer
                  ? () => setArgumentsTarget(split.myPersonalServer ?? null)
                  : undefined
              }
              isAdding={isInstalling}
              isRemoving={deleteMcpServerMutation.isPending}
            />
          ) : null}

          {showConnectionsTable && (
            <ConnectionsTable
              noun={personalCopy.noun}
              personal={
                showPersonalGroup
                  ? {
                      title: personalCopy.title,
                      description: personalCopy.description,
                      emptyText: personalCopy.emptyText,
                      rows: personalRows,
                      testId: E2eTestId.ManageCredentialsDialogTable,
                      add:
                        canAddPersonal && !desktopNotSetUp ? (
                          <GroupAddButton
                            disabled={isInstalling}
                            onClick={() => {
                              onClose();
                              onAddPersonalConnection?.();
                            }}
                          >
                            {personalAddLabel}
                          </GroupAddButton>
                        ) : null,
                    }
                  : null
              }
              shared={
                showSharedGroup
                  ? {
                      title: isLocalServer
                        ? "Shared installations"
                        : "Service accounts",
                      description: isLocalServer
                        ? installationCopy.shared
                        : "Static credentials intentionally shared with a team or organization.",
                      emptyText: isLocalServer
                        ? "No shared installations yet."
                        : "No service accounts yet.",
                      rows: serviceAccountRows,
                      testId: E2eTestId.ManageServiceAccountsTable,
                      add: canAddServiceAccount ? (
                        <GroupAddButton
                          disabled={isInstalling}
                          testId={
                            E2eTestId.ManageCredentialsAddServiceAccountButton
                          }
                          onClick={() => setServiceAccountDialogOpen(true)}
                        >
                          {isLocalServer
                            ? "Add shared installation"
                            : "Add service account"}
                        </GroupAddButton>
                      ) : null,
                    }
                  : null
              }
              {...rowProps}
            />
          )}
        </div>
      )}

      {bulkRemoval && (
        <BulkRemoveConnectionsDialog
          open
          onClose={() => setBulkRemoval(null)}
          connections={bulkRemoval.connections}
          copy={{
            ...(personalCopy.noun === "installation"
              ? UNINSTALL_COPY
              : REVOKE_COPY),
            noun: personalCopy.noun,
          }}
          onRemoved={() => {
            bulkRemoval.onDone();
            setBulkRemoval(null);
          }}
        />
      )}

      <AddServiceAccountDialog
        open={serviceAccountDialogOpen}
        onOpenChange={setServiceAccountDialogOpen}
        availableTeams={canAddTeam ? split.availableTeamsForShared : []}
        canAddOrg={canAddOrg}
        resourceKind={isLocalServer ? "installation" : "service-account"}
        onConfirm={(target) => {
          onClose();
          if (target.type === "org") {
            onAddOrgConnection?.();
          } else {
            onAddSharedConnection?.(target.teamId);
          }
        }}
      />

      <UninstallServerDialog
        open={!!uninstallTarget}
        onClose={() => setUninstallTarget(null)}
        installs={
          uninstallTarget
            ? [
                {
                  server: {
                    id: uninstallTarget.id,
                    name: uninstallTarget.name,
                    catalogName: uninstallTarget.catalogName,
                    scope: uninstallTarget.scope,
                    teamId: uninstallTarget.teamId,
                    serverType: uninstallTarget.serverType,
                    ownedByViewer: uninstallTarget.ownerId === currentUserId,
                    ownerEmail: uninstallTarget.ownerEmail,
                  },
                },
              ]
            : []
        }
      />

      {argumentsTarget && catalogItem && desktopCommand !== null ? (
        <DesktopMcpArgumentsDialog
          key={argumentsTarget.id}
          name={catalogItem.name}
          command={desktopCommand}
          server={argumentsTarget}
          onClose={() => setArgumentsTarget(null)}
          onSaved={() => {
            // The device starts the server again: the Connect dialog
            // follows it until its tools are read.
            setFollowServerId(argumentsTarget.id);
            setArgumentsTarget(null);
          }}
        />
      ) : null}

      {followServerId && catalogItem ? (
        <DesktopMcpInstallDialog
          isOpen
          onClose={() => setFollowServerId(null)}
          // Follows the installation the arguments were saved for; it adds
          // none.
          onAdd={async () => null}
          catalogItem={catalogItem}
          isAdding={false}
          followServerId={followServerId}
        />
      ) : null}

      {!hideHeader && (
        <DialogStickyFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogStickyFooter>
      )}
    </>
  );
}

type ServerEntry = NonNullable<
  ReturnType<typeof useMcpServers>["data"]
>[number];

type ConnectionRow = { server: ServerEntry; isYou: boolean };

interface RowRenderProps {
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
  canonicalStateByPod: Map<string, string>;
  getCredentialOwnerName: (s: ServerEntry) => string;
  canReauthenticate: (s: ServerEntry) => boolean;
  getReauthTooltip: (s: ServerEntry) => string;
  canRevoke: (s: ServerEntry) => boolean;
  getRevokeTooltip: (s: ServerEntry) => string;
  handleReauthenticate: (s: ServerEntry) => void;
  handleRevoke: (s: ServerEntry) => void;
  isDeleting: boolean;
  onOpenPodLogs?: (serverId: string) => void;
  /** The Pod column, for those who manage installations. */
  showInfrastructure: boolean;
  /**
   * A desktop MCP server: each row is the server on one user's computer.
   * Only the viewer's own computer has a name here.
   */
  desktop: {
    viewerDeviceName: string | null;
    /** Whether the viewer has a computer; undefined while not known. */
    viewerHasComputer: boolean | "checking" | undefined;
    /**
     * Opens the arguments of the viewer's own installation; null for an
     * item with no command, which takes none.
     */
    onEditArguments: ((s: ServerEntry) => void) | null;
  } | null;
}

interface ConnectionGroup {
  title: string;
  description: string;
  emptyText: string;
  rows: ConnectionRow[];
  testId: string;
  /** The group's add action, at the right of its header row. */
  add: React.ReactNode;
}

/**
 * Every credential in one table: a group per kind (personal, then shared),
 * each opened by a header row that names it and holds its add action. Scope
 * reads from the avatar, so there is no scope column, and the date and creator
 * share a meta line under the owner.
 *
 * Rows the viewer may remove carry a checkbox, and ticking any shows the bulk
 * actions above the table. A long list also gets count tiles that narrow it by
 * kind and a search by owner in the table's header, and shows each group a
 * page at a time.
 */
function ConnectionsTable({
  noun,
  personal,
  shared,
  ...rowProps
}: {
  noun: "credential" | "installation" | "device";
  personal: ConnectionGroup | null;
  shared: ConnectionGroup | null;
} & RowRenderProps) {
  const { isDocker } = useOrchestrator();
  const [filter, setFilter] = useState<ConnectionFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmingRemoval, setConfirmingRemoval] = useState(false);
  const [shownByGroup, setShownByGroup] = useState<Record<string, number>>({});

  const groups = [personal, shared].filter(
    (group): group is ConnectionGroup => group !== null,
  );
  const allRows = groups.flatMap((group) => group.rows);
  const showPod =
    rowProps.showInfrastructure &&
    allRows.some((row) => rowProps.deploymentStatuses[row.server.id]);
  const needSignIn = allRows.filter((row) => row.server.oauthRefreshError);
  const grouped = groups.length > 1;

  const describe = (
    row: ConnectionRow,
    group: ConnectionGroup,
  ): FilterableConnection => ({
    owner: rowProps.getCredentialOwnerName(row.server),
    createdBy:
      resolveServerScope(row.server) === "personal"
        ? null
        : (row.server.ownerEmail ?? null),
    needsSignIn: Boolean(row.server.oauthRefreshError),
    shared: group === shared,
  });

  const showTools = allRows.length >= CONNECTION_TOOLS_FROM;
  const narrowed = showTools && (filter !== "all" || query.trim() !== "");
  const visibleGroups = groups
    .map((group) => ({
      group,
      rows: narrowed
        ? group.rows.filter((row) => {
            const connection = describe(row, group);
            return (
              matchesConnectionFilter(connection, filter) &&
              matchesConnectionSearch(connection, query)
            );
          })
        : group.rows,
    }))
    .filter(({ rows }) => !narrowed || rows.length > 0);
  const matching = visibleGroups.flatMap(({ rows }) => rows);

  // A desktop MCP server is disconnected from one person's device at a time,
  // each with its own confirmation, so its rows are not selectable.
  const canSelect = (server: ServerEntry) =>
    !rowProps.desktop && rowProps.canRevoke(server);
  const showSelection =
    allRows.filter((row) => canSelect(row.server)).length > 1;
  const selectable = matching.filter((row) => canSelect(row.server));
  const pickedHere = selectable.filter((row) =>
    selectedIds.has(row.server.id),
  ).length;
  const allPicked = selectable.length > 0 && pickedHere === selectable.length;
  // Read from the live rows, so a connection removed elsewhere drops out of
  // the selection instead of being asked for again.
  const chosen = groups.flatMap((group) =>
    group.rows
      .filter((row) => selectedIds.has(row.server.id) && canSelect(row.server))
      .map((row) => ({
        id: row.server.id,
        label: rowProps.getCredentialOwnerName(row.server),
        shared: group === shared,
      })),
  );
  const copy = noun === "installation" ? UNINSTALL_COPY : REVOKE_COPY;

  const clearSelection = () => setSelectedIds(new Set());
  const toggle = (id: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // The header checkbox takes every row that matches, not only the ones
  // shown so far.
  const toggleAll = (on: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const row of selectable) {
        if (on) next.add(row.server.id);
        else next.delete(row.server.id);
      }
      return next;
    });
  const selectAll = showSelection ? (
    <Checkbox
      aria-label={`Select all ${narrowed ? "matching " : ""}${noun}s`}
      checked={allPicked || (pickedHere > 0 && "indeterminate")}
      onCheckedChange={(value) => toggleAll(value === true)}
      disabled={selectable.length === 0}
    />
  ) : null;
  const columnCount = (showPod ? 3 : 2) + (showSelection ? 1 : 0);

  const tiles: { id: ConnectionFilter; label: string; hint: string }[] = [
    { id: "all", label: `All ${noun}s`, hint: `Every ${noun} of this server.` },
    {
      id: "needs-sign-in",
      label: "Need sign-in",
      hint: "Sign-in expired. Unusable until the owner connects again.",
    },
    ...(personal && shared
      ? [
          {
            id: "personal" as const,
            label: personal.title,
            hint: personal.description,
          },
          {
            id: "shared" as const,
            label: shared.title,
            hint: shared.description,
          },
        ]
      : []),
  ];
  const counts = countConnectionFilters(
    groups.flatMap((group) => group.rows.map((row) => describe(row, group))),
  );

  return (
    <TooltipProvider>
      <div className="space-y-2.5">
        {showTools ? (
          <div className="@container">
            <div className="grid grid-cols-2 gap-2 @lg:grid-cols-4">
              {tiles.map((tile) => {
                const on = filter === tile.id;
                return (
                  <UnstyledButton
                    key={tile.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      setFilter(tile.id);
                      clearSelection();
                    }}
                    className={cn(
                      "flex cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
                      on
                        ? "border-foreground/60 bg-muted/50"
                        : "hover:bg-muted/30",
                    )}
                  >
                    <span
                      className={cn(
                        "text-xs",
                        on ? "text-foreground" : "text-muted-foreground",
                        tile.id === "needs-sign-in" &&
                          counts[tile.id] > 0 &&
                          "text-amber-600 dark:text-amber-500",
                      )}
                    >
                      {tile.label}
                    </span>
                    <span className="text-2xl leading-7 font-semibold tracking-tight tabular-nums">
                      {counts[tile.id].toLocaleString("en-US")}
                    </span>
                    <span className="text-[11px] leading-4 text-muted-foreground">
                      {tile.hint}
                    </span>
                  </UnstyledButton>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
            <span className="font-medium tabular-nums">
              {allRows.length} {allRows.length === 1 ? noun : `${noun}s`}
            </span>
            {grouped ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {personal?.rows.length} personal
                <span className="px-1 text-muted-foreground/50">·</span>
                {shared?.rows.length} shared
              </span>
            ) : null}
            {needSignIn.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-amber-600 tabular-nums dark:text-amber-500">
                <span className="size-1.5 rounded-full bg-current" />
                {needSignIn.length} {needSignIn.length === 1 ? "needs" : "need"}{" "}
                sign-in
              </span>
            ) : null}
          </div>
        )}

        {showSelection ? (
          <BulkActionsBar
            count={chosen.length}
            noun={noun}
            onClear={clearSelection}
            compact
          >
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setConfirmingRemoval(true)}
            >
              <Trash2 className="size-4" />
              <span>{copy.action}</span>
            </Button>
          </BulkActionsBar>
        ) : null}

        <div className="@container overflow-hidden rounded-lg border">
          {showTools ? (
            <div className="flex items-center gap-3 border-b bg-muted/20 py-2 pr-3 pl-4">
              {selectAll}
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search by owner or team"
                  aria-label={`Search ${noun}s by owner or team`}
                  className="h-8 pl-8"
                />
              </div>
              <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums @md:inline">
                <span>
                  {matching.length.toLocaleString("en-US")}{" "}
                  {matching.length === 1 ? noun : `${noun}s`}
                </span>
                {narrowed ? <span> match</span> : null}
              </span>
            </div>
          ) : null}
          <div
            className={cn(
              "overflow-x-auto",
              showTools && "max-h-[520px] overflow-y-auto",
            )}
          >
            {/* Only the Pod column needs a floor width; without it the owner
                cell wraps and the table fits a phone. */}
            <Table className={showPod ? "min-w-[640px]" : undefined}>
              <colgroup>
                {showSelection ? <col className="w-10" /> : null}
                <col />
                {showPod ? <col className="w-[34%]" /> : null}
                <col className="w-[104px]" />
              </colgroup>
              {/* The search header stands in for the column heads of a long
                  list; they stay for assistive technology. */}
              <TableHeader className={showTools ? "sr-only" : "bg-muted/30"}>
                <TableRow className="hover:bg-transparent">
                  {showSelection ? (
                    <TableHead className="h-8 pr-0 pl-3">
                      {showTools ? (
                        <span className="sr-only">Select</span>
                      ) : (
                        selectAll
                      )}
                    </TableHead>
                  ) : null}
                  <ColumnHead>Owner</ColumnHead>
                  {showPod ? (
                    <ColumnHead>{isDocker ? "Container" : "Pod"}</ColumnHead>
                  ) : null}
                  <ColumnHead className="pr-4 text-right md:pr-4">
                    Actions
                  </ColumnHead>
                </TableRow>
              </TableHeader>
              {visibleGroups.map(({ group, rows }) => (
                <ConnectionGroupRows
                  key={group.testId}
                  group={group}
                  rows={rows}
                  shown={shownByGroup[group.testId] ?? CONNECTION_ROWS_SHOWN}
                  onShowMore={() =>
                    setShownByGroup((current) => ({
                      ...current,
                      [group.testId]:
                        (current[group.testId] ?? CONNECTION_ROWS_SHOWN) +
                        CONNECTION_ROWS_SHOWN,
                    }))
                  }
                  showTitle={grouped}
                  showPod={showPod}
                  columnCount={columnCount}
                  selection={
                    showSelection
                      ? { selectedIds, canSelect, onToggle: toggle }
                      : null
                  }
                  {...rowProps}
                />
              ))}
              {narrowed && matching.length === 0 ? (
                <TableBody>
                  <TableRow className="hover:bg-transparent">
                    <TableCell
                      colSpan={columnCount}
                      className="h-16 text-center text-sm text-muted-foreground"
                    >
                      No {noun}s match.
                    </TableCell>
                  </TableRow>
                </TableBody>
              ) : null}
            </Table>
          </div>
        </div>
      </div>

      <BulkRemoveConnectionsDialog
        open={confirmingRemoval}
        onClose={() => setConfirmingRemoval(false)}
        connections={chosen}
        copy={{ ...copy, noun }}
        onRemoved={() => {
          setConfirmingRemoval(false);
          clearSelection();
        }}
      />
    </TooltipProvider>
  );
}

/** A list this long gets the count tiles and the search in its header. */
const CONNECTION_TOOLS_FROM = 10;
/** How many rows of a group are shown before "Show more". */
const CONNECTION_ROWS_SHOWN = 50;

const REVOKE_COPY: Omit<BulkRemoveCopy, "noun"> = {
  action: "Revoke",
  verb: "Revoked",
  failureVerb: "revoke",
  consequence:
    "Agents that sign in with these credentials lose access to this server's tools until their owner connects again.",
  sharedNoun: "service account",
};

const UNINSTALL_COPY: Omit<BulkRemoveCopy, "noun"> = {
  action: "Uninstall",
  verb: "Uninstalled",
  failureVerb: "uninstall",
  failureParticiple: "uninstalled",
  consequence:
    "Agents that use these installations lose access to this server's tools until it is installed again.",
  sharedNoun: "shared installation",
};

/** Ticking rows for the bulk actions; null when nothing can be selected. */
interface RowSelection {
  selectedIds: ReadonlySet<string>;
  canSelect: (server: ServerEntry) => boolean;
  onToggle: (serverId: string) => void;
}

/** A link-weight add action for a group's header row. */
function GroupAddButton({
  children,
  onClick,
  disabled,
  testId,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
      className="-mr-1.5 h-6 shrink-0 gap-1 px-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
    >
      <Plus className="size-3.5" />
      {children}
    </Button>
  );
}

function ColumnHead({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <TableHead
      className={cn(
        "h-8 text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase",
        className,
      )}
    >
      {children}
    </TableHead>
  );
}

function ConnectionGroupRows({
  group,
  rows,
  shown,
  onShowMore,
  showTitle,
  showPod,
  columnCount,
  selection,
  ...rowProps
}: {
  group: ConnectionGroup;
  /** The group's rows that pass the filters. */
  rows: ConnectionRow[];
  /** How many of them are rendered. */
  shown: number;
  onShowMore: () => void;
  /** False when the group is the only one: the section title names it. */
  showTitle: boolean;
  showPod: boolean;
  columnCount: number;
  selection: RowSelection | null;
} & RowRenderProps) {
  const hidden = Math.max(0, rows.length - shown);
  return (
    <TableBody
      data-testid={group.testId}
      className="border-b last:border-b-0 [&_tr:last-child]:border-0"
    >
      {showTitle || group.add ? (
        <TableRow className="border-b bg-muted/20 hover:bg-muted/20">
          <TableCell colSpan={columnCount} className="h-8 py-0">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                {showTitle ? (
                  <>
                    <span className="shrink-0 text-xs font-medium">
                      {group.title}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {rows.length}
                    </span>
                  </>
                ) : null}
                <span
                  className="min-w-0 truncate text-xs text-muted-foreground max-sm:hidden"
                  title={group.description}
                >
                  {group.description}
                </span>
              </div>
              {group.add}
            </div>
          </TableCell>
        </TableRow>
      ) : null}
      {rows.length === 0 ? (
        <TableRow className="hover:bg-transparent">
          <TableCell
            colSpan={columnCount}
            className="h-11 py-0 text-sm text-muted-foreground"
          >
            {group.emptyText}
          </TableCell>
        </TableRow>
      ) : (
        rows
          .slice(0, shown)
          .map((row) => (
            <ConnectionTableRow
              key={row.server.id}
              row={row}
              showPod={showPod}
              selection={selection}
              {...rowProps}
            />
          ))
      )}
      {hidden > 0 ? (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={columnCount} className="h-11 py-0 text-center">
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={onShowMore}
            >
              Show {Math.min(CONNECTION_ROWS_SHOWN, hidden)} more of{" "}
              {hidden.toLocaleString("en-US")}
            </Button>
          </TableCell>
        </TableRow>
      ) : null}
    </TableBody>
  );
}

function ConnectionTableRow({
  row: { server, isYou },
  showPod,
  selection,
  deploymentStatuses,
  canonicalStateByPod,
  getCredentialOwnerName,
  canReauthenticate,
  getReauthTooltip,
  canRevoke,
  getRevokeTooltip,
  handleReauthenticate,
  handleRevoke,
  isDeleting,
  onOpenPodLogs,
  desktop,
}: {
  row: ConnectionRow;
  showPod: boolean;
  selection: RowSelection | null;
} & RowRenderProps) {
  const owner = getCredentialOwnerName(server);
  const selected = selection?.selectedIds.has(server.id) ?? false;
  const selectable = selection?.canSelect(server) ?? false;
  const scope = resolveServerScope(server);
  const needsSignIn = Boolean(server.oauthRefreshError);
  const createdBy = scope !== "personal" ? (server.ownerEmail ?? null) : null;

  const actions: TableRowAction[] = [];
  if (needsSignIn) {
    actions.push({
      icon: <RefreshCw className="size-4" />,
      label: "Re-authenticate",
      onClick: () => handleReauthenticate(server),
      disabled: !canReauthenticate(server),
      disabledTooltip: getReauthTooltip(server),
    });
  }
  // Only the user who connected it sets what runs on their device.
  const editArguments = isYou ? desktop?.onEditArguments : null;
  if (editArguments) {
    actions.push({
      icon: <Pencil className="size-4" />,
      label: "Edit arguments",
      onClick: () => editArguments(server),
    });
  }
  actions.push({
    icon: <Trash2 className="size-4" />,
    label: desktop
      ? isYou
        ? DESKTOP_MCP_COPY.remove
        : DESKTOP_MCP_COPY.removeTheirs
      : "Revoke",
    variant: "destructive",
    onClick: () => handleRevoke(server),
    disabled: isDeleting || !canRevoke(server),
    disabledTooltip: canRevoke(server)
      ? undefined
      : desktop
        ? "Only the person who connected it can disconnect it from their device"
        : getRevokeTooltip(server),
    testId: isYou
      ? `${E2eTestId.RevokeCredentialButton}-personal`
      : `${E2eTestId.RevokeCredentialButton}-${owner}`,
  });

  // The mark sits on the row's leading edge, whichever cell that is.
  const signInMark = needsSignIn ? (
    <span
      aria-hidden
      className="absolute inset-y-0 left-0 w-0.5 bg-amber-500"
    />
  ) : null;

  return (
    <TableRow
      data-testid={E2eTestId.CredentialRow}
      data-server-id={server.id}
      data-state={selected ? "selected" : undefined}
      className={cn("h-11", needsSignIn && !selected && "bg-amber-500/[0.04]")}
    >
      {selection ? (
        <TableCell className="relative py-0 pr-0 pl-3">
          {signInMark}
          <Checkbox
            aria-label={`Select ${owner}`}
            checked={selected}
            disabled={!selectable}
            onCheckedChange={() => selection.onToggle(server.id)}
          />
        </TableCell>
      ) : null}
      <TableCell className="relative py-1.5">
        {selection ? null : signInMark}
        <div className="flex min-w-0 items-center gap-2.5">
          <ScopeAvatar owner={owner} server={server} />
          <div className="min-w-0 flex-1 leading-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1">
              <span
                className="min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]"
                data-testid={E2eTestId.CredentialOwner}
              >
                {owner}
              </span>
              {isYou ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  (you)
                </span>
              ) : null}
            </div>
            <ConnectionMeta
              createdAt={server.createdAt}
              createdBy={createdBy}
              needsSignIn={needsSignIn}
              desktopState={
                desktop
                  ? desktopRowState({
                      isYou,
                      // With no computer of their own the viewer's server
                      // waits, whatever was read from one before; while
                      // their devices are read it is not claimed ready.
                      ready:
                        server.localInstallationStatus === "success" &&
                        !(
                          isYou &&
                          (desktop.viewerHasComputer === false ||
                            desktop.viewerHasComputer === "checking")
                        ),
                      viewerDeviceName: desktop.viewerDeviceName,
                    })
                  : null
              }
            />
          </div>
        </div>
      </TableCell>
      {showPod ? (
        <TableCell className="max-w-[260px] py-0">
          <PodCell
            server={server}
            deploymentStatuses={deploymentStatuses}
            canonicalStateByPod={canonicalStateByPod}
            onOpenPodLogs={onOpenPodLogs}
          />
        </TableCell>
      ) : null}
      <TableCell className="py-0 pr-4 md:pr-4">
        <div className="flex justify-end">
          <TableRowActions actions={actions} itemName={owner} />
        </div>
      </TableCell>
    </TableRow>
  );
}

function PodCell({
  server,
  deploymentStatuses,
  canonicalStateByPod,
  onOpenPodLogs,
}: {
  server: ServerEntry;
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
  canonicalStateByPod: Map<string, string>;
  onOpenPodLogs?: (serverId: string) => void;
}) {
  const { isDocker } = useOrchestrator();
  const status = deploymentStatuses[server.id];
  if (!status) {
    return <span className="text-muted-foreground">—</span>;
  }
  const podName = status.podName;
  const effectiveState = resolveDeploymentState(status, canonicalStateByPod);
  const dot = <DeploymentStatusDot state={effectiveState} />;
  if (!podName) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // An idle-scaled deployment has no pod BY DESIGN — naming
    // its state beats a placeholder that reads like telemetry
    // went missing.
    // SPDX-SnippetEnd
    return (
      <div className="flex items-center gap-1.5 text-sm text-muted-foreground italic">
        {dot}
        <span>
          {
            /* SPDX-SnippetBegin */
            /* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */
            /* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */
            effectiveState === "hibernated" || effectiveState === "waking"
              ? getDeploymentLabel(effectiveState)
              : /* SPDX-SnippetEnd */ `${isDocker ? "Container" : "Pod"} not reported yet`
          }
        </span>
      </div>
    );
  }
  return (
    <UnstyledButton
      type="button"
      onClick={() => onOpenPodLogs?.(server.id)}
      className="flex w-full items-center gap-1.5 text-sm hover:underline cursor-pointer font-mono min-w-0"
    >
      {dot}
      <span className="truncate min-w-0 flex-1 text-left">{podName}</span>
    </UnstyledButton>
  );
}

/** "Sign-in expired · Added 4 days ago · by mark@example.com", wrapping as needed. */
function ConnectionMeta({
  createdAt,
  createdBy,
  needsSignIn,
  desktopState,
}: {
  createdAt: string;
  createdBy: string | null;
  needsSignIn: boolean;
  /** Where a desktop MCP server stands on that user's computer. */
  desktopState: string | null;
}) {
  const created = new Date(createdAt);
  const dot = <span className="px-1 text-muted-foreground/50">·</span>;
  return (
    <div className="flex min-w-0 flex-wrap items-baseline text-[11px] text-muted-foreground tabular-nums">
      {desktopState ? (
        <>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {desktopState}
          </span>
          {dot}
        </>
      ) : null}
      {needsSignIn ? (
        <>
          <span className="font-medium text-amber-600 dark:text-amber-500">
            Needs re-authentication
          </span>
          {dot}
        </>
      ) : null}
      <span className="whitespace-nowrap" title={format(created, "PPpp")}>
        Added{" "}
        {formatRelativeTimeFromNow(created, { strict: true, neverLabel: "—" })}
      </span>
      {createdBy ? (
        <>
          {dot}
          <span
            className="min-w-0 [overflow-wrap:anywhere]"
            title={`Created by ${createdBy}`}
          >
            by <span className="font-mono">{createdBy}</span>
          </span>
        </>
      ) : null}
    </div>
  );
}

/**
 * Scope without a column: a round initials avatar is a person; a square tile
 * with a glyph is a team or the whole organization.
 */
function ScopeAvatar({
  owner,
  server,
}: {
  owner: string;
  server: ServerEntry;
}) {
  const scope = resolveServerScope(server);
  const shared = scope !== "personal";
  const teamName = server.teamDetails?.name;
  const label =
    scope === "personal"
      ? "Personal credential"
      : scope === "team"
        ? `Team service account${teamName ? ` — ${teamName}` : ""}`
        : "Organization service account";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label} className="shrink-0 cursor-default">
          <Avatar className={cn("size-7", shared && "rounded-md")}>
            <AvatarFallback
              className={cn(
                "text-[10px] font-medium text-muted-foreground",
                shared && "rounded-md border bg-background",
              )}
            >
              {scope === "team" ? (
                <Users className="size-3.5" />
              ) : scope === "org" ? (
                <Building2 className="size-3.5" />
              ) : (
                initialsOf(owner)
              )}
            </AvatarFallback>
          </Avatar>
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The viewer's own installation or connection of a server shared with nobody
 * else, as one line: its state and date with its actions, or "Not installed"
 * with the install action.
 */
function OwnConnectionRow({
  server,
  isLocalServer,
  deploymentState,
  installAction,
  canReauthenticate,
  getReauthTooltip,
  onReauthenticate,
  onUninstall,
  isDeleting,
}: {
  server: ServerEntry | null;
  isLocalServer: boolean;
  /** The pod's reported state; null when none has been reported. */
  deploymentState: DeploymentState | null;
  installAction: React.ReactNode;
  canReauthenticate: (s: ServerEntry) => boolean;
  getReauthTooltip: (s: ServerEntry) => string;
  onReauthenticate: (s: ServerEntry) => void;
  onUninstall: (s: ServerEntry) => void;
  isDeleting: boolean;
}) {
  if (!server) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3">
        <span className="text-sm text-muted-foreground">
          {isLocalServer ? "Not installed" : "Not connected"}
        </span>
        {installAction}
      </div>
    );
  }

  const createdAt = new Date(server.createdAt);
  // A status of its own only when it says more than the date line does: the
  // pod's state, or a rejected token.
  const statusLabel = server.oauthRefreshError
    ? "Needs re-authentication"
    : isLocalServer && deploymentState
      ? getDeploymentLabel(deploymentState)
      : null;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
      data-testid={E2eTestId.CredentialRow}
      data-server-id={server.id}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm">
        {statusLabel ? (
          <>
            {isLocalServer && deploymentState && !server.oauthRefreshError ? (
              <DeploymentStatusDot state={deploymentState} />
            ) : null}
            <span className="font-medium">{statusLabel}</span>
          </>
        ) : null}
        <span
          className={cn(
            "whitespace-nowrap",
            statusLabel && "text-muted-foreground",
          )}
          title={format(createdAt, "PPpp")}
        >
          {`${isLocalServer ? "Installed" : "Connected"} ${format(createdAt, "PP")}`}
        </span>
      </div>
      <div className="flex items-center gap-2">
        {server.oauthRefreshError && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <Button
                    onClick={() => onReauthenticate(server)}
                    disabled={!canReauthenticate(server)}
                    size="sm"
                    variant="outline"
                  >
                    <RefreshCw className="h-4 w-4" />
                    Re-authenticate
                  </Button>
                </span>
              </TooltipTrigger>
              {!canReauthenticate(server) && (
                <TooltipContent>{getReauthTooltip(server)}</TooltipContent>
              )}
            </Tooltip>
          </TooltipProvider>
        )}
        <Button
          onClick={() => onUninstall(server)}
          disabled={isDeleting}
          size="sm"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          data-testid={`${E2eTestId.RevokeCredentialButton}-personal`}
        >
          <Trash className="h-4 w-4" />
          Uninstall
        </Button>
      </div>
    </div>
  );
}

/**
 * The Computers section as a member sees it: their own computer, in one line
 * with the one action it has. See {@link ownDesktopComputerLine}.
 */
function OwnDesktopComputerRow({
  line,
  onAdd,
  onRemove,
  onEditArguments,
  isAdding,
  isRemoving,
}: {
  line: { text: string; action: "add" | "remove" | null };
  /** Undefined when the viewer may not add it. */
  onAdd?: () => void;
  onRemove: () => void;
  /** Undefined for an item with no command: it takes no arguments. */
  onEditArguments?: () => void;
  isAdding: boolean;
  isRemoving: boolean;
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
      data-testid={E2eTestId.CredentialRow}
    >
      <span className="inline-flex min-w-0 items-center gap-2 text-sm">
        <Laptop
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
        <span
          key={line.text}
          className={cn(
            "min-w-0 [overflow-wrap:anywhere]",
            line.action !== "remove" && "text-muted-foreground",
          )}
        >
          {line.text}
        </span>
      </span>
      {line.action === "add" && onAdd ? (
        <Button variant="outline" size="sm" disabled={isAdding} onClick={onAdd}>
          <Laptop className="h-4 w-4" />
          <span>
            {isAdding ? DESKTOP_MCP_COPY.adding : DESKTOP_MCP_COPY.add}
          </span>
        </Button>
      ) : null}
      {line.action === "remove" ? (
        <div className="flex flex-wrap items-center gap-1">
          {onEditArguments ? (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground"
              onClick={onEditArguments}
            >
              <Pencil className="h-4 w-4" />
              <span>Edit arguments</span>
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground"
            disabled={isRemoving}
            onClick={onRemove}
            data-testid={`${E2eTestId.RevokeCredentialButton}-personal`}
          >
            <Trash className="h-4 w-4" />
            <span>{DESKTOP_MCP_COPY.remove}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The state a pod's dot and label show. Multi-tenant rows share one pod, so
 * the canonical state wins; pods that never needed creating count as running.
 */
function resolveDeploymentState(
  status: McpDeploymentStatusEntry,
  canonicalStateByPod: Map<string, string>,
): DeploymentState {
  const state =
    (status.podName && canonicalStateByPod.get(status.podName)) || status.state;
  return (
    state === "not_created" || state === "succeeded" ? "running" : state
  ) as DeploymentState;
}

// `scope` is nullable on rows created before it existed; a team id implies a
// team connection, and everything else without a scope is personal.
function resolveServerScope(server: ServerEntry): "personal" | "team" | "org" {
  return server.scope ?? (server.teamId ? "team" : "personal");
}

// Multi-tenant catalogs alias one pod across N caller rows. Each row's
// K8sDeployment instance tracks its own state independently, so the row that
// didn't observe the pod first stays "pending" while the other goes "failed".
// Pick a canonical state per podName (across every connection for the catalog,
// so the personal and service-account tables agree) so all rows match.
function computeCanonicalStateByPod(
  servers: ServerEntry[],
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>,
): Map<string, string> {
  const canonicalStateByPod = new Map<string, string>();
  for (const server of servers) {
    const entry = deploymentStatuses[server.id];
    if (!entry?.podName) continue;
    const current = canonicalStateByPod.get(entry.podName);
    if (
      !current ||
      (STATE_PRIORITY[entry.state] ?? 0) > (STATE_PRIORITY[current] ?? 0)
    ) {
      canonicalStateByPod.set(entry.podName, entry.state);
    }
  }
  return canonicalStateByPod;
}

// The catalog-level "default credential" setting as one settings row: a title
// and description, and a value button that opens a searchable picker — "each
// caller's own account" first, then the service accounts by team and
// organization. It governs every tool assignment that resolves credentials at
// call time — Auto mode always, and Custom-mode assignments unless a specific
// connection is pinned on the assignment itself. NULL (default) = agents act
// on behalf of whoever is calling, using that person's own connection; an
// mcp_servers.id = agents always use that one connection. Saves on choice;
// gated by the same authorization as editing the catalog item.
function AgentConnectionsSection({
  item,
  connections,
}: {
  item: Pick<
    archestraApiTypes.GetInternalMcpCatalogResponses["200"][number],
    "id" | "effectiveActions" | "dynamicConnectionMcpServerId"
  >;
  connections: NonNullable<ReturnType<typeof useMcpServers>["data"]>;
}) {
  const {
    canModify,
    isSaving,
    teamAccounts,
    orgAccounts,
    pinnedId,
    pinned,
    pinUnresolved,
    choose: save,
  } = useAgentAccount({ item, connections });
  const [open, setOpen] = useState(false);
  const choose = (value: string | null) => {
    setOpen(false);
    save(value);
  };

  return (
    // Stacks by the width it is given, not the window's: the section sits
    // beside its own title column, so a wide window can still be narrow here.
    <div className="@container space-y-2">
      <div className="flex flex-col gap-3 @lg:flex-row @lg:items-center @lg:justify-between @lg:gap-6">
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-sm font-medium">Agents connect with</h4>
          <p className="text-xs text-muted-foreground">
            The account agents sign in as when they call this server&apos;s
            tools.{" "}
            <ExternalDocsLink
              href={getDocsUrl(
                DocsPage.McpAuthentication,
                "resolve-at-call-time",
              )}
              className="underline underline-offset-2 hover:text-foreground"
              showIcon={false}
            >
              Learn more
            </ExternalDocsLink>
          </p>
        </div>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              role="combobox"
              aria-expanded={open}
              aria-label="Account agents connect with"
              disabled={!canModify || isSaving}
              className={cn(
                "w-full shrink-0 justify-between gap-2 font-normal @lg:w-64",
                pinUnresolved &&
                  "border-amber-500/50 text-amber-700 dark:text-amber-400",
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                {pinUnresolved ? (
                  <AlertTriangle className="size-3.5 shrink-0" />
                ) : pinned ? (
                  <ScopeGlyph server={pinned} />
                ) : (
                  <UserRound className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">
                  {pinUnresolved
                    ? "Removed account"
                    : pinned
                      ? connectionAccountLabel(pinned)
                      : "Each caller's own account"}
                </span>
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 p-0">
            <Command>
              <CommandInput placeholder="Search service accounts…" />
              <CommandList className="max-h-[320px]">
                <CommandGroup>
                  <CommandItem
                    value="__caller__"
                    forceMount
                    onSelect={() => choose(null)}
                    className="items-start gap-2.5 py-2"
                  >
                    <OptionGlyph>
                      <UserRound className="size-3.5" />
                    </OptionGlyph>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="font-medium">
                          Each caller&apos;s own account
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          Recommended
                        </span>
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        Falls back to a team or organization account
                      </span>
                    </span>
                    <SelectedMark on={!pinnedId} />
                  </CommandItem>
                </CommandGroup>
                <CommandSeparator alwaysRender />
                {teamAccounts.length + orgAccounts.length === 0 ? (
                  <p className="px-3 py-3 text-xs text-muted-foreground">
                    No service accounts yet. Add one to have every caller use
                    it.
                  </p>
                ) : (
                  <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">
                    No matching service account.
                  </CommandEmpty>
                )}
                {[
                  { heading: "Teams", accounts: teamAccounts },
                  { heading: "Organization", accounts: orgAccounts },
                ].map(({ heading, accounts }) =>
                  accounts.length > 0 ? (
                    <CommandGroup key={heading} heading={heading}>
                      {accounts.map((connection) => (
                        <CommandItem
                          key={connection.id}
                          value={`${connectionAccountLabel(connection)} ${connection.id}`}
                          onSelect={() => choose(connection.id)}
                        >
                          <OptionGlyph>
                            <ScopeGlyph server={connection} />
                          </OptionGlyph>
                          <span className="min-w-0 flex-1 truncate">
                            {connectionAccountLabel(connection)}
                          </span>
                          {connection.oauthRefreshError ? (
                            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-600 dark:text-amber-500">
                              <span className="size-1.5 rounded-full bg-current" />
                              Sign-in expired
                            </span>
                          ) : null}
                          <SelectedMark on={pinnedId === connection.id} />
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  ) : null,
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      </div>
      {pinUnresolved ? (
        <p className="flex items-center gap-1.5 text-xs text-amber-600 @lg:justify-end dark:text-amber-500">
          <AlertTriangle className="size-3.5 shrink-0" />
          The selected account was removed. Callers use their own until you
          choose another.
        </p>
      ) : null}
    </div>
  );
}

/** Which account agents sign in as, and the choices for it. */
function useAgentAccount({
  item,
  connections,
}: Parameters<typeof AgentConnectionsSection>[0]) {
  const { canModify } = useCanModifyCatalogItem(item);
  const updateMutation = useUpdateInternalMcpCatalogItem();
  const teamAccounts = connections.filter(
    (connection) => resolveServerScope(connection) === "team",
  );
  const orgAccounts = connections.filter(
    (connection) => resolveServerScope(connection) === "org",
  );
  const pinnedId = item.dynamicConnectionMcpServerId ?? null;
  const pinned = pinnedId
    ? [...teamAccounts, ...orgAccounts].find(
        (connection) => connection.id === pinnedId,
      )
    : undefined;
  const pinUnresolved = Boolean(pinnedId) && !pinned;

  const choose = (value: string | null) => {
    if (value === pinnedId) return;
    updateMutation.mutate({
      id: item.id,
      data: { dynamicConnectionMcpServerId: value },
    });
  };

  return {
    canModify,
    isSaving: updateMutation.isPending,
    teamAccounts,
    orgAccounts,
    pinnedId,
    pinned,
    pinUnresolved,
    choose,
  };
}

/**
 * The same choice as a row of the kit's list. With no shared account there is
 * nothing to choose, so the row is not there.
 */
function AgentAccountRow(props: Parameters<typeof useAgentAccount>[0]) {
  const {
    canModify,
    isSaving,
    teamAccounts,
    orgAccounts,
    pinnedId,
    pinUnresolved,
    choose,
  } = useAgentAccount(props);
  const accounts = [...teamAccounts, ...orgAccounts];
  if (accounts.length === 0 && !pinnedId) return null;
  return (
    <RowListItem
      wrap
      icon={<Bot aria-hidden />}
      title="Agents sign in as"
      description={
        pinUnresolved ? (
          <span className="text-warning">
            The chosen account was removed. Each person&apos;s own is used.
          </span>
        ) : undefined
      }
      trailing={
        <KitSelect
          // Reads as its value until pointed at, like the access levels.
          className={cn(
            "w-auto max-w-full min-w-32 border-transparent bg-transparent px-2 shadow-none hover:bg-muted dark:bg-transparent",
            ROW_SELECT_CLASS,
          )}
          aria-label="Account agents sign in as"
          disabled={!canModify || isSaving}
          value={pinUnresolved ? null : (pinnedId ?? OWN_ACCOUNT)}
          placeholder="Removed account"
          onValueChange={(value) =>
            choose(value === OWN_ACCOUNT ? null : value)
          }
          options={[
            {
              value: OWN_ACCOUNT,
              label: "Each person's own account",
              description: "Falls back to a team or organization account",
            },
            ...accounts.map((connection) => ({
              value: connection.id,
              label: connectionAccountLabel(connection),
              group:
                resolveServerScope(connection) === "team"
                  ? "Teams"
                  : "Organization",
              badge: connection.oauthRefreshError
                ? "Sign-in expired"
                : undefined,
            })),
          ]}
        />
      }
    />
  );
}

const OWN_ACCOUNT = "__caller__";

function deploymentChip(state: DeploymentState) {
  const tone = (
    {
      running: "success",
      pending: "warning",
      failed: "destructive",
      degraded: "warning",
      hibernated: "neutral",
      waking: "info",
    } as const
  )[state];
  return { label: getDeploymentLabel(state), tone };
}

function connectionAccountLabel(connection: ServerEntry) {
  return resolveServerScope(connection) === "team"
    ? (connection.teamDetails?.name ?? "Unknown team")
    : "Organization account";
}

function ScopeGlyph({ server }: { server: ServerEntry }) {
  return resolveServerScope(server) === "team" ? (
    <Users className="size-3.5 shrink-0 text-muted-foreground" />
  ) : (
    <Building2 className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

function OptionGlyph({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
      {children}
    </span>
  );
}

function SelectedMark({ on }: { on: boolean }) {
  return (
    <Check
      className={cn(
        "ml-auto size-4 shrink-0",
        on ? "opacity-100" : "opacity-0",
      )}
    />
  );
}

function initialsOf(name: string) {
  const local = name.split("@")[0] ?? name;
  const parts = local.split(/[\s._-]+/).filter(Boolean);
  const letters =
    parts.length > 1
      ? `${parts[0][0]}${parts[1][0]}`
      : (parts[0]?.slice(0, 1) ?? "?");
  return letters.toUpperCase();
}
