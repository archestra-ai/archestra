"use client";

import { E2eTestId } from "@archestra/shared";
import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import {
  Copy,
  Eye,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCog,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { AssignedRoles } from "@/components/assigned-roles";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import {
  CollectionFilters,
  FilterBar,
  filterSearchClass,
} from "@/components/filter-bar";
import { FormDialog } from "@/components/form-dialog";
import { InviteByLinkCard } from "@/components/invite-by-link-card";
import { LoadingWrapper } from "@/components/loading";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { SearchInput } from "@/components/search-input";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { SortableHeader } from "@/components/sortable-header";
import { TableRowActions } from "@/components/table-row-actions";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import { PermissionButton } from "@/components/ui/permission-button";
import { RoleSelect } from "@/components/ui/role-select";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { type BulkOutcome, reportBulkOutcome } from "@/lib/bulk-action";
import { copyToClipboard } from "@/lib/clipboard";
import { useDisableInvitations } from "@/lib/config/config.query";
import { useControlledRowSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRoleNames } from "@/lib/hooks/use-role-names";
import {
  useCanImpersonate,
  useImpersonateUser,
} from "@/lib/impersonation.query";
import {
  type Invitation,
  type Member,
  useAllMatchingMembers,
  useBulkDeleteMembers,
  useCancelInvitationMutation,
  useInvitationsPaginated,
  useMembersPaginated,
  useRemoveMember,
  useUpdateMemberRole,
} from "@/lib/member.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useActiveOrganizationId,
  useDeletePendingSignupMember,
  useMemberSignupStatus,
  useOrganization,
} from "@/lib/organization.query";
import { buildInvitationLink } from "@/lib/utils/invitation-link";
import {
  type PaginationChange,
  paginationHistoryMode,
} from "@/lib/utils/table-pagination";
import { cn } from "@/lib/utils/tailwind";
import { useSetSettingsAction } from "../layout";
import { RemoveUserDialog } from "./_parts/remove-user-dialog";
import {
  deactivatedUserNote,
  pendingSignupLabel,
} from "./_parts/user-row-status";

export default function UsersPageClient() {
  return (
    <ErrorBoundary>
      <SmallTeamTierBanner />
      <UsersPageContent />
    </ErrorBoundary>
  );
}

