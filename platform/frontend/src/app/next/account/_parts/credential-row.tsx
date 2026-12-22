"use client";

import type { Permissions } from "@archestra/shared";
import {
  MoreHorizontal,
  Pencil,
  Plug,
  RefreshCw,
  Trash2,
  Unplug,
} from "lucide-react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { TABLE_ROW_ACTION_CLASS, Td, Tr } from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import {
  RuntimeCredentialIcon,
  runtimeCredentialIconOf,
} from "@/components/runtime-credential-icon";
import { CREDENTIAL_KIND_LABELS } from "@/components/settings/runtime-credentials-section";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import {
  formatMissingPermissions,
  holdsItemGrant,
} from "@/lib/auth/auth.utils";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import {
  type RuntimeCredentialDefinition,
  useDeleteRuntimeCredential,
  useRuntimeCredentialUsage,
} from "@/lib/runtime-credentials.query";

/**
 * One credential: its icon, name and description, whether your value is
 * connected, its type, and what you can do with it. The rules are Settings
 * → Credentials' (`RuntimeCredentialActions`): Connect or Replace your value
 * (`credential:use`), Edit for who may change it or its access, Disconnect
 * when connected, Delete for who may delete it; built-in ones can't be
 * edited or deleted. A refused action stays in the menu and says why.
 */
