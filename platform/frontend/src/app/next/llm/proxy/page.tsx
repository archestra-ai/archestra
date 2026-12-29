"use client";

import type {
  archestraApiTypes,
  ResourceAccessRelation,
} from "@archestra/shared";
import {
  AppWindow,
  ArrowLeftRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  KeyRound,
  LogIn,
  Boxes,
  Network,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Checkbox } from "@/components/kit/checkbox";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  FilterBar,
  type FilterCategory,
  FilterMultiChoice,
  FilterSingleChoice,
  summarizeSelection,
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
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import {
  type SetupStep,
  SetupSteps,
  setupOpen,
} from "@/components/kit/setup-steps";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import { isProviderApiKeyId } from "@/components/provider-key-filter-select";
import { formatProviderKeySummary } from "@/components/provider-key-mappings-field";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import { useAvailableAutoRouters } from "@/lib/auto-routing.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { copyToClipboard } from "@/lib/clipboard";
import {
  useVirtualApiKeyLabelKeys,
  useVirtualApiKeyLabelValues,
} from "@/lib/entity-labels.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useLlmModels } from "@/lib/llm-models.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useModelPools } from "@/lib/model-pools.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  useAllVirtualApiKeys,
  useBulkDeleteVirtualApiKeys,
  useDeleteVirtualApiKey,
  useFetchVirtualApiKeyValue,
} from "@/lib/virtual-api-keys.query";
import { useRememberListOrder } from "./_parts/list-order";

type KeyRow = NonNullable<
  archestraApiTypes.GetAllVirtualApiKeysResponses["200"]
>["data"][number];

const PAGE_SIZES = [10, 20, 50, 100];

