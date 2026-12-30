"use client";

import {
  Bot,
  Lock,
  MoreHorizontal,
  Plus,
  Power,
  PowerOff,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DeleteServiceAccountDialog } from "@/app/settings/service-accounts/_parts/delete-service-account-dialog";
import { AgentIcon } from "@/components/agent-icon";
import { AssignedRoles } from "@/components/assigned-roles";
import { useBulkHandoffBlocks } from "@/components/bulk-handoff-blocks";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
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
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useDefaultNewOwner } from "@/lib/default-new-owner.query";
import {
  useServiceAccountLabelKeys,
  useServiceAccountLabelValues,
} from "@/lib/entity-labels.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useRouter } from "@/lib/navigation";
import {
  ACCOUNT_HEALTH_LABELS,
  type AccountHealth,
  getAccountHealth,
} from "@/lib/service-account-status";
import {
  type ServiceAccount,
  useBulkDeleteServiceAccounts,
  useBulkSetServiceAccountsDisabled,
  useServiceAccounts,
} from "@/lib/service-account.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { useRoleFilterCategory } from "../_parts/role-filter";
import { SERVICE_ACCOUNTS_HREF } from "./_parts/links";
import { AccountHealthChip } from "./_parts/status-chips";

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  roles: "hidden @lg:table-cell w-[176px]",
  keys: "hidden @[42rem]:table-cell w-[96px]",
  lastUsed: "hidden @[37rem]:table-cell w-[112px]",
};

/** Most actionable first: "No usable key" is why the filter exists. */
const STATUS_OPTIONS: { value: AccountHealth | "all"; label: string }[] = [
  { value: "all", label: "Any status" },
  ...(
    [
      "no-usable-keys",
      "expiring",
      "no-keys",
      "active",
      "disabled",
    ] as AccountHealth[]
  ).map((health) => ({ value: health, label: ACCOUNT_HEALTH_LABELS[health] })),
];

/**
 * Service accounts: organization-owned identities that let scripts and
 * integrations call the platform. Each row opens the account's page, where
 * it is edited in place and its keys are made.
 */
