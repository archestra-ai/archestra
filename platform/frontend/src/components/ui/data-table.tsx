"use client";

import {
  type Column,
  type ColumnDef,
  type ExpandedState,
  flexRender,
  getCoreRowModel,
  getExpandedRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type Row,
  type RowSelectionState,
  type SortingState,
  useReactTable,
  type VisibilityState,
} from "@tanstack/react-table";
import { type LucideIcon, Search } from "lucide-react";
import React, { useState } from "react";
import { EmptyState } from "@/components/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { BulkRangeSelectionController } from "@/lib/bulk-range-selection";
import {
  registerTableRangeSelection,
  useBulkRangeSelectionController,
} from "@/lib/bulk-range-selection-context";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import type { QueryParamsAdapter } from "@/lib/hooks/use-query-params-adapter";
import type { PaginationChange } from "@/lib/utils/table-pagination";
import { cn } from "@/lib/utils/tailwind";
import {
  type CursorPaginationState,
  DataTablePagination,
} from "./data-table-pagination";
import { DATA_TABLE_SELECT_COLUMN_SIZE } from "./data-table.constants";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const COMPACT_ICON_COLUMN_IDS = new Set(["icon", "avatar", "select"]);
const ACTIONS_COLUMN_ID = "actions";
const SELECT_COLUMN_ID = "select";
/**
 * The narrowest a flexible column (a name, say) is counted at when deciding
 * how wide the table must be: it gives up its configured width before any
 * other column is dropped.
 */
const FLEXIBLE_COLUMN_FLOOR = 180;

interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  pagination?: {
    pageIndex: number;
    pageSize: number;
    total: number;
  };
  /**
   * The second argument is set when the table itself moved the page (see
   * `PaginationChange`); a handler that writes the page to the URL replaces
   * the history entry for those instead of adding one.
   */
  onPaginationChange?: (
    pagination: {
      pageIndex: number;
      pageSize: number;
    },
    change?: PaginationChange,
  ) => void;
  /** Cursor pagination is intentionally separate from offset pagination. */
  cursorPagination?: CursorPaginationState;
  manualPagination?: boolean;
  /**
   * Keep the page of a table that pages its own rows (no `pagination` prop)
   * in the URL, as `page` and `pageSize`.
   *
   * Set it on a page's main table. A reload, the Back button and a shared
   * link then open the same rows, and the `page=1` that `SearchInput` and
   * the filter controls write when they narrow the list takes effect.
   * Without it the page lives in component state: the URL's `page` is
   * ignored and a search made on page 3 stays on page 3.
   *
   * Pass the section's adapter where several tables share one URL. Leave it
   * off for a table inside a card or a dialog, which has no claim on the URL;
   * give that one a `resetPageKey` instead.
   */
  urlPagination?: boolean | QueryParamsAdapter;
  /**
   * For a table that keeps its page in component state: whatever narrows the
   * rows, as one value (the search text, a filter signature). When it
   * changes, the table returns to its first page, where the first matches
   * are. Not needed with `urlPagination`, where the control that narrows the
   * list writes `page=1` itself.
   */
  resetPageKey?: string | number | null;
  onSortingChange?: (sorting: SortingState) => void;
  manualSorting?: boolean;
  sorting?: SortingState;
  onRowClick?: (row: TData, event: React.MouseEvent) => void;
  rowSelection?: RowSelectionState;
  onRowSelectionChange?: (rowSelection: RowSelectionState) => void;
  /** Shared with card mode so Shift ranges keep one anchor across layouts. */
  rangeSelection?: BulkRangeSelectionController;
  /**
   * The ids of the rows currently on screen, whenever they change.
   *
   * A bulk bar sits outside the table, so it cannot otherwise tell when the
   * visible page is fully ticked — which is what gates its "select everything
   * that matches" offer. Pass a stable callback (`useCallback`); an inline one
   * re-subscribes every render.
   */
  onPageRowIdsChange?: (ids: string[]) => void;
  /** Hide the "X of Y row(s) selected" text. Defaults to true when rowSelection is not provided. */
  hideSelectedCount?: boolean;
  /** Function to get a stable unique ID for each row. When provided, row selection will use these IDs instead of indices. */
  getRowId?: (row: TData, index: number) => string;
  /** Render a sub-component below a row when it is expanded. */
  renderSubComponent?: (props: { row: Row<TData> }) => React.ReactNode;
  /**
   * With `renderSubComponent` or `renderExpandedRows`: a click anywhere on a
   * row opens or closes it. Controls in a cell that do something else stop
   * their click, as row actions do.
   */
  expandOnRowClick?: boolean;
  /** Render expanded TableRow elements in the same columns as their parent. */
  renderExpandedRows?: (props: { row: Row<TData> }) => React.ReactNode;
  /** Return an optional class name for each rendered row. */
  getRowClassName?: (row: TData) => string | undefined;
  /** Return an optional note shown in a tooltip while the row is hovered. */
  getRowTooltip?: (row: TData) => string | undefined;
  /** Show a loading spinner instead of "No results" when data is being fetched */
  isLoading?: boolean;
  /** Headline for the empty state (defaults to "No results") */
  emptyMessage?: string;
  /** Muted line under `emptyMessage`. */
  emptyDescription?: string;
  /** Call to action shown only for the unfiltered empty state. */
  emptyAction?: React.ReactNode;
  /**
   * The page's own icon — pass the one its sidebar entry uses, so the panel
   * reads as part of the page. Defaults to a magnifying glass while filters
   * are applied and a neutral tray otherwise.
   */
  emptyIcon?: LucideIcon;
  /** Whether filters/search are currently active */
  hasActiveFilters?: boolean;
  /** Headline when filters/search produce no results */
  filteredEmptyMessage?: string;
  /** Muted line under `filteredEmptyMessage`. */
  filteredEmptyDescription?: string;
  /** Called when the user clears active filters from the empty state */
  onClearFilters?: () => void;
  /** Hide pagination controls when all rows fit on a single page. */
  hidePaginationWhenSinglePage?: boolean;
  /** Hide the table header row. */
  hideHeader?: boolean;
  /** Hide the rows-per-page selector and page counter in the pagination bar. */
  compactPagination?: boolean;
  /**
   * Class applied to the inner `<table>` — e.g. a `min-w-[...]` so a table
   * whose cell contents cannot shrink (badges, toggle groups) scrolls
   * horizontally on narrow screens instead of squishing its columns until
   * the contents overlap.
   */
  tableClassName?: string;
  /** Column ids whose configured sizes must remain fixed pixels. */
  fixedWidthColumnIds?: string[];
  /** Column ids that absorb remaining table width. */
  flexibleColumnIds?: string[];
  /**
   * Columns the table can do without, least useful first. When the table does
   * not fit its container they drop in this order instead of the table
   * scrolling sideways; unlisted columns always stay.
   */
  columnDropOrder?: string[];
}

/**
 * The app's table. It pages its own rows unless the caller pages them
 * (`pagination`, `cursorPagination`); see `urlPagination` and `resetPageKey`
 * for where the page is kept.
 */
export function DataTable<TData, TValue>({
  urlPagination,
  ...props
}: DataTableProps<TData, TValue>) {
  // A caller that pages the rows itself already owns the page.
  if (!urlPagination || props.pagination || props.cursorPagination) {
    return <DataTableView {...props} />;
  }
  return (
    <UrlPaginatedDataTable
      {...props}
      queryParamsAdapter={urlPagination === true ? undefined : urlPagination}
    />
  );
}

/**
 * The table with its page read from and written to the URL. A component of
 * its own because the URL hooks need a router: a table in a dialog, a card
 * or a unit test has none, and never mounts this.
 */
function UrlPaginatedDataTable<TData, TValue>({
  queryParamsAdapter,
  ...props
}: DataTableProps<TData, TValue> & {
  queryParamsAdapter?: QueryParamsAdapter;
}) {
  const { pageIndex, pageSize, setPagination } = useDataTableQueryParams({
    queryParamsAdapter,
  });
  return (
    <DataTableView
      {...props}
      pagination={{ pageIndex, pageSize, total: props.data.length }}
      onPaginationChange={setPagination}
    />
  );
}

