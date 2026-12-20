"use client";

import type { StatisticsTimeFrame } from "@archestra/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type SetStateAction, useMemo } from "react";
import {
  bucketFormatter,
  type Cube,
  type CubeRow,
  formatCell,
  formatValue,
  type MetricId,
} from "@/app/usage/spend/cost-explorer-data";
import {
  decodeExplorerTable,
  EXPLORER_TABLE_URL_KEYS,
  type ExplorerSortKey,
  encodeExplorerTable,
} from "@/app/usage/spend/explorer-url-state";
import { RowMarkIcon, useRowMarks } from "@/app/usage/spend/row-mark";
import { useExplorerUrlState } from "@/app/usage/spend/use-explorer-url-state";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Meter } from "@/components/kit/progress";
import {
  Table,
  TableBody,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";

/**
 * The explorer's rows: name, any extra figures, the total, its share and
 * its peak. Picking rows (the box, or a click on the row) compares them in
 * the chart; a row with a split opens to its parts. The first 15 show,
 * then "Show all". The foot row is the total of them all.
 */
export function UsageTable({
  cube,
  metric,
  dimLabel,
  dimPlural,
  splitLabel,
  group,
  timeframe,
  focus,
  onFocusChange,
  onToggle,
  onDrilldown,
  rowColors,
}: {
  cube: Cube;
  metric: MetricId;
  dimLabel: string;
  dimPlural: string;
  splitLabel: string | null;
  /** The dimension rows stand for, for its logos and avatars. */
  group: string;
  timeframe: StatisticsTimeFrame;
  focus: Set<string>;
  onFocusChange: (focus: Set<string>) => void;
  onToggle: (key: string) => void;
  /** Opens a model's people, credentials and agents. */
  onDrilldown?: (model: string) => void;
  /** Each row is a series of the chart: its swatch takes the row's colour. */
  rowColors: boolean;
}) {
  const markOf = useRowMarks(group);
  const [table, setTable] = useExplorerUrlState({
    keys: EXPLORER_TABLE_URL_KEYS,
    decode: decodeExplorerTable,
    encode: encodeExplorerTable,
    timeframe,
  });
  const { sort, open, showAll } = table;
  const setOpen = (value: SetStateAction<Set<string>>) =>
    setTable("open", value);
  const formatBucket = useMemo(
    () => bucketFormatter(cube.buckets),
    [cube.buckets],
  );
  const rank = new Map(cube.rows.map((row, index) => [row.key, index]));
  const rows = [...cube.rows].sort((a, b) => {
    const av = sortValue(a, sort.key);
    const bv = sortValue(b, sort.key);
    return typeof av === "string"
      ? av.localeCompare(String(bv)) * sort.dir
      : (av - Number(bv)) * sort.dir;
  });
  const visible = showAll ? rows : rows.slice(0, PAGE);
  const anySelected = focus.size > 0;
  const sortBy = (key: ExplorerSortKey) => ({
    direction:
      sort.key === key
        ? sort.dir === 1
          ? ("asc" as const)
          : ("desc" as const)
        : null,
    onSort: (direction: "asc" | "desc") =>
      setTable("sort", { key, dir: direction === "asc" ? 1 : -1 }),
  });

  return (
    <>
      <Table aria-label={`${dimLabel} usage`}>
        <TableHeader>
          <Th
            sort={sortBy("label")}
            leading={
              <TableSelectAll
                label="Compare all in the chart"
                checked={
                  anySelected && focus.size === cube.rows.length
                    ? true
                    : anySelected
                      ? "indeterminate"
                      : false
                }
                anySelected={anySelected}
                onCheckedChange={(on) =>
                  onFocusChange(
                    on ? new Set(cube.rows.map((row) => row.key)) : new Set(),
                  )
                }
              />
            }
          >
            {dimLabel}
          </Th>
          {cube.extraCols.map((col) => (
            <Th
              key={col.id}
              align="end"
              sort={sortBy(`x:${col.id}`)}
              className={EXTRA_COLUMN}
            >
              {col.label}
            </Th>
          ))}
          <Th align="end" sort={sortBy("total")} className="w-32">
            Total
          </Th>
          <Th className={SHARE_COLUMN}>Share</Th>
          <Th align="end" sort={sortBy("peak")} className={PEAK_COLUMN}>
            Peak
          </Th>
        </TableHeader>
        <TableBody>
          {visible.map((row) => {
            const index = rank.get(row.key) ?? 0;
            const share = cube.total ? row.total / cube.total : 0;
            const peak = peakOf(row);
            const peakIndex = row.series.indexOf(peak);
            const isOpen = open.has(row.key);
            const focused = focus.has(row.key);
            const mark = markOf(row);
            return (
              <RowGroup key={row.key}>
                <Tr
                  selected={focused}
                  // A click on the row compares it; its own controls (the
                  // box, the chevron, the name's link) do their own thing.
                  onClick={(event) => {
                    if (
                      event.target instanceof Element &&
                      event.target.closest("button, a, [role=checkbox]")
                    )
                      return;
                    onToggle(row.key);
                  }}
                  className="cursor-pointer"
                >
                  <Td>
                    <div className="flex min-w-0 items-center gap-2">
                      <TableRowSelect
                        icon={
                          mark ? (
                            <RowMarkIcon mark={mark} />
                          ) : (
                            <span
                              aria-hidden
                              className="size-2.5 rounded-[3px]"
                              style={{
                                // The row's colour in the chart, or grey in
                                // its "N more".
                                background:
                                  rowColors && (index < 7 || focused)
                                    ? `var(--series-${(index % 8) + 1})`
                                    : "var(--series-other)",
                              }}
                            />
                          )
                        }
                        label={`Compare ${row.label} in the chart`}
                        checked={focused}
                        anySelected={anySelected}
                        onCheckedChange={() => onToggle(row.key)}
                      />
                      {row.children.length > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          icon
                          aria-label={
                            isOpen
                              ? `Close ${row.label}`
                              : `Open ${row.label} by ${splitLabel?.toLowerCase()}`
                          }
                          aria-expanded={isOpen}
                          onClick={() =>
                            setOpen((current) => {
                              const next = new Set(current);
                              next.has(row.key)
                                ? next.delete(row.key)
                                : next.add(row.key);
                              return next;
                            })
                          }
                        >
                          {isOpen ? <ChevronDown /> : <ChevronRight />}
                        </Button>
                      )}
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {onDrilldown ? (
                          <PlainButton
                            className="min-w-0 text-left font-medium text-link underline-offset-4 hover:underline"
                            aria-label={`Explore ${row.label}`}
                            onClick={() => onDrilldown(row.key)}
                          >
                            <Truncate>{row.label}</Truncate>
                          </PlainButton>
                        ) : (
                          <Truncate className="font-medium text-strong">
                            {row.label}
                          </Truncate>
                        )}
                        {row.sub && (
                          <Truncate className="hidden min-w-0 shrink text-xs text-muted-foreground @2xl:block">
                            {row.sub}
                          </Truncate>
                        )}
                        {row.tag && (
                          <Tooltip content={row.tagHint}>
                            <span className="shrink-0">
                              <Chip>{row.tag}</Chip>
                            </span>
                          </Tooltip>
                        )}
                      </div>
                    </div>
                  </Td>
                  {cube.extraCols.map((col) => (
                    <Td
                      key={col.id}
                      align="end"
                      className={`${EXTRA_COLUMN} text-muted-foreground`}
                    >
                      {col.format(row.extras[col.id] ?? 0)}
                    </Td>
                  ))}
                  <Td align="end" className="font-medium text-strong">
                    {formatValue(metric, row.total)}
                  </Td>
                  <Td className={SHARE_COLUMN}>
                    <Meter
                      inline
                      value={share * 100}
                      label={`${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`}
                    />
                  </Td>
                  <Td
                    align="end"
                    className={`${PEAK_COLUMN} text-muted-foreground`}
                  >
                    {row.hasSeries && peakIndex >= 0 && peak !== 0 ? (
                      <span className="whitespace-nowrap">
                        <span className="text-foreground">
                          {formatCell(metric, peak)}
                        </span>{" "}
                        {formatBucket(cube.buckets[peakIndex])}
                      </span>
                    ) : (
                      <span>–</span>
                    )}
                  </Td>
                </Tr>
                {isOpen &&
                  row.children.slice(0, 12).map((child) => (
                    <Tr key={child.key}>
                      <Td className="pl-[84px]">
                        <Truncate className="text-muted-foreground">
                          {child.label}
                        </Truncate>
                      </Td>
                      {cube.extraCols.map((col) => (
                        <Td key={col.id} className={EXTRA_COLUMN} />
                      ))}
                      <Td align="end">{formatValue(metric, child.total)}</Td>
                      <Td className={`${SHARE_COLUMN} text-muted-foreground`}>
                        <Truncate>
                          {`${row.total ? Math.round((child.total / row.total) * 100) : 0}% of ${row.label}`}
                        </Truncate>
                      </Td>
                      <Td className={PEAK_COLUMN} />
                    </Tr>
                  ))}
              </RowGroup>
            );
          })}
        </TableBody>
        <tfoot>
          <tr className="text-muted-foreground">
            <td className="h-[52px] px-3">
              {cube.rows.length}{" "}
              {cube.rows.length === 1 ? dimLabel.toLowerCase() : dimPlural}
            </td>
            {cube.extraCols.map((col) => (
              <td key={col.id} className={EXTRA_COLUMN} />
            ))}
            <td className="px-3 text-right font-medium text-strong tabular-nums">
              {formatValue(metric, cube.total)}
            </td>
            <td className={SHARE_COLUMN} />
            <td className={PEAK_COLUMN} />
          </tr>
        </tfoot>
      </Table>
      {rows.length > PAGE && (
        <div className="border-t border-divider px-4 py-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setTable("showAll", (current) => !current)}
          >
            {showAll ? `Show top ${PAGE}` : `Show all ${rows.length}`}
          </Button>
        </div>
      )}
    </>
  );
}

// ===

const PAGE = 15;

/**
 * Columns leave as the card narrows, least useful first, so the name keeps
 * its 240px: extra figures, then the peak, then the share.
 */
const EXTRA_COLUMN = "hidden w-28 @5xl:table-cell";
const PEAK_COLUMN = "hidden w-40 @2xl:table-cell";
const SHARE_COLUMN = "hidden w-36 @lg:table-cell";

function RowGroup({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

function peakOf(row: CubeRow) {
  return row.series.length ? Math.max(...row.series) : 0;
}

function sortValue(row: CubeRow, key: ExplorerSortKey) {
  if (key === "label") return row.label;
  if (key === "total") return row.total;
  if (key === "peak") return peakOf(row);
  return row.extras[key.slice(2)] ?? 0;
}