export default function NextServiceAccountsPage() {
  const router = useRouter();
  const { data: canRead, isPending: permissionsPending } = useHasPermissions({
    serviceAccount: ["read"],
  });
  const { data: canCreate } = useHasPermissions({ serviceAccount: ["create"] });
  const { data: grants } = useScopedCapabilities();
  const can = useCallback(
    (account: ServiceAccount, action: "update" | "delete") =>
      holdsItemGrant({
        grants,
        resource: "serviceAccount",
        action,
        id: account.id,
      }),
    [grants],
  );
  const iacManagedLabel = useIacManagedLabel();

  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });
  const search = searchParams.get("search") ?? "";
  const role = searchParams.get("role") || null;
  const statusParam = searchParams.get("status");
  const status = STATUS_OPTIONS.some(
    (option) => option.value === statusParam && statusParam !== "all",
  )
    ? (statusParam as AccountHealth)
    : null;
  // Labels filter on the server, so they ride the query.
  const labels = searchParams.get("labels") || undefined;
  const query = useServiceAccounts({ labels });
  const accounts = useMemo(() => query.data ?? [], [query.data]);
  const filtered = Boolean(search.trim() || role || status || labels);

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    const now = new Date();
    return accounts.filter(
      (account) =>
        (!term ||
          account.name.toLowerCase().includes(term) ||
          !!account.description?.toLowerCase().includes(term)) &&
        (!role || account.role.split(",").includes(role)) &&
        (!status || getAccountHealth(account, now) === status),
    );
  }, [accounts, search, role, status]);

  const selection = useBulkSelection({
    rows,
    getId: (account) => account.id,
    filterSignature: `${search}|${role}|${status}|${labels ?? ""}`,
    matchDescription: filtered ? "match these filters" : "exist",
  });
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);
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
  const defaultNewOwner = useDefaultNewOwner();
  const canUpdateSelected = selected.every((account) => can(account, "update"));
  const canDeleteSelected = selected.every((account) => can(account, "delete"));

  const bulkDelete = useBulkDeleteServiceAccounts();
  const bulkSetDisabled = useBulkSetServiceAccountsDisabled();
  const [deleting, setDeleting] = useState<ServiceAccount | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const bulkBlocks = useBulkHandoffBlocks({
    kind: "serviceAccount",
    targets: selected,
    enabled: bulkDeleting,
  });

  const setDisabled = (accounts: ServiceAccount[], disabled: boolean) =>
    bulkSetDisabled.mutate(
      { accounts, disabled },
      {
        onSuccess: (outcome) => {
          if (accounts.length > 1)
            reportBulkOutcome({
              outcome,
              verb: disabled ? "Disabled" : "Enabled",
              failureVerb: disabled ? "disable" : "enable",
              noun: "service account",
            });
          if (accounts.length > 1 && outcome.failed.length === 0)
            selection.clearSelection();
        },
      },
    );

  const roleCategory = useRoleFilterCategory({
    role,
    onChange: (value) => updateQueryParams({ role: value, page: null }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    onChange: (value) => updateQueryParams({ labels: value, page: null }),
    useLabelKeys: useServiceAccountLabelKeys,
    useLabelValues: useServiceAccountLabelValues,
  });
  const categories: FilterCategory[] = [
    {
      id: "status",
      label: "Status",
      summary:
        STATUS_OPTIONS.find((option) => option.value === (status ?? "all"))
          ?.label ?? "Any status",
      active: status !== null,
      onClear: () => updateQueryParams({ status: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={STATUS_OPTIONS}
          value={status ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              status: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
    roleCategory,
    labelsCategory,
  ];
  const clearFilters = () =>
    updateQueryParams({
      search: null,
      role: null,
      status: null,
      labels: null,
      page: null,
    });

  const createButton = (
    <Tooltip
      content={
        canCreate === false
          ? "You don't have permission to create service accounts"
          : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={canCreate === false || undefined}
        onClick={() => {
          if (canCreate !== false) router.push(`${SERVICE_ACCOUNTS_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Create service account
      </Button>
    </Tooltip>
  );

  const loading = permissionsPending || (canRead === true && query.isPending);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Service accounts"
        actions={
          canRead === true && (
            <>
              <ResourceListActions resource="serviceAccount" />
              {createButton}
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {!permissionsPending && canRead !== true ? (
          <EmptyCard
            icon={Lock}
            title="You can't view service accounts"
            description="Ask an admin if you need access."
          />
        ) : query.isLoadingError ? (
          <LoadError
            title="Couldn't load service accounts"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !loading && accounts.length === 0 && !labels ? (
          <EmptyCard
            icon={Bot}
            title="Create your first service account"
            description="An identity of the organization's own, for scripts and integrations that call the platform."
            action={createButton}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search service accounts",
              }}
              categories={categories}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    disabled={!canUpdateSelected || bulkSetDisabled.isPending}
                    onClick={() => setDisabled([...selected], false)}
                  >
                    <Power aria-hidden />
                    <span>Enable</span>
                  </SelectionAction>
                  <SelectionAction
                    disabled={!canUpdateSelected || bulkSetDisabled.isPending}
                    onClick={() => setDisabled([...selected], true)}
                  >
                    <PowerOff aria-hidden />
                    <span>Disable</span>
                  </SelectionAction>
                  <SelectionAction
                    destructive
                    disabled={!canDeleteSelected || bulkDelete.isPending}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Delete</span>
                  </SelectionAction>
                </SelectionBar>
              }
            />
            <TableCard aria-busy={loading || undefined}>
              {!loading && rows.length === 0 ? (
                <TableEmpty
                  title="No service accounts match your filters"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all service accounts on this page"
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
                    <Th className={COLUMN.roles}>Roles</Th>
                    <Th className={COLUMN.keys}>API keys</Th>
                    <Th className={COLUMN.lastUsed}>Last used</Th>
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
                            <Td className={COLUMN.roles} />
                            <Td className={COLUMN.keys} />
                            <Td className={COLUMN.lastUsed} />
                            <Td />
                          </Tr>
                        ))
                      : pageRows.map((account) => (
                          <AccountRow
                            key={account.id}
                            account={account}
                            checked={!!selection.rowSelection[account.id]}
                            anySelected={anySelected}
                            onCheck={(on) => select([account.id], on)}
                            canUpdate={can(account, "update")}
                            canDelete={can(account, "delete")}
                            lockedReason={iacManagedLockReason(
                              account.labels,
                              iacManagedLabel,
                            )}
                            onSetDisabled={(disabled) =>
                              setDisabled([account], disabled)
                            }
                            onDelete={() => setDeleting(account)}
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
              <Pagination
                total={rows.length}
                pageIndex={shownPage}
                pageSize={pageSize}
                pageSizes={PAGE_SIZES}
                noun="service accounts"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      {deleting && (
        <DeleteServiceAccountDialog
          account={deleting}
          onOpenChange={(open) => !open && setDeleting(null)}
        />
      )}
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 service account" : `${selected.length} service accounts`}?`}
        description={`Their API keys stop working at once. What they created, and the projects they own, move to ${defaultNewOwner.name}. To stop them and keep them, disable them instead.`}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        confirmDisabled={bulkBlocks.allBlocked}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "service account",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      >
        {bulkBlocks.notice}
      </ConfirmDialog>
    </div>
  );
}

// === Internal helpers

function AccountRow({
  account,
  checked,
  anySelected,
  onCheck,
  canUpdate,
  canDelete,
  lockedReason,
  onSetDisabled,
  onDelete,
}: {
  account: ServiceAccount;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  canUpdate: boolean;
  canDelete: boolean;
  lockedReason: string | null | undefined;
  onSetDisabled: (disabled: boolean) => void;
  onDelete: () => void;
}) {
  const href = `${SERVICE_ACCOUNTS_HREF}/${account.id}`;
  const noPermission = "Your role can't change this account";
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<AgentIcon icon={account.icon} size={16} />}
            label={`Select ${account.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <Link
            href={href}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Truncate className="font-medium text-strong">
              {account.name}
            </Truncate>
            {account.description && (
              <Truncate className="text-xs text-muted-foreground">
                {account.description}
              </Truncate>
            )}
          </Link>
          <AccountHealthChip health={getAccountHealth(account)} />
        </div>
      </Td>
      <Td className={COLUMN.roles}>
        <AssignedRoles role={account.role} variant="kit" />
      </Td>
      <Td className={cn(COLUMN.keys, "text-muted-foreground")}>
        <KeyCount account={account} />
      </Td>
      <Td className={cn(COLUMN.lastUsed, "text-muted-foreground")}>
        <Truncate>
          {account.lastUsedAt
            ? formatRelativeTimeFromNow(account.lastUsedAt)
            : "Never"}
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
                aria-label={`Actions for ${account.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                icon={account.disabled ? <Power /> : <PowerOff />}
                reason={lockedReason || (canUpdate ? null : noPermission)}
                onSelect={() => onSetDisabled(!account.disabled)}
              >
                {account.disabled ? "Enable" : "Disable"}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={lockedReason || (canDelete ? null : noPermission)}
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

/**
 * "usable / total", one number when they agree: 2 and 0 of 2 are very
 * different, and a bare count shows them the same.
 */
function KeyCount({ account }: { account: ServiceAccount }) {
  if (account.tokenCount === 0) return <span>None</span>;
  if (account.activeTokenCount === account.tokenCount)
    return <span>{account.tokenCount}</span>;
  return (
    <span
      aria-label={`${account.activeTokenCount} of ${account.tokenCount} usable`}
    >
      {account.activeTokenCount} / {account.tokenCount}
    </span>
  );
}