function DataTableView<TData, TValue>({
  columns,
  data,
  pagination,
  onPaginationChange,
  cursorPagination,
  manualPagination = false,
  resetPageKey,
  onSortingChange,
  manualSorting = false,
  sorting: controlledSorting,
  onRowClick,
  rowSelection,
  onRowSelectionChange,
  rangeSelection: controlledRangeSelection,
  onPageRowIdsChange,
  hideSelectedCount,
  getRowId,
  renderSubComponent,
  expandOnRowClick = false,
  renderExpandedRows,
  getRowClassName,
  getRowTooltip,
  isLoading = false,
  emptyMessage = "No results",
  emptyDescription,
  emptyAction,
  emptyIcon,
  hasActiveFilters = false,
  filteredEmptyMessage = "No results match your filters",
  filteredEmptyDescription = "Try adjusting your search or filters.",
  onClearFilters,
  hidePaginationWhenSinglePage = false,
  hideHeader = false,
  compactPagination = false,
  tableClassName,
  fixedWidthColumnIds = [],
  flexibleColumnIds = [],
  columnDropOrder = [],
}: DataTableProps<TData, TValue>) {
  const localRangeSelection = useBulkRangeSelectionController();
  const rangeSelection = controlledRangeSelection ?? localRangeSelection;
  const [internalSorting, setInternalSorting] = useState<SortingState>([]);
  const [expanded, setExpanded] = useState<ExpandedState>({});
  const [internalPagination, setInternalPagination] = useState({
    pageIndex: 0,
    pageSize: 10,
  });
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  // Columns dropped because the table is wider than its container, recomputed
  // from the container's width; see `columnsToFit`.
  const [autoHidden, setAutoHidden] = useState<string[]>([]);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });
  const scrollContainerRef = React.useRef<HTMLElement>(null);

  // Use controlled sorting if provided, otherwise use internal state
  const sorting = controlledSorting ?? internalSorting;

  // Preserve the last settled row total when a controlled server-paginated
  // caller passes `total: 0` while the next page is still in flight, so the
  // footer never flashes "Page 2 of 1" or unmounts `hidePaginationWhenSinglePage`.
  const lastKnownTotalRef = React.useRef<number | undefined>(undefined);
  if (pagination && (!isLoading || pagination.total > 0)) {
    lastKnownTotalRef.current = pagination.total;
  }
  const effectivePaginationTotal = pagination
    ? isLoading &&
      pagination.total === 0 &&
      lastKnownTotalRef.current !== undefined
      ? lastKnownTotalRef.current
      : pagination.total
    : undefined;

  const table = useReactTable({
    data,
    columns,
    getRowId,
    onSortingChange: (updater) => {
      const newSorting =
        typeof updater === "function" ? updater(sorting) : updater;

      if (onSortingChange) {
        onSortingChange(newSorting);
      } else {
        setInternalSorting(newSorting);
      }
    },
    onRowSelectionChange: (updater) => {
      if (!onRowSelectionChange) return;

      const currentSelection = table.getState().rowSelection || {};
      const newSelection =
        typeof updater === "function" ? updater(currentSelection) : updater;

      onRowSelectionChange(newSelection);
    },
    getCoreRowModel: getCoreRowModel(),
    // Only use client-side pagination when not using manual pagination
    ...(manualPagination
      ? {}
      : { getPaginationRowModel: getPaginationRowModel() }),
    // Only use client-side sorting when not using manual sorting
    ...(manualSorting ? {} : { getSortedRowModel: getSortedRowModel() }),
    getFilteredRowModel: getFilteredRowModel(),
    ...(renderSubComponent || renderExpandedRows
      ? {
          getExpandedRowModel: getExpandedRowModel(),
          getRowCanExpand: () => true,
          onExpandedChange: setExpanded,
        }
      : {}),
    onColumnVisibilityChange: setColumnVisibility,
    manualPagination,
    manualSorting,
    autoResetPageIndex: false,
    pageCount:
      pagination && effectivePaginationTotal !== undefined
        ? Math.ceil(effectivePaginationTotal / pagination.pageSize)
        : undefined,
    state: {
      sorting,
      columnVisibility: {
        ...columnVisibility,
        ...Object.fromEntries(autoHidden.map((id) => [id, false])),
      },
      rowSelection: rowSelection || {},
      ...(renderSubComponent || renderExpandedRows ? { expanded } : {}),
      pagination: pagination
        ? {
            pageIndex: pagination.pageIndex,
            pageSize: pagination.pageSize,
          }
        : cursorPagination
          ? {
              pageIndex: cursorPagination.pageIndex,
              pageSize: cursorPagination.pageSize,
            }
          : internalPagination,
    },
    onPaginationChange: (updater) => {
      const currentPagination = table.getState().pagination;
      const newPagination =
        typeof updater === "function" ? updater(currentPagination) : updater;

      // Auto-reset to first page when page size changes
      if (newPagination.pageSize !== currentPagination.pageSize) {
        newPagination.pageIndex = 0;
      }

      if (onPaginationChange) {
        onPaginationChange(newPagination);
      } else {
        setInternalPagination(newPagination);
      }
    },
  });
  registerTableRangeSelection({ table, controller: rangeSelection });

  const lastResetPageKey = React.useRef(resetPageKey);

  // With autoResetPageIndex disabled, a shrinking row count (e.g. a filter
  // applied while on a later page) strands the table on a nonexistent page.
  // Clamp to the last valid page, for controlled and internal pagination
  // alike, and say that it is a correction: nobody chose this page.
  // Joined rather than the array itself: a new array identity every render
  // would re-fire the effect forever.
  const pageRowIdsKey = table
    .getRowModel()
    .rows.map((row) => row.id)
    .join(",");
  React.useEffect(() => {
    onPageRowIdsChange?.(pageRowIdsKey ? pageRowIdsKey.split(",") : []);
  }, [pageRowIdsKey, onPageRowIdsChange]);

  const pageCount = table.getPageCount();
  const pageIndex = table.getState().pagination.pageIndex;
  const onPaginationChangeRef = React.useRef(onPaginationChange);
  React.useEffect(() => {
    onPaginationChangeRef.current = onPaginationChange;
  });
  React.useEffect(() => {
    // A narrowed list starts from its first page: that is where its first
    // matches are. Decided here, ahead of the clamp below, because both read
    // the same render: a search that also leaves fewer pages would otherwise
    // be sent to page one and then, by the clamp, to the last page left.
    if (lastResetPageKey.current !== resetPageKey) {
      lastResetPageKey.current = resetPageKey;
      table.setPageIndex(0);
      return;
    }
    // pageCount is -1 when manual pagination has no known page count
    if (isLoading || pageCount < 0) return;
    const maxPageIndex = Math.max(pageCount - 1, 0);
    if (pageIndex > maxPageIndex) {
      const corrected = {
        pageIndex: maxPageIndex,
        pageSize: table.getState().pagination.pageSize,
      };
      const report = onPaginationChangeRef.current;
      if (report) {
        report(corrected, { reason: "correction" });
      } else {
        setInternalPagination(corrected);
      }
    }
  }, [resetPageKey, isLoading, pageCount, pageIndex, table]);

  // Drop the table's listed columns until the rest fit the container, so a
  // narrow window shows fewer columns instead of a horizontal scroll. Measured
  // against the container, which does not grow with the table it scrolls.
  const shownByChoice = table
    .getAllLeafColumns()
    .filter((column) => columnVisibility[column.id] !== false);
  // Zero is no layout at all (a hidden tab, jsdom), not a narrow window.
  const nextAutoHidden = !containerWidth
    ? []
    : columnsToFit({
        columns: shownByChoice,
        width: containerWidth,
        flexibleColumnIds,
        dropOrder: columnDropOrder,
      });
  const nextAutoHiddenKey = nextAutoHidden.join(",");
  React.useLayoutEffect(() => {
    setAutoHidden((current) =>
      current.join(",") === nextAutoHiddenKey
        ? current
        : nextAutoHiddenKey
          ? nextAutoHiddenKey.split(",")
          : [],
    );
  }, [nextAutoHiddenKey]);

  const visibleColumns = table.getVisibleLeafColumns();
  const tableMinWidth = minimumTableWidth({
    columns: visibleColumns,
    flexibleColumnIds,
  });
  const updateScrollEdges = React.useCallback(() => {
    const element = scrollContainerRef.current;
    if (!element) return;
    const clientWidth = element.clientWidth;
    if (clientWidth <= 0) {
      setScrollEdges((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const effectiveScrollWidth = Math.max(element.scrollWidth, tableMinWidth);
    const maxScrollLeft = Math.max(effectiveScrollWidth - clientWidth, 0);
    const clampedScrollLeft = Math.min(
      Math.max(element.scrollLeft, 0),
      maxScrollLeft,
    );
    const left = maxScrollLeft > 1 && clampedScrollLeft > 1;
    const right = maxScrollLeft > 1 && maxScrollLeft - clampedScrollLeft > 1;
    setScrollEdges((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, [tableMinWidth]);

  React.useLayoutEffect(() => {
    updateScrollEdges();
    const element = scrollContainerRef.current;
    // Absent outside browsers (jsdom); every column then stays shown.
    if (!element || typeof ResizeObserver === "undefined") return;
    setContainerWidth(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(entry?.contentRect.width ?? element.clientWidth);
      updateScrollEdges();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateScrollEdges]);

  const isHorizontallyScrollable = scrollEdges.left || scrollEdges.right;

  const selectColumn = visibleColumns.find(
    (column) => column.id === SELECT_COLUMN_ID,
  );
  const configuredTableSize =
    table.getTotalSize() +
    (selectColumn ? DATA_TABLE_SELECT_COLUMN_SIZE - selectColumn.getSize() : 0);
  const fixedColumnsSize = visibleColumns
    .filter(
      (column) =>
        column.id === SELECT_COLUMN_ID ||
        column.id === ACTIONS_COLUMN_ID ||
        fixedWidthColumnIds.includes(column.id),
    )
    .reduce(
      (total, column) =>
        total +
        (column.id === SELECT_COLUMN_ID
          ? DATA_TABLE_SELECT_COLUMN_SIZE
          : column.getSize()),
      0,
    );
  const flexibleColumnsSize = Math.max(
    configuredTableSize - fixedColumnsSize,
    1,
  );

  return (
    <div className="w-full space-y-4">
      {/* The bar and directional edge shadows sit on a non-scrolling wrapper
          around the `overflow-x-auto` container so they stay pinned to the
          viewport edges while the table scrolls underneath. */}
      <div
        data-scroll-left={scrollEdges.left ? "" : undefined}
        data-scroll-right={scrollEdges.right ? "" : undefined}
        className={cn(
          "relative rounded-md before:pointer-events-none before:absolute before:inset-y-px before:left-px before:z-10 before:w-5 before:rounded-l-md before:bg-gradient-to-r before:from-black/10 before:to-transparent before:transition-opacity before:duration-200 before:content-[''] motion-reduce:before:transition-none dark:before:from-black/45 after:pointer-events-none after:absolute after:inset-y-px after:right-px after:z-10 after:w-5 after:rounded-r-md after:bg-gradient-to-l after:from-black/10 after:to-transparent after:transition-opacity after:duration-200 after:content-[''] motion-reduce:after:transition-none dark:after:from-black/45",
          scrollEdges.left ? "before:opacity-100" : "before:opacity-0",
          scrollEdges.right ? "after:opacity-100" : "after:opacity-0",
        )}
      >
        {isLoading && <TableLoadingBar />}
        <section
          ref={scrollContainerRef}
          onScroll={updateScrollEdges}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable table regions must be keyboard focusable (WCAG 2.1.1)
          tabIndex={isHorizontallyScrollable ? 0 : undefined}
          aria-label={isHorizontallyScrollable ? "Scrollable table" : undefined}
          className="overflow-x-auto rounded-md border focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {/* The table never shrinks below the columns' summed sizes (tanstack
            defaults unsized columns to 150px; flexible ones count at their
            floor) instead of crushing columns until headers stack
            letter-by-letter. Listed columns that do not fit drop first; the
            wrapper scrolls only when the ones that must stay still do not. */}
          <Table
            aria-busy={isLoading}
            className={tableClassName}
            containerClassName="overflow-x-visible"
            style={{
              minWidth: tableMinWidth,
            }}
          >
            {!hideHeader && (
              <TableHeader>
                {table.getHeaderGroups().map((headerGroup) => (
                  <TableRow
                    key={headerGroup.id}
                    className="hover:bg-transparent"
                  >
                    {headerGroup.headers.map((header, index) => {
                      const sorted = header.column.getIsSorted();
                      return (
                        <TableHead
                          key={header.id}
                          data-column-id={header.column.id}
                          aria-sort={
                            header.column.getCanSort()
                              ? sorted === "asc"
                                ? "ascending"
                                : sorted === "desc"
                                  ? "descending"
                                  : undefined
                              : undefined
                          }
                          className={getColumnClassName(
                            header.column.id,
                            headerGroup.headers[index - 1]?.column.id,
                          )}
                          style={getColumnStyle({
                            columnId: header.column.id,
                            configuredSize: header.column.columnDef.size,
                            minSize: header.column.columnDef.minSize,
                            renderedSize: header.getSize(),
                            fixedWidth: fixedWidthColumnIds.includes(
                              header.column.id,
                            ),
                            flexibleWidth: flexibleColumnIds.includes(
                              header.column.id,
                            ),
                            fixedColumnsSize,
                            flexibleColumnsSize,
                          })}
                        >
                          {header.isPlaceholder
                            ? null
                            : flexRender(
                                header.column.columnDef.header,
                                header.getContext(),
                              )}
                        </TableHead>
                      );
                    })}
                  </TableRow>
                ))}
              </TableHeader>
            )}
            {/* Rows already on screen are the previous query's answer, so they
              fade back while the next one is in flight rather than sitting
              there looking current. The delay keeps a refetch that resolves
              immediately from registering as a flicker; coming back is
              undelayed so results land at full strength. */}
            <TableBody
              className={cn(
                "transition-opacity duration-200 motion-reduce:duration-0",
                isLoading && "opacity-60 delay-150",
              )}
            >
              {table.getRowModel().rows?.length ? (
                table.getRowModel().rows.map((row) => (
                  <React.Fragment key={row.id}>
                    <RowTooltip content={getRowTooltip?.(row.original)}>
                      <TableRow
                        data-state={row.getIsSelected() && "selected"}
                        className={cn(
                          onRowClick || expandOnRowClick
                            ? "cursor-pointer hover:bg-muted/50"
                            : "",
                          getRowClassName?.(row.original),
                        )}
                        onClick={(e) => {
                          onRowClick?.(row.original, e);
                          if (expandOnRowClick && row.getCanExpand()) {
                            row.toggleExpanded();
                          }
                        }}
                      >
                        {row.getVisibleCells().map((cell, index, cells) => (
                          <TableCell
                            key={cell.id}
                            data-column-id={cell.column.id}
                            onClick={
                              cell.column.id === SELECT_COLUMN_ID
                                ? handleSelectCellClick
                                : undefined
                            }
                            className={getColumnClassName(
                              cell.column.id,
                              cells[index - 1]?.column.id,
                            )}
                            style={getColumnStyle({
                              columnId: cell.column.id,
                              configuredSize: cell.column.columnDef.size,
                              minSize: cell.column.columnDef.minSize,
                              renderedSize: cell.column.getSize(),
                              fixedWidth: fixedWidthColumnIds.includes(
                                cell.column.id,
                              ),
                              flexibleWidth: flexibleColumnIds.includes(
                                cell.column.id,
                              ),
                              fixedColumnsSize,
                              flexibleColumnsSize,
                            })}
                          >
                            {flexRender(
                              cell.column.columnDef.cell,
                              cell.getContext(),
                            )}
                          </TableCell>
                        ))}
                      </TableRow>
                    </RowTooltip>
                    {renderExpandedRows &&
                      row.getIsExpanded() &&
                      renderExpandedRows({ row })}
                    {renderSubComponent && row.getIsExpanded() && (
                      // The open area is not one row to hover: what it
                      // holds sets its own hover.
                      <TableRow className="hover:bg-transparent">
                        <TableCell
                          colSpan={row.getVisibleCells().length}
                          className="p-0"
                        >
                          {renderSubComponent({ row })}
                        </TableCell>
                      </TableRow>
                    )}
                  </React.Fragment>
                ))
              ) : (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={columns.length} className="py-0">
                    {/* An empty body while a fetch is still out is not an empty
                      result, so it says nothing: announcing "No Data" and then
                      replacing it with rows a moment later is the flash this
                      area used to produce. The row keeps its height either
                      way, so the rows arrive without shifting the pagination
                      controls underneath.

                      It draws no indicator of its own either. The sidebar
                      toggle is the one place the app reports that it is
                      loading; a placeholder here would be a second. */}
                    <div className="flex min-h-[164px] flex-col items-center justify-center text-center">
                      {!isLoading && (
                        <EmptyState
                          icon={
                            emptyIcon ?? (hasActiveFilters ? Search : undefined)
                          }
                          title={
                            hasActiveFilters
                              ? filteredEmptyMessage
                              : emptyMessage
                          }
                          description={
                            hasActiveFilters
                              ? filteredEmptyDescription
                              : emptyDescription
                          }
                          action={hasActiveFilters ? undefined : emptyAction}
                          onClearFilters={
                            hasActiveFilters ? onClearFilters : undefined
                          }
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </section>
      </div>
      {(pagination || cursorPagination || !manualPagination) &&
        (!hidePaginationWhenSinglePage ||
          (cursorPagination
            ? cursorPagination.pageIndex > 0 || cursorPagination.hasNext
            : (effectivePaginationTotal ?? data.length) >
              (pagination?.pageSize ??
                table.getState().pagination.pageSize))) && (
          <DataTablePagination
            table={table}
            totalRows={effectivePaginationTotal}
            hideSelectedCount={hideSelectedCount ?? !rowSelection}
            compactPagination={compactPagination}
            cursorPagination={cursorPagination}
            rowCount={data.length}
          />
        )}
    </div>
  );
}

/**
 * An indeterminate sweep pinned to the table's top edge while a request is out.
 *
 * Deliberately not a spinner in place of the rows: a search refetch keeps the
 * previous page on screen, so replacing it would collapse the table's height on
 * every keystroke. This states that what is on screen is about to be replaced
 * without moving any of it.
 */
function TableLoadingBar() {
  return (
    <div
      role="progressbar"
      aria-label="Loading results"
      // Inset by a pixel so it sits inside the container's border rather than
      // across it, and rounded to match the corner it tucks into.
      className="pointer-events-none absolute inset-x-px top-px z-10 h-[3px] overflow-hidden rounded-t-[5px] bg-primary/15 animate-in fade-in-0 duration-200 [animation-delay:150ms] [animation-fill-mode:backwards] motion-reduce:duration-0"
    >
      <div className="archestra-loading-sweep h-full rounded-full bg-primary" />
    </div>
  );
}

function getColumnClassName(columnId: string, previousColumnId?: string) {
  if (columnId === SELECT_COLUMN_ID) {
    return "!h-12 !p-0 cursor-pointer text-center [&>[role=checkbox]]:translate-y-0";
  }

  const adjacentToSelection =
    previousColumnId === SELECT_COLUMN_ID ? "!pl-0" : undefined;

  if (COMPACT_ICON_COLUMN_IDS.has(columnId)) {
    return cn(adjacentToSelection, "w-0 px-2 md:px-2");
  }

  if (columnId === ACTIONS_COLUMN_ID) {
    return cn(adjacentToSelection, "whitespace-nowrap");
  }

  return adjacentToSelection;
}

function handleSelectCellClick(
  event: React.MouseEvent<HTMLTableCellElement>,
): void {
  event.stopPropagation();
  const target = event.target as HTMLElement;
  if (target.closest('[role="checkbox"]')) return;
  event.currentTarget.querySelector<HTMLElement>('[role="checkbox"]')?.click();
}

function getColumnStyle(params: {
  columnId: string;
  configuredSize?: number;
  minSize?: number;
  renderedSize: number;
  fixedWidth?: boolean;
  flexibleWidth?: boolean;
  fixedColumnsSize: number;
  flexibleColumnsSize: number;
}): React.CSSProperties | undefined {
  if (params.columnId === SELECT_COLUMN_ID) {
    return {
      width: DATA_TABLE_SELECT_COLUMN_SIZE,
      minWidth: DATA_TABLE_SELECT_COLUMN_SIZE,
      maxWidth: DATA_TABLE_SELECT_COLUMN_SIZE,
    };
  }
  const style: React.CSSProperties = {};
  if (params.configuredSize && !params.flexibleWidth) {
    // On a fixed-layout table an absolute pixel width forces the table wider
    // than its container when the sizes don't fit, hiding trailing columns
    // behind the horizontal scroll. The actions column keeps its pixel width
    // because its icon buttons cannot shrink; the rest get their percentage
    // share of the summed sizes, which the browser scales down to fit the
    // container. Only px and % work here — fixed table layout ignores
    // min()/calc() widths and min-width on cells.
    if (
      params.columnId === ACTIONS_COLUMN_ID ||
      COMPACT_ICON_COLUMN_IDS.has(params.columnId) ||
      params.fixedWidth
    ) {
      style.width = params.renderedSize;
    } else {
      const share = params.renderedSize / params.flexibleColumnsSize;
      const percent = (share * 100).toFixed(4);
      const fixedOffset = (params.fixedColumnsSize * share).toFixed(2);
      style.width = `calc(${percent}% - ${fixedOffset}px)`;
    }
  }
  if (params.minSize) {
    style.minWidth = params.minSize;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

/**
 * The columns in `dropOrder` to drop, in that order, until the table's
 * minimum width fits `width`. Only listed columns drop: which ones a table can
 * do without depends on what it lists, so an unlisted column stays and the
 * table scrolls instead.
 */
function columnsToFit<TData>(params: {
  columns: Column<TData, unknown>[];
  width: number;
  flexibleColumnIds: string[];
  dropOrder: string[];
}): string[] {
  const { columns, width, flexibleColumnIds, dropOrder } = params;
  const droppable = dropOrder.flatMap((id) => {
    const column = columns.find((candidate) => candidate.id === id);
    return column ? [column] : [];
  });
  const hidden: string[] = [];
  let shown = columns;
  for (const column of droppable) {
    if (minimumTableWidth({ columns: shown, flexibleColumnIds }) <= width)
      break;
    hidden.push(column.id);
    shown = shown.filter((candidate) => candidate.id !== column.id);
  }
  return hidden;
}

const TANSTACK_DEFAULT_MIN_SIZE = 20;

function minimumTableWidth<TData>(params: {
  columns: Column<TData, unknown>[];
  flexibleColumnIds: string[];
}): number {
  return params.columns.reduce((total, column) => {
    if (column.id === SELECT_COLUMN_ID)
      return total + DATA_TABLE_SELECT_COLUMN_SIZE;
    const explicitMinSize =
      column.columnDef.minSize !== undefined &&
      column.columnDef.minSize !== TANSTACK_DEFAULT_MIN_SIZE
        ? column.columnDef.minSize
        : undefined;
    if (params.flexibleColumnIds.includes(column.id)) {
      return (
        total +
        Math.min(column.getSize(), explicitMinSize ?? FLEXIBLE_COLUMN_FLOOR)
      );
    }
    return total + (explicitMinSize ?? column.getSize());
  }, 0);
}

/**
 * Shows `content` in a tooltip while the row is hovered. The trigger is the
 * `<tr>` itself, so the row keeps its place in the table.
 */
function RowTooltip({
  content,
  children,
}: {
  content: string | undefined;
  children: React.ReactElement;
}) {
  if (!content) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" align="start" className="max-w-sm">
        {content}
      </TooltipContent>
    </Tooltip>
  );
}
