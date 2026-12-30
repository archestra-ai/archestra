"use client";

import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import {
  Copy,
  Eye,
  MoreHorizontal,
  Plus,
  Trash2,
  UserCog,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { RemoveUserDialog } from "@/app/settings/users/_parts/remove-user-dialog";
import {
  deactivatedUserNote,
  pendingSignupLabel,
} from "@/app/settings/users/_parts/user-row-status";
import { useCanManageInvitations } from "@/app/settings/users/use-can-manage-invitations";
import { AssignedRoles } from "@/components/assigned-roles";
import { useBulkHandoffBlocks } from "@/components/bulk-handoff-blocks";
import { Avatar } from "@/components/kit/avatar";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { Section, SectionStack } from "@/components/kit/section";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { type BulkOutcome, reportBulkOutcome } from "@/lib/bulk-action";
import { copyToClipboard } from "@/lib/clipboard";
import { useDefaultNewOwner } from "@/lib/default-new-owner.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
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
} from "@/lib/member.query";
import {
  useActiveOrganizationId,
  useDeletePendingSignupMember,
  useMemberSignupStatus,
  useOrganization,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { useRoleFilterCategory } from "../_parts/role-filter";
import { ChangeRolesDialog } from "./_parts/change-roles-dialog";
import { InviteUserDialog } from "./_parts/invite-user-dialog";

const PAGE_SIZES = [10, 20, 50, 100];

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * 240px beside the 56px actions column.
 */
const COLUMN = {
  roles: "hidden @lg:table-cell w-[176px]",
  joined: "hidden @[37rem]:table-cell w-[112px]",
  twoFactor: "hidden @[45rem]:table-cell w-[128px]",
};

const INVITATION_COLUMN = {
  roles: "hidden @lg:table-cell w-[176px]",
  expires: "hidden @[37rem]:table-cell w-[128px]",
};

/**
 * The organization's people: who is in it, their roles, and the invitations
 * still open. Invited by link; roles changed and people removed from each
 * row, or several removed at once.
 */
export default function NextUsersPage() {
  const { data: organizationId, isPending: orgPending } =
    useActiveOrganizationId();
  const invitationsEnabled = useCanManageInvitations();
  const [inviting, setInviting] = useState(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Users"
        actions={
          invitationsEnabled &&
          organizationId && (
            <Button
              type="button"
              variant="primary"
              onClick={() => setInviting(true)}
            >
              <Plus aria-hidden />
              Invite user
            </Button>
          )
        }
      />
      <div className={PAGE_COLUMN_CLASS}>
        {orgPending ? (
          <Skeleton className="h-64 w-full" />
        ) : !organizationId ? (
          <EmptyCard
            icon={Users}
            title="You're not in an organization"
            description="Refresh the page, or sign in again."
          />
        ) : (
          <SectionStack>
            <SmallTeamTierBanner />
            <MembersList />
            {invitationsEnabled && <InvitationsSection />}
          </SectionStack>
        )}
      </div>
      {inviting && organizationId && (
        <InviteUserDialog
          organizationId={organizationId}
          onClose={() => setInviting(false)}
        />
      )}
    </div>
  );
}

// === Internal helpers

type PendingSignup = NonNullable<
  ReturnType<typeof useMemberSignupStatus>["data"]
>["pendingSignupMembers"][number];

function MembersList() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });
  const search = searchParams.get("search") ?? "";
  const role = searchParams.get("role") || null;
  const filtered = Boolean(search.trim() || role);
  const query = useMembersPaginated({
    limit: pageSize,
    offset,
    name: search.trim() || undefined,
    role: role ?? undefined,
  });
  const members = query.data?.data ?? [];
  const total = query.data?.pagination.total ?? 0;
  const { data: organization } = useOrganization();
  const { data: session } = useSession();
  const currentUserId = session?.user.id;
  const { data: canUpdate } = useHasPermissions({ member: ["update"] });
  const { data: canDelete } = useHasPermissions({ member: ["delete"] });
  const { data: canImpersonateAny } = useHasPermissions({
    member: ["impersonate"],
  });
  const canImpersonate = useCanImpersonate();
  const impersonate = useImpersonateUser();
  const deletePending = useDeletePendingSignupMember();
  const bulkDelete = useBulkDeleteMembers();

  const pageUserIds = members.map((member) => member.userId);
  const { data: signupStatus } = useMemberSignupStatus({
    userIds: pageUserIds,
    enabled: pageUserIds.length > 0,
  });
  // A pending signup is an ordinary member row the status lookup marks:
  // never a row of its own, so the page and the total stay right.
  const pendingByUserId = useMemo(
    () =>
      new Map(
        (signupStatus?.pendingSignupMembers ?? []).map((pending) => [
          pending.userId,
          pending,
        ]),
      ),
    [signupStatus],
  );

  // Shown while the requirement is on, and while anyone is enrolled:
  // turning the requirement off shouldn't hide who still has it.
  const showTwoFactor =
    !!organization?.requireTwoFactor ||
    members.some((member) => member.twoFactorEnabled);

  const [changing, setChanging] = useState<Member | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [removingPending, setRemovingPending] = useState<Member | null>(null);
  const [bulkRemoving, setBulkRemoving] = useState(false);

  // ===== Selection =====
  // Your own membership is never selectable: removing yourself mid-batch
  // would end the session doing the removing.
  const isSelf = (member: Member) => member.userId === currentUserId;
  const selectable = canDelete === true;
  const filterSignature = `${search}\u0000${role ?? ""}`;
  const [checked, setChecked] = useState<Record<string, true>>({});
  const [allFor, setAllFor] = useState<string | null>(null);
  const allMatching = allFor === filterSignature;
  // A new search or filter starts the selection over.
  useEffect(() => {
    setChecked({});
    setAllFor(null);
  }, [filterSignature]);
  const everyMatching = useAllMatchingMembers(
    { name: search.trim() || undefined, role: role ?? undefined },
    { enabled: allMatching },
  );
  const pageSelectable = members.filter((member) => !isSelf(member));
  const pageSelection = pageSelectable.filter((member) => checked[member.id]);
  const selected =
    allMatching && everyMatching.data
      ? everyMatching.data.filter((member) => !isSelf(member))
      : pageSelection;
  const defaultNewOwner = useDefaultNewOwner(
    selected.map((member) => member.userId),
  );
  const bulkBlocks = useBulkHandoffBlocks({
    kind: "member",
    targets: selected
      .filter((member) => !pendingByUserId.has(member.userId))
      .map((member) => ({
        id: member.userId,
        name: member.name || member.email,
      })),
    enabled: bulkRemoving,
  });
  const anySelected = allMatching || pageSelection.length > 0;
  const pageAllSelected =
    pageSelectable.length > 0 &&
    pageSelectable.every((member) => checked[member.id]);
  const selectableTotal = Math.max(0, total - (members.some(isSelf) ? 1 : 0));
  const select = (ids: string[], on: boolean) => {
    setAllFor(null);
    setChecked((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  };
  const clearSelection = () => {
    setChecked({});
    setAllFor(null);
  };

  const roleCategory = useRoleFilterCategory({
    role,
    onChange: (value) => updateQueryParams({ role: value, page: null }),
  });
  const clearFilters = () =>
    updateQueryParams({ search: null, role: null, page: null });

  const loading = query.isPending;

  const removeSelected = () => {
    const labels = new Map(
      selected.map((member) => [
        pendingByUserId.has(member.userId)
          ? `pendingSignup:${member.userId}`
          : `member:${member.id}`,
        member.email,
      ]),
    );
    bulkDelete.mutate(
      selected.map((member) =>
        pendingByUserId.has(member.userId)
          ? { kind: "pendingSignup" as const, id: member.userId }
          : { kind: "member" as const, id: member.id },
      ),
      {
        onSuccess: (outcome) => {
          reportBulkOutcome({
            outcome: toBulkOutcome(outcome, labels),
            verb: "Removed",
            failureVerb: "remove",
            noun: "user",
          });
          setBulkRemoving(false);
          if (outcome.failed.length === 0) clearSelection();
        },
      },
    );
  };

  if (query.isLoadingError) {
    return (
      <LoadError
        title="Couldn't load users"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }

  return (
    <section aria-label="Users" className="space-y-3">
      <FilterBar
        search={{
          value: search,
          onChange: (value) =>
            updateQueryParams({ search: value || null, page: null }),
          placeholder: "Search by name or email",
        }}
        categories={[roleCategory]}
        trailing={
          <SelectionBar
            count={selected.length}
            onClear={clearSelection}
            selectAllMatching={{
              total: selectableTotal,
              active: allMatching,
              pageFullySelected: pageAllSelected,
              onSelectAll: () => setAllFor(filterSignature),
            }}
          >
            <SelectionAction
              destructive
              disabled={bulkDelete.isPending || everyMatching.isFetching}
              onClick={() => setBulkRemoving(true)}
            >
              <Trash2 aria-hidden />
              <span>Remove</span>
            </SelectionAction>
          </SelectionBar>
        }
      />
      <TableCard aria-busy={loading || query.isFetching || undefined}>
        {!loading && members.length === 0 ? (
          <TableEmpty
            title={filtered ? "No users match your filters" : "No users yet"}
            description={filtered ? "Try another search or filter." : undefined}
            action={
              filtered ? (
                <Button type="button" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Table>
            <TableHeader>
              <Th>
                <div className="flex items-center gap-2">
                  {selectable && (
                    <TableSelectAll
                      label="Select all users on this page"
                      checked={pageAllSelected}
                      anySelected={anySelected}
                      onCheckedChange={(on) =>
                        select(
                          pageSelectable.map((member) => member.id),
                          on,
                        )
                      }
                    />
                  )}
                  <span>Name</span>
                </div>
              </Th>
              <Th className={COLUMN.roles}>Roles</Th>
              {showTwoFactor && (
                <Th className={COLUMN.twoFactor}>Two-factor</Th>
              )}
              <Th className={COLUMN.joined}>Joined</Th>
              <Th className="w-[56px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHeader>
            <TableBody>
              {loading
                ? [0, 1, 2].map((index) => (
                    <Tr key={index}>
                      <Td>
                        <div className="flex items-center gap-2">
                          <Skeleton className="size-7" />
                          <Skeleton className="h-4 w-40" />
                          {index === 0 && (
                            <output className="sr-only">Loading users…</output>
                          )}
                        </div>
                      </Td>
                      <Td className={COLUMN.roles} />
                      {showTwoFactor && <Td className={COLUMN.twoFactor} />}
                      <Td className={COLUMN.joined} />
                      <Td />
                    </Tr>
                  ))
                : members.map((member) => (
                    <MemberRow
                      key={member.id}
                      member={member}
                      pending={pendingByUserId.get(member.userId)}
                      isSelf={isSelf(member)}
                      showTwoFactor={showTwoFactor}
                      selectable={selectable && !isSelf(member)}
                      checked={allMatching || !!checked[member.id]}
                      anySelected={anySelected}
                      onCheck={(on) => select([member.id], on)}
                      canUpdate={canUpdate === true}
                      canDelete={canDelete === true}
                      canImpersonate={
                        canImpersonate &&
                        canImpersonateAny === true &&
                        !!currentUserId &&
                        !isSelf(member)
                      }
                      impersonating={impersonate.isPending}
                      onChangeRoles={() => setChanging(member)}
                      onImpersonate={() => impersonate.mutate(member.userId)}
                      onRemove={() =>
                        pendingByUserId.has(member.userId)
                          ? setRemovingPending(member)
                          : setRemoving(member)
                      }
                    />
                  ))}
            </TableBody>
          </Table>
        )}
        <Pagination
          total={total}
          pageIndex={pageIndex}
          pageSize={pageSize}
          pageSizes={PAGE_SIZES}
          noun="users"
          onChange={setPagination}
        />
      </TableCard>

      {changing && (
        <ChangeRolesDialog
          member={changing}
          onClose={() => setChanging(null)}
        />
      )}
      {removing && (
        <RemoveUserDialog
          member={removing}
          onOpenChange={(open) => !open && setRemoving(null)}
        />
      )}
      <ConfirmDialog
        open={removingPending !== null}
        onOpenChange={(open) => !open && setRemovingPending(null)}
        title={`Remove ${removingPending?.name || removingPending?.email || "user"}?`}
        description="They haven't signed up yet, so their invitation is withdrawn."
        confirmLabel="Remove user"
        pendingLabel="Removing…"
        isPending={deletePending.isPending}
        onConfirm={() => {
          if (!removingPending) return;
          deletePending.mutate(removingPending.userId, {
            onSuccess: () => setRemovingPending(null),
          });
        }}
      />
      <ConfirmDialog
        open={bulkRemoving}
        onOpenChange={setBulkRemoving}
        title={`Remove ${selected.length === 1 ? "1 user" : `${selected.length} users`}?`}
        description={`Pending invitations are withdrawn, and members lose access. What they share with others, and the teams they created, move to ${defaultNewOwner.name}; what only they could see is deleted.`}
        confirmLabel="Remove users"
        pendingLabel="Removing…"
        isPending={bulkDelete.isPending}
        confirmDisabled={bulkBlocks.allBlocked}
        onConfirm={removeSelected}
      >
        {bulkBlocks.notice}
      </ConfirmDialog>
    </section>
  );
}

function MemberRow({
  member,
  pending,
  isSelf,
  showTwoFactor,
  selectable,
  checked,
  anySelected,
  onCheck,
  canUpdate,
  canDelete,
  canImpersonate,
  impersonating,
  onChangeRoles,
  onImpersonate,
  onRemove,
}: {
  member: Member;
  pending: PendingSignup | undefined;
  isSelf: boolean;
  showTwoFactor: boolean;
  selectable: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  canUpdate: boolean;
  canDelete: boolean;
  canImpersonate: boolean;
  impersonating: boolean;
  onChangeRoles: () => void;
  onImpersonate: () => void;
  onRemove: () => void;
}) {
  const name = member.name || member.email;
  const deactivated = member.softDeleted;
  // A deactivated user is greyed out, all but the menu that removes them.
  const dim = deactivated ? "opacity-50" : undefined;
  const noPermission = "Your role can't do this";
  const invitationLink = pending?.invitationId
    ? `${window.location.origin}/auth/sign-up-with-invitation?invitationId=${pending.invitationId}&email=${encodeURIComponent(member.email)}`
    : null;
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span className={dim}>
            <TableRowSelect
              icon={
                <Avatar
                  size="sm"
                  src={member.image}
                  alt=""
                  fallback={initialsOf(name)}
                />
              }
              label={`Select ${member.email}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={selectable ? onCheck : undefined}
              disabledReason={
                isSelf ? "You can't remove your own account" : undefined
              }
            />
          </span>
          <div className={cn("min-w-0", dim)}>
            <Truncate className="font-medium text-strong">
              {member.name || "Unknown"}
            </Truncate>
            <Truncate className="text-xs text-muted-foreground">
              {member.email}
            </Truncate>
          </div>
          {isSelf && <Chip tone="muted">You</Chip>}
          {pending && <Chip tone="info">{pendingSignupLabel(pending)}</Chip>}
          {deactivated && (
            <Tooltip content={deactivatedUserNote(deactivated)}>
              <span
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus shows why the user is greyed out
                tabIndex={0}
                className="flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <Chip dot="hollow">Deactivated</Chip>
              </span>
            </Tooltip>
          )}
        </div>
      </Td>
      <Td className={cn(COLUMN.roles, dim)}>
        <AssignedRoles role={member.role} variant="kit" />
      </Td>
      {showTwoFactor && (
        <Td className={cn(COLUMN.twoFactor, dim)}>
          {pending ? null : member.twoFactorEnabled ? (
            <Chip tone="success" dot>
              Enrolled
            </Chip>
          ) : (
            <Tooltip content="Signed out until they set it up">
              <span
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus shows what it means
                tabIndex={0}
                className="flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <Chip tone="warning" dot>
                  Not enrolled
                </Chip>
              </span>
            </Tooltip>
          )}
        </Td>
      )}
      <Td className={cn(COLUMN.joined, "text-muted-foreground", dim)}>
        {!pending && !deactivated && (
          <Truncate>
            {formatDistanceToNow(new Date(member.createdAt), {
              addSuffix: true,
            })}
          </Truncate>
        )}
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`Actions for ${member.email}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              {pending ? (
                <MenuItem
                  icon={<Copy />}
                  reason={invitationLink ? null : "No invitation link to copy"}
                  onSelect={() => {
                    if (invitationLink) void copyToClipboard(invitationLink);
                  }}
                >
                  Copy invitation link
                </MenuItem>
              ) : (
                <>
                  <MenuItem
                    icon={<UserCog />}
                    reason={canUpdate ? null : noPermission}
                    onSelect={onChangeRoles}
                  >
                    Change roles
                  </MenuItem>
                  {canImpersonate && (
                    <MenuItem
                      icon={<Eye />}
                      reason={impersonating ? "Switching…" : null}
                      onSelect={onImpersonate}
                    >
                      View as user
                    </MenuItem>
                  )}
                </>
              )}
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={
                  isSelf
                    ? "You can't remove your own account"
                    : canDelete
                      ? null
                      : noPermission
                }
                onSelect={onRemove}
              >
                Remove user
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}

function InvitationsSection() {
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const query = useInvitationsPaginated({
    limit: pageSize,
    offset: pageIndex * pageSize,
  });
  const cancel = useCancelInvitationMutation();
  const { data: canCancel } = useHasPermissions({ invitation: ["cancel"] });
  const [cancelling, setCancelling] = useState<Invitation | null>(null);
  const invitations = query.data?.data ?? [];
  const total = query.data?.pagination.total ?? 0;
  // A list with nothing in it isn't drawn: Invite user is the way in.
  if (query.isPending || (total === 0 && !query.isLoadingError)) return null;
  return (
    <Section title="Invitations">
      {query.isLoadingError ? (
        <LoadError
          title="Couldn't load invitations"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <TableCard>
          <Table>
            <TableHeader>
              <Th>Email</Th>
              <Th className={INVITATION_COLUMN.roles}>Roles</Th>
              <Th className={INVITATION_COLUMN.expires}>Expires</Th>
              {canCancel === true && (
                <Th className="w-[56px]">
                  <span className="sr-only">Actions</span>
                </Th>
              )}
            </TableHeader>
            <TableBody>
              {invitations.map((invitation) => {
                const expired = new Date(invitation.expiresAt) < new Date();
                return (
                  <Tr key={invitation.id}>
                    <Td>
                      <div className="flex min-w-0 items-center gap-2">
                        <Truncate className="font-medium text-strong">
                          {invitation.email}
                        </Truncate>
                        {expired && <Chip tone="destructive">Expired</Chip>}
                      </div>
                    </Td>
                    <Td className={INVITATION_COLUMN.roles}>
                      <AssignedRoles
                        role={invitation.role ?? "member"}
                        variant="kit"
                      />
                    </Td>
                    <Td
                      className={cn(
                        INVITATION_COLUMN.expires,
                        "text-muted-foreground",
                      )}
                    >
                      <Truncate>
                        {formatDistanceToNow(new Date(invitation.expiresAt), {
                          addSuffix: true,
                        })}
                      </Truncate>
                    </Td>
                    {canCancel === true && (
                      <Td actions className="pr-4">
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            variant="ghost"
                            icon
                            aria-label={`Cancel the invitation for ${invitation.email}`}
                            className={cn(
                              "text-destructive hover:text-destructive",
                              TABLE_ROW_ACTION_CLASS,
                            )}
                            onClick={() => setCancelling(invitation)}
                          >
                            <Trash2 aria-hidden />
                          </Button>
                        </div>
                      </Td>
                    )}
                  </Tr>
                );
              })}
            </TableBody>
          </Table>
          <Pagination
            total={total}
            pageIndex={pageIndex}
            pageSize={pageSize}
            pageSizes={PAGE_SIZES}
            noun="invitations"
            onChange={(next) => {
              setPageIndex(next.pageIndex);
              setPageSize(next.pageSize);
            }}
          />
        </TableCard>
      )}
      <ConfirmDialog
        open={cancelling !== null}
        onOpenChange={(open) => !open && setCancelling(null)}
        title="Cancel invitation?"
        description={`The link sent to ${cancelling?.email ?? "them"} stops working.`}
        confirmLabel="Cancel invitation"
        pendingLabel="Cancelling…"
        isPending={cancel.isPending}
        onConfirm={async () => {
          if (!cancelling) return;
          try {
            await cancel.mutateAsync(cancelling.id);
            setCancelling(null);
          } catch {
            // The mutation already said what went wrong.
          }
        }}
      />
    </Section>
  );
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

function initialsOf(name: string): string {
  return name
    .split(/[\s@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}
