"use client";

import { isPlaywrightCatalogItem, type Permissions } from "@archestra/shared";
import {
  Bell,
  BellOff,
  FileSearch,
  KeyRound,
  Laptop,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
  Users,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useCanModifyCatalogItem } from "@/app/mcp/registry/_parts/catalog-edit-access";
import { shouldShowMcpCardChatButton } from "@/app/mcp/registry/_parts/chat-button-visibility";
import {
  type DesktopMcpInstallState,
  desktopAddAction,
} from "@/app/mcp/registry/_parts/desktop-mcp-install";
import { DismissAlertDialog } from "@/app/mcp/registry/_parts/dismiss-alert-dialog";
import {
  installBlockedSummary,
  useMcpInstallBlockers,
} from "@/app/mcp/registry/_parts/mcp-credential-blockers";
import {
  getMcpServerActionModel,
  mcpServerAction,
} from "@/app/mcp/registry/_parts/mcp-server-actions-model";
import { mcpServerAlertTarget } from "@/app/mcp/registry/_parts/mcp-server-alert-target";
import type {
  RegistryListItem as CatalogItem,
  InstalledServer,
} from "@/app/mcp/registry/_parts/mcp-server-card";
import {
  SERVER_RULES_LABEL,
  useServerRulesHref,
} from "@/app/mcp/registry/_parts/server-rules-launch";
import {
  UninstallServerDialog,
  type UninstallServerInstall,
} from "@/app/mcp/registry/_parts/uninstall-server-dialog";
import { useChatWithCatalogItem } from "@/app/mcp/registry/_parts/use-chat-with-catalog-item";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import Link from "@/components/link";
import { OpenAppaIcon } from "@/components/openappa-icon";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { formatMissingPermissions } from "@/lib/auth/auth.utils";
import { useFeature } from "@/lib/config/config.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { DESKTOP_MCP_COPY } from "@/lib/mcp/desktop-mcp";
import { useReinstallInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import {
  canFixInstall,
  canReinstallInstall,
  type McpServerIssue,
} from "@/lib/mcp/mcp-server-issues";
import { useRestoreMcpServerAlerts } from "@/lib/mcp/mcp-server.query";
import { useLocalMcpDisabledReason } from "@/lib/mcp/use-orchestrator";
import { toNextRegistryHref } from "./registry-links";
import type { ReinstallHandler } from "./use-registry-reinstall";

type Action = {
  key: string;
  icon: ReactNode;
  label: string;
  /** Why it can't be taken; the action then lives in the ⋯ menu. */
  reason?: string;
  destructive?: boolean;
  href?: string;
  onSelect?: () => void;
};

/**
 * A registry row's actions, the same set the old list offered: fix first
 * (Re-authenticate, logs of a server that won't start), then use it (Chat,
 * Install), then the rest in the ⋯ menu (Reinstall, Uninstall, alerts, Edit,
 * Installations, Guardrails, logs). Up to two of the first kind sit in the
 * row; anything refused moves to the menu, where it says why.
 */
export function RegistryRowActions({
  item,
  servers,
  installedServer,
  issues,
  isInstalling,
  desktopState,
  onInstall,
  onReinstall,
  onCancelInstallation,
}: {
  item: CatalogItem;
  /** Every install of this catalog item the page loaded. */
  servers: InstalledServer[];
  /** Its installs folded into one, with every user of them. */
  installedServer: InstalledServer | undefined;
  issues: McpServerIssue[];
  isInstalling: boolean;
  /** The viewer's state with a desktop MCP item; null for other items. */
  desktopState: DesktopMcpInstallState | null;
  onInstall: (item: CatalogItem) => void;
  onReinstall: (
    item: CatalogItem,
    flagged?: Parameters<ReinstallHandler>[1],
    options?: Parameters<ReinstallHandler>[2],
  ) => void;
  onCancelInstallation: (serverId: string) => void;
}) {
  const { startChatById, isCreating: isChatCreating } =
    useChatWithCatalogItem();
  const installBlockers = useMcpInstallBlockers(item);
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const isLocalMcpEnabled = useFeature("localMcpServers");
  const localMcpDisabledReason = useLocalMcpDisabledReason();
  const { data: canManageInstalls } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const restoreMutation = useRestoreMcpServerAlerts();
  const reinstallCatalogMutation = useReinstallInternalMcpCatalogItem();
  const [dismissOpen, setDismissOpen] = useState(false);
  const [uninstallOpen, setUninstallOpen] = useState(false);

  const isBuiltin =
    item.serverType === "builtin" || isPlaywrightCatalogItem(item.id);
  const isLocal = item.serverType === "local";
  const isDesktopMcp = item.serverType === "desktop_mcp";
  const { canModify: canEditCatalog } = useCanModifyCatalogItem(
    !isBuiltin ? item : null,
  );
  const lockedReason = useIacManagedLockReason(item.labels);
  const serverRulesHref = useServerRulesHref(item);
  const model = getMcpServerActionModel(item);
  const connectionsAction = mcpServerAction(model, "connections");
  const logsAction = mcpServerAction(model, "logs");
  const editAction = mcpServerAction(model, "edit");

  const createRefusal = useMissing({ mcpServerInstallation: ["create"] });
  const deleteRefusal = useMissing({ mcpServerInstallation: ["delete"] });
  const updateCatalogRefusal = useMissing({ mcpRegistry: ["update"] }, item.id);

  const personalServers = servers.filter(
    (server) =>
      server.ownerId === currentUserId &&
      (server.scope === "personal" || (!server.scope && !server.teamId)),
  );
  const hasPersonalConnection = personalServers.length > 0;
  const isInstalledForViewer = item.install.installedForViewer;
  const hasLocalInstalls = servers.some(
    (server) => server.serverType === "local",
  );
  const showChat = shouldShowMcpCardChatButton({
    toolsCount: item.toolCount ?? 0,
    isBuiltin,
    hasInstallation: isInstalledForViewer,
  });

  // Reinstall: flagged installs the viewer may reinstall, or a multi-tenant
  // catalog whose shared pod needs restarting (its editors only).
  const viewer = {
    userId: currentUserId ?? null,
    canManageInstalls: !!canManageInstalls,
  };
  const flaggedInstalls = servers.filter(
    (server) =>
      server.reinstallRequired && canReinstallInstall({ server, viewer }),
  );
  const needsReinstall = flaggedInstalls.length > 0;
  const needsCatalogReinstall =
    isLocal &&
    item.multitenant === true &&
    item.catalogReinstallRequired === true;
  const showAdminCatalogReinstall = needsCatalogReinstall && canEditCatalog;
  const isCurrentUserAuthenticated =
    !!currentUserId && !!installedServer?.users?.includes(currentUserId);
  const showReinstall =
    showAdminCatalogReinstall ||
    (needsReinstall && !needsCatalogReinstall && isCurrentUserAuthenticated);
  const awaitingApproval = item.imageApprovalRequired === true;
  const reinstall = () => {
    const flagged = flaggedInstalls.map(({ id, name }) => ({ id, name }));
    if (showAdminCatalogReinstall && needsReinstall) {
      return onReinstall(item, flagged, { alsoReinstallCatalog: true });
    }
    if (showAdminCatalogReinstall) {
      return reinstallCatalogMutation.mutate(item.id);
    }
    return onReinstall(item, flagged);
  };

  // A single alerting connection the viewer may fix can be removed from here.
  const alertingIds = new Set(issues.map((issue) => issue.serverId));
  const alerting = servers.filter((server) => alertingIds.has(server.id));
  const removableConnection =
    alerting.length === 1 && canFixInstall({ server: alerting[0], viewer })
      ? alerting[0]
      : null;
  const alertTargets = issues.map((issue) => ({
    issue,
    target: mcpServerAlertTarget({ issue, item, servers }),
  }));
  const dismissTargets = alertTargets
    .filter(({ issue }) => !issue.muted)
    .map(({ target }) => target);
  const restoreTargets = alertTargets
    .filter(({ issue }) => issue.muted)
    .map(({ target }) => target);
  const uninstallInstalls: UninstallServerInstall[] = (() => {
    const install =
      [...personalServers].sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )[0] ?? removableConnection;
    return install
      ? [
          {
            server: {
              id: install.id,
              name: install.name,
              catalogName: install.catalogName,
              scope: install.scope,
              teamId: install.teamId,
              serverType: install.serverType,
              ownedByViewer: install.ownerId === currentUserId,
              ownerEmail: install.ownerEmail,
            },
          },
        ]
      : [];
  })();

  const actionable = issues.filter(
    (issue) => !issue.muted && issue.audience === "you",
  );
  const reauthIssue = actionable.find((issue) => issue.kind === "needs-reauth");
  const hasRuntimeIssue = actionable.some(
    (issue) => issue.kind === "failed-to-start" || issue.kind === "not-running",
  );

  // ===== The actions, in order =====
  const primary: Action[] = [];
  const more: Action[] = [];
  const alerts: Action[] = [];
  if (reauthIssue) {
    primary.push({
      key: "reauth",
      icon: <KeyRound />,
      label: "Re-authenticate",
      href: `/mcp/registry/${item.id}?tab=credentials${reauthIssue.serverId ? `&server=${reauthIssue.serverId}` : ""}`,
    });
  }
  if (hasRuntimeIssue && logsAction.href) {
    primary.push({
      key: "logs",
      icon: <FileSearch />,
      label: logsAction.label,
      href: logsAction.href,
    });
  }
  if (showChat) {
    primary.push({
      key: "chat",
      icon: <MessageSquare />,
      label: isChatCreating ? "Creating…" : "Chat",
      reason: isChatCreating ? "Creating a chat…" : undefined,
      onSelect: () => startChatById(item.id),
    });
  }
  let install: Action | null = null;
  if (!isInstalling && !isBuiltin) {
    if (showReinstall && !isDesktopMcp) {
      more.push({
        key: "reinstall",
        icon: <RefreshCw />,
        label: "Reinstall",
        destructive: true,
        reason: awaitingApproval
          ? "The Docker image needs admin approval first"
          : showAdminCatalogReinstall
            ? updateCatalogRefusal
            : createRefusal,
        onSelect: () => void reinstall(),
      });
    }
    if (hasPersonalConnection || removableConnection) {
      more.push({
        key: "uninstall",
        icon: <Trash2 />,
        label: hasPersonalConnection
          ? isDesktopMcp
            ? DESKTOP_MCP_COPY.remove
            : "Uninstall"
          : "Remove this connection",
        destructive: true,
        reason: deleteRefusal,
        onSelect: () => setUninstallOpen(true),
      });
    }
    // Only the viewer's own connection replaces Install: the alerting one of
    // somebody else, which the row offers to remove, does not serve them.
    if (!hasPersonalConnection && isDesktopMcp) {
      const add = desktopAddAction({
        state: desktopState,
        installedForViewer: isInstalledForViewer,
      });
      if (add) {
        install = {
          key: "install",
          icon: <Laptop />,
          label: DESKTOP_MCP_COPY.add,
          reason: add.disabledReason ?? createRefusal,
          onSelect: () => onInstall(item),
        };
      }
    } else if (
      !hasPersonalConnection &&
      !isInstalledForViewer &&
      !(isLocal && awaitingApproval)
    ) {
      install = {
        key: "install",
        icon: null,
        label: "Install",
        reason:
          isLocal && !isLocalMcpEnabled
            ? localMcpDisabledReason
            : installBlockers.length > 0
              ? installBlockedSummary(installBlockers)
              : createRefusal,
        onSelect: () => onInstall(item),
      };
    }
  }
  if (dismissTargets.length > 0) {
    alerts.push({
      key: "dismiss",
      icon: <BellOff />,
      label: dismissTargets.length === 1 ? "Dismiss alert" : "Dismiss alerts",
      onSelect: () => setDismissOpen(true),
    });
  }
  if (restoreTargets.length > 0) {
    alerts.push({
      key: "restore",
      icon: <Bell />,
      label: restoreTargets.length === 1 ? "Restore alert" : "Restore alerts",
      reason: restoreMutation.isPending ? "Restoring…" : undefined,
      onSelect: () => restoreMutation.mutate({ alerts: restoreTargets }),
    });
  }
  const settings: Action[] = [];
  if (canEditCatalog) {
    settings.push({
      key: "edit",
      icon: <Pencil />,
      label: editAction.label,
      href: editAction.href,
      reason: lockedReason ?? undefined,
    });
  }
  if (!isBuiltin && connectionsAction.href) {
    settings.push({
      key: "connections",
      icon: <Users />,
      label: connectionsAction.label,
      href: connectionsAction.href,
    });
  }
  if (canEditCatalog && !isBuiltin && serverRulesHref) {
    settings.push({
      key: "rules",
      icon: <OpenAppaIcon />,
      label: SERVER_RULES_LABEL,
      href: serverRulesHref,
    });
  }
  if (hasLocalInstalls && !hasRuntimeIssue && logsAction.href) {
    settings.push({
      key: "logs",
      icon: <FileSearch />,
      label: logsAction.label,
      href: logsAction.href,
    });
  }

  // Two in the row at most, and only ones that can be taken.
  const inline = primary.filter((action) => !action.reason).slice(0, 2);
  const inlineKeys = new Set(inline.map((action) => action.key));
  const menuFirst = primary.filter((action) => !inlineKeys.has(action.key));
  const installInline = install && !install.reason ? install : null;
  const menuGroups = [
    [...menuFirst, ...(install && !installInline ? [install] : [])],
    alerts,
    settings,
    more,
  ].filter((group) => group.length > 0);

  if (inline.length === 0 && !installInline && menuGroups.length === 0) {
    return null;
  }

  return (
    <>
      <div className="flex items-center justify-end gap-1">
        {installInline && (
          <Button
            type="button"
            variant="ghost"
            onClick={installInline.onSelect}
            aria-label={`${installInline.label} ${item.name}`}
          >
            {installInline.icon}
            <span>{installInline.label}</span>
          </Button>
        )}
        {inline.map((action) =>
          action.href ? (
            <Button
              key={action.key}
              asChild
              variant="ghost"
              icon
              aria-label={`${action.label} ${item.name}`}
            >
              <Link href={toNextRegistryHref(action.href)}>{action.icon}</Link>
            </Button>
          ) : (
            <Button
              key={action.key}
              type="button"
              variant="ghost"
              icon
              aria-label={`${action.label} ${item.name}`}
              onClick={action.onSelect}
            >
              {action.icon}
            </Button>
          ),
        )}
        {menuGroups.length > 0 && (
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`More actions for ${item.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-60">
              {menuGroups.map((group, index) => (
                <MenuGroupItems
                  key={group[0].key}
                  actions={group}
                  separated={index > 0}
                />
              ))}
            </MenuContent>
          </Menu>
        )}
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
}

function MenuGroupItems({
  actions,
  separated,
}: {
  actions: Action[];
  separated: boolean;
}) {
  return (
    <>
      {separated && <MenuSeparator />}
      {actions.map((action) =>
        action.href && !action.reason ? (
          <MenuItem
            key={action.key}
            icon={action.icon}
            destructive={action.destructive}
            asChild
          >
            <Link href={toNextRegistryHref(action.href)}>{action.label}</Link>
          </MenuItem>
        ) : (
          <MenuItem
            key={action.key}
            icon={action.icon}
            destructive={action.destructive}
            reason={action.reason}
            onSelect={action.onSelect}
          >
            {action.label}
          </MenuItem>
        ),
      )}
    </>
  );
}

/** Why the reader lacks `permissions` (at `scope`), if they do. */
function useMissing(
  permissions: Permissions,
  scope?: string,
): string | undefined {
  const { data: allowed, missingPermissions } = useHasPermissions(
    permissions,
    scope,
  );
  if (allowed !== false) return undefined;
  return formatMissingPermissions(missingPermissions ?? permissions);
}
