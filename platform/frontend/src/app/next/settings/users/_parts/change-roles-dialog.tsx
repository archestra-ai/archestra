"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { Field } from "@/components/kit/field";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { KitRoleSelect } from "@/components/roles/kit-role-select";
import { type Member, useUpdateMemberRole } from "@/lib/member.query";
import { formatRoleName } from "@/lib/utils/role";

/** A member's roles, changed in a dialog. Mounted only while open. */
export function ChangeRolesDialog({
  member,
  onClose,
}: {
  member: Member;
  onClose: () => void;
}) {
  const update = useUpdateMemberRole();
  const [role, setRole] = useState(member.role);
  const save = async () => {
    if (update.isPending) return;
    if (role === member.role) {
      onClose();
      return;
    }
    const updated = await update
      .mutateAsync({ memberId: member.id, role })
      // The dialog shows a refused role; other errors were toasted.
      .catch(() => null);
    if (updated) onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Change roles of ${member.name || member.email}`}
      onSubmit={() => void save()}
      footer={
        <>
          <Button type="button" onClick={onClose} disabled={update.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={update.isPending}>
            {update.isPending && (
              <Loader2 aria-hidden className="animate-spin" />
            )}
            <span>Save roles</span>
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Roles" id={ROLES_ID}>
          <KitRoleSelect
            id={ROLES_ID}
            value={role}
            onValueChange={(next) => {
              setRole(next);
              update.reset();
            }}
          />
        </Field>
        <RoleAssignmentBlockedNotice
          error={update.error}
          name={formatRoleName(role)}
        />
      </div>
    </Dialog>
  );
}

const ROLES_ID = "change-roles";
