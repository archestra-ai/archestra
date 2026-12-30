"use client";

import {
  DocsPage,
  isModelPoolProvider,
  type SupportedProvider,
} from "@archestra/shared";
import {
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  hasNotListedMember,
  memberSummary,
  POOL_NOT_LISTED_NOTE,
} from "@/app/llm/model-pools/_parts/pool-form";
import { CreateLlmProviderApiKeyDialog } from "@/components/create-llm-provider-api-key-dialog";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { IconStack } from "@/components/kit/icon-stack";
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
import Link from "@/components/link";
import { ProviderIcon } from "@/components/provider-icon";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useRememberListOrder } from "@/lib/hooks/use-list-order";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import {
  type ModelPool,
  useBulkDeleteModelPools,
  useDeleteModelPool,
  useModelPools,
} from "@/lib/model-pools.query";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { POOL_LIST, poolHref } from "./_parts/pool-links";
import {
  filterPools,
  type PoolStatusFilter,
  poolProviders,
  selectRows,
  usedProviders,
} from "./_parts/pool-logic";
import { PoolHealthChip, useNow } from "./_parts/pool-status";

const DOCS_URL = getFrontendDocsUrl(DocsPage.PlatformLlmProxyModelPools);

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * about 200px: the member count goes first (the name lists the providers),
 * then the status.
 */
const COLUMN = {
  members: "hidden @2xl:table-cell",
  status: "hidden @[33rem]:table-cell",
};

const STATUS_LABELS: Record<PoolStatusFilter | "all", string> = {
  all: "Any status",
  benched: "Has members cooling down",
  healthy: "All healthy",
};