/** The LLM Proxy: every connection that reaches the models, in one table. */
export default function NextLlmProxyPage() {
  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const typeParam = searchParams.get("type");
  const keyType =
    typeParam === "standard" || typeParam === "passthrough"
      ? typeParam
      : undefined;
  const providerParam = searchParams.get("providerApiKeyId");
  const providerApiKeyId = isProviderApiKeyId(providerParam)
    ? providerParam
    : undefined;
  const labels = searchParams.get("labels") || undefined;
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();
  const accessRelations = access ?? [];

  const query = useAllVirtualApiKeys({
    limit: pageSize,
    offset,
    search: search || undefined,
    keyType,
    providerApiKeyId,
    labels,
    access,
    sharedWith,
    owner,
    toastOnError: false,
  });
  const rows = query.data?.data ?? [];
  const total = query.data?.pagination.total ?? 0;
  useRememberListOrder({
    filters: {
      search: search || undefined,
      keyType,
      providerApiKeyId,
      labels,
      access,
      sharedWith,
      owner,
    },
    offset,
    ids: rows.map((row) => row.id),
    total,
    ready: query.isSuccess,
  });
  const filtered = Boolean(
    search || keyType || providerApiKeyId || labels || hasActiveScopeFilters,
  );
  const clearFilters = () =>
    updateQueryParams({
      search: null,
      type: null,
      providerApiKeyId: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      page: "1",
    });

  const { data: scopedGrants } = useScopedCapabilities();
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const can = (action: "update" | "delete", id: string) =>
    holdsItemGrant({
      grants: scopedGrants,
      resource: "llmVirtualKey",
      action,
      id,
    });

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const selectedRows = rows.filter((row) => selected[row.id]);
  const anySelected = selectedRows.length > 0;
  const selectable = rows.filter((row) => can("delete", row.id));
  const allSelected =
    selectable.length > 0 && selectable.every((row) => selected[row.id]);

  const [deleting, setDeleting] = useState<KeyRow | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const deleteMutation = useDeleteVirtualApiKey();
  const bulkDelete = useBulkDeleteVirtualApiKeys();

  const pageCount = Math.max(1, Math.ceil(total / pageSize));

  // The filters stay out of the way until the list is long enough to need
  // narrowing, or while something is already searched, filtered or selected.
  const showFilterRow = filtered || anySelected || total >= FILTER_ROW_MIN_ROWS;
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys({
    toastOnError: false,
  });
  const { data: readsEveryKey } = useHasPermissions(
    { llmVirtualKey: ["read"] },
    "*",
  );
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryKey || accessOn("others"),
  );
  const selectedProviderKey = providerApiKeys.find(
    (key) => key.id === providerApiKeyId,
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "llmVirtualKey",
    value: sharedWith ?? [],
    visible: true,
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "llmVirtualKey",
    value: owner ?? [],
    visible: true,
    onChange: (next) =>
      updateQueryParams({
        owner: next.length > 0 ? next.join(",") : null,
        page: "1",
      }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useVirtualApiKeyLabelKeys,
    useLabelValues: useVirtualApiKeyLabelValues,
    onChange: (next) => updateQueryParams({ labels: next, page: "1" }),
  });
  const filterCategories: FilterCategory[] = [
    {
      id: "type",
      label: "Type",
      summary: TYPE_LABELS[keyType ?? "all"],
      active: Boolean(keyType),
      onClear: () => updateQueryParams({ type: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={(["all", "standard", "passthrough"] as const).map(
            (value) => ({ value, label: TYPE_LABELS[value] }),
          )}
          value={keyType ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              type: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
    {
      id: "provider",
      label: "Provider key",
      summary: providerApiKeyId
        ? (selectedProviderKey?.name ?? "Unknown provider key")
        : "All provider keys",
      active: Boolean(providerApiKeyId),
      onClear: () => updateQueryParams({ providerApiKeyId: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All provider keys" },
            ...providerApiKeys.map((key) => ({
              value: key.id,
              label: key.name,
            })),
          ]}
          value={providerApiKeyId ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              providerApiKeyId: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations) !== null,
      onClear: () =>
        updateQueryParams({
          access: null,
          sharedWith: null,
          owner: null,
          page: "1",
        }),
      panel: (
        <FilterMultiChoice
          options={accessOptions.map((id) => ({
            value: id,
            label: ACCESS_OPTIONS[id].label,
          }))}
          values={accessOptions.filter(accessOn)}
          onChange={(ids) => {
            const next = ids.flatMap(
              (id) => ACCESS_OPTIONS[id as AccessOptionId].relations,
            );
            // At least one kind of access stays on: none would list nothing.
            if (next.length === 0) return;
            updateQueryParams({ access: serializeAccess(next), page: "1" });
          }}
        />
      ),
    },
    sharedWithCategory,
    ownerCategory,
    labelsCategory,
  ];

  // With nothing to list, the setup section's "Connect your first app"
  // step takes the list's place.
  const noConnections =
    rows.length === 0 && !query.isPending && !query.isLoadingError && !filtered;
  const setupSteps = useProxySetupSteps(
    query.isPending ? undefined : !noConnections,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="LLM Proxy"
        actions={<ResourceListActions resource="llmVirtualKey" />}
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {setupSteps && <SetupSteps steps={setupSteps} />}
        {!noConnections && (
          <Section
            title="Ways to connect apps"
            aside={
              <div className="ml-auto">
                <CreateConnectionMenu
                  variant={setupOpen(setupSteps) ? "secondary" : "primary"}
                />
              </div>
            }
          >
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {showFilterRow && (
                <FilterBar
                  search={{
                    value: search,
                    onChange: (value) =>
                      updateQueryParams({ search: value || null, page: "1" }),
                    placeholder: "Search by name",
                    loading: query.isFetching,
                  }}
                  categories={filterCategories}
                  trailing={
                    anySelected && (
                      <>
                        <span className="text-sm text-muted-foreground">
                          {selectedRows.length} selected
                        </span>
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() => setSelected({})}
                        >
                          Clear
                        </Button>
                        <Button
                          type="button"
                          className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setBulkDeleting(true)}
                        >
                          <Trash2 />
                          <span>Delete</span>
                        </Button>
                      </>
                    )
                  }
                />
              )}

              {query.isLoadingError ? (
                <LoadError
                  title="Couldn't load connections"
                  error={query.error}
                  onRetry={() => void query.refetch()}
                />
              ) : (
                <div className="@container rounded-lg border bg-card">
                  {rows.length > 0 && (
                    <table
                      className="w-full table-fixed text-sm"
                      style={{ borderCollapse: "separate", borderSpacing: 0 }}
                    >
                      <thead>
                        <tr className="text-left text-muted-foreground">
                          <th
                            scope="col"
                            className="h-10 rounded-tl-lg border-b bg-muted/40 px-3 font-medium"
                          >
                            <div className="group/head flex items-center gap-2">
                              <span className="flex size-7 shrink-0 items-center justify-center">
                                <Checkbox
                                  aria-label="Select all"
                                  checked={allSelected}
                                  onCheckedChange={(on) =>
                                    setSelected(
                                      on
                                        ? Object.fromEntries(
                                            selectable.map((row) => [
                                              row.id,
                                              true,
                                            ]),
                                          )
                                        : {},
                                    )
                                  }
                                  className={cn(
                                    "transition-opacity",
                                    !anySelected &&
                                      "opacity-0 group-hover/head:opacity-100 focus-visible:opacity-100",
                                  )}
                                />
                              </span>
                              Name
                            </div>
                          </th>
                          <Th className={cn("w-[128px]", COLUMN.models)}>
                            Models
                          </Th>
                          <Th className={cn("w-[136px]", COLUMN.budget)}>
                            Budget
                          </Th>
                          <Th className={cn("w-[112px]", COLUMN.lastUsed)}>
                            Last used
                          </Th>
                          <Th className={cn("w-[104px]", COLUMN.expires)}>
                            Expires
                          </Th>
                          <th
                            scope="col"
                            className="h-10 w-[96px] rounded-tr-lg border-b bg-muted/40 pr-4 text-right font-medium"
                          >
                            <span className="sr-only">Actions</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row) => (
                          <KeyTableRow
                            key={row.id}
                            row={row}
                            checked={!!selected[row.id]}
                            anySelected={anySelected}
                            canEdit={can("update", row.id)}
                            canDelete={can("delete", row.id)}
                            currentUserId={currentUserId}
                            onCheck={(on) =>
                              setSelected((prev) => ({ ...prev, [row.id]: on }))
                            }
                            onDelete={() => setDeleting(row)}
                          />
                        ))}
                      </tbody>
                    </table>
                  )}

                  {rows.length === 0 && !query.isPending && filtered && (
                    <div className="flex flex-col items-center justify-center gap-1 py-12 text-center">
                      <p className="text-sm font-medium">
                        No connections match
                      </p>
                      <p className="text-sm text-muted-foreground">
                        Try another search or filter.
                      </p>
                      <Button
                        type="button"

                        className="mt-3"
                        onClick={clearFilters}
                      >
                        Clear filters
                      </Button>
                    </div>
                  )}

                  {pageCount > 1 && (
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
                      <span className="flex-1 text-sm whitespace-nowrap text-muted-foreground">
                        {total} connections
                      </span>
                      <div className="hidden items-center gap-2 @xl:flex">
                        <p className="text-sm whitespace-nowrap text-muted-foreground">
                          Rows per page
                        </p>
                        <Select
                          aria-label="Rows per page"
                          className="w-[90px]"
                          value={String(pageSize)}
                          onValueChange={(value) =>
                            setPagination({
                              pageIndex: 0,
                              pageSize: Number(value),
                            })
                          }
                          options={PAGE_SIZES.map((size) => ({
                            value: String(size),
                            label: String(size),
                          }))}
                        />
                      </div>
                      <div className="flex items-center justify-center text-sm font-medium whitespace-nowrap">
                        Page {pageIndex + 1} of {pageCount}
                      </div>
                      <div className="flex items-center gap-2">
                        <PageButton
                          label="Go to first page"
                          disabled={pageIndex === 0}
                          onClick={() =>
                            setPagination({ pageIndex: 0, pageSize })
                          }
                        >
                          <ChevronsLeft />
                        </PageButton>
                        <PageButton
                          label="Go to previous page"
                          disabled={pageIndex === 0}
                          onClick={() =>
                            setPagination({
                              pageIndex: pageIndex - 1,
                              pageSize,
                            })
                          }
                        >
                          <ChevronLeft />
                        </PageButton>
                        <PageButton
                          label="Go to next page"
                          disabled={pageIndex >= pageCount - 1}
                          onClick={() =>
                            setPagination({
                              pageIndex: pageIndex + 1,
                              pageSize,
                            })
                          }
                        >
                          <ChevronRight />
                        </PageButton>
                        <PageButton
                          label="Go to last page"
                          disabled={pageIndex >= pageCount - 1}
                          onClick={() =>
                            setPagination({
                              pageIndex: pageCount - 1,
                              pageSize,
                            })
                          }
                        >
                          <ChevronsRight />
                        </PageButton>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </Section>
        )}
      </div>

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={`Delete ${deleting?.name ?? "key"}?`}
        description="Apps using this key stop working right away. This cannot be undone."
        isPending={deleteMutation.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteMutation.mutate(
            { id: deleting.id },
            { onSuccess: () => setDeleting(null) },
          );
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedRows.length} ${selectedRows.length === 1 ? "key" : "keys"}?`}
        description="Apps using them stop working right away. This cannot be undone."
        isPending={bulkDelete.isPending}
        onConfirm={() => {
          bulkDelete.mutate(selectedRows, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "key",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) setSelected({});
            },
          });
        }}
      />
    </div>
  );
}

/**
 * Columns leave as the table's card narrows, least useful first, so the
 * table never scrolls sideways and Name keeps at least ~200px.
 */
const COLUMN = {
  models: "hidden @lg:table-cell",
  budget: "hidden @2xl:table-cell",
  expires: "hidden @[46rem]:table-cell",
  lastUsed: "hidden @[46rem]:table-cell",
};

function Th({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <th
      scope="col"
      className={cn("h-10 border-b bg-muted/40 px-3 font-medium", className)}
    >
      {children}
    </th>
  );
}

function PageButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      icon
      type="button"

      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function KeyTableRow({
  row,
  checked,
  anySelected,
  canEdit,
  canDelete,
  currentUserId,
  onCheck,
  onDelete,
}: {
  row: KeyRow;
  currentUserId: string | undefined;
  checked: boolean;
  anySelected: boolean;
  canEdit: boolean;
  canDelete: boolean;
  onCheck: (on: boolean) => void;
  onDelete: () => void;
}) {
  const href = `/next/llm/proxy/virtual-keys/${row.id}`;
  // Only its author can read a key's value back.
  const canCopy = row.authorId === currentUserId;
  const fetchValue = useFetchVirtualApiKeyValue();
  const isPassthrough = row.keyType === "passthrough";
  const expiresAt = row.expiresAt ? new Date(row.expiresAt) : null;
  const expired = !!expiresAt && expiresAt.getTime() < Date.now();
  const team = row.billingTeam?.name;
  const cap = row.spendCap;
  return (
    <tr
      className={cn(
        "group transition-colors",
        checked ? "bg-muted" : "hover:bg-muted/50",
      )}
    >
      <td className="h-[52px] border-b border-divider px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="relative flex size-7 shrink-0 items-center justify-center">
            <span
              className={cn(
                "flex size-7 items-center justify-center rounded-md bg-muted text-foreground/70 transition-opacity [&_svg]:size-3.5",
                anySelected ? "opacity-0" : "group-hover:opacity-0",
              )}
            >
              {isPassthrough ? (
                <ArrowLeftRight aria-hidden />
              ) : (
                <KeyRound aria-hidden />
              )}
            </span>
            {canDelete && (
              <span
                className={cn(
                  "absolute inset-0 flex items-center justify-center transition-opacity",
                  anySelected
                    ? "opacity-100"
                    : "opacity-0 group-hover:opacity-100 focus-within:opacity-100",
                )}
              >
                <Checkbox
                  aria-label={`Select ${row.name}`}
                  checked={checked}
                  onCheckedChange={(on) => onCheck(on === true)}
                />
              </span>
            )}
          </span>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={href}
                title={row.name}
                className="truncate font-medium underline-offset-4 hover:underline"
              >
                {row.name}
              </Link>
              <LabelTags labels={row.labels} />
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {isPassthrough ? "Passthrough key" : "Virtual key"}
            </div>
          </div>
        </div>
      </td>
      <td className={cn("border-b border-divider px-3", COLUMN.models)}>
        <ModelsCell row={row} />
      </td>
      <td className={cn("border-b border-divider px-3", COLUMN.budget)}>
        <div className="min-w-0">
          <div className="truncate whitespace-nowrap">
            {cap ? (
              <span className="shrink-0 tabular-nums">
                {money(cap.currentUsage ?? 0)}
                <span className="text-muted-foreground">
                  {" "}
                  / {money(cap.limitValue)}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">No cap</span>
            )}
          </div>
          {team && (
            <div className="truncate text-xs text-muted-foreground">
              {team} budget
            </div>
          )}
        </div>
      </td>
      <td className={cn("border-b border-divider px-3", COLUMN.lastUsed)}>
        <span
          className={cn(
            "block truncate",
            !row.lastUsedAt && "text-muted-foreground",
          )}
        >
          {row.lastUsedAt
            ? formatRelativeTimeFromNow(row.lastUsedAt, { strict: true })
            : "Never"}
        </span>
      </td>
      <td className={cn("border-b border-divider px-3", COLUMN.expires)}>
        <span
          className={cn(
            "block truncate",
            expired && "font-medium text-destructive",
            !expiresAt && "text-muted-foreground",
          )}
        >
          {expiresAt
            ? expired
              ? "Expired"
              : formatRelativeTimeFromNow(expiresAt, { strict: true })
            : "Never"}
        </span>
      </td>
      <td className="border-b border-divider pr-4">
        <div className="flex justify-end">
          <div className="flex opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            {canCopy && (
              <Button
                icon
                type="button"

                aria-label={`Copy ${row.name}'s key`}
                disabled={fetchValue.isPending}
                className="rounded-r-none border-r-0"
                onClick={async () => {
                  const value = await fetchValue.mutateAsync(row.id);
                  if (!value) return;
                  await copyToClipboard(value);
                  toast.success("Key copied");
                }}
              >
                <Copy />
              </Button>
            )}
            <Button
              icon
              asChild={canEdit}

              disabled={!canEdit}
              aria-label={`Edit ${row.name}`}
              title={canEdit ? undefined : "Only its owner can change it"}
              className={cn("rounded-r-none", canCopy && "rounded-l-none")}
            >
              {canEdit ? (
                <Link href={href}>
                  <Pencil />
                </Link>
              ) : (
                <Pencil />
              )}
            </Button>
            <Button
              icon
              type="button"

              disabled={!canDelete}
              aria-label={`Delete ${row.name}`}
              title={canDelete ? undefined : "Only its owner can delete it"}
              className="rounded-l-none border-l-0 text-destructive hover:text-destructive"
              onClick={onDelete}
            >
              <Trash2 />
            </Button>
          </div>
        </div>
      </td>
    </tr>
  );
}

