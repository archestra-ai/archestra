"use client";

import { KeyRound, Lock, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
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
import {
  type UserApiKey,
  useApiKeys,
  useBulkDeleteApiKeys,
  useDeleteApiKey,
} from "@/lib/api-key.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  formatRelativeTime,
  formatRelativeTimeFromNow,
} from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { ACCOUNT_TITLE, useAccountPageTabs } from "../_parts/account-tabs";
import { CreateApiKeyDialog } from "../_parts/create-api-key-dialog";

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  key: "hidden @md:table-cell w-[128px]",
  created: "hidden @[47.5rem]:table-cell w-[112px]",
  lastUsed: "hidden @xl:table-cell w-[112px]",
  expires: "hidden @2xl:table-cell w-[112px]",
};

const STATUS_OPTIONS = [
  { value: "all", label: "Any status" },
  { value: "active", label: "Active" },
  { value: "disabled", label: "Disabled" },
];

/**
 * Personal API keys: they let scripts and integrations call the platform
 * API as you. Created here, shown once; deleted one at a time or selected
 * and deleted together.
 */
export default function NextAccountApiKeysPage() {
  const tabs = useAccountPageTabs("api-keys");
  const { data: canRead, isPending: permissionsPending } = useHasPermissions({
    apiKey: ["read"],
  });
  const { data: canCreate } = useHasPermissions({ apiKey: ["create"] });
  const { data: canDelete } = useHasPermissions({ apiKey: ["delete"] });
  const { data: canSeeServiceAccounts } = useHasPermissions({
    serviceAccount: ["read"],
  });
  const apiDocsUrl = getFrontendDocsUrl("reference/api");
  const {
    data: apiKeys = [],
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useApiKeys();
  const deleteKey = useDeleteApiKey();
  const bulkDelete = useBulkDeleteApiKeys();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<UserApiKey | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 10 });
  const search = searchParams.get("search") ?? "";
  const statusParam = searchParams.get("status");
  const status =
    statusParam === "active" || statusParam === "disabled" ? statusParam : null;
  const filtered = Boolean(search.trim() || status);
  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return apiKeys.filter(
      (key) =>
        (!query || (key.name ?? "").toLowerCase().includes(query)) &&
        (!status || key.enabled === (status === "active")),
    );
  }, [apiKeys, search, status]);
  const clearFilters = () =>
    updateQueryParams({ search: null, status: null, page: null });

  const selection = useBulkSelection({
    rows,
    getId: (key) => key.id,
    canSelect: () => canDelete === true,
    filterSignature: `${search}\u0000${status ?? ""}`,
    matchDescription: filtered ? "match this search" : "you have",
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

  const filterCategories: FilterCategory[] = [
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
  ];

  const createButton = (
    <Tooltip
      content={
        canCreate === false
          ? "You don't have permission to create API keys"
          : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={canCreate === false || undefined}
        onClick={() => {
          if (canCreate !== false) setCreating(true);
        }}
      >
        <Plus aria-hidden />
        Create API key
      </Button>
    </Tooltip>
  );

  const loading = permissionsPending || (canRead === true && isPending);
  const selectedKeys = selection.selected.map((key) => ({
    id: key.id,
    name: key.name ?? key.start ?? "Unnamed key",
  }));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={ACCOUNT_TITLE}
        tabs={tabs}
        actions={canRead === true && createButton}
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3 pt-8")}>
        {!permissionsPending && canRead !== true ? (
          <EmptyCard
            icon={Lock}
            title="You can't use API keys"
            description="Ask an admin if you need one."
          />
        ) : isLoadingError ? (
          <LoadError
            title="Couldn't load your API keys"
            error={error}
            onRetry={() => void refetch()}
          />
        ) : !loading && apiKeys.length === 0 ? (
          <EmptyCard
            icon={KeyRound}
            title="Create your first API key"
            description="A key lets your scripts and integrations call the platform API as you."
            action={createButton}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search by name",
              }}
              categories={filterCategories}
              trailing={
                <SelectionBar
                  count={selectedKeys.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    destructive
                    disabled={bulkDelete.isPending}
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
                  title="No API keys match your filters"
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
                        {canDelete === true && (
                          <TableSelectAll
                            label="Select all API keys on this page"
                            checked={pageAllSelected}
                            anySelected={anySelected}
                            onCheckedChange={(on) =>
                              select(
                                pageRows.map((row) => row.id),
                                on,
                              )
                            }
                          />
                        )}
                        <span>Name</span>
                      </div>
                    </Th>
                    <Th className={COLUMN.key}>Key</Th>
                    <Th className={COLUMN.created}>Created</Th>
                    <Th className={COLUMN.lastUsed}>Last used</Th>
                    <Th className={COLUMN.expires}>Expires</Th>
                    {canDelete === true && (
                      <Th className="w-[56px]">
                        <span className="sr-only">Actions</span>
                      </Th>
                    )}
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
                            <Td className={COLUMN.key} />
                            <Td className={COLUMN.created} />
                            <Td className={COLUMN.lastUsed} />
                            <Td className={COLUMN.expires} />
                            {canDelete === true && <Td />}
                          </Tr>
                        ))
                      : pageRows.map((apiKey) => (
                          <ApiKeyRow
                            key={apiKey.id}
                            apiKey={apiKey}
                            canDelete={canDelete === true}
                            checked={!!selection.rowSelection[apiKey.id]}
                            anySelected={anySelected}
                            onCheck={(on) => select([apiKey.id], on)}
                            onDelete={() => setDeleting(apiKey)}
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
                noun="keys"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
        {canRead === true && (apiDocsUrl || canSeeServiceAccounts) && (
          <p className="pt-1 text-xs text-muted-foreground">
            {apiDocsUrl && (
              <>
                Keys call the{" "}
                <a
                  href={apiDocsUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-link underline-offset-4 hover:underline"
                >
                  platform API
                </a>{" "}
                as you.{" "}
              </>
            )}
            {canSeeServiceAccounts && (
              <>
                For automation not tied to you, use a{" "}
                <Link
                  href="/settings/service-accounts"
                  className="text-link underline-offset-4 hover:underline"
                >
                  service account
                </Link>
                .
              </>
            )}
          </p>
        )}
      </div>

      {creating && <CreateApiKeyDialog onClose={() => setCreating(false)} />}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="Delete API key?"
        description="Anything using this key loses access at once."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteKey.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await deleteKey.mutateAsync(deleting.id);
            setDeleting(null);
          } catch {
            // The mutation already said what went wrong.
          }
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedKeys.length === 1 ? "1 API key" : `${selectedKeys.length} API keys`}?`}
        description="Anything using them loses access at once."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selectedKeys, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "API key",
              });
              if (outcome.failed.length === 0) selection.clearSelection();
              setBulkDeleting(false);
            },
          })
        }
      />
    </div>
  );
}

function ApiKeyRow({
  apiKey,
  canDelete,
  checked,
  anySelected,
  onCheck,
  onDelete,
}: {
  apiKey: UserApiKey;
  canDelete: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  onDelete: () => void;
}) {
  const name = apiKey.name || "Untitled key";
  const start = apiKey.start || apiKey.prefix;
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<KeyRound aria-hidden />}
            label={`Select ${name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={canDelete ? onCheck : undefined}
          />
          <Truncate className="font-medium text-strong">{name}</Truncate>
          {!apiKey.enabled && <Chip dot="hollow">Disabled</Chip>}
        </div>
      </Td>
      <Td className={COLUMN.key}>
        <span className="block truncate font-mono text-muted-foreground">
          {start ? `${start}…` : "Hidden"}
        </span>
      </Td>
      <Td className={cn(COLUMN.created, "text-muted-foreground")}>
        <Truncate>{formatRelativeTimeFromNow(apiKey.createdAt)}</Truncate>
      </Td>
      <Td className={cn(COLUMN.lastUsed, "text-muted-foreground")}>
        <Truncate>{formatRelativeTimeFromNow(apiKey.lastRequest)}</Truncate>
      </Td>
      <Td className={cn(COLUMN.expires, "text-muted-foreground")}>
        <Truncate>{formatRelativeTime(apiKey.expiresAt)}</Truncate>
      </Td>
      {canDelete && (
        <Td actions className="pr-4">
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              icon
              aria-label={`Delete ${name}`}
              className={cn(
                "text-destructive hover:text-destructive",
                TABLE_ROW_ACTION_CLASS,
              )}
              onClick={onDelete}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        </Td>
      )}
    </Tr>
  );
}
