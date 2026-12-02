"use client";

import { E2eTestId } from "@archestra/shared";
import { Eye } from "lucide-react";
import { useState } from "react";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { QueryLoadError } from "@/components/query-load-error";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";
import {
  useCanImpersonate,
  useImpersonateUser,
  useImpersonationCandidatesPage,
} from "@/lib/impersonation.query";

const RolesListEnterprise = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("@/components/roles/roles-list.ee").then((m) => ({
    default: m.RolesList,
  })),
);

/**
 * Compact dialog entry point for the role debugger, sitting opposite the roles
 * search field rather than in a full-width callout, so the page leads with the
 * roles themselves.
 */
function RoleDebuggerDialog() {
  const canImpersonate = useCanImpersonate();
  const [open, setOpen] = useState(false);
  // The first unsearched page decides whether anyone can be impersonated;
  // the picker reuses this cached page when it opens.
  const {
    data: firstPage,
    isLoading,
    isLoadingError: isCandidatesLoadError,
    refetch: refetchCandidates,
  } = useImpersonationCandidatesPage({ search: "", enabled: canImpersonate });
  const { mutate: impersonate, isPending } = useImpersonateUser();
  const [selectedUserId, setSelectedUserId] = useState<string>("");
  const [confirmMinWidth, setConfirmMinWidth] = useState<number | undefined>(
    undefined,
  );
  const hasCandidates = (firstPage?.pages[0]?.data.length ?? 0) > 0;

  if (!canImpersonate) return null;
  // A single-user organization has nobody to impersonate, so the trigger would
  // only ever open onto an empty picker. Errors keep it visible: hiding then
  // would make a failed fetch look like an empty org.
  if (!isLoading && !isCandidatesLoadError && !hasCandidates) {
    return null;
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        data-testid={E2eTestId.ImpersonationDebugRoleButton}
        onClick={() => setOpen(true)}
      >
        <Eye className="h-4 w-4" aria-hidden="true" />
        <span>View as user</span>
      </Button>
      <StandardDialog
        open={open}
        onOpenChange={(next) => {
          if (isPending) return;
          if (!next) setConfirmMinWidth(undefined);
          setOpen(next);
        }}
        size="small"
        title="View the app as another user"
        footer={
          <Button
            variant="outline"
            data-testid={E2eTestId.ImpersonationViewAsButton}
            disabled={!selectedUserId || isPending}
            style={
              isPending && confirmMinWidth
                ? { minWidth: confirmMinWidth }
                : undefined
            }
            onClick={(event) => {
              if (!selectedUserId) return;
              setConfirmMinWidth(event.currentTarget.offsetWidth || undefined);
              impersonate(selectedUserId);
            }}
          >
            <Eye className="h-4 w-4" aria-hidden="true" />
            <span>{isPending ? "Switching..." : "View as user"}</span>
          </Button>
        }
      >
        {isCandidatesLoadError ? (
          <QueryLoadError
            title="Couldn't load users to impersonate"
            onRetry={() => refetchCandidates()}
          />
        ) : (
          <RemoteUserSelect
            source="impersonable"
            value={selectedUserId}
            onValueChange={setSelectedUserId}
            disabled={isLoading}
            placeholder={isLoading ? "Loading users..." : "Select a user"}
            className="w-full"
          />
        )}
      </StandardDialog>
    </>
  );
}

export default function RolesSettingsPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <ErrorBoundary>
      <SmallTeamTierBanner featureName="RBAC" />
      <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
        <RolesListEnterprise headerAction={<RoleDebuggerDialog />} />
      </DisabledEnterpriseSection>
    </ErrorBoundary>
  );
}