/** What the key reaches; a key that reaches nothing says so in red. */
function ModelsCell({ row }: { row: KeyRow }) {
  const catalog = useModelProviderCatalog({ fresh: true });
  const standard = row.keyType !== "passthrough";
  const { data: canReadPools } = useHasPermissions({ llmModel: ["read"] });
  const { data: canReadRouters } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const pools = useModelPools({
    enabled: standard && canReadPools === true,
    toastOnError: false,
  });
  const routers = useAvailableAutoRouters({
    enabled: standard && canReadRouters === true,
  });
  const available = useLlmModels({ enabled: canReadPools === true });
  // With no model anywhere, every standard key fails, whatever it lists.
  const noModelsAnywhere =
    standard &&
    canReadPools === true &&
    available.isSuccess &&
    available.data.length === 0;
  if (!standard) {
    return (
      <span
        className="block truncate text-muted-foreground underline decoration-muted-foreground/50 decoration-dotted underline-offset-4"
        title="Uses the caller's own provider key, so it reaches whatever models that key includes."
      >
        Their own keys
      </span>
    );
  }
  const onKey = (grants: { name: string; virtualApiKeyIds: string[] }[]) =>
    grants
      .filter((grant) => grant.virtualApiKeyIds.includes(row.id))
      .map((grant) => grant.name);
  const names = [
    ...(row.includeFutureProviders
      ? ["All models"]
      : row.providerApiKeys.length > 0
        ? [formatProviderKeySummary(row.providerApiKeys, catalog.label)]
        : []),
    ...onKey(pools.data ?? []),
    ...onKey(routers.data ?? []),
  ];
  if (names.length === 0 || noModelsAnywhere) {
    if (noModelsAnywhere) {
      return (
        <span
          className="block truncate font-medium text-destructive"
          title="No models are added yet, so this key's requests fail. Add a model provider first."
        >
          No models
        </span>
      );
    }
    // Pools or routers the viewer cannot read, or not loaded yet, may still
    // be on the key.
    if (!pools.isSuccess || !routers.isSuccess) {
      return <span className="text-muted-foreground">—</span>;
    }
    return (
      <span
        className="block truncate font-medium text-destructive"
        title="This key reaches no model, so its requests fail. Open it to choose models."
      >
        No models
      </span>
    );
  }
  const text = names.join(", ");
  return (
    <span
      title={text}
      className="block truncate underline decoration-muted-foreground/60 decoration-dotted underline-offset-4"
    >
      {text}
    </span>
  );
}

