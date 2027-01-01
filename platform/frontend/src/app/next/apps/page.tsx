"use client";

import { AppWindow, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { AppCreateDialog } from "@/app/apps/_parts/app-create-dialog";
import { pinTarget } from "@/app/apps/_parts/apps-table";
import { ChatListBar, useChatList, YOURS } from "@/app/next/_parts/chat-list";
import { useRowSelection } from "@/app/next/knowledge/_parts/use-row-selection";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { useAccessFilterCategories } from "@/components/list-filters/access-filter";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import {
  useAllApps,
  useAppLabelKeys,
  useAppLabelValues,
  useBulkDeleteApps,
  usePinApp,
} from "@/lib/app.query";
import { sortAppsPinnedFirst } from "@/lib/apps/app-sort";
import {
  appActionDisabledReason,
  computeAppAccess,
  useAppAccessContext,
} from "@/lib/apps/use-app-access";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useFeature } from "@/lib/config/config.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { getAppRowKey, useOpenApp } from "@/lib/hooks/use-open-app";
import { cn } from "@/lib/utils/tailwind";
import {
  type AppListItem,
  type OwnedApp,
  useAppActionDialogs,
} from "./_parts/app-actions";
import {
  type AppRowContext,
  AppTableRow,
  COLUMN,
  PinnedAppTiles,
} from "./_parts/app-rows";

/**
 * /next: the apps the reader can open, pinned ones first as tiles. Apps
 * built here and apps MCP servers provide share the list.
 */
