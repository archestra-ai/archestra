import { E2eTestId } from "@archestra/shared";
import { Copy, History, Pencil, Plug, RotateCcw, Trash2 } from "lucide-react";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { permanentDeleteRowAction } from "@/components/permanent-delete";
import { RowPinButton } from "@/components/row-pin-button";
import {
  type TableRowAction,
  TableRowActions,
} from "@/components/table-row-actions";
import type { useProfilesPaginated } from "@/lib/agent.query";
import { ACTION_LABEL, notYoursToChange } from "@/lib/design/resource-lexicon";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useIsGlobalAdmin } from "@/lib/organization.query";

// Infer Gateway type from the API response
type Gateway = NonNullable<
  ReturnType<typeof useProfilesPaginated>["data"]
>["data"][number];

type McpGatewayActionsProps = {
  agent: Gateway;
  canModify: boolean;
  onEdit: (agent: Gateway) => void;
  onDelete: (agentId: string) => void;
  onRestore: (agentId: string) => void;
  onPermanentlyDelete: (agent: Gateway) => void;
  onClone: (agent: Gateway) => void;
  onTogglePin: (agent: Gateway) => void;
  /**
   * Carries `canModify` with the id: the history dialog offers a restore,
   * which is an update, so it needs the same scope check the row's own
   * mutating buttons apply rather than RBAC alone.
   */
  onHistory: (agentId: string, canModify: boolean) => void;
  /**
   * `menu` puts every action in the "More actions" menu with no pin button,
   * for a pinned tile, which shows its own pin.
   */
  variant?: "row" | "menu";
};

/**
 * One row dialect across the five entity surfaces: the two actions a row is
 * usually clicked for as labelled icon buttons, everything else in the row's
 * "More actions" menu with the destructive one last. This used to be a bare
 * `ButtonGroup` of five icons with no `tooltip` on any of them, so a permitted
 * user got no hover label at all — on Delete included.
 */
export function McpGatewayActions({
  agent,
  canModify: canModifyByAccess,
  onEdit,
  onDelete,
  onRestore,
  onPermanentlyDelete,
  onClone,
  onTogglePin,
  onHistory,
  variant = "row",
}: McpGatewayActionsProps) {
  const admin = useIsGlobalAdmin();
  // A gateway managed as code changes only through that code, whatever the
  // caller's grants; the reason replaces "not yours" on every refusal.
  const lockedReason = useIacManagedLockReason(agent.labels);
  const canModify = canModifyByAccess && !lockedReason;
  const refusalReason =
    lockedReason ??
    notYoursToChange({ resource: "mcp_gateway", scope: agent.scope });
  const actionModel = getAgentActionModel({ kind: "mcp_gateway", agent });
  const connectAction = agentAction(actionModel, "connect");
  const editAction = agentAction(actionModel, "edit");
  const cloneAction = agentAction(actionModel, "clone");
  const historyAction = agentAction(actionModel, "history");
  const deleteAction = agentAction(actionModel, "delete");
  const isBuiltIn = !!agent.builtIn;

  if (agent.deletedAt) {
    return (
      <TableRowActions
        permissionScope={agent.id}
        itemName={agent.name}
        actions={[
          {
            icon: <RotateCcw className="h-4 w-4" />,
            label: ACTION_LABEL.restore,
            permissions: deleteAction.permissions,
            disabled: !canModify,
            disabledTooltip: refusalReason,
            onClick: () => onRestore(agent.id),
          },
        ]}
        dropdownActions={[
          permanentDeleteRowAction({
            admin,
            onClick: () => onPermanentlyDelete(agent),
          }),
        ]}
      />
    );
  }

  const primaryActions: TableRowAction[] = [
    {
      icon: <Pencil className="h-4 w-4" />,
      label: editAction.label,
      permissions: editAction.permissions,
      disabled: !canModify,
      disabledTooltip: refusalReason,
      onClick: () => onEdit(agent),
      testId: `${E2eTestId.EditAgentButton}-${agent.name}`,
    },
  ];

  const dropdownActions: TableRowAction[] = [
    ...(connectAction.visible
      ? [
          {
            icon: <Plug className="h-4 w-4" />,
            label: connectAction.label,
            permissions: connectAction.permissions,
            href: connectAction.href,
            testId: `${E2eTestId.ConnectAgentButton}-${agent.name}`,
          },
        ]
      : []),
    {
      icon: <Copy className="h-4 w-4" />,
      label: cloneAction.label,
      permissions: cloneAction.permissions,
      disabled: isBuiltIn,
      disabledTooltip: isBuiltIn
        ? "Built-in MCP gateways cannot be cloned"
        : undefined,
      onClick: () => onClone(agent),
      testId: `${E2eTestId.CloneAgentButton}-${agent.name}`,
    },
    {
      icon: <History className="h-4 w-4" />,
      label: historyAction.label,
      permissions: historyAction.permissions,
      onClick: () => onHistory(agent.id, canModify),
      testId: `${E2eTestId.AgentVersionHistoryButton}-${agent.name}`,
    },
    {
      icon: <Trash2 className="h-4 w-4" />,
      label: deleteAction.label,
      permissions: deleteAction.permissions,
      disabled: isBuiltIn || !canModify,
      disabledTooltip: isBuiltIn
        ? "Built-in MCP gateways cannot be deleted"
        : refusalReason,
      variant: "destructive",
      onClick: () => onDelete(agent.id),
      testId: `${E2eTestId.DeleteAgentButton}-${agent.name}`,
    },
  ];

  if (variant === "menu") {
    return (
      <TableRowActions
        permissionScope={agent.id}
        itemName={agent.name}
        actions={[]}
        dropdownActions={[...primaryActions, ...dropdownActions]}
      />
    );
  }

  return (
    <div className="flex items-center gap-1.5">
      <RowPinButton
        name={agent.name}
        pinned={Boolean(agent.pinnedAt)}
        onToggle={() => onTogglePin(agent)}
      />
      <TableRowActions
        permissionScope={agent.id}
        itemName={agent.name}
        actions={primaryActions}
        dropdownActions={dropdownActions}
      />
    </div>
  );
}