function CreateConnectionMenu({
  variant = "primary",
}: {
  variant?: "primary" | "secondary";
}) {
  const { data: canCreate } = useHasPermissions({ llmVirtualKey: ["create"] });
  const { data: canManageOauth } = useHasPermissions({
    oauthClient: ["create"],
  });
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant={variant} type="button" disabled={canCreate === false}>
          <Plus />
          <span>Create connection</span>
          <ChevronDown className="opacity-70" />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="w-80">
        <CreateItem
          href="/next/llm/proxy/virtual-keys/new"
          icon={<KeyRound />}
          title="Virtual key"
          recommended
          description="Your app calls models with keys you manage"
        />
        <CreateItem
          href="/next/llm/proxy/virtual-keys/new?type=passthrough"
          icon={<ArrowLeftRight />}
          title="Passthrough key"
          description="People bring their own provider key"
        />
        <CreateItem
          href="/settings/oauth-clients?type=llm"
          icon={<AppWindow />}
          title="OAuth client"
          description={
            canManageOauth === false
              ? "Only an admin can create one"
              : "A service or app signs in with OAuth"
          }
          disabled={canManageOauth === false}
        />
        <MenuSeparator />
        <CreateItem
          href="/settings/identity-providers"
          icon={<LogIn />}
          title="Single sign-on"
          description="People call with their identity provider token"
          disabled={canManageOauth === false}
        />
      </MenuContent>
    </Menu>
  );
}

