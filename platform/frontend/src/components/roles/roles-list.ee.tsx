// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  type archestraApiTypes,
  type PredefinedRoleName,
  roleDescriptions,
} from "@archestra/shared";

import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import { Download, Layers, Pencil, Plus, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useSetSettingsAction } from "@/app/settings/layout";
import {
  openRowOnPlainClick,
  RowClickShield,
} from "@/components/agent-pages/row-click-shield";
import { EmptyState } from "@/components/empty-state";
import {
  CollectionFilters,
  FilterBar,
  filterSearchClass,
} from "@/components/filter-bar";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { SearchInput } from "@/components/search-input";
import {
  type TableRowAction,
  TableRowActions,
} from "@/components/table-row-actions";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { DataTable } from "@/components/ui/data-table";
import { PermissionButton } from "@/components/ui/permission-button";
import { useControlledRowSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAllMatchingRoles,
  useRoles,
  useRolesPaginated,
} from "@/lib/role.query";
import { BuiltInRolesDialog } from "./built-in-roles-dialog.ee";
import { allPermissionRows, countGranted } from "./permission-list-model.ee";
import {
  RoleDeleteDialog,
  RolesBulkDeleteDialog,
} from "./role-delete-dialog.ee";
import { downloadRoleAsJson } from "./role-export";
import { describeRoleHolders } from "./role-holders.ee";
import { RoleWizardDialog } from "./role-wizard-dialog.ee";

type Role = archestraApiTypes.GetRoleResponses["200"];

/**
 * Enterprise Edition roles page: the custom roles an organization authored,
 * which are the only ones it manages. Built-in roles (the presets and the
 * granular roles access is composed from) cannot be edited, so they stay out
 * of the table and are read in a dialog the page header links to.
 */
export function RolesList({ headerAction }: { headerAction?: ReactNode }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const setActionButton = useSetSettingsAction();
  const { data: roles, isPending } = useRoles();
  const hasCustomRoles = (roles ?? []).some((role) => !role.predefined);
  const [createOpen, setCreateOpen] = useState(false);

  const createFromUrl = searchParams?.get("create") === "1";
  const fromRoleUrl = searchParams?.get("from") ?? null;
  const editRoleIdFromUrl = searchParams?.get("edit") ?? null;
  const urlEditRole = useMemo(
    () =>
      editRoleIdFromUrl
        ? ((roles ?? []).find(
            (entry) => entry.id === editRoleIdFromUrl && !entry.predefined,
          ) ?? null)
        : null,
    [editRoleIdFromUrl, roles],
  );

  const clearDialogQueryParams = useCallback(
    (...keys: string[]) => {
      if (!searchParams) return;
      const params = new URLSearchParams(searchParams.toString());
      let changed = false;
      for (const key of keys) {
        if (params.has(key)) {
          params.delete(key);
          changed = true;
        }
      }
      if (!changed) return;
      const query = params.toString();
      const target = query ? `/settings/roles?${query}` : "/settings/roles";
      (router.replace ?? router.push)(target);
    },
    [router, searchParams],
  );

  const createButton = useMemo(
    () => (
      <PermissionButton
        permissions={{ ac: ["create"] }}
        size="sm"
        onClick={() => setCreateOpen(true)}
      >
        <Plus className="h-4 w-4" />
        <span>Create custom role</span>
      </PermissionButton>
    ),
    [],
  );

  useLayoutEffect(() => {
    setActionButton(createButton);
    // Warm the dynamic detail chunk while the list is open so clicking a role
    // row transitions in one paint instead of stalling on chunk fetch.
    void import("./role-detail-page.ee");

    return () => setActionButton(null);
  }, [setActionButton, createButton]);

  return (
    <>
      {!isPending && !hasCustomRoles ? (
        <EmptyState
          className="rounded-md border"
          icon={Layers}
          title="No custom roles yet"
          description="Create one for a set of permissions the built-in roles do not cover."
          action={headerAction}
        />
      ) : (
        <RolesTable headerAction={headerAction} />
      )}
      {(createOpen || createFromUrl) && (
        <RoleWizardDialog
          open
          onOpenChange={(nextOpen) => {
            setCreateOpen(nextOpen);
            if (!nextOpen) clearDialogQueryParams("create", "from");
          }}
          initialFromRoleId={createFromUrl ? fromRoleUrl : null}
        />
      )}
      {urlEditRole !== null && (
        <RoleWizardDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) clearDialogQueryParams("edit");
          }}
          role={urlEditRole}
        />
      )}
      <BuiltInRolesDialog />
    </>
  );
}

