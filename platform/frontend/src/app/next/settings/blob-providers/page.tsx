"use client";

import {
  BLOB_PROVIDER_TYPE_LABELS,
  type BlobProviderType,
} from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  FileSpreadsheet,
  HardDrive,
  MoreHorizontal,
  Plug,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { providerKind } from "@/app/settings/blob-providers/_parts/blob-providers-table";
import {
  BlobProviderLogo,
  blobProviderLocation,
} from "@/components/blob-provider-logo";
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
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type BlobProvider,
  deleteBlobProvider,
  useBlobProviders,
} from "@/lib/blob-provider.query";
import { reportBulkOutcome, runBulkAction } from "@/lib/bulk-action";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  BLOB_PROVIDERS_HREF,
  blobProviderHref,
  blobProviderIdentity,
  TestResultChip,
} from "./_parts/blob-provider-facts";
import { DeleteBlobProviderDialog } from "./_parts/delete-blob-provider-dialog";
import {
  type BlobProviderTestResult,
  useBlobProviderTests,
} from "./_parts/use-blob-provider-tests";

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  destination: "hidden w-[208px] @[34rem]:table-cell",
  identity: "hidden w-[176px] @[46rem]:table-cell",
};

const PROVIDER_TYPES = Object.keys(
  BLOB_PROVIDER_TYPE_LABELS,
) as BlobProviderType[];

/**
 * The buckets and volumes features such as cost exports, the log archive and
 * file storage write to: where each writes and who it signs in as. Test
 * connections, open a provider to edit it, and delete one or many.
 */
