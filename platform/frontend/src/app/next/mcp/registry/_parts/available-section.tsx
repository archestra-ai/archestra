"use client";

import { useState } from "react";
import type { RegistryListItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import {
  SORT_OPTIONS,
  type SortKey,
} from "@/app/mcp/registry/_parts/registry-list-controls";
import {
  buildRegistryListQuery,
  registryPageFromParams,
  registryQueryInputs,
  sortKeyFromParams,
  sortParamsForKey,
  withoutOrder,
} from "@/app/mcp/registry/_parts/registry-list-query";
import { useDesktopInstallState } from "@/app/mcp/registry/_parts/use-desktop-install-state";
import { MyListChip, useRowState } from "@/app/next/_parts/my-list-row";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Pagination } from "@/components/kit/pagination";
import { SectionTitle } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { useSession } from "@/lib/auth/auth.query";
import { useEnvironments } from "@/lib/environment.query";
import {
  useMcpRegistryIssueIndex,
  useMcpRegistryPage,
} from "@/lib/mcp/mcp-registry.query";
import { useMyListItems } from "@/lib/my-list.query";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { AddControl } from "./add-control";
import { type HeldRow, heldOffset, withHeldRows } from "./held-rows";
import { registryListItem, serverHref } from "./registry-links";
import { RegistryNameCell } from "./registry-name-cell";
import type { AddProgress, useAddProgress } from "./use-add-progress";
import { useCommonFilters } from "./use-common-filters";
import { useInstallRefusal } from "./use-install-refusal";
import { useScopedParams } from "./use-scoped-params";

const AVAILABLE_PARAM = "available";

/** Whether the whole list of available servers is open on the page. */
export function useAvailableOpen(): boolean {
  return useSearchParams().get(AVAILABLE_PARAM) === "all";
}

/**
 * What the reader can install: the registry's servers that are theirs or
 * shared with them and not installed for them. First the ones required for
 * them, then the ones they created, then the suggested ones. The first few,
 * until "Show all" opens the whole list in the same place, with its own
 * search and filters. A server installed here keeps its row until the page is
 * opened again.
 */
