"use client";

import {
  isPlaywrightCatalogItem,
  type McpDeploymentStatusEntry,
} from "@archestra/shared";
import type {
  ColumnDef,
  OnChangeFn,
  RowSelectionState,
} from "@tanstack/react-table";
import {
  Bell,
  BellOff,
  FileSearch,
  KeyRound,
  Laptop,
  Loader2,
  MessageSquare,
  Pencil,
  RefreshCw,
  Route,
  Trash2,
  Users,
} from "lucide-react";
import { memo, useState } from "react";
import { RowClickShield } from "@/components/agent-pages/row-click-shield";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { OpenAppaIcon } from "@/components/openappa-icon";
import type { TableRowAction } from "@/components/table-row-actions";
import { TableRowActions } from "@/components/table-row-actions";
import { Badge } from "@/components/ui/badge";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { DataTable } from "@/components/ui/data-table";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import type { BulkRangeSelectionController } from "@/lib/bulk-range-selection";
import { useFeature } from "@/lib/config/config.query";
import { typeRole } from "@/lib/design/type-scale";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { DESKTOP_MCP_COPY } from "@/lib/mcp/desktop-mcp";
import { useReinstallInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import {
  canFixInstall,
  canReinstallInstall,
  facetIssues,
  type McpServerAttentionFacet,
  type McpServerIssue,
  statusIssueOf,
} from "@/lib/mcp/mcp-server-issues";
import {
  type McpDeploymentFeedState,
  useRestoreMcpServerAlerts,
} from "@/lib/mcp/mcp-server.query";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { useCanModifyCatalogItem } from "./catalog-edit-access";
import { shouldShowMcpCardChatButton } from "./chat-button-visibility";
import {
  computeDeploymentStatusSummary,
  DeploymentStatusIconDot,
  type DeploymentStatusSummary,
} from "./deployment-status";
import {
  type DesktopMcpInstallState,
  desktopAddAction,
} from "./desktop-mcp-install";
import {
  DesktopMcpNoDeviceStatus,
  DesktopMcpWaitingStatus,
} from "./desktop-mcp-install-status";
import type { DismissAlertTarget } from "./dismiss-alert-dialog";
import { DismissAlertDialog } from "./dismiss-alert-dialog";
import { McpCapabilityBadges } from "./mcp-capability-badges";
import {
  InstallBlockedTooltip,
  installBlockedSummary,
  useMcpInstallBlockers,
} from "./mcp-credential-blockers";
import {
  getMcpServerActionModel,
  mcpServerAction,
} from "./mcp-server-actions-model";
import { mcpServerAlertTarget } from "./mcp-server-alert-target";
import { describeMcpIssueActionOwners } from "./mcp-server-attention-owner";
import type {
  RegistryListItem as CatalogItem,
  InstalledServer,
} from "./mcp-server-card";
import { McpServerIssueBadge } from "./mcp-server-issue-badge";
import { McpServerIssueNotice } from "./mcp-server-issue-notice";
import { useRegistryPageServers } from "./registry-page-servers";
import { SERVER_RULES_LABEL, useServerRulesHref } from "./server-rules-launch";
import { SharedEnvironmentsBadge } from "./shared-environments-badge";
import {
  UninstallServerDialog,
  type UninstallServerInstall,
} from "./uninstall-server-dialog";
import { useChatWithCatalogItem } from "./use-chat-with-catalog-item";
import { useDesktopInstallState } from "./use-desktop-install-state";

type McpServerTableProps = {
  items: CatalogItem[];
  getServerInfo: (item: CatalogItem) => {
    installedServer?: InstalledServer;
    isInstallInProgress?: boolean;
  };
  envLabelByCatalog: Map<string, string | null>;
  /** Outstanding issues per catalog id; items with none are absent. */
  issuesByCatalog: Map<string, McpServerIssue[]>;
  /**
   * Whether the live deployment feed has anything to say. An empty
   * `deploymentStatuses` means "not yet" on Kubernetes and "never" everywhere
   * else, and a Status column that cannot tell them apart calls a server
   * healthy on the strength of data that has not arrived.
   */
  deploymentFeedState: McpDeploymentFeedState;
  deploymentStatuses: Record<string, McpDeploymentStatusEntry>;
  installingItemId: string | null;
  onInstall: (item: CatalogItem) => void;
  onReinstall: (
    item: CatalogItem,
    flaggedInstalls?: Array<{ id: string; name: string }>,
    options?: { alsoReinstallCatalog?: boolean },
  ) => void | Promise<void>;
  onCancelInstallation?: (serverId: string) => void;
  /** The list pages on the server; the table shows one page of it. */
  pagination?: { pageIndex: number; pageSize: number; total: number };
  onPaginationChange?: (next: { pageIndex: number; pageSize: number }) => void;
  selection?: {
    rowSelection: RowSelectionState;
    onRowSelectionChange: OnChangeFn<RowSelectionState>;
    onPageRowIdsChange: (ids: string[]) => void;
    rangeSelection: BulkRangeSelectionController;
  };
  attention?: {
    facet: McpServerAttentionFacet;
    servers: InstalledServer[];
    rowSelection: RowSelectionState;
    onRowSelectionChange: (selection: RowSelectionState) => void;
    onTargetsCompleted: (targets: readonly DismissAlertTarget[]) => void;
  };
};

// Table variant of the registry catalog list. The name cell links to the item
// detail page and the Actions column keeps parity with the card buttons. The
// table has room for compact icon buttons, so applicable actions stay visible.
export function McpServerTable({
  items,
  getServerInfo,
  envLabelByCatalog,
  issuesByCatalog,
  deploymentFeedState,
  deploymentStatuses,
  installingItemId,
  onInstall,
  onReinstall,
  onCancelInstallation,
  pagination,
  onPaginationChange,
  selection,
  attention,
}: McpServerTableProps) {
  const router = useRouter();
  const isInstalledForViewer = (item: CatalogItem) =>
    item.install.installedForViewer;
  const desktopStateOf = useDesktopInstallState({
    items,
    servers: useRegistryPageServers(),
  });
  const canSelect = (item: CatalogItem) =>
    !isPlaywrightCatalogItem(item.id) &&
    (!!attention || !!getServerInfo(item).installedServer) &&
    installingItemId !== item.id &&
    !getServerInfo(item).isInstallInProgress;
  const deploymentSummaryFor = (
    item: CatalogItem,
  ): DeploymentStatusSummary | null => {
    const installedServer = getServerInfo(item).installedServer;
    if (
      item.serverType !== "local" ||
      !installedServer ||
      (deploymentFeedState !== "ready" &&
        deploymentFeedState !== "reconnecting")
    ) {
      return null;
    }
    return computeDeploymentStatusSummary(
      [installedServer.id],
      deploymentStatuses,
    );
  };

  const standardColumns: ColumnDef<CatalogItem>[] = [
    createSelectColumn<CatalogItem>({
      rowLabel: (item) => `Select ${item.name}`,
      allLabel: "Select all MCP servers on this page",
      canSelect,
      disabledReason: (item) => {
        const isDesktopMcp = item.serverType === "desktop_mcp";
        return !attention && !getServerInfo(item).installedServer
          ? isDesktopMcp
            ? "Connect it from your device before selecting it"
            : "Install this server before selecting it"
          : isDesktopMcp
            ? "Wait until it is connected from your device"
            : "Wait for installation to finish";
      },
    }),
    {
      id: "name",
      accessorKey: "name",
      header: "MCP Server",
      size: 360,
      cell: ({ row }) => {
        const item = row.original;
        return (
          <McpServerNameCell
            item={item}
            environmentLabel={envLabelByCatalog.get(item.id)}
            deploymentSummary={deploymentSummaryFor(item)}
          />
        );
      },
    },
    {
      id: "tools",
      size: 90,
      header: () => <div className="text-right">Tools</div>,
      cell: ({ row }) => (
        <div className="text-right text-sm text-muted-foreground">
          {row.original.toolCount ?? 0}
        </div>
      ),
    },

    {
      id: "status",
      // The table is a scanning surface: the status label is enough here.
      // Diagnosis and remediation live on the server page and attention facet.
      size: 190,
      header: "Status",
      cell: ({ row }) => {
        const item = row.original;
        const { installedServer, isInstallInProgress } = getServerInfo(item);
        // A desktop MCP installation can wait for days for the viewer's
        // computer: its state is the viewer's own installation, never a
        // colleague's, and not the install-in-progress spinner.
        const desktopState = desktopStateOf(item);
        if (desktopState === "waiting" || desktopState === "no-device") {
          return (
            <RowClickShield className="flex min-h-9 items-center">
              {desktopState === "waiting" ? (
                <DesktopMcpWaitingStatus badge />
              ) : (
                <DesktopMcpNoDeviceStatus badge />
              )}
            </RowClickShield>
          );
        }
        if (
          installingItemId === item.id ||
          (isInstallInProgress && !desktopState)
        ) {
          return (
            <span
              className={cn(
                typeRole({ role: "body" }),
                "inline-flex items-center gap-1.5",
              )}
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{desktopState ? "Adding…" : "Installing…"}</span>
            </span>
          );
        }
        if (item.serverType === "builtin") {
          return <Badge variant="secondary">Built-in</Badge>;
        }
        // The viewer's own issue first: the one that ranked the row and that
        // its actions fix. A row whose only trouble was muted shows it, muted.
        const issue = statusIssueOf(issuesByCatalog.get(item.id));
        if (issue) {
          return (
            <div className="flex min-h-9 items-center">
              <McpServerIssueBadge issue={issue} showDetail={false} />
            </div>
          );
        }
        // Nothing installed means there is no runtime to have a status, and a
        // catalog entry nobody has connected is not "Healthy" — it is nothing.
        // Neither is one only somebody else can use: the row still offers
        // Install, so it must not also read "Installed".
        if (
          !installedServer ||
          !isInstalledForViewer(item) ||
          (desktopState && desktopState !== "installed")
        ) {
          return null;
        }
        return (
          <InstalledStatusCell
            label={desktopState ? DESKTOP_MCP_COPY.added : "Installed"}
          />
        );
      },
    },
    {
      id: "actions",
      size: 160,
      header: () => <div className="text-right">Actions</div>,
      cell: ({ row }) => {
        const item = row.original;
        const { installedServer, isInstallInProgress } = getServerInfo(item);
        const desktopState = desktopStateOf(item);
        return (
          <RowClickShield>
            <McpServerRowActions
              item={item}
              installedServer={installedServer}
              issues={issuesByCatalog.get(item.id) ?? []}
              // For a desktop MCP server only the Add request itself is in
              // progress; a waiting installation keeps its Remove.
              isInstalling={
                installingItemId === item.id ||
                (!desktopState && !!isInstallInProgress)
              }
              desktopState={desktopState}
              onInstall={onInstall}
              onReinstall={onReinstall}
              onCancelInstallation={onCancelInstallation}
            />
          </RowClickShield>
        );
      },
    },
  ];

  const attentionColumns: ColumnDef<CatalogItem>[] = attention
    ? [
        createSelectColumn<CatalogItem>({
          rowLabel: (item) => `Select ${item.name}`,
          allLabel:
            attention.facet === "muted"
              ? "Select all restorable alerts"
              : "Select all alerts",
        }),
        {
          id: "name",
          accessorKey: "name",
          header: "MCP Server",
          size: 360,
          cell: ({ row }) => {
            const item = row.original;
            return (
              <McpServerNameCell
                item={item}
                environmentLabel={envLabelByCatalog.get(item.id)}
                deploymentSummary={deploymentSummaryFor(item)}
              />
            );
          },
        },
        {
          id: "issue",
          header: "Issue",
          size: 420,
          cell: ({ row }) => {
            const item = row.original;
            const issues = attentionRawIssues(item);
            const owner = issues.length
              ? describeMcpIssueActionOwners({
                  issues,
                  servers: attentionServers(item),
                }).label
              : "—";
            const reasons = Array.from(
              new Set(
                issues
                  .map((issue) => issue.mutedReason?.trim())
                  .filter((reason): reason is string => !!reason),
              ),
            );
            return (
              <div className="min-w-0 space-y-1.5">
                <div className="flex min-w-0 flex-wrap gap-1.5">
                  {attentionIssues(item).map((issue) => (
                    <McpServerIssueBadge
                      key={issue.kind}
                      issue={issue}
                      showDetail={false}
                    />
                  ))}
                </div>
                <p className="break-words text-xs text-muted-foreground">
                  {attention.facet === "muted" ? (
                    <>
                      {reasons.length > 0
                        ? `Reason: ${reasons.join("; ")}`
                        : "No dismissal reason"}
                      <span aria-hidden> · </span>
                    </>
                  ) : null}
                  <span title={owner}>Owner: {owner}</span>
                </p>
              </div>
            );
          },
        },
        {
          id: "actions",
          header: () => <div className="text-right">Actions</div>,
          size: 112,
          cell: ({ row }) => {
            const item = row.original;
            return (
              <McpServerIssueNotice
                variant="actions"
                item={item}
                issues={issuesByCatalog.get(item.id) ?? []}
                facet={attention.facet}
                servers={attentionServers(item)}
                onTargetsCompleted={attention.onTargetsCompleted}
              />
            );
          },
        },
      ]
    : [];

  const columns = attention ? attentionColumns : standardColumns;

  function attentionIssues(item: CatalogItem): McpServerIssue[] {
    const issues = attentionRawIssues(item);
    const seen = new Set<string>();
    return issues.filter((issue) => {
      if (seen.has(issue.kind)) return false;
      seen.add(issue.kind);
      return true;
    });
  }

  function attentionRawIssues(item: CatalogItem): McpServerIssue[] {
    if (!attention) return [];
    return facetIssues(issuesByCatalog.get(item.id) ?? [], attention.facet);
  }

  function attentionServers(item: CatalogItem): InstalledServer[] {
    return (
      attention?.servers.filter((server) => server.catalogId === item.id) ?? []
    );
  }

  return (
    <DataTable
      columns={columns}
      data={items}
      getRowId={(row) => row.id}
      rowSelection={attention?.rowSelection ?? selection?.rowSelection}
      onRowSelectionChange={
        attention?.onRowSelectionChange ?? selection?.onRowSelectionChange
      }
      rangeSelection={selection?.rangeSelection}
      onPageRowIdsChange={attention ? undefined : selection?.onPageRowIdsChange}
      hideSelectedCount={!!attention}
      onRowClick={
        attention ? undefined : (row) => router.push(`/mcp/registry/${row.id}`)
      }
      emptyIcon={Route}
      emptyMessage="No MCP servers found."
      hidePaginationWhenSinglePage
      manualPagination={!!pagination}
      pagination={pagination}
      onPaginationChange={onPaginationChange}
      fixedWidthColumnIds={
        attention
          ? ["select", "name", "actions"]
          : ["name", "tools", "author", "actions"]
      }
      flexibleColumnIds={[attention ? "issue" : "status"]}
    />
  );
}

// Per-row action cluster mirroring McpServerCard's buttons. The heavy lifting
// (install/reinstall flows, dialogs) stays in the parent via callbacks, same
// as for the cards; this component only re-derives the card's visibility
// rules from the shared queries.
const McpServerRowActions = memo(function McpServerRowActions({
  item,
  installedServer,
  issues,
  isInstalling,
  desktopState,
  onInstall,
  onReinstall,
  onCancelInstallation,
}: {
  item: CatalogItem;
  installedServer?: InstalledServer;
  issues: McpServerIssue[];
  isInstalling: boolean;
  /** The viewer's state with a desktop MCP item; null for other items. */
  desktopState: DesktopMcpInstallState | null;
  onInstall: McpServerTableProps["onInstall"];
  onReinstall: McpServerTableProps["onReinstall"];
  onCancelInstallation?: (serverId: string) => void;
}) {
  const { startChatById, isCreating: isChatCreating } =
    useChatWithCatalogItem();
  const installBlockers = useMcpInstallBlockers(item);
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const isLocalMcpEnabled = useFeature("orchestratorK8sRuntime");
  const allMcpServers = useRegistryPageServers();
  const { data: canManageInstalls } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const restoreMutation = useRestoreMcpServerAlerts();
  const [dismissOpen, setDismissOpen] = useState(false);
  const isBuiltin =
    item.serverType === "builtin" || isPlaywrightCatalogItem(item.id);
  const isLocal = item.serverType === "local";
  const isDesktopMcp = item.serverType === "desktop_mcp";
  const { canModify: canEditCatalog } = useCanModifyCatalogItem(
    !isBuiltin ? item : null,
  );
  const lockedReason = useIacManagedLockReason(item.labels);
  const serverRulesHref = useServerRulesHref(item);
  const reinstallCatalogMutation = useReinstallInternalMcpCatalogItem();
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const actionModel = getMcpServerActionModel(item);
  const connectionsAction = mcpServerAction(actionModel, "connections");
  const logsAction = mcpServerAction(actionModel, "logs");
  const editAction = mcpServerAction(actionModel, "edit");

  const allServersForCatalog = (allMcpServers ?? []).filter(
    (s) => s.catalogId === item.id,
  );
  const personalServersForCatalog = allServersForCatalog.filter(
    (s) =>
      s.ownerId === currentUserId &&
      (s.scope === "personal" || (!s.scope && !s.teamId)),
  );
  const hasPersonalConnection = personalServersForCatalog.length > 0;
  const isInstalledForViewer = item.install.installedForViewer;
  const hasLocalInstalls = allServersForCatalog.some(
    (s) => s.serverType === "local",
  );

  const showChat = shouldShowMcpCardChatButton({
    toolsCount: item.toolCount ?? 0,
    isBuiltin,
    hasInstallation: isInstalledForViewer,
  });

  // Reinstall visibility mirrors the card's combined admin/tenant rule: an
  // installs admin who does not own the connection used to be told to
  // reinstall and then found no button anywhere.
  const viewer = {
    userId: currentUserId ?? null,
    canManageInstalls: !!canManageInstalls,
  };
  const userFlaggedInstalls = allServersForCatalog.filter(
    (s) => s.reinstallRequired && canReinstallInstall({ server: s, viewer }),
  );
  const needsReinstall = userFlaggedInstalls.length > 0;
  const needsCatalogReinstall =
    isLocal &&
    item.multitenant === true &&
    item.catalogReinstallRequired === true;
  const showAdminCatalogReinstall = needsCatalogReinstall && canEditCatalog;
  const isCurrentUserAuthenticated =
    currentUserId && installedServer?.users
      ? installedServer.users.includes(currentUserId)
      : false;
  const showCombinedReinstall =
    showAdminCatalogReinstall ||
    (needsReinstall && !needsCatalogReinstall && isCurrentUserAuthenticated);
  const showApprovalPanel = item.imageApprovalRequired === true;

  const triggerCombinedReinstall = () => {
    const flagged = userFlaggedInstalls.map((s) => ({
      id: s.id,
      name: s.name,
    }));
    if (showAdminCatalogReinstall && needsReinstall) {
      return onReinstall(item, flagged, { alsoReinstallCatalog: true });
    }
    if (showAdminCatalogReinstall) {
      return reinstallCatalogMutation.mutate(item.id);
    }
    return onReinstall(item, flagged);
  };

  // The connections this row's alerts are about, and whether the viewer may
  // remove or mute one. Naming a single connection is only honest when the
  // alerts point at exactly one; with several, the credentials tab is the
  // place that can show them all.
  const alertingConnectionIds = new Set(issues.map((i) => i.serverId));
  const alertingConnections = allServersForCatalog.filter((s) =>
    alertingConnectionIds.has(s.id),
  );
  const removableConnection =
    alertingConnections.length === 1 &&
    canFixInstall({ server: alertingConnections[0], viewer })
      ? alertingConnections[0]
      : null;
  const queueTargets = issues.map((issue) => ({
    issue,
    target: mcpServerAlertTarget({
      issue,
      item,
      servers: allServersForCatalog,
    }),
  }));
  const dismissTargets = queueTargets
    .filter(({ issue }) => !issue.muted)
    .map(({ target }) => target);
  const restoreTargets = queueTargets
    .filter(({ issue }) => issue.muted)
    .map(({ target }) => target);

  // The most recent personal install, as on the card's uninstall dialog; an
  // admin with no connection of their own removes the one that is alerting.
  const uninstallInstalls: UninstallServerInstall[] = (() => {
    const install =
      personalServersForCatalog
        .slice()
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )[0] ?? removableConnection;
    return install
      ? [
          {
            server: {
              id: install.id,
              name: install.name,
              scope: install.scope,
              teamId: install.teamId,
              serverType: install.serverType,
              ownedByViewer: install.ownerId === currentUserId,
            },
          },
        ]
      : [];
  })();

  const actionableIssues = issues.filter(
    (issue) => !issue.muted && issue.audience === "you",
  );
  const reauthIssue = actionableIssues.find(
    (issue) => issue.kind === "needs-reauth",
  );
  const hasRuntimeIssue = actionableIssues.some(
    (issue) => issue.kind === "failed-to-start" || issue.kind === "not-running",
  );
  const actions: TableRowAction[] = [];
  const alertActions: TableRowAction[] = [];
  if (reauthIssue) {
    actions.push({
      icon: <KeyRound className="h-4 w-4" />,
      label: "Re-authenticate",
      href: `/mcp/registry/${item.id}?tab=credentials${reauthIssue.serverId ? `&server=${reauthIssue.serverId}` : ""}`,
    });
  }
  if (hasRuntimeIssue) {
    actions.push({
      icon: <FileSearch className="h-4 w-4" />,
      label: logsAction.label,
      href: logsAction.href,
    });
  }
  if (showChat) {
    actions.push({
      icon: <MessageSquare className="h-4 w-4" />,
      label: isChatCreating ? "Creating…" : "Chat",
      disabled: isChatCreating,
      onClick: () => startChatById(item.id),
    });
  }
  if (!isInstalling && !isBuiltin) {
    // A desktop MCP server has nothing to reinstall: it runs on the user's
    // computer, under the MCP bridge.
    if (showCombinedReinstall && !isDesktopMcp) {
      actions.push({
        icon: <RefreshCw className="h-4 w-4" />,
        label: "Reinstall",
        variant: "destructive",
        permissions: showAdminCatalogReinstall
          ? { mcpRegistry: ["update"] }
          : { mcpServerInstallation: ["create"] },
        permissionScope: showAdminCatalogReinstall ? item.id : undefined,
        disabled: reinstallCatalogMutation.isPending || showApprovalPanel,
        disabledTooltip: showApprovalPanel
          ? "The Docker image needs admin approval first"
          : undefined,
        onClick: () => void triggerCombinedReinstall(),
      });
    }
    if (hasPersonalConnection) {
      actions.push({
        icon: <Trash2 className="h-4 w-4" />,
        label: isDesktopMcp ? DESKTOP_MCP_COPY.remove : "Uninstall",
        // Removing a connection is its own capability, as on the card.
        permissions: { mcpServerInstallation: ["delete"] },
        onClick: () => setUninstallOpen(true),
      });
    } else if (removableConnection) {
      // An alert with no exit: before this, an admin looking at somebody
      // else's broken connection could re-authenticate it or nothing.
      actions.push({
        icon: <Trash2 className="h-4 w-4" />,
        label: "Remove this connection",
        permissions: { mcpServerInstallation: ["delete"] },
        onClick: () => setUninstallOpen(true),
      });
    } else if (isDesktopMcp) {
      // Only the viewer's own installation counts: a colleague's does not
      // run the server on the viewer's computer.
      const add = desktopAddAction({
        state: desktopState,
        installedForViewer: isInstalledForViewer,
      });
      if (add) {
        actions.push({
          icon: <Laptop className="h-4 w-4" />,
          label: DESKTOP_MCP_COPY.add,
          permissions: { mcpServerInstallation: ["create"] },
          disabled: add.disabledReason !== null,
          disabledTooltip: add.disabledReason ?? undefined,
          onClick: () => onInstall(item),
        });
      }
    } else if (!isInstalledForViewer && !(isLocal && showApprovalPanel)) {
      // Install stays hidden once a team or organization connection already
      // serves the viewer, and for local items while the image awaits admin
      // approval (the card drops it too — the button would only fail the gate).
      actions.push({
        // The row's primary action reads as a word: no glyph says "install".
        // The padding sits on the word: the button's class also lands on the
        // tooltip wrapper around it, where padding would open a gap in the group.
        icon: <span className="px-2.5">Install</span>,
        className: "w-auto",
        label: "Install",
        permissions: { mcpServerInstallation: ["create"] },
        disabled: (isLocal && !isLocalMcpEnabled) || installBlockers.length > 0,
        disabledTooltip:
          isLocal && !isLocalMcpEnabled
            ? LOCAL_MCP_DISABLED_TOOLTIP
            : installBlockers.length > 0
              ? installBlockedSummary(installBlockers)
              : undefined,
        disabledTooltipContent:
          installBlockers.length > 0 && !(isLocal && !isLocalMcpEnabled) ? (
            <InstallBlockedTooltip blockers={installBlockers} />
          ) : undefined,
        onClick: () => onInstall(item),
      });
    }
  }
  // Dismiss/Restore is queue management, so reserve inline space for it even
  // when the row has enough capabilities to overflow its action cluster.
  if (dismissTargets.length > 0) {
    alertActions.push({
      icon: <BellOff className="h-4 w-4" />,
      label: dismissTargets.length === 1 ? "Dismiss alert" : "Dismiss alerts",
      onClick: () => setDismissOpen(true),
    });
  }
  if (restoreTargets.length > 0) {
    alertActions.push({
      icon: <Bell className="h-4 w-4" />,
      label: restoreTargets.length === 1 ? "Restore alert" : "Restore alerts",
      disabled: restoreMutation.isPending,
      onClick: () =>
        restoreMutation.mutate({
          alerts: restoreTargets,
        }),
    });
  }
  if (canEditCatalog) {
    actions.push({
      icon: <Pencil className="h-4 w-4" />,
      label: editAction.label,
      href: editAction.href,
      disabled: !!lockedReason,
      disabledTooltip: lockedReason,
    });
  }
  if (!isBuiltin) {
    actions.push({
      icon: <Users className="h-4 w-4" />,
      label: connectionsAction.label,
      href: connectionsAction.href,
    });
  }
  // The server's own Guardrails rules, for its editors: a pull request through
  // the APPA Keeper, so it sits with the edit actions and needs no Guardrails permission.
  if (canEditCatalog && !isBuiltin && serverRulesHref) {
    actions.push({
      icon: <OpenAppaIcon className="h-4 w-4" />,
      label: SERVER_RULES_LABEL,
      href: serverRulesHref,
    });
  }
  if (hasLocalInstalls && !hasRuntimeIssue) {
    actions.push({
      icon: <FileSearch className="h-4 w-4" />,
      label: logsAction.label,
      href: logsAction.href,
    });
  }
  if (actions.length === 0 && alertActions.length === 0) return null;

  // Three buttons stay inline. The "⋯" trigger takes a button's width of its
  // own, so a menu that would hold one action hides it for nothing: a row
  // that fits in four buttons shows all four.
  const inlineActionCount =
    actions.length + alertActions.length <= INLINE_ACTION_SLOTS + 1
      ? actions.length
      : Math.max(0, INLINE_ACTION_SLOTS - alertActions.length);
  const inlineActions = [
    ...actions.slice(0, inlineActionCount),
    ...alertActions,
  ];
  const dropdownActions = actions.slice(inlineActionCount);

  return (
    <>
      <div className="flex justify-end">
        <TableRowActions
          itemName={item.name}
          actions={inlineActions}
          dropdownActions={dropdownActions}
        />
      </div>

      <UninstallServerDialog
        open={uninstallOpen}
        onClose={() => setUninstallOpen(false)}
        installs={uninstallInstalls}
        isCancelingInstallation={isInstalling}
        onCancelInstallation={onCancelInstallation}
      />

      <DismissAlertDialog
        open={dismissOpen}
        onClose={() => setDismissOpen(false)}
        targets={dismissTargets}
      />
    </>
  );
});

