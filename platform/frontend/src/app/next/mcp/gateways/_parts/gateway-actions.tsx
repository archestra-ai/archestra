"use client";

import { E2eTestId, type Permissions } from "@archestra/shared";
import {
  Copy,
  History,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plug,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import type { useProfilesPaginated } from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { formatMissingPermissions } from "@/lib/auth/auth.utils";
import { ACTION_LABEL, notYoursToChange } from "@/lib/design/resource-lexicon";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useIsGlobalAdmin } from "@/lib/organization.query";
import { gatewayHref } from "./gateway-links";

export type GatewayRow = NonNullable<
  ReturnType<typeof useProfilesPaginated>["data"]
>["data"][number];

export type GatewayActionHandlers = {
  onDelete: (gateway: GatewayRow) => void;
  onRestore: (gateway: GatewayRow) => void;
  onPermanentlyDelete: (gateway: GatewayRow) => void;
  onClone: (gateway: GatewayRow) => void;
  onTogglePin: (gateway: GatewayRow) => void;
  /** Carries the row's scope check: restoring a version is an update. */
  onHistory: (gateway: GatewayRow, canModify: boolean) => void;
};

/**
 * A gateway's actions in the table: pin, Edit and the ⋯ menu (Connect, Clone,
 * Version history, Delete), revealed on hover by the row. A deleted gateway
 * offers Restore and Delete permanently. `variant="menu"` puts every action
 * in the ⋯ menu, for a pinned tile, which has its own Connect and unpin.
 *
 * Every refused action stays listed and says why: a built-in gateway, a
 * gateway managed as code, a missing permission (checked at this gateway's
 * scope), or one that isn't the reader's to change.
 */