function UsersPageContent() {
  const setActionButton = useSetSettingsAction();
  const { data: activeOrganizationId, isPending: isOrgPending } =
    useActiveOrganizationId();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const invitationsEnabled = useInvitationsEnabled();
  // A deployment with invitations turned off has no invitations tab to select,
  // so a `?tab=invitations` link (a bookmark, or one shared before the flag was
  // flipped) resolves to the users tab rather than an unreachable panel.
  const tabFromUrl = searchParams.get("tab") || "users";
  const activeTab =
    tabFromUrl === "invitations" && invitationsEnabled
      ? "invitations"
      : "users";

  const setActiveTab = useCallback(
    (tab: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("tab", tab);
      params.delete("page");
      params.delete("name");
      params.delete("role");
      router.push(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  useEffect(() => {
    setActionButton(
      activeOrganizationId ? (
        <InviteUserButton organizationId={activeOrganizationId} />
      ) : null,
    );

    return () => setActionButton(null);
  }, [activeOrganizationId, setActionButton]);

  // With invitations off there is only one thing to show, so no tablist is
  // rendered — and a tabpanel whose aria-labelledby points at a tab button that
  // does not exist is worse than a plain container.
  const tabPanelProps = invitationsEnabled
    ? ({
        // Single always-mounted panel keeps each tab's aria-controls
        // pointing at an element that exists (the panel's content swaps).
        role: "tabpanel",
        id: USERS_TABPANEL_ID,
        "aria-labelledby": `${activeTab}-tab`,
      } as const)
    : {};

  return (
    <LoadingWrapper isPending={isOrgPending} loadingFallback={null}>
      {activeOrganizationId ? (
        <div className="space-y-6" {...tabPanelProps}>
          {activeTab === "users" ? (
            <MembersTab
              activeTab={activeTab}
              onTabChange={setActiveTab}
              organizationId={activeOrganizationId}
            />
          ) : (
            <InvitationsTab
              activeTab={activeTab}
              onTabChange={setActiveTab}
              organizationId={activeOrganizationId}
            />
          )}
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          You are not part of any organization yet. Please refresh or sign in
          again.
        </div>
      )}
    </LoadingWrapper>
  );
}

const USERS_TABPANEL_ID = "users-tabpanel";

const USER_TABS = [
  { id: "users", label: "Users" },
  { id: "invitations", label: "Invitations" },
] as const;

/**
 * Whether this deployment can invite anyone at all.
 *
 * Invitations are a deployment-level switch
 * (`ARCHESTRA_AUTH_DISABLE_INVITATIONS`), not a permission: with them off the
 * invite endpoints refuse, so every invitation affordance — the invite button
 * and the invitations tab — stays hidden rather than leading somewhere that
 * cannot work. `undefined` means the public config is still in flight; treat
 * that as off so the affordance never flashes in and then disappears.
 */
function useInvitationsEnabled() {
  const disableInvitations = useDisableInvitations();
  return disableInvitations === undefined ? false : !disableInvitations;
}

function TabButtons({
  activeTab,
  onTabChange,
}: {
  activeTab: string;
  onTabChange: (tab: string) => void;
}) {
  const invitationsEnabled = useInvitationsEnabled();
  const tabs = USER_TABS.filter(
    (tab) => tab.id !== "invitations" || invitationsEnabled,
  );

  // Switching tabs swaps the whole MembersTab/InvitationsTab subtree —
  // including this component — so the newly active tab button must be
  // re-focused after the replacement mounts or keyboard focus drops to <body>.
  const selectTab = (tabId: string) => {
    onTabChange(tabId);
    requestAnimationFrame(() => {
      document.getElementById(`${tabId}-tab`)?.focus();
    });
  };

  // A switcher with a single destination is a label, not a control.
  if (tabs.length < 2) return null;

  return (
    <div
      role="tablist"
      aria-label="Users and invitations"
      // `h-8 p-0.5` keeps the switcher level with the filter bar's controls;
      // the stock `p-1` around size-sm buttons stands 8px taller than the row.
      className="flex h-8 items-center gap-1 rounded-lg bg-muted p-0.5"
    >
      {tabs.map((tab) => {
        const isActive = activeTab === tab.id;
        return (
          <Button
            key={tab.id}
            role="tab"
            id={`${tab.id}-tab`}
            aria-selected={isActive}
            aria-controls={USERS_TABPANEL_ID}
            tabIndex={isActive ? 0 : -1}
            variant={isActive ? "secondary" : "ghost"}
            size="sm"
            onClick={() => selectTab(tab.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                selectTab(tab.id === "users" ? "invitations" : "users");
              }
            }}
            className={cn("h-7 px-3", isActive && "shadow-sm")}
          >
            {tab.label}
          </Button>
        );
      })}
    </div>
  );
}

function InviteUserButton({ organizationId }: { organizationId: string }) {
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const { data: canInvite } = useHasPermissions({ invitation: ["create"] });
  const invitationsEnabled = useInvitationsEnabled();

  if (!invitationsEnabled || !canInvite) return null;

  return (
    <>
      <PermissionButton
        permissions={{ invitation: ["create"] }}
        size="sm"
        onClick={() => setInviteDialogOpen(true)}
      >
        <Plus className="h-4 w-4" />
        Invite user
      </PermissionButton>

      {/* Medium, like Change roles: the role picker's menu is wider than a
          small dialog and would hang over its edge. */}
      <FormDialog
        open={inviteDialogOpen}
        onOpenChange={setInviteDialogOpen}
        title="Invite user"
        size="medium"
      >
        <InviteByLinkCard organizationId={organizationId} />
      </FormDialog>
    </>
  );
}

// ===
// Members Tab
// ===

function MembersTab({
  activeTab,
  onTabChange,
  organizationId,
}: {
  activeTab: string;
  onTabChange: (tab: string) => void;
  organizationId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { data: organization } = useOrganization();

  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setPagination: handlePaginationChange,
    updateQueryParams,
  } = useDataTableQueryParams({ legacyPageSizeParam: LEGACY_PAGE_SIZE_PARAM });

  const nameFilter = searchParams.get("name") || "";
  const roleFilter = searchParams.get("role") || "";

  // The list is sorted by the server, a page at a time, so the order lives in
  // the URL with the page. Without a choice it is by name, A to Z.
  const sorting = parseMemberSorting(searchParams);
  const {
    data: membersResponse,
    isPending,
    isFetching,
  } = useMembersPaginated({
    limit: pageSize,
    offset,
    name: nameFilter || undefined,
    role: roleFilter || undefined,
    sortBy: sorting.sortBy,
    sortDirection: sorting.sortDirection,
  });
  const [settledNameFilter, setSettledNameFilter] = useState(nameFilter);
  useEffect(() => {
    if (!isFetching) {
      setSettledNameFilter(nameFilter);
    }
  }, [isFetching, nameFilter]);
  const isSearchLoading = isFetching && nameFilter !== settledNameFilter;

  const updateMemberRole = useUpdateMemberRole();
  const bulkDeleteMembers = useBulkDeleteMembers();
  const removeMember = useRemoveMember();
  const pageMemberIds = membersResponse?.data?.map((member) => member.userId);
  const { data: signupStatus } = useMemberSignupStatus({
    userIds: pageMemberIds ?? [],
    enabled: (pageMemberIds?.length ?? 0) > 0,
  });
  const { mutate: deletePendingSignupMember } = useDeletePendingSignupMember();

  const { data: session } = useSession();
  const currentUserId = session?.user.id;
  const canImpersonate = useCanImpersonate();
  const { mutate: impersonateUser, isPending: isImpersonatingUser } =
    useImpersonateUser();

  const [changingRole, setChangingRole] = useState<{
    member: Member;
    newRole: string;
  } | null>(null);
  const [removingMember, setRemovingMember] = useState<Member | null>(null);
  const [viewingAs, setViewingAs] = useState<Member | null>(null);

  const members = membersResponse?.data || [];
  const pagination = membersResponse?.pagination;

  // A refused removal reads the list again. When the person is no longer on
  // it (someone else removed them first), the dialog has nobody left to
  // remove and closes; any other refusal leaves it open to try again.
  const removalRefused = removeMember.isError;
  const resetRemoval = removeMember.reset;
  const removingMemberGone =
    !!removingMember &&
    !isFetching &&
    !!membersResponse &&
    !membersResponse.data.some((member) => member.id === removingMember.id);
  useEffect(() => {
    if (!removalRefused || !removingMemberGone) return;
    setRemovingMember(null);
    resetRemoval();
  }, [removalRefused, removingMemberGone, resetRemoval]);

  /**
   * Pending-signup users are ordinary rows of the `member` table — the
   * signup-status endpoint just reports which of them have no account record
   * yet — so `/api/members` already returns them, on whichever page they sort
   * onto. Their pending-ness is therefore an attribute of a member row, looked
   * up here, and never a row of its own: prepending them produced a duplicate
   * of each on page one, a first page longer than the page size, and a total
   * inflated past the real member count, which in turn advertised a trailing
   * page whose offset lands beyond the last member and renders empty.
   */
  const pendingSignupByUserId = useMemo(
    () =>
      new Map(
        (signupStatus?.pendingSignupMembers ?? []).map((pending) => [
          pending.userId,
          pending,
        ]),
      ),
    [signupStatus?.pendingSignupMembers],
  );
  const pendingSignupFor = useCallback(
    (member: Member) => pendingSignupByUserId.get(member.userId),
    [pendingSignupByUserId],
  );

  // Show the column while the requirement is on, and keep showing it once
  // anyone is enrolled — turning the requirement off should not blind admins
  // to who still has 2FA.
  const showTwoFactorColumn =
    !!organization?.requireTwoFactor ||
    members.some((member) => member.twoFactorEnabled);

  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [bulkRemoveOpen, setBulkRemoveOpen] = useState(false);
  const clearSelection = useCallback(() => {
    setRowSelection({});
    setEscalatedFor(null);
  }, []);

  /**
   * Your own membership is never part of a selection — removing yourself from
   * the organization mid-batch would revoke the session doing the removing.
   */
  const isSelf = useCallback(
    (row: Member) => row.userId === currentUserId,
    [currentUserId],
  );

  const filterSignature = JSON.stringify({ nameFilter, roleFilter });
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const allMatchingSelected = escalatedFor === filterSignature;
  const { effectiveRowSelection, onRowSelectionChange } =
    useControlledRowSelection({
      rowSelection,
      setRowSelection,
      rows: members,
      getRowId: (row) => row.id,
      allMatchingSelected,
      clearEscalation: () => setEscalatedFor(null),
      canSelect: (row) => !isSelf(row),
    });
  const { data: allMatchingMembers, isFetching: isFetchingAllMatching } =
    useAllMatchingMembers(
      { name: nameFilter || undefined, role: roleFilter || undefined },
      { enabled: allMatchingSelected },
    );

  const pageSelection = members.filter(
    (row) => !isSelf(row) && effectiveRowSelection[row.id],
  );
  const selectedMembers =
    allMatchingSelected && allMatchingMembers
      ? allMatchingMembers.filter((row) => !isSelf(row))
      : pageSelection;

  const selectableTotal = allMatchingMembers
    ? allMatchingMembers.filter((row) => !isSelf(row)).length
    : Math.max(0, (pagination?.total ?? 0) - (members.some(isSelf) ? 1 : 0));

  const columns = useMemo<ColumnDef<Member>[]>(
    () => [
      createSelectColumn<Member>({
        rowLabel: (row) => `Select ${row.email}`,
        allLabel: "Select all users on this page",
        canSelect: (row) => !isSelf(row),
        disabledReason: () => "You cannot remove your own account",
      }),
      {
        id: "avatar",
        size: 40,
        header: "",
        cell: ({ row }) => {
          const member = row.original;
          const initials = getInitials(member.name || member.email);
          return (
            <div className="flex items-center justify-center">
              <Avatar className="h-8 w-8">
                {member.image && (
                  <AvatarImage
                    src={member.image}
                    alt={member.name ?? undefined}
                  />
                )}
                <AvatarFallback className="text-xs">{initials}</AvatarFallback>
              </Avatar>
            </div>
          );
        },
      },
      {
        // Named after the API's sort column, as is `createdAt` below.
        id: "name",
        accessorKey: "name",
        size: 240,
        minSize: 136,
        header: ({ column }) => <SortableHeader column={column} label="User" />,
        cell: ({ row }) => (
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-medium truncate">
                {row.original.name || "Unknown"}
              </span>
            </div>
            <div className="text-xs text-muted-foreground truncate">
              {row.original.email}
            </div>
          </div>
        ),
      },
      {
        id: "role",
        header: "Roles",
        size: 128,
        enableSorting: false,
        cell: ({ row }) => <AssignedRoles role={row.original.role} />,
      },
      ...(showTwoFactorColumn
        ? [
            {
              id: "twoFactor",
              header: "2FA",
              size: 116,
              enableSorting: false,
              cell: ({ row }) =>
                pendingSignupFor(row.original) ? (
                  <span className="text-sm text-muted-foreground">—</span>
                ) : row.original.twoFactorEnabled ? (
                  <span
                    className="inline-flex items-center gap-1 text-sm text-green-600 dark:text-green-500"
                    title="Two-factor authentication enrolled"
                  >
                    <ShieldCheck className="h-4 w-4" />
                    <span>Enrolled</span>
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center gap-1 text-sm text-amber-600 dark:text-amber-500"
                    title="Not yet enrolled — signed out until they set 2FA up"
                  >
                    <ShieldAlert className="h-4 w-4" />
                    <span>Not enrolled</span>
                  </span>
                ),
            } satisfies ColumnDef<Member>,
          ]
        : []),
      {
        id: "createdAt",
        accessorKey: "createdAt",
        size: 112,
        header: ({ column }) => (
          <SortableHeader column={column} label="Joined" />
        ),
        cell: ({ row }) => {
          const member = row.original;
          if (member.softDeleted) {
            return (
              <span className="text-sm text-muted-foreground">Deactivated</span>
            );
          }
          const pending = pendingSignupFor(member);
          if (pending) {
            return (
              <span className="text-sm text-muted-foreground">
                {pendingSignupLabel(pending)}
              </span>
            );
          }
          return (
            <span className="text-sm text-muted-foreground">
              {formatDistanceToNow(new Date(member.createdAt), {
                addSuffix: true,
              })}
            </span>
          );
        },
      },
      {
        id: "actions",
        header: "Actions",
        size: 120,
        enableHiding: false,
        enableSorting: false,
        cell: ({ row }) => {
          const member = row.original;
          const pending = pendingSignupFor(member);
          if (pending) {
            return (
              <TableRowActions
                itemName={member.email}
                actions={[
                  {
                    icon: <Copy className="h-4 w-4" />,
                    label: "Copy invitation link",
                    disabled: !pending.invitationId,
                    disabledTooltip: pending.invitationId
                      ? undefined
                      : "No invitation link available",
                    onClick: async () => {
                      if (!pending.invitationId) return;
                      await copyToClipboard(
                        buildInvitationLink({
                          invitationId: pending.invitationId,
                          email: member.email,
                        }),
                      );
                      toast.success("Invitation link copied");
                    },
                  },
                  {
                    icon: <Trash2 className="h-4 w-4" />,
                    label: "Remove user",
                    variant: "destructive",
                    permissions: { member: ["delete"] },
                    onClick: () => deletePendingSignupMember(member.userId),
                  },
                ]}
              />
            );
          }

          // Every listed member except the caller can be impersonated.
          const canImpersonateThisUser =
            canImpersonate &&
            !!currentUserId &&
            member.userId !== currentUserId;
          // Nobody removes their own account: the server refuses it, so the
          // action is left off your own row, like its checkbox.
          const canRemoveThisUser = !isSelf(member);

          return (
            <TableRowActions
              itemName={member.email}
              actions={[
                {
                  icon: <UserCog className="h-4 w-4" />,
                  label: "Change roles",
                  permissions: { member: ["update"] },
                  onClick: () =>
                    setChangingRole({ member, newRole: member.role }),
                },
                ...(canImpersonateThisUser
                  ? [
                      {
                        icon: <Eye className="h-4 w-4" />,
                        label: "View as user",
                        permissions: { member: ["impersonate"] },
                        testId: `${E2eTestId.ImpersonationViewAsButton}-${member.userId}`,
                        // Asks first, as the Roles page does: one stray click
                        // next to Remove would otherwise switch the session.
                        onClick: () => setViewingAs(member),
                      },
                    ]
                  : []),
                ...(canRemoveThisUser
                  ? [
                      {
                        icon: <Trash2 className="h-4 w-4" />,
                        label: "Remove user",
                        variant: "destructive" as const,
                        permissions: { member: ["delete"] as const },
                        onClick: () => setRemovingMember(member),
                      },
                    ]
                  : []),
              ]}
            />
          );
        },
      },
    ],
    [
      canImpersonate,
      currentUserId,
      deletePendingSignupMember,
      isSelf,
      pendingSignupFor,
      showTwoFactorColumn,
    ],
  );

  const hasActiveFilters = Boolean(nameFilter || roleFilter);
  const clearFilters = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("name");
    params.delete("role");
    params.set("page", "1");
    const query = params.toString();
    router.push(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [pathname, router, searchParams]);

  return (
    <BulkActionsScope>
      <CollectionFilters>
        <FilterBar
          onClearFilters={hasActiveFilters ? clearFilters : undefined}
          actions={
            <TabButtons activeTab={activeTab} onTabChange={onTabChange} />
          }
          search={
            <SearchInput
              isLoading={isSearchLoading}
              objectNamePlural="users"
              searchFields={["name", "email"]}
              paramName="name"
              className={filterSearchClass}
            />
          }
        >
          <RoleFilterDropdown />
        </FilterBar>
      </CollectionFilters>

      <LoadingWrapper isPending={isPending} loadingFallback={null}>
        <BulkActions
          count={selectedMembers.length}
          noun="user"
          onClear={clearSelection}
          busy={bulkDeleteMembers.isPending || isFetchingAllMatching}
          selectAllMatching={{
            total: selectableTotal,
            pageFullySelected:
              members.length > 0 &&
              members
                .filter((row) => !isSelf(row))
                .every((row) => effectiveRowSelection[row.id]),
            pageCount: pageSelection.length,
            active: allMatchingSelected,
            onSelectAll: () => setEscalatedFor(filterSignature),
            matchDescription: nameFilter
              ? "match this search query"
              : "match the current filters",
          }}
        >
          <PermissionButton
            permissions={{ member: ["delete"] }}
            variant="destructive"
            size="sm"
            onClick={() => setBulkRemoveOpen(true)}
          >
            <Trash2 className="h-4 w-4" />
            <span>Remove</span>
          </PermissionButton>
        </BulkActions>

        <DataTable
          columns={columns}
          data={members}
          // A deactivated user is greyed out, except the row menu that
          // removes them; hovering the row says why.
          getRowClassName={(member) =>
            member.softDeleted
              ? "[&>td:not(:last-child)]:opacity-50"
              : undefined
          }
          getRowTooltip={(member) =>
            member.softDeleted
              ? deactivatedUserNote(member.softDeleted)
              : undefined
          }
          rowSelection={effectiveRowSelection}
          onRowSelectionChange={onRowSelectionChange}
          hideSelectedCount
          sorting={[
            { id: sorting.sortBy, desc: sorting.sortDirection === "desc" },
          ]}
          onSortingChange={([next]) =>
            updateQueryParams({
              page: "1",
              sortBy: next?.id ?? null,
              sortDirection: next ? (next.desc ? "desc" : "asc") : null,
            })
          }
          manualSorting
          manualPagination
          getRowId={(row) => row.id}
          pagination={{
            pageIndex,
            pageSize,
            total: pagination?.total || 0,
          }}
          onPaginationChange={handlePaginationChange}
          isLoading={isFetching}
          emptyIcon={Users}
          emptyMessage="No users yet"
          filteredEmptyMessage="No users match your filters"
          emptyDescription="Invite people to give them access to this organization."
          emptyAction={<InviteUserButton organizationId={organizationId} />}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
          fixedWidthColumnIds={[
            "avatar",
            "role",
            "twoFactor",
            "createdAt",
            "actions",
          ]}
          flexibleColumnIds={["name"]}
        />
      </LoadingWrapper>
      {/* Change Role Dialog */}
      {changingRole && (
        <ChangeRoleDialog
          member={changingRole.member}
          open={!!changingRole}
          onOpenChange={(open) => {
            if (open) return;
            setChangingRole(null);
            updateMemberRole.reset();
          }}
          onConfirm={async (newRole) => {
            const updated = await updateMemberRole
              .mutateAsync({
                memberId: changingRole.member.id,
                role: newRole,
              })
              // The dialog shows a refused role; other errors were toasted.
              .catch(() => null);
            if (!updated) return;
            setChangingRole(null);
          }}
          onRoleChange={() => updateMemberRole.reset()}
          error={updateMemberRole.error}
          isPending={updateMemberRole.isPending}
        />
      )}

      {/* The bulk Remove asks what the row's Remove asks: who takes over
          what the members share, with a preview of what is deleted. */}
      {bulkRemoveOpen && selectedMembers.length > 0 && (
        <RemoveUserDialog
          members={selectedMembers}
          isPending={bulkDeleteMembers.isPending}
          onOpenChange={setBulkRemoveOpen}
          onConfirm={(newOwnerId) => {
            const labels = new Map(
              selectedMembers.map((member) => [
                pendingSignupFor(member)
                  ? `pendingSignup:${member.userId}`
                  : `member:${member.id}`,
                member.email,
              ]),
            );
            bulkDeleteMembers.mutate(
              {
                targets: selectedMembers.map((member) =>
                  pendingSignupFor(member)
                    ? { kind: "pendingSignup" as const, id: member.userId }
                    : { kind: "member" as const, id: member.id },
                ),
                newOwnerId,
              },
              {
                onSuccess: (outcome) => {
                  reportBulkOutcome({
                    outcome: toBulkOutcome(outcome, labels),
                    verb: "Removed",
                    failureVerb: "remove",
                    noun: "user",
                  });
                  setBulkRemoveOpen(false);
                  if (outcome.failed.length === 0) clearSelection();
                },
              },
            );
          }}
        />
      )}

      {removingMember && (
        <RemoveUserDialog
          members={[removingMember]}
          isPending={removeMember.isPending}
          onOpenChange={(open) => !open && setRemovingMember(null)}
          onConfirm={(newOwnerId) =>
            // A refusal is toasted by the mutation and leaves the dialog open.
            removeMember.mutate(
              { memberId: removingMember.id, newOwnerId },
              { onSuccess: () => setRemovingMember(null) },
            )
          }
        />
      )}

      {viewingAs && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => !open && setViewingAs(null)}
          title={`View the app as ${viewingAs.name || viewingAs.email}?`}
          description={
            <>
              You see the app with their permissions for one hour, or until you
              click <em>Return to admin</em> in the banner.
            </>
          }
          isPending={isImpersonatingUser}
          onConfirm={() => impersonateUser(viewingAs.userId)}
          confirmLabel="View as user"
          pendingLabel="Switching..."
          confirmVariant="default"
        />
      )}
    </BulkActionsScope>
  );
}

