"use client";

import { type AnyRoleName, MEMBER_ROLE_NAME } from "@archestra/shared";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { KitRoleSelect } from "@/components/roles/kit-role-select";
import { useCreateInvitation } from "@/lib/organization.query";
import { formatRoleName } from "@/lib/utils/role";

/**
 * Invite someone by link: their email and roles, then the link to send them.
 * Mounted only while open, so closing forgets the form and the link.
 */
export function InviteUserDialog({
  organizationId,
  onClose,
}: {
  organizationId: string;
  onClose: () => void;
}) {
  const create = useCreateInvitation(organizationId);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>(MEMBER_ROLE_NAME);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [invited, setInvited] = useState({ email: "", role: "" });

  const submit = async () => {
    if (create.isPending || link) return;
    const trimmed = email.trim();
    if (!EMAIL_PATTERN.test(trimmed)) {
      setEmailError(trimmed ? "Enter a valid email." : "Enter an email.");
      document.getElementById(EMAIL_ID)?.focus();
      return;
    }
    // A refused role shows as a notice under the roles.
    const data = await create
      .mutateAsync({ email: trimmed, role: role as AnyRoleName })
      .catch(() => null);
    if (!data) return;
    const name = trimmed
      .split("@")[0]
      .split(".")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
    setInvited({ email: trimmed, role });
    setLink(
      `${window.location.origin}/auth/sign-up-with-invitation?invitationId=${data.id}&email=${encodeURIComponent(trimmed)}&name=${encodeURIComponent(name)}`,
    );
  };

  const startOver = () => {
    setEmail("");
    setRole(MEMBER_ROLE_NAME);
    setEmailError(null);
    setLink(null);
    create.reset();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={link ? "Invitation link created" : "Invite user"}
      description={
        link ? (
          <span>
            Send it to {invited.email}. They join as{" "}
            {formatRoleName(invited.role)}.
          </span>
        ) : undefined
      }
      onSubmit={link ? undefined : () => void submit()}
      footer={
        link ? (
          <>
            <Button type="button" onClick={startOver}>
              Invite another
            </Button>
            <Button type="button" variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        ) : (
          <>
            <Button type="button" onClick={onClose} disabled={create.isPending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={create.isPending}>
              {create.isPending && (
                <Loader2 aria-hidden className="animate-spin" />
              )}
              <span>Create invitation link</span>
            </Button>
          </>
        )
      }
    >
      {link ? (
        <CodeBlock code={link} label="invitation link" />
      ) : (
        <div className="grid gap-4">
          <Field label="Email" id={EMAIL_ID} error={emailError}>
            <Input
              type="email"
              value={email}
              placeholder="name@example.com"
              autoComplete="off"
              onChange={(event) => {
                setEmail(event.target.value);
                setEmailError(null);
              }}
            />
          </Field>
          <Field label="Roles" id={ROLES_ID}>
            <KitRoleSelect
              id={ROLES_ID}
              value={role}
              onValueChange={(next) => {
                setRole(next);
                create.reset();
              }}
            />
          </Field>
          <RoleAssignmentBlockedNotice
            error={create.error}
            name={formatRoleName(role)}
          />
        </div>
      )}
    </Dialog>
  );
}

// === Internal helpers

const EMAIL_ID = "invite-user-email";
const ROLES_ID = "invite-user-roles";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
