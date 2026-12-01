"use client";

import {
  FileX,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  PowerOff,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { AgentIcon } from "@/components/agent-icon";
import { CreatedByCell } from "@/components/created-by-cell";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { FederatedCredentialsTab } from "@/components/federated-credentials-section";
import { OverviewSummary } from "@/components/overview-summary";
import { PageBackLink } from "@/components/page-back-link";
import { QueryLoadError } from "@/components/query-load-error";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { AccountHealthBadge } from "@/components/service-account-status-badge";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { PermissionButton } from "@/components/ui/permission-button";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { getAccountHealth } from "@/lib/service-account-status";
import {
  type ServiceAccountDetail,
  useBulkSetServiceAccountsDisabled,
  useDeleteServiceAccount,
  useServiceAccount,
} from "@/lib/service-account.query";
import { useTeam } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatRoleName } from "@/lib/utils/role";
// SPDX-SnippetEnd
import {
  DisableServiceAccountsDialog,
  disableInsteadHint,
} from "./disable-confirm-dialogs";
import { ServiceAccountApiKeys } from "./service-account-api-keys";
import { ServiceAccountDialog } from "./service-account-dialog";

/**
 * A service account: what it is and who may use it, then one tab per way to
 * sign in as it. Credentials and the account's own details are edited in
 * dialogs without leaving the page.
 */