export default function NextBlobProvidersPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const { data: canSetUpExport } = useHasPermissions({
    costExport: ["create"],
    usage: ["read"],
  });
  const query = useBlobProviders();
  const providers = useMemo(() => query.data ?? [], [query.data]);
  const tests = useBlobProviderTests();

  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });
  const search = searchParams.get("search") ?? "";
  const typeParam = searchParams.get("type");
  const type = PROVIDER_TYPES.includes(typeParam as BlobProviderType)
    ? (typeParam as BlobProviderType)
    : null;
  const filtered = Boolean(search.trim() || type);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return providers.filter((provider) => {
      if (type && provider.type !== type) return false;
      if (!term) return true;
      const { uri, endpoint } = blobProviderLocation(provider);
      return [provider.name, uri, endpoint ?? ""].some((field) =>
        field.toLowerCase().includes(term),
      );
    });
  }, [providers, search, type]);

  const selection = useBulkSelection({
    rows,
    getId: (provider) => provider.id,
    filterSignature: `${search}|${type}`,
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
  const anyTesting = tests.testingIds.size > 0;

  const [deleting, setDeleting] = useState<BlobProvider | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkPending, setBulkPending] = useState(false);

  const categories: FilterCategory[] = [
    {
      id: "type",
      label: "Provider",
      summary: type ? BLOB_PROVIDER_TYPE_LABELS[type] : "Any provider",
      active: type !== null,
      onClear: () => updateQueryParams({ type: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Any provider" },
            ...PROVIDER_TYPES.map((value) => ({
              value,
              label: BLOB_PROVIDER_TYPE_LABELS[value],
            })),
          ]}
          value={type ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              type: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
  ];
  const clearFilters = () =>
    updateQueryParams({ search: null, type: null, page: null });

  const addButton = (
    <Tooltip
      content={
        canManage === false ? "Your role can't add blob providers" : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={canManage === false || undefined}
        onClick={() => {
          if (canManage !== false) router.push(`${BLOB_PROVIDERS_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Add blob provider
      </Button>
    </Tooltip>
  );
  const loading = query.isPending;
  const noPermission = "Your role can't change blob providers";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Blob providers" actions={addButton} />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load blob providers"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !loading && providers.length === 0 ? (
          <EmptyCard
            icon={HardDrive}
            title="Add your first blob provider"
            description="The bucket or container that scheduled cost exports, the log archive and file storage write to."
            action={addButton}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search by name or location",
              }}
              categories={categories}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    disabled={canManage === false || anyTesting}
                    onClick={() => void tests.run([...selected])}
                  >
                    <Plug aria-hidden />
                    <span>Test connection</span>
                  </SelectionAction>
                  <SelectionAction
                    destructive
                    disabled={canManage === false || bulkPending}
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
                  title="No blob providers match your filters"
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
                          label="Select all blob providers on this page"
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
                    <Th className={COLUMN.destination}>Destination</Th>
                    <Th className={COLUMN.identity}>Signs in as</Th>
                    <Th className="w-[96px]">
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
                            <Td className={COLUMN.destination} />
                            <Td className={COLUMN.identity} />
                            <Td />
                          </Tr>
                        ))
                      : pageRows.map((provider) => (
                          <ProviderRow
                            key={provider.id}
                            provider={provider}
                            checked={!!selection.rowSelection[provider.id]}
                            anySelected={anySelected}
                            onCheck={(on) => select([provider.id], on)}
                            testing={tests.testingIds.has(provider.id)}
                            result={tests.results[provider.id]}
                            manageReason={
                              canManage === false ? noPermission : null
                            }
                            exportReason={
                              canSetUpExport === false
                                ? "Your role can't set up cost exports"
                                : null
                            }
                            onTest={() => void tests.run([provider])}
                            onDelete={() => setDeleting(provider)}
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
                noun="blob providers"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      <DeleteBlobProviderDialog
        target={deleting}
        providers={providers}
        onClose={() => setDeleting(null)}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 blob provider" : `${selected.length} blob providers`}?`}
        description="They and their stored credentials are deleted. Files already written stay in place. Providers that exports still write to are skipped."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkPending}
        onConfirm={async () => {
          setBulkPending(true);
          try {
            const outcome = await runBulkAction({
              items: [...selected],
              describe: (provider) => provider.name,
              run: (provider) => deleteBlobProvider(provider.id),
            });
            await queryClient.invalidateQueries({
              queryKey: ["blob-providers"],
            });
            reportBulkOutcome({
              outcome,
              verb: "Deleted",
              failureVerb: "delete",
              noun: "blob provider",
            });
            setBulkDeleting(false);
            if (outcome.failed.length === 0) selection.clearSelection();
          } finally {
            setBulkPending(false);
          }
        }}
      />
    </div>
  );
}

// === Internal helpers

function ProviderRow({
  provider,
  checked,
  anySelected,
  onCheck,
  testing,
  result,
  manageReason,
  exportReason,
  onTest,
  onDelete,
}: {
  provider: BlobProvider;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  testing: boolean;
  result: BlobProviderTestResult | undefined;
  manageReason: string | null;
  exportReason: string | null;
  onTest: () => void;
  onDelete: () => void;
}) {
  const router = useRouter();
  const { uri } = blobProviderLocation(provider);
  const identity = blobProviderIdentity(provider);
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<BlobProviderLogo type={provider.type} size={16} />}
            label={`Select ${provider.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <Link
            href={blobProviderHref(provider.id)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Truncate className="font-medium text-strong">
              {provider.name}
            </Truncate>
            <Truncate className="text-xs text-muted-foreground">
              {providerKind(provider)}
            </Truncate>
          </Link>
          <TestResultChip testing={testing} result={result} />
        </div>
      </Td>
      <Td className={COLUMN.destination}>
        <Truncate className="font-mono text-xs">{uri}</Truncate>
      </Td>
      <Td className={COLUMN.identity}>
        <Truncate>{identity.title}</Truncate>
        <Truncate
          className={cn(
            "text-xs",
            identity.missing ? "text-danger" : "text-muted-foreground",
          )}
        >
          {identity.detail}
        </Truncate>
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "flex items-center justify-end gap-1",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={`Test connection of ${provider.name}`}
            aria-disabled={!!manageReason || testing || undefined}
            onClick={() => {
              if (!manageReason && !testing) onTest();
            }}
          >
            <Plug aria-hidden />
          </Button>
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`Actions for ${provider.name}`}
              >
                <MoreHorizontal aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                icon={<FileSpreadsheet />}
                reason={exportReason}
                onSelect={() =>
                  router.push(
                    `/llm/cost-exports?new=1&blobProviderId=${provider.id}`,
                  )
                }
              >
                Set up cost export
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={manageReason}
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