export function CredentialRow({
  definition,
  host,
  providedByClass,
  onConnect,
  onDisconnect,
  onEdit,
  onDelete,
}: {
  definition: RuntimeCredentialDefinition;
  /** A GitLab token's host. */
  host?: string;
  /**
   * Adds the "Provided by" column (Organization or Each user), with this
   * column class, for Settings → Credentials, which lists both.
   */
  providedByClass?: string;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const organizationScope = definition.allowOrganization;
  const connected = organizationScope
    ? definition.organizationConfigured
    : definition.personalConfigured;
  const { data: grants } = useScopedCapabilities();
  const holds = (action: "update" | "manage-permissions") =>
    holdsItemGrant({
      grants,
      resource: "credential",
      action,
      id: definition.id,
    });
  // An organization value is the credential itself, so setting it is an
  // edit. A personal value is the reader's own, so connecting one is use.
  // `use` is an item-scoped action the role permission type doesn't list.
  const connectPermission = (
    organizationScope ? { credential: ["update"] } : { credential: ["use"] }
  ) as Permissions;
  const connectReason = useRefusal(connectPermission, definition.id);
  const disconnectReason = useRefusal(
    organizationScope ? { credential: ["update"] } : {},
    definition.id,
  );
  // Managed as code: its edit, sharing and delete are locked; its value is not.
  const lockedReason = useIacManagedLockReason(definition.labels);
  const deleteRefusal = useRefusal({ credential: ["delete"] }, definition.id);
  const deleteReason = lockedReason ?? deleteRefusal;
  // The dialog also holds the access tab, so managing who has access opens
  // it even without the right to edit the credential itself.
  const canEdit =
    !definition.builtIn && (holds("update") || holds("manage-permissions"));
  const hasMenu =
    !!connectReason || canEdit || connected || !definition.builtIn;
  const kindLabel = CREDENTIAL_KIND_LABELS[definition.kind];

  return (
    <Tr>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70">
            <RuntimeCredentialIcon
              icon={runtimeCredentialIconOf(definition)}
              className="size-4"
              size={16}
            />
          </span>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <Truncate className="font-medium text-strong">
                {definition.name}
              </Truncate>
              {connected && (
                <Chip tone="success" dot>
                  Connected
                </Chip>
              )}
              {definition.builtIn && <Chip tone="muted">Built-in</Chip>}
              <LabelTags labels={definition.labels} />
            </div>
            {definition.description ? (
              <Truncate className="text-xs text-muted-foreground">
                {definition.description}
              </Truncate>
            ) : (
              // Under the Type column's width, the type shows here.
              <span className="block truncate text-xs text-muted-foreground @xl:hidden">
                {kindLabel}
              </span>
            )}
          </div>
        </div>
      </Td>
      <Td className="hidden @xl:table-cell">
        <span className="block truncate">{kindLabel}</span>
        {host && (
          <span className="block truncate text-xs text-muted-foreground">
            {host}
          </span>
        )}
      </Td>
      {providedByClass && (
        <Td className={providedByClass}>
          <span className="block truncate">
            {organizationScope ? "Organization" : "Each user"}
          </span>
        </Td>
      )}
      <Td actions className="pr-4">
        <div className="flex items-center justify-end gap-1">
          {!connectReason && (
            <Button type="button" onClick={onConnect}>
              {connected ? <RefreshCw aria-hidden /> : <Plug aria-hidden />}
              {connected ? "Replace" : "Connect"}
            </Button>
          )}
          {hasMenu && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label={`More actions for ${definition.name}`}
                  className={TABLE_ROW_ACTION_CLASS}
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                {/* Refused, Connect moves here, where it can say why. */}
                {connectReason && (
                  <MenuItem
                    icon={connected ? <RefreshCw /> : <Plug />}
                    reason={connectReason}
                  >
                    {connected ? "Replace" : "Connect"}
                  </MenuItem>
                )}
                {canEdit && (
                  <MenuItem
                    icon={<Pencil />}
                    reason={lockedReason}
                    onSelect={onEdit}
                  >
                    Edit
                  </MenuItem>
                )}
                {connected && (
                  <MenuItem
                    icon={<Unplug />}
                    destructive
                    reason={disconnectReason}
                    onSelect={onDisconnect}
                  >
                    Disconnect
                  </MenuItem>
                )}
                {!definition.builtIn && (
                  <MenuItem
                    icon={<Trash2 />}
                    destructive
                    reason={deleteReason}
                    onSelect={onDelete}
                  >
                    Delete
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
          )}
        </div>
      </Td>
    </Tr>
  );
}

/** Why the reader can't take an action on this credential; null when they can. */
function useRefusal(permissions: Permissions, scope: string): string | null {
  const { data: permitted, missingPermissions } = useHasPermissions(
    permissions,
    scope,
  );
  if (Object.keys(permissions).length === 0 || permitted) return null;
  return formatMissingPermissions(missingPermissions ?? permissions);
}

/**
 * Delete a credential, after checking where it's used: one still in use
 * can't be deleted, and the dialog lists where to remove it first.
 */
export function DeleteCredentialDialog({
  definition,
  onClose,
}: {
  definition: RuntimeCredentialDefinition | null;
  onClose: () => void;
}) {
  const remove = useDeleteRuntimeCredential();
  const usage = useRuntimeCredentialUsage(
    definition?.key ?? null,
    definition !== null,
  );
  const users = [
    ...(usage.data?.agents ?? []),
    ...(usage.data?.resources ?? []),
  ];
  const inUse = users.length > 0;
  return (
    <ConfirmDialog
      open={definition !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Delete credential?"
      description={
        <span className="block space-y-3">
          {usage.isPending ? (
            <span className="block">
              Checking where this credential is used…
            </span>
          ) : usage.isError ? (
            <span className="block text-danger">
              Couldn't check where this credential is used. Try again before
              deleting.
            </span>
          ) : inUse ? (
            <>
              <span className="block">
                Remove this credential from these first:
              </span>
              <span className="block rounded-md border p-2">
                {users.map((user) => (
                  <Link
                    key={user.id}
                    href={usageHref(user)}
                    className="block truncate rounded px-2 py-1 text-foreground hover:bg-muted"
                  >
                    {user.name}
                  </Link>
                ))}
              </span>
            </>
          ) : (
            <span className="block">
              {definition?.name ?? "This credential"} and its connected value
              will be deleted for good.
            </span>
          )}
        </span>
      }
      confirmLabel="Delete"
      pendingLabel="Deleting…"
      isPending={remove.isPending}
      confirmDisabled={usage.isPending || usage.isError || inUse}
      onConfirm={() => {
        if (!definition) return;
        remove.mutate(
          { key: definition.key, name: definition.name },
          { onSuccess: onClose },
        );
      }}
    />
  );
}

/** Where to remove a credential from what uses it: an agent, or its list. */
function usageHref(user: { id: string; kind?: string }): string {
  if (!user.kind) return `/agents/${user.id}`;
  switch (user.kind) {
    case "mcp":
      return "/mcp/registry";
    case "knowledge":
      return "/knowledge/knowledge-bases";
    case "copilot":
      return "/llm/model-providers";
    case "skill":
      return "/skills";
    default:
      return "/plugins";
  }
}