export function AvailableSection({
  progress,
  listHidden,
  environmentLabelOf,
  onAdd,
}: {
  progress: ReturnType<typeof useAddProgress>;
  /** The reader searches everything below: the heading stays, its rows don't. */
  listHidden: boolean;
  environmentLabelOf: (row: RegistryListItem) => string | null;
  onAdd: (row: RegistryListItem) => void;
}) {
  const open = useAvailableOpen();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const { params, write } = useScopedParams(AVAILABLE_PARAM);
  const { data: index, isError: indexFailed } = useMcpRegistryIssueIndex();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const { data: environmentList } = useEnvironments();
  const { data: myList, isPending: myListPending } = useMyListItems();

  // ===== The list =====
  const listedAs = (state: "required" | "new") =>
    (myList ?? [])
      .filter((item) => item.resource === "mcpRegistry" && item.state === state)
      .map(({ id }) => id);
  const required = listedAs("required");
  const created = (index?.catalogItems ?? [])
    .filter(({ authorId }) => !!authorId && authorId === userId)
    .map(({ id }) => id);
  const own = open ? params : EMPTY_PARAMS;
  const query = buildRegistryListQuery({
    searchParams: own,
    access: { list: "available" },
    environments: environmentList?.environments ?? [],
    authors: index?.catalogItems ?? [],
    issuesByCatalog: NO_ISSUES,
    attentionTiers: [required, created, listedAs("new")],
  });
  const signature = JSON.stringify([
    withoutOrder(query),
    query.sortBy,
    query.sortDirection,
  ]);
  const [held, setHeld] = useState<
    (HeldRow<RegistryListItem> & { signature: string })[]
  >([]);
  const gone = held.filter(
    (each) => each.signature === signature && progress.isOwned(each.row.id),
  );
  const asked = registryPageFromParams(own);
  // The short list makes room for what is required and what they created.
  const installed = new Set(
    (index?.servers ?? [])
      .filter((server) => server.canUseCredential || server.ownerId === userId)
      .map(({ catalogId }) => catalogId),
  );
  const leading = [...required, ...created].filter(
    (id) => !installed.has(id) || gone.some(({ row }) => row.id === id),
  ).length;
  const few = Math.min(Math.max(FEW, leading), MOST_BEFORE_SHOW_ALL);
  const limit = open ? asked.pageSize : few;
  const { needsEnvironments, needsIssueIndex } = registryQueryInputs(own);
  const inputsReady =
    !myListPending &&
    (!!index || indexFailed) &&
    (!needsEnvironments || !!environmentList) &&
    (!needsIssueIndex || !!index);
  const pageIndex = open ? asked.pageIndex : 0;
  const offset = pageIndex * limit;
  const page = useMcpRegistryPage(
    { ...query, limit, offset: heldOffset(gone, offset) },
    { enabled: inputsReady, placeholderScope: "available" },
  );
  const rows = withHeldRows({
    rows: page.data?.data ?? [],
    gone,
    offset,
    limit,
  });
  const left = page.data?.pagination.total ?? 0;
  const total = left + gone.length;
  const desktopStateOf = useDesktopInstallState({
    items: rows,
    servers: NO_SERVERS,
  });
  const add = (row: RegistryListItem) => {
    const at = offset + rows.findIndex((each) => each.id === row.id);
    setHeld((before) => [
      ...before.filter(
        (each) => each.signature !== signature || each.row.id !== row.id,
      ),
      { signature, index: at, row },
    ]);
    onAdd(row);
  };

  // ===== Its search and filters =====
  const filters = useCommonFilters({ params, write: narrow, orders: ORDERS });
  function narrow(change: (params: URLSearchParams) => void) {
    write((next) => {
      change(next);
      next.delete("page");
    });
  }
  const search = params.get("search") ?? "";
  const sort = sortKeyFromParams(params);
  const sortBy = (key: SortKey) =>
    narrow((next) => {
      const order = sortParamsForKey(key);
      next.set("sortBy", order.sortBy);
      next.set("sortDirection", order.sortDirection);
    });
  const toggle = () => {
    const next = new URLSearchParams(searchParams.toString());
    if (open) next.delete(AVAILABLE_PARAM);
    else next.set(AVAILABLE_PARAM, "all");
    const url = next.size ? `${pathname}?${next.toString()}` : pathname;
    // Opening is a step Back undoes.
    if (open) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  };

  const loading = !page.data && !page.isError;
  if (!open && !loading && !page.isError && total === 0) return null;
  const last = gone.at(-1);
  return (
    <section aria-label="Available" className="flex flex-col gap-3">
      <div className="flex min-h-8 items-center justify-between gap-4">
        <SectionTitle>Available</SectionTitle>
        {(open || total > few) && (
          <Button
            type="button"
            variant="ghost"
            className="-mr-3 min-w-28"
            aria-expanded={open}
            onClick={toggle}
          >
            <span>{open ? "Show fewer" : `Show all ${left}`}</span>
          </Button>
        )}
      </div>
      <output className="sr-only">
        {last && `${last.row.name} installed`}
      </output>
      {open && (
        <FilterBar
          search={{
            value: search,
            onChange: (value) =>
              narrow((next) => {
                if (value.trim()) next.set("search", value);
                else next.delete("search");
              }),
            placeholder: "Search available",
            loading: page.isFetching,
          }}
          categories={[
            filters.labels,
            filters.environment,
            filters.author,
            filters.order,
          ]}
        />
      )}
      {listHidden && !open ? null : page.isError && !page.data ? (
        <LoadError
          title="Couldn't load available MCP servers"
          error={page.error}
          onRetry={() => void page.refetch()}
        />
      ) : (
        <TableCard aria-busy={loading || undefined}>
          {loading ? (
            <div className="flex flex-col gap-4 p-4">
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-5 w-1/3" />
            </div>
          ) : rows.length === 0 ? (
            <TableEmpty
              title={
                params.size > 0
                  ? "No MCP servers match your filters"
                  : "Nothing to install"
              }
              action={
                params.size > 0 ? (
                  <Button
                    type="button"
                    onClick={() =>
                      write((next) => {
                        for (const key of [...next.keys()]) next.delete(key);
                      })
                    }
                  >
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Table>
              {open && (
                <TableHeader>
                  <Th
                    sort={{
                      direction:
                        sort === "name-asc"
                          ? "asc"
                          : sort === "name-desc"
                            ? "desc"
                            : null,
                      onSort: (direction) =>
                        sortBy(direction === "asc" ? "name-asc" : "name-desc"),
                    }}
                  >
                    Name
                  </Th>
                  <Th
                    className={TOOLS_COLUMN}
                    sort={{
                      direction: sort === "most-tools" ? "desc" : null,
                      onSort: () => sortBy("most-tools"),
                    }}
                  >
                    Tools
                  </Th>
                  <Th className={ADD_COLUMN}>
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHeader>
              )}
              <TableBody>
                {rows.map((row) => (
                  <AvailableRow
                    key={row.id}
                    row={row}
                    withTools={open}
                    progress={progress.of(row.id)}
                    desktopState={desktopStateOf(row)}
                    environmentLabel={environmentLabelOf(row)}
                    onAdd={() => add(row)}
                  />
                ))}
              </TableBody>
            </Table>
          )}
          {open && (
            <Pagination
              total={total}
              pageIndex={pageIndex}
              pageSize={limit}
              onChange={(next) =>
                write((own) => {
                  own.set("page", String(next.pageIndex + 1));
                  own.set("pageSize", String(next.pageSize));
                })
              }
              noun="MCP servers"
            />
          )}
        </TableCard>
      )}
    </section>
  );
}

// === Internal helpers

function AvailableRow({
  row,
  withTools,
  progress,
  desktopState,
  environmentLabel,
  onAdd,
}: {
  row: RegistryListItem;
  withTools: boolean;
  progress: AddProgress;
  desktopState: Parameters<typeof useInstallRefusal>[1];
  environmentLabel: string | null;
  onAdd: () => void;
}) {
  const refusal = useInstallRefusal(row, desktopState);
  const state = useRowState(registryListItem(row));
  return (
    <Tr>
      <Td>
        <RegistryNameCell
          row={row}
          environmentLabel={environmentLabel}
          problem={progress === "failed" ? "Couldn't install" : undefined}
          leading={
            <TableRowSelect
              icon={
                <McpCatalogIcon
                  icon={row.iconUrl ?? row.icon}
                  catalogId={row.id}
                  size={14}
                />
              }
              label={row.name}
              checked={false}
              anySelected={false}
            />
          }
        >
          {state === "own" ? (
            <Chip tone="muted" className="shrink-0">
              Created by you
            </Chip>
          ) : (
            <MyListChip item={registryListItem(row)} view="all" />
          )}
        </RegistryNameCell>
      </Td>
      {withTools && (
        <Td muted className={TOOLS_COLUMN}>
          {row.toolCount ?? 0}
        </Td>
      )}
      <Td className={ADD_COLUMN}>
        <AddControl
          name={row.name}
          progress={progress}
          refusal={refusal}
          openHref={serverHref(row.id)}
          onAdd={onAdd}
        />
      </Td>
    </Tr>
  );
}

/** How many show before "Show all", and how far that list may grow. */
const FEW = 5;
const MOST_BEFORE_SHOW_ALL = 10;

const TOOLS_COLUMN = "hidden w-[96px] @2xl:table-cell";
const ADD_COLUMN = "w-[120px] @md:w-[176px]";

const EMPTY_PARAMS = new URLSearchParams();
const NO_ISSUES = new Map();
const NO_SERVERS: never[] = [];

// Nothing here is installed, so nothing needs attention.
const ORDERS = SORT_OPTIONS.filter(({ key }) => key !== "issue-age").map(
  (option) =>
    option.key === "attention"
      ? { ...option, label: "Required and yours first" }
      : option,
);