export function ServiceAccountDetailPage({
  serviceAccountId,
}: {
  serviceAccountId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: canRead, isPending: isCheckingPermissions } = useHasPermissions(
    { serviceAccount: ["read"] },
  );
  const { data: canUpdate } = useHasPermissions(
    { serviceAccount: ["update"] },
    serviceAccountId,
  );
  const { data: canDelete } = useHasPermissions(
    { serviceAccount: ["delete"] },
    serviceAccountId,
  );
  const {
    data: account,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useServiceAccount(serviceAccountId);
  const setDisabledMutation = useBulkSetServiceAccountsDisabled();
  const deleteMutation = useDeleteServiceAccount();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);
  const heldAccountRef = useRef<typeof account>(null);
  if (account) heldAccountRef.current = account;
  const displayedAccount = isLeavingAfterDelete
    ? (account ?? heldAccountRef.current)
    : account;
  // The record is known to be missing: there is nothing its tabs could show.
  const missing = !isPending && !isLoadingError && !displayedAccount;
  // The credential tabs' create dialogs, opened by the header's main button.
  const [createKeyOpen, setCreateKeyOpen] = useState(false);
  const [addCredentialOpen, setAddCredentialOpen] = useState(false);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const federationAvailable = useEnterpriseFeature("core");
  // SPDX-SnippetEnd

  const tabParam = searchParams.get("tab");
  const activeTab: DetailTab = DETAIL_TABS.some((tab) => tab.id === tabParam)
    ? (tabParam as DetailTab)
    : "overview";
  const setDisabledMutate = setDisabledMutation.mutate;
  // The same request and the same toast as the list's row action.
  const setDisabled = useCallback(
    (target: { id: string; name: string }, disabled: boolean) =>
      setDisabledMutate(
        { accounts: [target], disabled },
        {
          onSuccess: (outcome) => {
            reportBulkOutcome({
              outcome,
              verb: disabled ? "Disabled" : "Enabled",
              failureVerb: disabled ? "disable" : "enable",
              noun: "service account",
            });
            setDisableOpen(false);
          },
        },
      ),
    [setDisabledMutate],
  );

  useLayoutEffect(() => {
    setPageHeader({
      title: displayedAccount ? (
        <span className="block min-w-0 truncate">{displayedAccount.name}</span>
      ) : (
        "Service account"
      ),
      documentTitle: displayedAccount?.name ?? "Service account",
      icon: displayedAccount ? (
        <AgentIcon icon={displayedAccount.icon} size={24} />
      ) : undefined,
      backLink: (
        <PageBackLink href="/settings/service-accounts">
          Back to service accounts
        </PageBackLink>
      ),
      // No tabs for a record that does not exist: they would open nothing.
      tabs: missing
        ? undefined
        : DETAIL_TABS.map((tab) => ({
            label: tab.label,
            href: detailTabHref(pathname, tab.id),
            // The overview is the absence of `?tab=`, so it is a prefix of
            // every other tab's URL; selection is decided here rather than by
            // matching.
            selected: activeTab === tab.id,
          })),
    });
    return () => setPageHeader(null);
  }, [setPageHeader, displayedAccount, activeTab, pathname, missing]);

  const editRequested = searchParams.get("edit") === "1";
  useEffect(() => {
    if (!editRequested || canUpdate === undefined) return;
    if (canUpdate && displayedAccount) setEditOpen(true);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("edit");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }, [
    editRequested,
    canUpdate,
    displayedAccount,
    pathname,
    router,
    searchParams,
  ]);

  useLayoutEffect(() => {
    if (!displayedAccount) {
      setActionButton(null);
      return;
    }
    // The header's main button is the tab's own main action; on the
    // credential tabs, editing the account moves into the menu.
    const primary =
      activeTab === "api-keys" ? (
        <PermissionButton
          permissions={{ serviceAccount: ["update"] }}
          permissionScope={displayedAccount.id}
          size="sm"
          onClick={() => setCreateKeyOpen(true)}
        >
          <Plus className="size-4" />
          <span>Create key</span>
        </PermissionButton>
      ) : activeTab === "federated-credentials" ? (
        federationAvailable ? (
          <PermissionButton
            permissions={{ serviceAccount: ["update"] }}
            permissionScope={displayedAccount.id}
            size="sm"
            onClick={() => setAddCredentialOpen(true)}
          >
            <Plus className="size-4" />
            <span>Add credential</span>
          </PermissionButton>
        ) : null
      ) : (
        <PermissionButton
          permissions={{ serviceAccount: ["update"] }}
          permissionScope={displayedAccount.id}
          size="sm"
          onClick={() => setEditOpen(true)}
        >
          <Pencil className="size-4" />
          <span className="max-sm:sr-only">Edit</span>
        </PermissionButton>
      );
    const editInMenu = activeTab !== "overview" && canUpdate;
    setActionButton(
      <div className="flex shrink-0 items-center gap-2">
        {primary}
        {(canUpdate || canDelete) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon-sm">
                <MoreHorizontal className="size-4" />
                <span className="sr-only">More actions</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {editInMenu && (
                <DropdownMenuItem onClick={() => setEditOpen(true)}>
                  <Pencil className="size-4" />
                  Edit service account
                </DropdownMenuItem>
              )}
              {canUpdate && (
                <DropdownMenuItem
                  onClick={() =>
                    displayedAccount.disabled
                      ? setDisabled(displayedAccount, false)
                      : setDisableOpen(true)
                  }
                >
                  {displayedAccount.disabled ? (
                    <Power className="size-4" />
                  ) : (
                    <PowerOff className="size-4" />
                  )}
                  {displayedAccount.disabled
                    ? "Enable service account"
                    : "Disable service account"}
                </DropdownMenuItem>
              )}
              {canDelete && (
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeleteOpen(true)}
                >
                  <Trash2 className="size-4" />
                  Delete service account
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>,
    );
    return () => setActionButton(null);
  }, [
    setActionButton,
    displayedAccount,
    canUpdate,
    canDelete,
    setDisabled,
    activeTab,
    federationAvailable,
  ]);

  if (!isCheckingPermissions && !canRead) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Access denied</AlertTitle>
        <AlertDescription>
          You do not have permission to view service accounts.
        </AlertDescription>
      </Alert>
    );
  }
  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load this service account"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }
  if (isPending && !displayedAccount) {
    return <Skeleton className="h-64 w-full" />;
  }
  if (!displayedAccount) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX />
          </EmptyMedia>
          <EmptyTitle>Service account not found</EmptyTitle>
          <EmptyDescription>
            This service account doesn&apos;t exist, or was deleted.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <>
      {activeTab === "overview" && <Overview account={displayedAccount} />}
      {activeTab === "api-keys" && (
        <ServiceAccountApiKeys
          serviceAccount={displayedAccount}
          canUpdate={!!canUpdate}
          createOpen={createKeyOpen}
          onCreateOpenChange={setCreateKeyOpen}
        />
      )}
      {/* SPDX-SnippetBegin
          SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
      {activeTab === "federated-credentials" && (
        <FederatedCredentialsTab
          owner={{ kind: "serviceAccount", id: displayedAccount.id }}
          canUpdate={!!canUpdate}
          createOpen={addCredentialOpen}
          onCreateOpenChange={setAddCredentialOpen}
        />
      )}
      {/* SPDX-SnippetEnd */}
      <DeleteConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete service account"
        description={
          <span className="break-words">
            {`Delete "${displayedAccount.name}"? Its API keys stop working immediately.${disableInsteadHint(displayedAccount)}`}
          </span>
        }
        isPending={deleteMutation.isPending}
        onConfirm={() =>
          deleteMutation.mutate(displayedAccount.id, {
            onSuccess: (deleted) => {
              if (deleted) {
                setIsLeavingAfterDelete(true);
                router.push("/settings/service-accounts");
              }
            },
          })
        }
      />
      <DisableServiceAccountsDialog
        accounts={disableOpen ? [displayedAccount] : null}
        isPending={setDisabledMutation.isPending}
        onCancel={() => setDisableOpen(false)}
        onConfirm={() => setDisabled(displayedAccount, true)}
      />
      <ServiceAccountDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        account={displayedAccount}
      />
    </>
  );
}