/**
 * The organization's custom roles. Each opens on its own page, and is
 * edited, exported and deleted from here. Built-in roles are not listed:
 * the API is asked for custom roles only, so paging counts just them.
 */
export function RolesTable({ headerAction }: { headerAction?: ReactNode }) {
  const router = useRouter();
  const {
    pageIndex,
    pageSize,
    offset,
    searchParams,
    setPagination,
    updateQueryParams,
  } = useDataTableQueryParams();
  const nameFilter = searchParams.get("name") || undefined;
  const {
    data: rolesResponse,
    isFetching: isLoading,
    isLoadingError,
    error: rolesError,
    refetch,
  } = useRolesPaginated({
    limit: pageSize,
    offset,
    name: nameFilter,
    kind: "custom",
    // Shown in the table, and what the delete dialog reads before it asks.
    withUsage: true,
  });
  const [settledNameFilter, setSettledNameFilter] = useState(nameFilter);
  useEffect(() => {
    if (!isLoading) {
      setSettledNameFilter(nameFilter);
    }
  }, [isLoading, nameFilter]);
  const isSearchLoading = isLoading && nameFilter !== settledNameFilter;
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const clearSelection = useCallback(() => {
    setRowSelection({});
    setEscalatedFor(null);
  }, []);

  const filterSignature = nameFilter ?? "";
  const [escalatedFor, setEscalatedFor] = useState<string | null>(null);
  const allMatchingSelected = escalatedFor === filterSignature;
  const { data: allMatchingRoles, isFetching: isFetchingAllMatching } =
    useAllMatchingRoles(
      { search: nameFilter || undefined },
      { enabled: allMatchingSelected },
    );

  const [roleToEdit, setRoleToEdit] = useState<Role | null>(null);
  const [roleToDelete, setRoleToDelete] = useState<Role | null>(null);

  // Sort: predefined first, then custom
  const allRoles = (rolesResponse?.data ?? []).toSorted((a, b) => {
    if (a.predefined && !b.predefined) return -1;
    if (!a.predefined && b.predefined) return 1;
    return 0;
  });
  const total = rolesResponse?.pagination.total ?? 0;

  // Predefined roles never enter a selection, so the counts and the offer are
  // both about the custom ones alone.
  const selectableOnPage = allRoles.filter((role) => !role.predefined);
  const { effectiveRowSelection, onRowSelectionChange } =
    useControlledRowSelection({
      rowSelection,
      setRowSelection,
      rows: allRoles,
      getRowId: (row) => row.id,
      allMatchingSelected,
      clearEscalation: () => setEscalatedFor(null),
      canSelect: (row) => !row.predefined,
    });
  const selectedOnPage = selectableOnPage.filter(
    (role) => effectiveRowSelection[role.id],
  );
  const selectedRoles =
    allMatchingSelected && allMatchingRoles
      ? allMatchingRoles.filter((role) => !role.predefined)
      : selectedOnPage;
  const customRoleTotal = allMatchingRoles
    ? allMatchingRoles.filter((role) => !role.predefined).length
    : Math.max(total - (allRoles.length - selectableOnPage.length), 0);

  const columns: ColumnDef<Role>[] = [
    createSelectColumn<Role>({
      rowLabel: (role) => `Select ${role.name}`,
      allLabel: "Select all roles on this page",
      // Predefined roles are immutable — there is nothing a bulk action could
      // do to them.
      canSelect: (role) => !role.predefined,
      disabledReason: () => "Predefined roles cannot be deleted",
    }),
    {
      id: "name",
      accessorKey: "name",
      header: "Name",
      size: 320,
      minSize: 128,
      enableSorting: false,
      cell: ({ row }) => {
        const role = row.original;
        const predefinedDescription = role.predefined
          ? roleDescriptions[role.name as PredefinedRoleName]
          : null;
        const description = role.description || predefinedDescription;
        return (
          <div>
            <RowClickShield className="contents">
              <Link href={`/settings/roles/${role.id}`} className="font-medium">
                {role.name}
              </Link>
            </RowClickShield>
            {description && (
              <div className="text-xs text-muted-foreground">{description}</div>
            )}
          </div>
        );
      },
    },
    {
      id: "permissions",
      header: "Permissions",
      size: 108,
      enableSorting: false,
      cell: ({ row }) => (
        <span className="text-sm tabular-nums">
          {countGranted(row.original.permission, allPermissionRows)}
        </span>
      ),
    },
    {
      id: "usage",
      header: "Used by",
      size: 120,
      enableSorting: false,
      cell: ({ row }) => {
        const { usage } = row.original;
        if (!usage) return null;
        const holders = describeRoleHolders(usage);
        return (
          <span className="text-sm text-muted-foreground">
            {holders.length > 0 ? holders.join(", ") : "Not used"}
          </span>
        );
      },
    },
    {
      id: "actions",
      header: "Actions",
      size: 120,
      enableSorting: false,
      cell: ({ row }) => {
        const role = row.original;
        const exportRole: TableRowAction = {
          icon: <Download className="h-4 w-4" />,
          label: "Export role",
          onClick: () => downloadRoleAsJson(role),
        };
        // The row itself opens the role, so there is no View here; Edit and
        // Delete exist only for custom roles.
        const actions: TableRowAction[] = role.predefined
          ? [exportRole]
          : [
              {
                icon: <Pencil className="h-4 w-4" />,
                label: "Edit role",
                permissions: { ac: ["update"] },
                onClick: () => setRoleToEdit(role),
              },
              exportRole,
              {
                icon: <Trash2 className="h-4 w-4" />,
                label: "Delete role",
                permissions: { ac: ["delete"] },
                variant: "destructive",
                onClick: () => setRoleToDelete(role),
              },
            ];
        return <TableRowActions actions={actions} itemName={role.name} />;
      },
    },
  ];

  return (
    <>
      <BulkActionsScope>
        <CollectionFilters>
          <FilterBar
            onClearFilters={
              nameFilter
                ? () => updateQueryParams({ name: null, page: "1" })
                : undefined
            }
            actions={headerAction}
            search={
              <SearchInput
                isLoading={isSearchLoading}
                objectNamePlural="roles"
                searchFields={["name"]}
                paramName="name"
                className={filterSearchClass}
              />
            }
          />
        </CollectionFilters>

        {isLoadingError ? (
          <QueryLoadError
            title="Couldn't load your roles"
            error={rolesError}
            onRetry={() => refetch()}
          />
        ) : (
          <>
            <BulkActions
              count={selectedRoles.length}
              noun="role"
              onClear={clearSelection}
              busy={isFetchingAllMatching}
              selectAllMatching={{
                total: customRoleTotal,
                pageFullySelected:
                  selectableOnPage.length > 0 &&
                  selectedOnPage.length === selectableOnPage.length,
                pageCount: selectedOnPage.length,
                active: allMatchingSelected,
                onSelectAll: () => setEscalatedFor(filterSignature),
                matchDescription: nameFilter
                  ? "match this search query"
                  : "can be deleted",
              }}
            >
              <PermissionButton
                permissions={{ ac: ["delete"] }}
                variant="destructive"
                size="sm"
                onClick={() => setBulkDeleteOpen(true)}
              >
                <Trash2 className="h-4 w-4" />
                <span>Delete</span>
              </PermissionButton>
            </BulkActions>

            <DataTable
              columns={columns}
              data={allRoles}
              onRowClick={(role, event) =>
                openRowOnPlainClick(event, () =>
                  router.push(`/settings/roles/${role.id}`),
                )
              }
              getRowId={(row) => row.id}
              rowSelection={effectiveRowSelection}
              onRowSelectionChange={onRowSelectionChange}
              isLoading={isLoading}
              manualPagination
              pagination={{
                pageIndex,
                pageSize,
                total,
              }}
              onPaginationChange={setPagination}
              // Keep every column visible on narrow viewports so permissions
              // and usage remain discoverable via horizontal scrolling.
              fixedWidthColumnIds={["permissions", "usage", "actions"]}
              flexibleColumnIds={["name"]}
              hasActiveFilters={Boolean(nameFilter)}
              onClearFilters={() =>
                updateQueryParams({
                  name: null,
                  page: "1",
                })
              }
              emptyMessage="No roles found"
              filteredEmptyMessage="No roles match your filters"
              hideSelectedCount
            />

            <RolesBulkDeleteDialog
              roles={selectedRoles}
              open={bulkDeleteOpen}
              onOpenChange={setBulkDeleteOpen}
              onDeleted={clearSelection}
            />
          </>
        )}
      </BulkActionsScope>

      {roleToEdit !== null && (
        <RoleWizardDialog
          open
          onOpenChange={(open) => {
            if (!open) setRoleToEdit(null);
          }}
          role={roleToEdit}
        />
      )}

      <RoleDeleteDialog
        role={roleToDelete}
        onOpenChange={(open) => {
          if (!open) setRoleToDelete(null);
        }}
        onDeleted={() => setRoleToDelete(null)}
        holdersHref={
          roleToDelete ? `/settings/roles/${roleToDelete.id}` : undefined
        }
      />
    </>
  );
}
