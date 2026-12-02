// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useRef } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { FormDialog } from "@/components/form-dialog";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { DialogStickyFooter } from "@/components/ui/dialog";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useBulkDeleteRoles, useDeleteRole } from "@/lib/role.query";
import {
  describeHowToFreeRole,
  describeRoleHolders,
  joinRoleHolders,
} from "./role-holders.ee";

type Role = archestraApiTypes.GetRoleResponses["200"];

/**
 * Deletes a custom role, or says why it cannot be deleted yet. A role someone
 * still holds is refused by the server, so the dialog reads the role's usage
 * first: it names who holds the role and where to see them, and offers Delete
 * only for a role nobody holds.
 */
export function RoleDeleteDialog({
  role,
  onOpenChange,
  onDeleted,
  holdersHref,
}: {
  /** The role to delete, with `usage`; null keeps the dialog closed. */
  role: Role | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
  /** Where the holders are listed. Omit on the page that lists them. */
  holdersHref?: string;
}) {
  const deleteMutation = useDeleteRole();
  const lastRoleRef = useRef<Role | null>(role);
  const lastHoldersHrefRef = useRef<string | undefined>(holdersHref);
  if (role) {
    lastRoleRef.current = role;
    lastHoldersHrefRef.current = holdersHref;
  }
  const displayedRole = role ?? lastRoleRef.current;
  const displayedHoldersHref = role ? holdersHref : lastHoldersHrefRef.current;
  const holders = displayedRole?.usage
    ? describeRoleHolders(displayedRole.usage)
    : [];

  if (displayedRole && holders.length > 0) {
    return (
      <FormDialog
        open={!!role}
        onOpenChange={onOpenChange}
        title="This role is in use"
        description={`"${displayedRole.name}" is assigned to ${joinRoleHolders(holders)}. ${displayedRole.usage ? describeHowToFreeRole(displayedRole.usage) : ""}`}
        size="small"
      >
        <DialogStickyFooter className="mt-0 border-t-0 shadow-none">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
          {displayedHoldersHref && (
            <Button asChild>
              <Link href={displayedHoldersHref}>See who holds it</Link>
            </Button>
          )}
        </DialogStickyFooter>
      </FormDialog>
    );
  }

  return (
    <DeleteConfirmDialog
      open={!!role}
      onOpenChange={onOpenChange}
      title="Delete role"
      description={`Delete "${displayedRole?.name ?? ""}"? This cannot be undone.`}
      isPending={deleteMutation.isPending}
      onConfirm={() => {
        if (!role) return;
        deleteMutation.mutate(role.id, {
          onSuccess: (deleted) => {
            if (deleted) onDeleted();
          },
        });
      }}
    />
  );
}

/**
 * Deletes several custom roles. It reads the usage the list already holds, as
 * the dialog for one role does: only the roles nobody holds are sent, the
 * ones in use are named with their holders before anything is deleted, and a
 * selection of nothing but roles in use offers no Delete at all.
 */
export function RolesBulkDeleteDialog({
  roles,
  open,
  onOpenChange,
  onDeleted,
}: {
  /** The selected roles, with `usage`. */
  roles: Role[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Every role that could be deleted was. */
  onDeleted: () => void;
}) {
  const bulkDelete = useBulkDeleteRoles();
  const lastRolesRef = useRef<Role[]>(roles);
  if (open && roles.length > 0) {
    lastRolesRef.current = roles;
  }
  const displayedRoles =
    open && roles.length > 0 ? roles : lastRolesRef.current;
  const inUse = displayedRoles.filter(isHeld);
  const free = displayedRoles.filter((role) => !isHeld(role));
  const kept = inUse.length > 0 ? listHeldRoles(inUse) : "";

  if (free.length === 0) {
    return (
      <FormDialog
        open={open}
        onOpenChange={onOpenChange}
        title={
          inUse.length === 1 ? "This role is in use" : "These roles are in use"
        }
        description={`A role can be deleted once nobody holds it. Still assigned: ${kept}.`}
        size="small"
      >
        <DialogStickyFooter className="mt-0 border-t-0 shadow-none">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
        </DialogStickyFooter>
      </FormDialog>
    );
  }

  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={free.length === 1 ? "Delete role" : "Delete roles"}
      description={
        <>
          <span>Delete {countRoles(free.length)}? This cannot be undone.</span>
          {inUse.length > 0 && (
            <span className="mt-2 block">
              {countRoles(inUse.length)} {inUse.length === 1 ? "is" : "are"} in
              use and {inUse.length === 1 ? "stays" : "stay"}: {kept}.
            </span>
          )}
        </>
      }
      isPending={bulkDelete.isPending}
      onConfirm={() => {
        const targets = roles.filter((role) => !isHeld(role));
        if (targets.length === 0) return;
        bulkDelete.mutate(targets, {
          onSuccess: (outcome) => {
            reportBulkOutcome({
              outcome,
              verb: "Deleted",
              failureVerb: "delete",
              noun: "role",
            });
            onOpenChange(false);
            if (outcome.failed.length === 0) onDeleted();
          },
        });
      }}
      confirmLabel={free.length === 1 ? "Delete role" : "Delete roles"}
      pendingLabel="Deleting..."
    />
  );
}

// ===================================================================
// Internal
// ===================================================================

function isHeld(role: Role): boolean {
  return role.usage ? describeRoleHolders(role.usage).length > 0 : false;
}

/** `"Support" (2 users), "QA" (1 team and 1 service account) and 2 more`. */
function listHeldRoles(roles: Role[]): string {
  const named = roles
    .slice(0, HELD_ROLES_NAMED)
    .map(
      (role) =>
        `"${role.name}" (${joinRoleHolders(role.usage ? describeRoleHolders(role.usage) : [])})`,
    )
    .join(", ");
  const more = roles.length - HELD_ROLES_NAMED;
  return more > 0 ? `${named} and ${more} more` : named;
}

function countRoles(count: number): string {
  return `${count} ${count === 1 ? "role" : "roles"}`;
}

/** How many roles in use a bulk dialog names before it starts counting. */
const HELD_ROLES_NAMED = 3;