// === internal helpers ===

function McpServerNameCell({
  item,
  environmentLabel,
  deploymentSummary,
}: {
  item: CatalogItem;
  environmentLabel: string | null | undefined;
  deploymentSummary: DeploymentStatusSummary | null;
}) {
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        <span className="relative shrink-0">
          <McpCatalogIcon
            icon={item.iconUrl ?? item.icon}
            catalogId={item.id}
            size={16}
          />
          {deploymentSummary && (
            <DeploymentStatusIconDot summary={deploymentSummary} />
          )}
        </span>
        <span className="truncate font-medium">{item.name}</span>
        {environmentLabel && (
          <Badge variant="outline" className="shrink-0 text-muted-foreground">
            <span className="max-w-32 truncate">{environmentLabel}</span>
          </Badge>
        )}
        <SharedEnvironmentsBadge
          sharedEnvironmentIds={item.sharedEnvironmentIds}
        />
        <McpCapabilityBadges
          providesUi={item.providesUi}
          providesSkills={item.providesSkills}
          skillCount={item.skillCount}
        />
      </div>
      {item.description && (
        <div className="truncate text-xs text-muted-foreground">
          {item.description}
        </div>
      )}
    </div>
  );
}

function InstalledStatusCell({ label }: { label: string }) {
  return (
    <div
      className={cn(
        typeRole({ role: "body" }),
        "flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1",
      )}
    >
      <Badge variant="secondary">{label}</Badge>
    </div>
  );
}

// Plain-text variant of LOCAL_MCP_DISABLED_MESSAGE (the shared const is JSX
// with a docs link; tooltips on table action buttons only take strings).
const LOCAL_MCP_DISABLED_TOOLTIP =
  "Unable to connect to Kubernetes cluster. Ensure K8s is running and the orchestrator configuration is correct.";

// Row actions shown as buttons before the rest fold into the "⋯" menu.
const INLINE_ACTION_SLOTS = 3;