/** /next: the model pools, in one table. */
export default function NextModelPoolsPage() {
  const router = useRouter();
  // Benched members come back within a minute, so the list stays fresh.
  const query = useModelPools({ refetchInterval: 5_000, toastOnError: false });
  const pools = query.data ?? [];
  const { searchParams, pageIndex, pageSize, setFilters, setPagination } =
    useDataTableQueryParams();
  const search = searchParams.get("search") ?? "";
  const provider = searchParams.get("provider");
  const statusParam = searchParams.get("status");
  const status: PoolStatusFilter | null =
    statusParam === "benched" || statusParam === "healthy" ? statusParam : null;
  const filtered = Boolean(search.trim() || provider || status);
  const clearFilters = () =>
    setFilters({ search: null, provider: null, status: null });

  // `?edit=<id>` is the old page's link to a pool: open its page instead.
  const editId = searchParams.get("edit");
  useEffect(() => {
    if (editId) router.replace(poolHref(editId));
  }, [editId, router]);

  // The status filter reads cooldowns against the clock.
  const now = useNow(status !== null);
  const visible = filterPools({ pools, search, provider, status, now });
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  const page = Math.min(pageIndex, pageCount - 1);
  const rows = visible.slice(page * pageSize, (page + 1) * pageSize);
  useRememberListOrder({
    list: POOL_LIST,
    filters: { search, provider, status },
    offset: 0,
    ids: visible.map((pool) => pool.id),
    total: visible.length,
    ready: query.isSuccess,
  });

  // ===== Who can do what =====
  const { data: canEdit } = useHasPermissions({ llmModel: ["update"] });
  const readProviders = useHasPermissions({ llmProviderApiKey: ["read"] });
  const addProviderPermission = useHasPermissions({
    llmProviderApiKey: ["create"],
  });
  const createPoolPermission = useHasPermissions({ llmModel: ["update"] });
  const providerKeys = useLlmProviderApiKeys({
    enabled: readProviders.data === true,
    toastOnError: false,
  });
  const { data: session } = useSession();
  // Shared connections and the signed-in user's own; another person's
  // subscription never counts.
  const hasNoUsableProvider =
    readProviders.data === true &&
    providerKeys.isSuccess &&
    !providerKeys.data.some(
      (key) =>
        (key.userId === null || key.userId === session?.user.id) &&
        isModelPoolProvider(key.provider),
    );
  const isResolvingProvider =
    readProviders.isPending ||
    (readProviders.data === true && providerKeys.isPending);
  const needsFirstProvider =
    hasNoUsableProvider && query.isSuccess && pools.length === 0;
  const firstUsePermission = needsFirstProvider
    ? addProviderPermission
    : createPoolPermission;
  const isFirstUse = query.isSuccess && pools.length === 0 && !filtered;
  const showCreate =
    !(pools.length === 0 && (isResolvingProvider || hasNoUsableProvider)) &&
    !query.isLoadingError;
  const [providerDialogOpen, setProviderDialogOpen] = useState(false);

  // ===== Selection =====
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const anchor = useRef<string | null>(null);
  const shift = useRef(false);
  // Only what the filters show, so a delete never takes a pool out of sight.
  const selectedPools = visible.filter((pool) => selected[pool.id]);
  const anySelected = selectedPools.length > 0;
  const pageIds = rows.map((pool) => pool.id);
  const pageFullySelected =
    pageIds.length > 0 && pageIds.every((id) => selected[id]);
  const pageSomeSelected = pageIds.some((id) => selected[id]);
  const check = (id: string, on: boolean) => {
    setSelected((prev) =>
      selectRows({
        ids: visible.map((pool) => pool.id),
        selected: prev,
        id,
        on,
        anchor: anchor.current,
        shift: shift.current,
      }),
    );
    anchor.current = id;
    shift.current = false;
  };

  // ===== Delete =====
  const [deleting, setDeleting] = useState<ModelPool | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const deletePool = useDeleteModelPool();
  const bulkDelete = useBulkDeleteModelPools();

  const catalog = useModelProviderCatalog();
  const providers = usedProviders(pools);
  const filterCategories: FilterCategory[] = [
    {
      id: "provider",
      label: "Provider",
      summary: provider
        ? catalog.label(provider as SupportedProvider)
        : "All providers",
      active: !!provider,
      onClear: () => setFilters({ provider: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All providers" },
            ...providers.map((value) => ({
              value,
              label: catalog.label(value),
            })),
          ]}
          value={provider ?? "all"}
          onChange={(value) =>
            setFilters({ provider: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      id: "status",
      label: "Status",
      summary: STATUS_LABELS[status ?? "all"],
      active: !!status,
      onClear: () => setFilters({ status: null }),
      panel: (
        <FilterSingleChoice
          options={(["all", "benched", "healthy"] as const).map((value) => ({
            value,
            label: STATUS_LABELS[value],
          }))}
          value={status ?? "all"}
          onChange={(value) =>
            setFilters({ status: value === "all" ? null : value })
          }
        />
      ),
    },
  ];

  const firstUseDescription = isResolvingProvider
    ? "A pool serves one model from several provider keys."
    : needsFirstProvider
      ? "A pool serves one model from several provider keys. Start by connecting your first provider."
      : "A pool serves one model, such as claude-sonnet-5-5, from several provider keys. If one fails, the next takes over.";
  const firstUseResolving = firstUsePermission.isPending || isResolvingProvider;
  const firstUseAction = firstUseResolving ? null : firstUsePermission.data ? (
    needsFirstProvider ? (
      <Button
        variant="primary"
        type="button"
        onClick={() => setProviderDialogOpen(true)}
      >
        <Plus />
        <span>Add model provider</span>
      </Button>
    ) : (
      <Button variant="primary" asChild>
        <Link href={poolHref("new")}>
          <Plus />
          <span>Create a pool</span>
        </Link>
      </Button>
    )
  ) : (
    <p className="text-sm text-muted-foreground">
      {needsFirstProvider
        ? "An admin needs to connect a model provider first."
        : "Your admins haven't created a model pool yet."}
    </p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Model Pools"
        actions={
          <>
            {showCreate && <CreatePoolButton canCreate={canEdit} />}
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                {DOCS_URL && (
                  <MenuItem asChild>
                    <a
                      href={DOCS_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      How model pools work
                    </a>
                  </MenuItem>
                )}
                <MenuItem asChild>
                  <Link href="/llm/model-pools">Open the current page</Link>
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-3 pt-8",
        )}
      >
        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load your model pools"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : isFirstUse ? (
          // One headline for both first-use states: only the last sentence
          // and the action switch to the step that has to come first.
          <EmptyCard
            icon={Layers}
            title="Keep your models answering when a provider fails"
            description={firstUseDescription}
            action={firstUseAction}
            secondaryAction={
              DOCS_URL && (
                <Button asChild>
                  <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                    How model pools work
                  </a>
                </Button>
              )
            }
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search by name",
              }}
              categories={filterCategories}
              trailing={
                <SelectionBar
                  count={selectedPools.length}
                  onClear={() => setSelected({})}
                  selectAllMatching={{
                    total: visible.length,
                    active:
                      visible.length > 0 &&
                      selectedPools.length === visible.length,
                    pageFullySelected,
                    onSelectAll: () =>
                      setSelected(
                        Object.fromEntries(
                          visible.map((pool) => [pool.id, true]),
                        ),
                      ),
                  }}
                >
                  {canEdit && (
                    <SelectionAction
                      destructive
                      disabled={bulkDelete.isPending}
                      onClick={() => setBulkDeleting(true)}
                    >
                      <Trash2 />
                      <span>Delete</span>
                    </SelectionAction>
                  )}
                </SelectionBar>
              }
            />
            <TableCard>
              {rows.length > 0 && (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all pools"
                          checked={
                            pageFullySelected
                              ? true
                              : pageSomeSelected
                                ? "indeterminate"
                                : false
                          }
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            setSelected((prev) => ({
                              ...prev,
                              ...Object.fromEntries(
                                pageIds.map((id) => [id, on]),
                              ),
                            }))
                          }
                        />
                        Name
                      </div>
                    </Th>
                    <Th className={cn("w-[128px]", COLUMN.members)}>Members</Th>
                    <Th className={cn("w-[176px]", COLUMN.status)}>Status</Th>
                    <Th className="w-[96px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((pool) => (
                      <PoolRow
                        key={pool.id}
                        pool={pool}
                        checked={!!selected[pool.id]}
                        anySelected={anySelected}
                        canEdit={canEdit === true}
                        onShiftClick={(held) => {
                          shift.current = held;
                        }}
                        onCheck={(on) => check(pool.id, on)}
                        onDelete={() => setDeleting(pool)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              {rows.length === 0 && query.isSuccess && (
                <TableEmpty
                  title="No model pools match your filters"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              )}
              <Pagination
                total={visible.length}
                pageIndex={page}
                pageSize={pageSize}
                onChange={setPagination}
                noun="pools"
              />
            </TableCard>
          </>
        )}
      </div>

      <CreateLlmProviderApiKeyDialog
        open={providerDialogOpen}
        onOpenChange={setProviderDialogOpen}
        title="Add model provider"
        description="Add a provider API key, subscription, or self-hosted endpoint"
        onSuccess={() => router.push(poolHref("new"))}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={`Delete "${deleting?.name ?? ""}"?`}
        description="Requests for this name go back to the caller's own key."
        isPending={deletePool.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deletePool.mutate(deleting.id, {
            onSuccess: () => {
              setSelected((prev) => ({ ...prev, [deleting.id]: false }));
              setDeleting(null);
            },
          });
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedPools.length} ${selectedPools.length === 1 ? "pool" : "pools"}?`}
        description="Requests for their names go back to the caller's own key."
        confirmLabel="Delete pools"
        pendingLabel="Deleting..."
        isPending={bulkDelete.isPending}
        onConfirm={() => {
          bulkDelete.mutate(selectedPools, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "pool",
              });
              setBulkDeleting(false);
              // Pools that failed stay selected, so the delete can be retried.
              const failed = new Set(outcome.failed.map((each) => each.label));
              setSelected(
                Object.fromEntries(
                  selectedPools
                    .filter((pool) => failed.has(pool.name))
                    .map((pool) => [pool.id, true]),
                ),
              );
            },
          });
        }}
      />
    </div>
  );
}

function CreatePoolButton({ canCreate }: { canCreate: boolean | undefined }) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to change model pools">
        <Button variant="primary" type="button" aria-disabled>
          <Plus />
          <span>Create pool</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant="primary" asChild>
      <Link href={poolHref("new")}>
        <Plus />
        <span>Create pool</span>
      </Link>
    </Button>
  );
}

function PoolRow({
  pool,
  checked,
  anySelected,
  canEdit,
  onShiftClick,
  onCheck,
  onDelete,
}: {
  pool: ModelPool;
  checked: boolean;
  anySelected: boolean;
  canEdit: boolean;
  /** Whether Shift is held as the row's box is clicked. */
  onShiftClick: (held: boolean) => void;
  onCheck: (on: boolean) => void;
  onDelete: () => void;
}) {
  const catalog = useModelProviderCatalog();
  const href = poolHref(pool.id);
  const providers = poolProviders(pool);
  const providerNames = providers
    .map((provider) => catalog.label(provider))
    .join(", ");
  return (
    // The name's link covers the whole row, so a click anywhere opens the
    // pool; the box, logos and actions sit above it.
    <Tr selected={checked} className="relative">
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="relative z-10"
            onClickCapture={(event) => onShiftClick(event.shiftKey)}
          >
            <TableRowSelect
              icon={<Layers aria-hidden />}
              label={`Select ${pool.name}`}
              checked={checked}
              anySelected={anySelected}
              onCheckedChange={onCheck}
            />
          </span>
          <IconStack
            className="relative z-10 shrink-0"
            max={2}
            items={providers.map((provider) => ({
              key: provider,
              icon: <ProviderIcon provider={provider} size={12} />,
              label: catalog.label(provider),
            }))}
          />
          <div className="min-w-0">
            <Link
              href={href}
              title={pool.name}
              className="block truncate font-mono font-medium text-strong underline-offset-4 after:absolute after:inset-0 hover:underline"
            >
              {pool.name}
            </Link>
            <div className="truncate text-xs text-muted-foreground">
              {providerNames}
            </div>
          </div>
        </div>
      </Td>
      <Td className={cn("whitespace-nowrap", COLUMN.members)}>
        <span className="inline-flex items-center gap-1.5">
          {memberSummary(pool)}
          {hasNotListedMember(pool) ? (
            <Tooltip content={POOL_NOT_LISTED_NOTE}>
              <TriangleAlert
                role="img"
                aria-label={POOL_NOT_LISTED_NOTE}
                className="relative z-10 size-3.5 text-warning"
              />
            </Tooltip>
          ) : null}
        </span>
      </Td>
      <Td className={COLUMN.status}>
        <PoolHealthChip pool={pool} />
      </Td>
      <Td actions className="pr-4">
        {canEdit && (
          <div
            className={cn(
              "relative z-10 flex justify-end",
              TABLE_ROW_ACTION_CLASS,
            )}
          >
            <Button
              variant="ghost"
              icon
              asChild
              aria-label={`Edit ${pool.name}`}
            >
              <Link href={href}>
                <Pencil />
              </Link>
            </Button>
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
                  aria-label={`More actions for ${pool.name}`}
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem asChild icon={<Pencil />}>
                  <Link href={href}>Edit</Link>
                </MenuItem>
                <MenuSeparator />
                <MenuItem destructive icon={<Trash2 />} onSelect={onDelete}>
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        )}
      </Td>
    </Tr>
  );
}