// === Internal helpers

/** The overview is the page itself; every other tab is a `?tab=` on it. */
function detailTabHref(pathname: string, tab: DetailTab) {
  return tab === "overview" ? pathname : `${pathname}?tab=${tab}`;
}

type DetailTab = "overview" | "api-keys" | "federated-credentials";

const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "api-keys", label: "API keys" },
  { id: "federated-credentials", label: "Federated credentials" },
];

function Overview({ account }: { account: ServiceAccountDetail }) {
  const roles = account.role
    .split(",")
    .map((role) => formatRoleName(role.trim()));
  const { data: team } = useTeam(account.teamId ?? undefined);

  return (
    <SettingsSectionGroup>
      {/* What the account is for leads; then only what the account has: an
          empty team, no labels or "never used" say nothing a reader needs, so
          those facts fall out. */}
      <OverviewSummary
        description={account.description}
        facts={[
          {
            label: "Status",
            value: <AccountHealthBadge health={getAccountHealth(account)} />,
          },
          {
            // "Roles", as the list's column and the form's field are named.
            label: "Roles",
            value: (
              <span className="flex flex-wrap gap-1">
                {roles.map((role) => (
                  <Badge key={role} variant="secondary">
                    {role}
                  </Badge>
                ))}
              </span>
            ),
          },
          account.teamId
            ? { label: "Team", value: <span>{team?.name ?? "…"}</span> }
            : null,
          account.labels.length > 0
            ? {
                label: "Labels",
                value: (
                  <span className="flex flex-wrap gap-1">
                    {account.labels.map((label) => (
                      <Badge key={label.key} variant="outline">
                        {label.key}: {label.value}
                      </Badge>
                    ))}
                  </span>
                ),
              }
            : null,
          account.lastUsedAt
            ? {
                label: "Last used",
                value: (
                  <span title={new Date(account.lastUsedAt).toLocaleString()}>
                    {formatRelativeTimeFromNow(account.lastUsedAt)}
                  </span>
                ),
              }
            : null,
          {
            label: "Created",
            value: (
              <span className="flex items-center gap-1.5">
                <span title={new Date(account.createdAt).toLocaleString()}>
                  {formatRelativeTimeFromNow(account.createdAt)}
                </span>
                {account.createdBy && (
                  <>
                    <span className="text-muted-foreground">by</span>
                    <CreatedByCell createdBy={account.createdBy} />
                  </>
                )}
              </span>
            ),
          },
        ]}
      />
      {/* SPDX-SnippetBegin
          SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
      {/* Saves on its own, so whoever may manage access but not edit the
          account still can. */}
      <SettingsSection
        title="Permissions"
        description="Who can see, edit, or use this service account."
      >
        <ResourceAccessSection
          resource="serviceAccount"
          id={account.id}
          standalone
          hideAudience
        />
      </SettingsSection>
      {/* SPDX-SnippetEnd */}
    </SettingsSectionGroup>
  );
}
