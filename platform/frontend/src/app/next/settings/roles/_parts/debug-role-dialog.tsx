"use client";

import { E2eTestId } from "@archestra/shared";
import { Eye } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { LoadError } from "@/components/kit/load-error";
import { RemoteUserSelect } from "@/components/remote-user-select";
import {
  useCanImpersonate,
  useImpersonateUser,
  useImpersonationCandidatesPage,
} from "@/lib/impersonation.query";

/**
 * "Debug a role": open the app as another person to see what their roles
 * let them do. Shown only to those who may impersonate, and only when
 * there is someone to impersonate; a failed lookup still shows it, so an
 * error doesn't pass for an empty organization.
 */
export function DebugRoleDialog() {
  const canImpersonate = useCanImpersonate();
  const [open, setOpen] = useState(false);
  // The first unsearched page decides whether anyone can be impersonated;
  // the picker reuses this cached page when it opens.
  const candidates = useImpersonationCandidatesPage({
    search: "",
    enabled: canImpersonate,
  });
  const { mutate: impersonate, isPending } = useImpersonateUser();
  const [userId, setUserId] = useState("");
  const hasCandidates = (candidates.data?.pages[0]?.data.length ?? 0) > 0;

  if (!canImpersonate) return null;
  if (!candidates.isLoading && !candidates.isLoadingError && !hasCandidates)
    return null;

  return (
    <>
      <Button
        type="button"
        data-testid={E2eTestId.ImpersonationDebugRoleButton}
        onClick={() => setOpen(true)}
      >
        <Eye aria-hidden />
        Debug a role
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        size="sm"
        title="View the app as someone else"
        description="The session ends after an hour, or when you return from the banner."
        footer={
          <>
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              data-testid={E2eTestId.ImpersonationViewAsButton}
              disabled={!userId || isPending}
              onClick={() => {
                if (userId) impersonate(userId);
              }}
            >
              View as this person
            </Button>
          </>
        }
      >
        {candidates.isLoadingError ? (
          <LoadError
            title="Couldn't load people to impersonate"
            error={candidates.error}
            onRetry={() => void candidates.refetch()}
          />
        ) : (
          <RemoteUserSelect
            source="impersonable"
            value={userId}
            onValueChange={setUserId}
            disabled={candidates.isLoading}
            placeholder={
              candidates.isLoading ? "Loading people…" : "Choose a person"
            }
            className="w-full"
          />
        )}
      </Dialog>
    </>
  );
}
