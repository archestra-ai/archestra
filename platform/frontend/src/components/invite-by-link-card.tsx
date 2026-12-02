"use client";

import {
  type AnyRoleName,
  E2eTestId,
  getEmailLengthProblem,
  MEMBER_ROLE_NAME,
} from "@archestra/shared";
import { QueryErrorResetBoundary } from "@tanstack/react-query";
import { Check, Copy, Loader2 } from "lucide-react";
import { useCallback, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { toast } from "sonner";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { Button } from "@/components/ui/button";
import { DialogForm, DialogStickyFooter } from "@/components/ui/dialog";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import { RoleSelect } from "@/components/ui/role-select";
import { copyToClipboard } from "@/lib/clipboard";
import { useRoleNames } from "@/lib/hooks/use-role-names";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import {
  InvitationEmailTakenError,
  useCreateInvitation,
} from "@/lib/organization.query";
import { buildInvitationLink } from "@/lib/utils/invitation-link";

interface InviteByLinkCardProps {
  organizationId?: string;
  onInvitationCreated?: () => void;
}

function InviteByLinkCardContent({
  organizationId,
  onInvitationCreated,
}: InviteByLinkCardProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AnyRoleName>(MEMBER_ROLE_NAME);
  const roleNames = useRoleNames();
  // The invitation as the server stored it: its email is the one the link and
  // the Invitations tab carry (lower case, whatever was typed).
  const [invitation, setInvitation] = useState<{
    id: string;
    email: string;
  } | null>(null);
  const [isCopied, setIsCopied] = useState(false);

  const createMutation = useCreateInvitation(organizationId);
  const submitOnce = useSubmitLock(createMutation.isPending);
  const invitationLink = invitation
    ? buildInvitationLink({
        invitationId: invitation.id,
        email: invitation.email,
      })
    : "";

  // Validate email format, and the lengths the server applies to an invitation.
  const emailLengthProblem = getEmailLengthProblem(email);
  const isValidEmail =
    email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !emailLengthProblem;
  // An email that is already a member or already invited: said at the field.
  const emailTaken =
    createMutation.error instanceof InvitationEmailTakenError
      ? createMutation.error.message
      : null;

  const handleGenerateLink = useCallback(
    () =>
      submitOnce(async () => {
        // A refusal is shown in the form (a role notice, or a line under the
        // email) or was toasted by the mutation.
        const data = await createMutation
          .mutateAsync({ email, role })
          .catch(() => null);
        if (data) {
          setInvitation({ id: data.id, email: data.email });
          onInvitationCreated?.();
        }
      }),
    [submitOnce, email, role, createMutation, onInvitationCreated],
  );

  const handleCopyLink = useCallback(async () => {
    if (!invitationLink) return;

    await copyToClipboard(invitationLink);
    setIsCopied(true);
    toast.success("Link copied", {
      description: "Invitation link copied to clipboard",
    });

    setTimeout(() => setIsCopied(false), 2000);
  }, [invitationLink]);

  const handleReset = useCallback(() => {
    setEmail("");
    setRole(MEMBER_ROLE_NAME);
    setInvitation(null);
    setIsCopied(false);
    createMutation.reset();
  }, [createMutation]);

  return (
    <DialogForm className="flex min-h-0 flex-1 flex-col" onSubmit={() => {}}>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {!invitation ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="email">Email address</Label>
              <FieldDescription id="email-description">
                The email of the person you want to invite
              </FieldDescription>
              <Input
                id="email"
                type="email"
                placeholder="user@example.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  // The refusal was about the email as it stood.
                  if (createMutation.isError) createMutation.reset();
                }}
                disabled={createMutation.isPending}
                aria-invalid={emailTaken ? true : undefined}
                aria-describedby={
                  emailTaken
                    ? "email-description email-problem"
                    : "email-description"
                }
                data-testid={E2eTestId.InviteEmailInput}
              />
              {email && !isValidEmail && (
                <p className="text-xs text-destructive">
                  {emailLengthProblem ?? "Please enter a valid email address"}
                </p>
              )}
              {emailTaken && (
                <p
                  id="email-problem"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {emailTaken}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="role">Roles</Label>
              <FieldDescription id="role-description">
                The roles this person will have in your organization
              </FieldDescription>
              <RoleSelect
                multiple
                id="role"
                aria-describedby="role-description"
                value={role}
                onValueChange={(value) => {
                  setRole(value as AnyRoleName);
                  createMutation.reset();
                }}
                disabled={createMutation.isPending}
                placeholder="Select a role"
                data-testid={E2eTestId.InviteRoleSelect}
                className="w-full"
              />
            </div>
            <RoleAssignmentBlockedNotice
              error={createMutation.error}
              name={roleNames(role).join(", ")}
            />
          </>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="invitation-link">Invitation link</Label>
            <FieldDescription id="invitation-link-description">
              Send this link to{" "}
              <span className="font-medium">{invitation.email}</span>. They join
              with these roles:{" "}
              <span className="font-medium">{roleNames(role).join(", ")}</span>
            </FieldDescription>
            <div className="flex items-center gap-2">
              <Input
                id="invitation-link"
                aria-describedby="invitation-link-description"
                value={invitationLink}
                readOnly
                className="flex-1"
                data-testid={E2eTestId.InvitationLinkInput}
              />
              <Button
                type="button"
                size="icon"
                variant="outline"
                onClick={handleCopyLink}
                aria-label="Copy invitation link"
                data-testid={E2eTestId.InvitationLinkCopyButton}
              >
                {isCopied ? (
                  <Check className="h-4 w-4 text-green-600" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
            </div>
          </div>
        )}
      </div>
      <DialogStickyFooter>
        {invitation ? (
          <>
            <Button onClick={handleReset} type="button" variant="outline">
              Create another
            </Button>
            <Button type="button" onClick={handleCopyLink}>
              {isCopied ? (
                <Check className="h-4 w-4 text-green-600" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
              <span>Copy link</span>
            </Button>
          </>
        ) : (
          <>
            <div />
            <PermissionButton
              permissions={{ invitation: ["create"] }}
              onClick={handleGenerateLink}
              // An email the server refused stays refused until it changes.
              disabled={
                createMutation.isPending || !isValidEmail || !!emailTaken
              }
              data-testid={E2eTestId.GenerateInvitationButton}
            >
              {createMutation.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              <span>Generate invitation link</span>
            </PermissionButton>
          </>
        )}
      </DialogStickyFooter>
    </DialogForm>
  );
}

export function InviteByLinkCard({
  organizationId,
  onInvitationCreated,
}: InviteByLinkCardProps) {
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary
          onReset={reset}
          fallbackRender={({ error, resetErrorBoundary }) => (
            <div className="space-y-4 py-4">
              <p
                className="text-sm text-destructive"
                data-testid={E2eTestId.InvitationErrorMessage}
              >
                {error instanceof Error
                  ? error.message
                  : "Failed to create invitation"}
              </p>
              <Button onClick={resetErrorBoundary} variant="outline">
                Try Again
              </Button>
            </div>
          )}
        >
          <InviteByLinkCardContent
            organizationId={organizationId}
            onInvitationCreated={onInvitationCreated}
          />
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}