function RoleFilterDropdown() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const currentRole = searchParams.get("role") || "all";

  const handleChange = useCallback(
    (value: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value === "all") {
        params.delete("role");
      } else {
        params.set("role", value);
      }
      params.set("page", "1");
      router.push(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  return (
    <RoleSelect
      mode="filter"
      value={currentRole}
      onValueChange={handleChange}
      data-testid={E2eTestId.UsersRoleFilter}
    />
  );
}

function ChangeRoleDialog({
  member,
  open,
  onOpenChange,
  onConfirm,
  onRoleChange,
  error,
  isPending,
}: {
  member: Member;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (role: string) => void;
  onRoleChange: () => void;
  error: unknown;
  isPending: boolean;
}) {
  const [selectedRole, setSelectedRole] = useState(member.role);
  const roleNames = useRoleNames();

  useEffect(() => {
    setSelectedRole(member.role);
  }, [member.role]);

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Change roles"
      description={
        <>
          Update the roles for{" "}
          <span className="font-medium text-foreground">
            {member.name || member.email}
          </span>
        </>
      }
      // Wide enough for the role picker's menu, which a small dialog is not.
      size="medium"
    >
      <DialogBody className="space-y-4">
        <RoleSelect
          multiple
          value={selectedRole}
          onValueChange={(role) => {
            setSelectedRole(role);
            onRoleChange();
          }}
          ariaLabel="Roles"
          className="w-full"
        />
        <RoleAssignmentBlockedNotice
          error={error}
          name={roleNames(selectedRole).join(", ")}
        />
      </DialogBody>
      <DialogStickyFooter>
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          onClick={() => onConfirm(selectedRole)}
          disabled={isPending || selectedRole === member.role}
        >
          {isPending ? "Updating..." : "Update roles"}
        </Button>
      </DialogStickyFooter>
    </FormDialog>
  );
}