export function GatewayActions({
  gateway,
  canModify: canModifyByAccess,
  variant = "row",
  handlers,
}: {
  gateway: GatewayRow;
  /** The scope check (computeCanModifyAgent), before the IaC lock. */
  canModify: boolean;
  variant?: "row" | "menu";
  handlers: GatewayActionHandlers;
}) {
  const lockedReason = useIacManagedLockReason(gateway.labels);
  const canModify = canModifyByAccess && !lockedReason;
  const refusal =
    lockedReason ??
    notYoursToChange({ resource: "mcp_gateway", scope: gateway.scope });
  const model = getAgentActionModel({ kind: "mcp_gateway", agent: gateway });
  const connect = agentAction(model, "connect");
  const edit = agentAction(model, "edit");
  const clone = agentAction(model, "clone");
  const history = agentAction(model, "history");
  const remove = agentAction(model, "delete");
  const isBuiltIn = !!gateway.builtIn;

  const readRefusal = useMissing(connect.permissions, gateway.id);
  const editRefusal = useMissing(edit.permissions, gateway.id);
  const cloneRefusal = useMissing(clone.permissions, gateway.id);
  const historyRefusal = useMissing(history.permissions, gateway.id);
  const deleteRefusal = useMissing(remove.permissions, gateway.id);
  const admin = useIsGlobalAdmin();

  const editReason = editRefusal ?? (canModify ? undefined : refusal);
  const deleteReason = isBuiltIn
    ? "Built-in MCP gateways cannot be deleted"
    : (deleteRefusal ?? (canModify ? undefined : refusal));
  const cloneReason = isBuiltIn
    ? "Built-in MCP gateways cannot be cloned"
    : cloneRefusal;
  const name = gateway.name;

  const menuTrigger = (
    <MenuTrigger asChild>
      <Button
        type="button"
        variant="ghost"
        icon
        aria-label={`More actions for ${name}`}
      >
        <MoreHorizontal />
      </Button>
    </MenuTrigger>
  );

  if (gateway.deletedAt) {
    const permanentReason = admin.isGlobalAdmin
      ? undefined
      : admin.isLoading
        ? "Checking your role…"
        : "Only an Admin or Platform Admin can permanently delete";
    const restoreReason = deleteRefusal ?? (canModify ? undefined : refusal);
    return (
      <div className="flex items-center justify-end gap-1">
        <Tooltip content={restoreReason}>
          <Button
            type="button"
            variant="ghost"
            aria-disabled={!!restoreReason || undefined}
            onClick={() => {
              if (!restoreReason) handlers.onRestore(gateway);
            }}
          >
            <RotateCcw />
            <span>{ACTION_LABEL.restore}</span>
          </Button>
        </Tooltip>
        <Menu>
          {menuTrigger}
          <MenuContent align="end">
            <MenuItem
              destructive
              icon={<Trash2 />}
              reason={permanentReason}
              onSelect={() => handlers.onPermanentlyDelete(gateway)}
            >
              {PERMANENT_DELETE_LABEL}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    );
  }

  const editHref = gatewayHref(gateway.id, "settings");
  const editItem = (
    <MenuItem
      icon={<Pencil />}
      reason={editReason}
      asChild={!editReason}
      data-testid={`${E2eTestId.EditAgentButton}-${name}`}
    >
      {editReason ? edit.label : <Link href={editHref}>{edit.label}</Link>}
    </MenuItem>
  );

  const items = (
    <>
      {connect.visible &&
        (readRefusal ? (
          <MenuItem icon={<Plug />} reason={readRefusal}>
            {connect.label}
          </MenuItem>
        ) : (
          <MenuItem
            icon={<Plug />}
            asChild
            data-testid={`${E2eTestId.ConnectAgentButton}-${name}`}
          >
            <Link href={gatewayHref(gateway.id, "connect")}>
              {connect.label}
            </Link>
          </MenuItem>
        ))}
      <MenuItem
        icon={<Copy />}
        reason={cloneReason}
        onSelect={() => handlers.onClone(gateway)}
        data-testid={`${E2eTestId.CloneAgentButton}-${name}`}
      >
        {clone.label}
      </MenuItem>
      <MenuItem
        icon={<History />}
        reason={historyRefusal}
        onSelect={() => handlers.onHistory(gateway, canModify)}
        data-testid={`${E2eTestId.AgentVersionHistoryButton}-${name}`}
      >
        {history.label}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        destructive
        icon={<Trash2 />}
        reason={deleteReason}
        onSelect={() => handlers.onDelete(gateway)}
        data-testid={`${E2eTestId.DeleteAgentButton}-${name}`}
      >
        {remove.label}
      </MenuItem>
    </>
  );

  if (variant === "menu") {
    return (
      <Menu>
        {menuTrigger}
        <MenuContent align="end">
          {editItem}
          {items}
        </MenuContent>
      </Menu>
    );
  }

  const pinned = Boolean(gateway.pinnedAt);
  return (
    <div className="flex items-center justify-end gap-1">
      <Tooltip content={pinned ? "Unpin" : "Pin"}>
        <Button
          type="button"
          variant="ghost"
          icon
          aria-label={`${pinned ? "Unpin" : "Pin"} ${name}`}
          aria-pressed={pinned}
          onClick={() => handlers.onTogglePin(gateway)}
        >
          {pinned ? <PinOff /> : <Pin />}
        </Button>
      </Tooltip>
      <Tooltip content={editReason ?? edit.label}>
        {editReason ? (
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={`${edit.label} ${name}`}
            aria-disabled
            data-testid={`${E2eTestId.EditAgentButton}-${name}`}
          >
            <Pencil />
          </Button>
        ) : (
          <Button
            asChild
            variant="ghost"
            icon
            aria-label={`${edit.label} ${name}`}
            data-testid={`${E2eTestId.EditAgentButton}-${name}`}
          >
            <Link href={editHref}>
              <Pencil />
            </Link>
          </Button>
        )}
      </Tooltip>
      <Menu>
        {menuTrigger}
        <MenuContent align="end">{items}</MenuContent>
      </Menu>
    </div>
  );
}

/** Why the reader lacks `permissions` at this gateway's scope, if they do. */
function useMissing(
  permissions: Permissions | undefined,
  scope: string,
): string | undefined {
  const { data: allowed, missingPermissions } = useHasPermissions(
    permissions ?? {},
    scope,
  );
  if (!permissions || allowed) return undefined;
  return formatMissingPermissions(missingPermissions ?? permissions);
}