function CreateItem({
  href,
  icon,
  title,
  description,
  disabled = false,
  recommended = false,
}: {
  href: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  disabled?: boolean;
  /** The choice most people want, marked with a chip. */
  recommended?: boolean;
}) {
  return (
    <MenuItem asChild disabled={disabled} icon={icon} description={description}>
      <Link href={href}>
        <span className="flex items-center gap-2">
          <span className="font-medium">{title}</span>
          {recommended && <Chip tone="muted">Recommended</Chip>}
        </span>
      </Link>
    </MenuItem>
  );
}

function money(value: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value % 1 === 0 ? 0 : 2,
  }).format(value);
}

/** Below this many connections the list shows no search or filters. */
const FILTER_ROW_MIN_ROWS = 6;

const TYPE_LABELS = {
  all: "All types",
  standard: "Virtual keys",
  passthrough: "Passthrough keys",
} as const;

type AccessOptionId = "mine" | "shared" | "others";

const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  mine: { label: "Mine", relations: ["mine"] },
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
};

const ACCESS_OPTION_IDS: AccessOptionId[] = ["mine", "shared", "others"];

/**
 * The proxy's golden path: models first, then the first connection. Null
 * until both answers are in, so nothing is claimed early.
 */
function useProxySetupSteps(
  hasConnections: boolean | undefined,
): SetupStep[] | null {
  const { data: canReadModels } = useHasPermissions({ llmModel: ["read"] });
  const models = useLlmModels();
  if (
    canReadModels !== true ||
    models.isPending ||
    models.isError ||
    hasConnections === undefined
  ) {
    return null;
  }
  return [
    {
      id: "models",
      icon: <Boxes />,
      title: "Add models",
      description:
        "Connect a model provider so apps have models to call through the proxy.",
      done: (models.data?.length ?? 0) > 0,
      action: (variant) => (
        <Button variant={variant} asChild>
          <Link href="/next/llm/model-providers">Add models</Link>
        </Button>
      ),
      manageHref: "/next/llm/model-providers",
    },
    {
      id: "connect",
      icon: <Network />,
      title: "Connect your first app",
      description:
        "A virtual key lets an app call your models through the proxy, with its own budget and access.",
      done: hasConnections,
      action: (variant) => <CreateConnectionMenu variant={variant} />,
    },
  ];
}