export default function NextAppsPage() {
  const { searchParams, pageIndex, pageSize, setFilters, setPagination } =
    useDataTableQueryParams();

  const { showsAll, defaultAccess } = useChatList("apps");

  // ===== Filters, from the URL =====
  const search = searchParams.get("search") ?? "";
  const kind = parseKind(searchParams.get("kind"));
  const labels = searchParams.get("labels") || undefined;
  // Access and labels filter on the server; the kind here.
  const { hasActiveScopeFilters, scope, access, sharedWith, owner } =
    useScopeFilterParams({ defaultAccess });
  const filtered = Boolean(
    search || kind !== "all" || labels || (showsAll && hasActiveScopeFilters),
  );
  const clearFilters = () =>
    setFilters({
      search: null,
      kind: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  // ===== Data =====
  const filters = { search: search || undefined, labels };
  const all = { ...filters, scope, access, sharedWith, owner };
  const query = useAllApps(showsAll ? all : { ...filters, access: YOURS }, {
    toastOnError: false,
  });
  // A pin makes an app theirs, whoever it is open to. All settings has the
  // pinned ones in its one list.
  const pinned = useAllApps(showsAll ? all : { ...filters, pinned: true }, {
    toastOnError: false,
  });
  const yours = [
    // The access filter covers the apps built here, not an MCP server's.
    ...(query.data?.data ?? []).filter(
      (app) => !app.pinnedAt && (app.source === "owned" || app.scope !== "org"),
    ),
    ...(pinned.data?.data ?? []).filter((app) => app.pinnedAt),
  ];
  const apps = sortAppsPinnedFirst(
    (showsAll ? (query.data?.data ?? []) : yours).filter(
      (app) => kind === "all" || app.source === kind,
    ),
  );
  const pinnedApps = apps.filter((app) => app.pinnedAt);
  const tableApps = apps.filter((app) => !app.pinnedAt);
  // Every app comes at once; the table pages them here.
  const pageCount = Math.max(1, Math.ceil(tableApps.length / pageSize));
  const page = Math.min(pageIndex, pageCount - 1);
  const pageApps = tableApps.slice(page * pageSize, (page + 1) * pageSize);

  // ===== Access =====
  const accessContext = useAppAccessContext();
  const { data: canCreate } = useHasPermissions({ app: ["create"] });
  const encryptedChat = useFeature("encryptedChatEnabled") ?? false;
  const selectReason = (app: AppListItem) =>
    app.source === "owned"
      ? computeAppAccess(app, accessContext).canEdit
        ? undefined
        : (appActionDisabledReason({
            app,
            access: computeAppAccess(app, accessContext),
            action: "update",
          }) ?? "You do not have permission to modify this app")
      : "Installed apps are managed through their MCP server";

  // ===== Actions =====
  const { open, openingKey } = useOpenApp();
  const pinApp = usePinApp();
  const actionDialogs = useAppActionDialogs();
  const [creating, setCreating] = useState(false);
  const context: AppRowContext = {
    access: accessContext,
    encryptedChat,
    openingKey,
    onOpen: (app) => void open(app),
    onTogglePin: (app) =>
      pinApp.mutate({ pinned: !app.pinnedAt, target: pinTarget(app) }),
    handlers: {
      ...actionDialogs.open,
      onOpenEncrypted: (app) => void open(app, { encryptedChat: true }),
    },
  };

  // ===== Selection: apps built here that the reader may change =====
  const selectable = tableApps.filter((app) => !selectReason(app));
  const selectableIds = new Set(selectable.map(getAppRowKey));
  const selection = useRowSelection({
    ids: pageApps.map(getAppRowKey).filter((id) => selectableIds.has(id)),
    signature: JSON.stringify({ search, kind, labels, access, sharedWith }),
  });
  const selected = (
    selection.allMatching
      ? selectable
      : selectable.filter((app) => selection.isChecked(getAppRowKey(app)))
  ).filter((app): app is OwnedApp => app.source === "owned");
  const deleteRefusal = selected.every(
    (app) => computeAppAccess(app, accessContext).canDeleteApp,
  )
    ? undefined
    : "You can't delete every selected app";
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const bulkDelete = useBulkDeleteApps();

  // ===== Filter categories =====
  const accessCategories = useAccessFilterCategories({
    resource: "app",
    defaultAccess,
    visible: showsAll,
    onChange: (updates) => setFilters(updates),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useAppLabelKeys,
    useLabelValues: useAppLabelValues,
    onChange: (next) => setFilters({ labels: next }),
  });
  const kindCategory: FilterCategory = {
    id: "kind",
    label: "Kind",
    summary: KIND_LABELS[kind],
    active: kind !== "all",
    onClear: () => setFilters({ kind: null }),
    panel: (
      <FilterSingleChoice
        options={KINDS.map((value) => ({ value, label: KIND_LABELS[value] }))}
        value={kind}
        onChange={(value) =>
          setFilters({ kind: value === "all" ? null : value })
        }
      />
    ),
  };

  // ===== Render =====
  const loading = (query.isPending || pinned.isPending) && apps.length === 0;
  const nothingAtAll =
    query.isSuccess && pinned.isSuccess && !filtered && apps.length === 0;
  // Nothing left for the table once every app is a tile.
  const tableShown =
    loading || tableApps.length > 0 || (filtered && pinnedApps.length === 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ChatListBar
        list="apps"
        showsAll={showsAll}
        primaryAction={
          <CreateButton
            canCreate={canCreate}
            onClick={() => setCreating(true)}
          />
        }
      />
      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {query.isLoadingError || pinned.isLoadingError ? (
          <LoadError
            title="Couldn't load your apps"
            error={query.error ?? pinned.error}
            onRetry={() => {
              void query.refetch();
              void pinned.refetch();
            }}
          />
        ) : nothingAtAll ? (
          <EmptyCard
            icon={AppWindow}
            title="Create your first app"
            description="Describe what you want in chat and get a working app over your data and connected tools."
            action={
              canCreate && (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => setCreating(true)}
                >
                  <Plus />
                  <span>Create app</span>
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
                placeholder: "Search apps",
                loading: query.isFetching,
              }}
              categories={[...accessCategories, kindCategory, labelsCategory]}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clear}
                  selectAllMatching={{
                    total: selectable.length,
                    active: selection.allMatching,
                    pageFullySelected: selection.pageFullySelected,
                    onSelectAll: selection.selectAllMatching,
                  }}
                >
                  <Tooltip content={deleteRefusal}>
                    <SelectionAction
                      destructive
                      aria-disabled={!!deleteRefusal || undefined}
                      onClick={() => {
                        if (!deleteRefusal) setBulkDeleting(true);
                      }}
                    >
                      <Trash2 />
                      <span>Delete</span>
                    </SelectionAction>
                  </Tooltip>
                </SelectionBar>
              }
            />

            <PinnedAppTiles apps={pinnedApps} context={context} />

            {tableShown && (
              <section aria-label={showsAll ? "All apps" : "Your apps"}>
                <TableCard>
                  {(loading || pageApps.length > 0) && (
                    <Table>
                      <TableHeader>
                        <Th
                          leading={
                            <TableSelectAll
                              label="Select all apps on this page"
                              checked={
                                selection.pageFullySelected
                                  ? true
                                  : selection.pageSomeSelected
                                    ? "indeterminate"
                                    : false
                              }
                              anySelected={selection.anySelected}
                              onCheckedChange={selection.checkPage}
                            />
                          }
                        >
                          Name
                        </Th>
                        <Th className={COLUMN.kind}>Kind</Th>
                        <Th className={COLUMN.actions}>
                          <span className="sr-only">Actions</span>
                        </Th>
                      </TableHeader>
                      <TableBody>
                        {loading
                          ? [0, 1, 2].map((index) => (
                              <Tr key={index}>
                                <Td colSpan={3}>
                                  <Skeleton className="h-5 w-1/2" />
                                </Td>
                              </Tr>
                            ))
                          : pageApps.map((app) => {
                              const id = getAppRowKey(app);
                              return (
                                <AppTableRow
                                  key={id}
                                  app={app}
                                  context={context}
                                  checked={
                                    selectableIds.has(id) &&
                                    selection.isChecked(id)
                                  }
                                  anySelected={selection.anySelected}
                                  selectReason={selectReason(app)}
                                  onShift={selection.setShift}
                                  onCheck={(on) => selection.check(id, on)}
                                />
                              );
                            })}
                      </TableBody>
                    </Table>
                  )}
                  {!loading && tableApps.length === 0 && (
                    <TableEmpty
                      title="No apps match"
                      description="Try another search or filter."
                      action={
                        <Button type="button" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      }
                    />
                  )}
                  <Pagination
                    total={tableApps.length}
                    pageIndex={page}
                    pageSize={pageSize}
                    onChange={setPagination}
                    noun="apps"
                  />
                </TableCard>
              </section>
            )}
          </>
        )}
      </div>

      <AppCreateDialog open={creating} onOpenChange={setCreating} />
      {actionDialogs.dialogs}
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length} ${selected.length === 1 ? "app" : "apps"}?`}
        description="They stop being available to everyone, and this can't be undone here."
        confirmLabel="Delete apps"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(
            selected.map((app) => ({ id: app.id, name: app.name })),
            {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "app",
                });
                setBulkDeleting(false);
                // Apps that failed stay selected, to try again.
                if (outcome.failed.length === 0) selection.clear();
              },
            },
          )
        }
      />
    </div>
  );
}

// ===

type Kind = "all" | "owned" | "external";

const KINDS: Kind[] = ["all", "owned", "external"];

const KIND_LABELS: Record<Kind, string> = {
  all: "All kinds",
  owned: "Apps",
  external: "MCP server apps",
};

function parseKind(value: string | null): Kind {
  return value === "owned" || value === "external" ? value : "all";
}

function CreateButton({
  canCreate,
  onClick,
}: {
  canCreate: boolean | undefined;
  onClick: () => void;
}) {
  if (canCreate === false) {
    return (
      <Tooltip content="You need permission to create apps">
        <Button type="button" variant="primary" aria-disabled>
          <Plus />
          <span>Create app</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button type="button" variant="primary" onClick={onClick}>
      <Plus />
      <span>Create app</span>
    </Button>
  );
}
