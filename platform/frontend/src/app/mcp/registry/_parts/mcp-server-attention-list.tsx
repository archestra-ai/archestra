"use client";

import type { RowSelectionState } from "@tanstack/react-table";
import { Bell, BellOff, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { Button } from "@/components/ui/button";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import type {
  McpServerAttentionFacet,
  McpServerIssue,
} from "@/lib/mcp/mcp-server-issues";
import { canFixInstall, facetIssues } from "@/lib/mcp/mcp-server-issues";
import { useRestoreMcpServerAlerts } from "@/lib/mcp/mcp-server.query";
import {
  DismissAlertDialog,
  type DismissAlertTarget,
} from "./dismiss-alert-dialog";
import {
  mcpServerAlertTarget,
  mcpServerAlertTargetKey,
} from "./mcp-server-alert-target";
import type {
  RegistryListItem as CatalogItem,
  InstalledServer,
} from "./mcp-server-card";
import { McpServerTable } from "./mcp-server-table";
import {
  UninstallServerDialog,
  type UninstallServerInstall,
} from "./uninstall-server-dialog";

export function McpServerAttentionList({
  items,
  issuesByCatalog,
  servers,
  facet,
  pagination,
  onPaginationChange,
  tableContext,
  onReinstall,
}: {
  items: CatalogItem[];
  issuesByCatalog: Map<string, McpServerIssue[]>;
  servers: InstalledServer[];
  facet: McpServerAttentionFacet;
  pagination?: React.ComponentProps<typeof McpServerTable>["pagination"];
  onPaginationChange?: React.ComponentProps<
    typeof McpServerTable
  >["onPaginationChange"];
  tableContext?: Pick<
    React.ComponentProps<typeof McpServerTable>,
    | "getServerInfo"
    | "envLabelByCatalog"
    | "deploymentFeedState"
    | "deploymentStatuses"
    | "installingItemId"
    | "onInstall"
    | "onCancelInstallation"
  >;
  onReinstall: React.ComponentProps<typeof McpServerTable>["onReinstall"];
}) {
  const [selectedTargetKeys, setSelectedTargetKeys] = useState<
    ReadonlySet<string>
  >(new Set());
  const [dismissOpen, setDismissOpen] = useState(false);
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const { data: session } = useSession();
  const { data: canManageInstalls } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const { data: canDeleteInstalls } = useHasPermissions({
    mcpServerInstallation: ["delete"],
  });
  const restoreMutation = useRestoreMcpServerAlerts();
  const restoring = restoreMutation.isPending;
  const restoringDismissed = facet === "muted";
  const effectiveTableContext = tableContext ?? {
    getServerInfo: (item: CatalogItem) => ({
      installedServer: servers.find((server) => server.catalogId === item.id),
    }),
    envLabelByCatalog: new Map<string, string | null>(),
    deploymentFeedState: "disabled" as const,
    deploymentStatuses: {},
    installingItemId: null,
    onInstall: () => {},
    onCancelInstallation: undefined,
  };

  const selectableIssuesByItem = useMemo(() => {
    const map = new Map<string, SelectableAlertIssue[]>();
    for (const item of items) {
      map.set(
        item.id,
        facetIssues(issuesByCatalog.get(item.id) ?? [], facet).map((issue) => ({
          issue,
          // The failure timestamp keeps a later episode on the same resource
          // from inheriting an old selection.
          selectionKey: `${item.id}:${issue.kind}:${issue.serverId ?? "catalog"}:${issue.since ?? issue.detail ?? "current"}:${issue.muted}`,
        })),
      );
    }
    return map;
  }, [items, issuesByCatalog, facet]);

  const selectableIssues = items.flatMap(
    (item) => selectableIssuesByItem.get(item.id) ?? [],
  );
  const selectedIssues = selectableIssues.filter((entry) =>
    selectedTargetKeys.has(entry.selectionKey),
  );
  const selectedItems = items.filter((item) =>
    (selectableIssuesByItem.get(item.id) ?? []).some((entry) =>
      selectedTargetKeys.has(entry.selectionKey),
    ),
  );
  const viewer = {
    userId: session?.user?.id ?? null,
    canManageInstalls: !!canManageInstalls,
  };
  const selectedConnectionsByItem = selectedItems.map((item) => {
    const explicitIds = new Set(
      selectedIssues
        .filter(({ issue }) => issue.catalogId === item.id)
        .flatMap(({ issue }) => (issue.serverId ? [issue.serverId] : [])),
    );
    const catalogServers = servers.filter(
      (server) => server.catalogId === item.id,
    );
    if (explicitIds.size > 0) {
      const explicitServers = catalogServers.filter((server) =>
        explicitIds.has(server.id),
      );
      return explicitServers.length === explicitIds.size ? explicitServers : [];
    }
    return catalogServers.length === 1 ? catalogServers : [];
  });
  const everySelectedItemIsRemovable =
    selectedItems.length > 0 &&
    selectedConnectionsByItem.every(
      (connections) =>
        connections.length > 0 &&
        connections.every((server) => canFixInstall({ server, viewer })),
    );
  const selectedConnections = everySelectedItemIsRemovable
    ? Array.from(
        new Map(
          selectedConnectionsByItem.flat().map((server) => [server.id, server]),
        ).values(),
      )
    : [];
  const selectedUninstallInstalls: UninstallServerInstall[] =
    selectedConnections.map((server) => ({
      server: {
        id: server.id,
        name: server.name,
        catalogName: server.catalogName,
        scope: server.scope,
        teamId: server.teamId,
        ownedByViewer: server.ownerId === viewer.userId,
        ownerEmail: server.ownerEmail,
      },
    }));
  const canRemoveSelected =
    !!canDeleteInstalls &&
    everySelectedItemIsRemovable &&
    selectedUninstallInstalls.length > 0;
  const selectedDismissTargets = selectedIssues.map((entry) =>
    mcpServerAlertTarget({
      issue: entry.issue,
      item: items.find((item) => item.id === entry.issue.catalogId),
      servers,
    }),
  );
  const rowSelection: RowSelectionState = Object.fromEntries(
    selectedItems.map((item) => [item.id, true]),
  );

  const updateSelection = (
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => {
    setSelectedTargetKeys(update);
  };
  const setRowSelection = (next: RowSelectionState) => {
    const selectedIds = new Set(
      Object.entries(next)
        .filter(([, selected]) => selected)
        .map(([itemId]) => itemId),
    );
    setSelectedTargetKeys(
      new Set(
        items
          .filter((item) => selectedIds.has(item.id))
          .flatMap((item) =>
            (selectableIssuesByItem.get(item.id) ?? []).map(
              (entry) => entry.selectionKey,
            ),
          ),
      ),
    );
  };
  const clearSelection = () => updateSelection(() => new Set());
  // An alert's selection is only actionable while its row is on screen, so
  // paging clears it rather than keeping selections nobody can see.
  const pageKey = `${pagination?.pageIndex ?? 0}:${pagination?.pageSize ?? 0}`;
  const [selectionPageKey, setSelectionPageKey] = useState(pageKey);
  if (selectionPageKey !== pageKey) {
    setSelectionPageKey(pageKey);
    setSelectedTargetKeys(new Set());
  }
  const removeCompletedSelections = (
    succeededTargets: readonly DismissAlertTarget[],
  ) => {
    const succeededKeys = new Set(
      succeededTargets.map(mcpServerAlertTargetKey),
    );
    updateSelection((previous) => {
      const next = new Set(previous);
      for (const entry of selectableIssues) {
        const target = mcpServerAlertTarget({
          issue: entry.issue,
          item: items.find((item) => item.id === entry.issue.catalogId),
          servers,
        });
        if (succeededKeys.has(mcpServerAlertTargetKey(target))) {
          next.delete(entry.selectionKey);
        }
      }
      return next;
    });
  };

  const restoreSelected = async () => {
    const result = await restoreMutation.mutateAsync({
      alerts: selectedDismissTargets,
    });
    removeCompletedSelections(result.succeeded);
  };

  return (
    <div className="space-y-3" data-testid="mcp-registry-attention-list">
      <BulkActions
        count={selectedItems.length}
        noun="MCP server"
        plural="MCP servers"
        onClear={clearSelection}
        busy={restoring}
      >
        {pagination && pagination.total > pagination.pageSize ? (
          <span className="text-xs text-muted-foreground">This page only</span>
        ) : null}
        {restoringDismissed ? (
          <Button
            variant="outline"
            size="sm"
            aria-label="Restore selected"
            disabled={selectedDismissTargets.length === 0 || restoring}
            onClick={() => void restoreSelected()}
          >
            <Bell className="h-4 w-4" />
            <span>Restore</span>
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              size="sm"
              aria-label="Dismiss selected"
              disabled={selectedDismissTargets.length === 0}
              onClick={() => setDismissOpen(true)}
            >
              <BellOff className="h-4 w-4" />
              <span>Dismiss</span>
            </Button>
            {facet === "you" ? (
              <Button
                variant="destructive"
                size="sm"
                disabled={!canRemoveSelected}
                title={
                  !canDeleteInstalls
                    ? "You do not have permission to remove MCP connections"
                    : !everySelectedItemIsRemovable
                      ? "Every selected row must identify connections you can remove"
                      : undefined
                }
                onClick={() => setUninstallOpen(true)}
              >
                <Trash2 className="h-4 w-4" />
                <span>Remove connections</span>
              </Button>
            ) : null}
          </>
        )}
      </BulkActions>

      <McpServerTable
        items={items}
        issuesByCatalog={issuesByCatalog}
        onReinstall={onReinstall}
        pagination={pagination}
        onPaginationChange={onPaginationChange}
        {...effectiveTableContext}
        attention={{
          facet,
          servers,
          rowSelection,
          onRowSelectionChange: setRowSelection,
          onTargetsCompleted: removeCompletedSelections,
        }}
      />

      <DismissAlertDialog
        open={dismissOpen}
        onClose={() => setDismissOpen(false)}
        targets={selectedDismissTargets}
        onDismissed={removeCompletedSelections}
      />
      <UninstallServerDialog
        open={uninstallOpen}
        onClose={() => setUninstallOpen(false)}
        installs={selectedUninstallInstalls}
        onUninstalled={clearSelection}
      />
    </div>
  );
}

type SelectableAlertIssue = {
  issue: McpServerIssue;
  selectionKey: string;
};
