// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  Download,
  Layers,
  MoreHorizontal,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/kit/button";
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
import { Pagination } from "@/components/kit/pagination";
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
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { BuiltInRolesDialog } from "@/components/roles/built-in-roles-dialog.ee";
import {
  allPermissionRows,
  countGranted,
} from "@/components/roles/permission-list-model.ee";
import { downloadRoleAsJson } from "@/components/roles/role-export";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import {
  useAllMatchingRoles,
  useBulkDeleteRoles,
  useDeleteRole,
} from "@/lib/role.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { roleHref } from "./links";

type Role = archestraApiTypes.GetRolesResponses["200"]["data"][number];

const PAGE_SIZES = [10, 20, 50, 100];
const TOTAL = allPermissionRows.length;

const COLUMN = {
  permissions: "hidden @[34rem]:table-cell w-[160px]",
  updated: "hidden @[44rem]:table-cell w-[128px]",
};

/**
 * The organization's custom roles: searched, paged, exported and deleted
 * here, each opening on its own page. Built-in roles can't be changed, so
 * they stay out of the table and are read in the dialog `?role=` opens.
 */
export function RolesList({
  createButton,
  debugAction,
}: {
  createButton: ReactNode;
  debugAction: ReactNode;
}) {
  const { data: canDelete } = useHasPermissions({ ac: ["delete"] });
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });
  const search = searchParams.get("name") ?? "";
  // Custom roles are few; all of them load, so selection and paging are
  // the same whether a row is on screen or not.
  const query = useAllMatchingRoles({ search: search || undefined });
  const roles = (query.data ?? []).filter((role) => !role.predefined);
  const loading = query.isPending;

  const selection = useBulkSelection({
    rows: roles,
    getId: (role) => role.id,
    filterSignature: search,
    matchDescription: search ? "match this search" : "exist",
  });
  const pageCount = Math.max(1, Math.ceil(roles.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = roles.slice(
    shownPage * pageSize,
    (shownPage + 1) * pageSize,
  );
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const anySelected = selection.selected.length > 0;
  const pageAllSelected =
    pageRows.length > 0 &&
    pageRows.every((row) => selection.rowSelection[row.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  const selected = selection.selected;

  const deleteRole = useDeleteRole();
  const bulkDelete = useBulkDeleteRoles();
  const [deleting, setDeleting] = useState<Role | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const deleteRefusal = canDelete
    ? null
    : "You don't have permission to delete roles";

  const builtInLink = (
    <Button type="button" onClick={() => updateQueryParams({ role: "admin" })}>
      <ShieldCheck aria-hidden />
      Built-in roles
    </Button>
  );

  return (
    <>
      {query.isLoadingError ? (
        <LoadError
          title="Couldn't load your roles"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : !loading && roles.length === 0 && !search ? (
        <EmptyCard
          icon={Layers}
          title="No custom roles yet"
          description="Most access is composed from the built-in roles. Create a custom role for a set of permissions none of them matches."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {createButton}
              {builtInLink}
              {debugAction}
            </div>
          }
        />
      ) : (
        <div className="space-y-3">
          <FilterBar
            search={{
              value: search,
              onChange: (value) =>
                updateQueryParams({ name: value || null, page: null }),
              placeholder: "Search roles",
              loading: query.isFetching,
            }}
            categories={[]}
            trailing={
              anySelected ? (
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    destructive
                    disabled={!canDelete || bulkDelete.isPending}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Delete</span>
                  </SelectionAction>
                </SelectionBar>
              ) : (
                <div className="flex items-center gap-2">
                  {builtInLink}
                  {debugAction}
                </div>
              )
            }
          />
          <TableCard aria-busy={loading || undefined}>
            {!loading && roles.length === 0 ? (
              <TableEmpty
                title="No roles match your search"
                description="Try another name."
                action={
                  <Button
                    type="button"
                    onClick={() =>
                      updateQueryParams({ name: null, page: null })
                    }
                  >
                    Clear search
                  </Button>
                }
              />
            ) : (
              <Table>
                <TableHeader>
                  <Th>
                    <div className="flex items-center gap-2">
                      <TableSelectAll
                        label="Select all roles on this page"
                        checked={pageAllSelected}
                        anySelected={anySelected}
                        onCheckedChange={(on) =>
                          select(
                            pageRows.map((row) => row.id),
                            on,
                          )
                        }
                      />
                      <span>Name</span>
                    </div>
                  </Th>
                  <Th className={COLUMN.permissions}>Permissions</Th>
                  <Th className={COLUMN.updated}>Updated</Th>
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
                            </div>
                          </Td>
                          <Td className={COLUMN.permissions} />
                          <Td className={COLUMN.updated} />
                          <Td />
                        </Tr>
                      ))
                    : pageRows.map((role) => (
                        <RoleRow
                          key={role.id}
                          role={role}
                          checked={!!selection.rowSelection[role.id]}
                          anySelected={anySelected}
                          onCheck={(on) => select([role.id], on)}
                          deleteRefusal={deleteRefusal}
                          onDelete={() => setDeleting(role)}
                        />
                      ))}
                </TableBody>
              </Table>
            )}
            <Pagination
              total={roles.length}
              pageIndex={shownPage}
              pageSize={pageSize}
              pageSizes={PAGE_SIZES}
              noun="roles"
              onChange={setPagination}
            />
          </TableCard>
        </div>
      )}

      <BuiltInRolesDialog />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "role"}?`}
        description="People holding it fall back to the default role."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteRole.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteRole.mutate(deleting.id, {
            onSuccess: () => setDeleting(null),
          });
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 role" : `${selected.length} roles`}?`}
        description="People holding them fall back to the default role. A role someone still holds may be refused."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "role",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      />
    </>
  );
}

// === Internal helpers

function RoleRow({
  role,
  checked,
  anySelected,
  onCheck,
  deleteRefusal,
  onDelete,
}: {
  role: Role;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  deleteRefusal: string | null;
  onDelete: () => void;
}) {
  const granted = countGranted(role.permission, allPermissionRows);
  const lockedReason = useIacManagedLockReason(role.labels);
  const updatedAt = role.updatedAt ?? role.createdAt;
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<Layers aria-hidden className="size-4" />}
            label={`Select ${role.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <Link
            href={roleHref(role.id)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Truncate className="font-medium text-strong">
                {role.name}
              </Truncate>
              <LabelTags labels={role.labels} />
            </div>
            {role.description && (
              <Truncate className="text-xs text-muted-foreground">
                {role.description}
              </Truncate>
            )}
          </Link>
        </div>
      </Td>
      <Td
        className={cn(COLUMN.permissions, "text-muted-foreground tabular-nums")}
      >
        {`${granted} of ${TOTAL}`}
      </Td>
      <Td className={cn(COLUMN.updated, "text-muted-foreground")}>
        <Truncate>
          {updatedAt ? formatRelativeTimeFromNow(updatedAt) : "–"}
        </Truncate>
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`Actions for ${role.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                icon={<Download />}
                onSelect={() => downloadRoleAsJson(role)}
              >
                Export as JSON
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={lockedReason ?? deleteRefusal}
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}