// ===
// Invitations Tab
// ===

function InvitationsTab({
  activeTab,
  onTabChange,
  organizationId,
}: {
  activeTab: string;
  onTabChange: (tab: string) => void;
  organizationId: string;
}) {
  const { searchParams, pageIndex, pageSize, offset, updateQueryParams } =
    useDataTableQueryParams({ legacyPageSizeParam: LEGACY_PAGE_SIZE_PARAM });
  const emailFilter = searchParams.get("name") || "";

  const {
    data: invitationsResponse,
    isPending,
    isFetching,
  } = useInvitationsPaginated({
    email: emailFilter || undefined,
    limit: pageSize,
    offset,
  });
  const [settledEmailFilter, setSettledEmailFilter] = useState(emailFilter);
  useEffect(() => {
    if (!isFetching) {
      setSettledEmailFilter(emailFilter);
    }
  }, [emailFilter, isFetching]);
  const isSearchLoading = isFetching && emailFilter !== settledEmailFilter;

  const cancelInvitation = useCancelInvitationMutation();
  const [cancellingInvitation, setCancellingInvitation] =
    useState<Invitation | null>(null);

  const handlePaginationChange = useCallback(
    (
      newPagination: { pageIndex: number; pageSize: number },
      change?: PaginationChange,
    ) => {
      updateQueryParams(
        {
          page: String(newPagination.pageIndex + 1),
          pageSize: String(newPagination.pageSize),
          [LEGACY_PAGE_SIZE_PARAM]: null,
          tab: "invitations",
        },
        { history: paginationHistoryMode(change) },
      );
    },
    [updateQueryParams],
  );

  const invitations = invitationsResponse?.data || [];
  const pagination = invitationsResponse?.pagination;

  const columns = useMemo<ColumnDef<Invitation>[]>(
    () => [
      {
        id: "email",
        header: "Email",
        size: 260,
        minSize: 148,
        cell: ({ row }) => (
          <span
            title={row.original.email}
            className="block max-w-[16rem] truncate font-medium sm:max-w-[26rem]"
          >
            {row.original.email}
          </span>
        ),
      },
      {
        id: "role",
        header: "Roles",
        size: 124,
        cell: ({ row }) => (
          <AssignedRoles role={row.original.role ?? "member"} />
        ),
      },
      {
        id: "status",
        header: "Status",
        size: 92,
        cell: ({ row }) => {
          const expired = isExpired(row.original);
          return (
            <Badge variant={expired ? "destructive" : "secondary"}>
              {expired
                ? "Expired"
                : row.original.status.charAt(0).toUpperCase() +
                  row.original.status.slice(1).toLowerCase()}
            </Badge>
          );
        },
      },
      {
        id: "expires",
        header: "Expires",
        size: 108,
        cell: ({ row }) => (
          <span className="text-sm text-muted-foreground">
            {formatDistanceToNow(new Date(row.original.expiresAt), {
              addSuffix: true,
            })}
          </span>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        size: 88,
        enableHiding: false,
        cell: ({ row }) => (
          <TableRowActions
            itemName={row.original.email}
            actions={[
              // The link is shown once when the invitation is created; this is
              // the way back to it, so nobody has to cancel and invite again.
              {
                icon: <Copy className="h-4 w-4" />,
                label: "Copy invitation link",
                disabled: isExpired(row.original),
                disabledTooltip: isExpired(row.original)
                  ? "This invitation has expired"
                  : undefined,
                onClick: async () => {
                  await copyToClipboard(
                    buildInvitationLink({
                      invitationId: row.original.id,
                      email: row.original.email,
                    }),
                  );
                  toast.success("Invitation link copied");
                },
              },
              {
                icon: <Trash2 className="h-4 w-4" />,
                label: "Cancel invitation",
                variant: "destructive",
                permissions: { invitation: ["cancel"] },
                onClick: () => setCancellingInvitation(row.original),
              },
            ]}
          />
        ),
      },
    ],
    [],
  );

  const hasActiveFilters = Boolean(emailFilter);
  const clearFilters = useCallback(
    () =>
      updateQueryParams({
        name: null,
        page: "1",
        tab: "invitations",
      }),
    [updateQueryParams],
  );

  return (
    <div>
      <CollectionFilters>
        <FilterBar
          onClearFilters={hasActiveFilters ? clearFilters : undefined}
          actions={
            <TabButtons activeTab={activeTab} onTabChange={onTabChange} />
          }
          search={
            <SearchInput
              isLoading={isSearchLoading}
              objectNamePlural="invitations"
              searchFields={["email"]}
              paramName="name"
              className={filterSearchClass}
            />
          }
        />
      </CollectionFilters>

      <LoadingWrapper isPending={isPending} loadingFallback={null}>
        <DataTable
          columns={columns}
          data={invitations}
          manualPagination
          pagination={{
            pageIndex,
            pageSize,
            total: pagination?.total || 0,
          }}
          onPaginationChange={handlePaginationChange}
          isLoading={isFetching}
          emptyIcon={Users}
          emptyMessage="No invitations yet"
          filteredEmptyMessage="No invitations match your filters"
          emptyDescription="People you invite are listed here until they accept."
          emptyAction={<InviteUserButton organizationId={organizationId} />}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
          fixedWidthColumnIds={["role", "status", "expires", "actions"]}
          flexibleColumnIds={["email"]}
        />
      </LoadingWrapper>

      {cancellingInvitation && (
        <DeleteConfirmDialog
          open={!!cancellingInvitation}
          onOpenChange={(open) => !open && setCancellingInvitation(null)}
          title="Cancel invitation"
          description={`Are you sure you want to cancel the invitation for ${cancellingInvitation.email}?`}
          isPending={cancelInvitation.isPending}
          onConfirm={async () => {
            await cancelInvitation.mutateAsync(cancellingInvitation.id);
            setCancellingInvitation(null);
          }}
          confirmLabel="Cancel invitation"
          pendingLabel="Cancelling..."
        />
      )}
    </div>
  );
}

// ===
// Helpers
// ===

/** An invitation past its expiry no longer lets anyone sign up. */
function isExpired(invitation: Invitation): boolean {
  return new Date(invitation.expiresAt) < new Date();
}

/**
 * The Users table's order, read from `?sortBy=` and `?sortDirection=`. A URL
 * is typed and edited by hand, so anything but a sortable column is the
 * default: by name, A to Z.
 */
function parseMemberSorting(searchParams: {
  get: (name: string) => string | null;
}): { sortBy: "name" | "createdAt"; sortDirection: "asc" | "desc" } {
  const sortBy = searchParams.get("sortBy");
  if (sortBy !== "name" && sortBy !== "createdAt")
    return { sortBy: "name", sortDirection: "asc" };
  return {
    sortBy,
    sortDirection:
      searchParams.get("sortDirection") === "desc" ? "desc" : "asc",
  };
}

function toBulkOutcome(
  outcome: {
    succeeded: Array<{ kind: string; id: string }>;
    failed: Array<{ kind: string; id: string; error: string }>;
  },
  labels: ReadonlyMap<string, string>,
): BulkOutcome {
  const labelFor = (target: { kind: string; id: string }) =>
    labels.get(`${target.kind}:${target.id}`) ?? "Unknown";
  return {
    succeeded: outcome.succeeded.map(labelFor),
    failed: outcome.failed.map((target) => ({
      label: labelFor(target),
      error: target.error,
    })),
  };
}

function getInitials(name: string): string {
  return name
    .split(/[\s@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

/** Links to this page carried the page size as `limit` before `pageSize`. */
const LEGACY_PAGE_SIZE_PARAM = "limit";
