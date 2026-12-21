"use client";

import { ArrowDownRight, ArrowUpRight, MoreHorizontal } from "lucide-react";
import type * as React from "react";

import { Button } from "@/components/kit/button";
import {
  type DashboardChart,
  DashboardChartCard,
} from "@/components/kit/dashboard-chart";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { TableCard } from "@/components/kit/table";
import type { PageTabsProps } from "@/components/kit/tabs";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/** A number tile: what it counts, the figure, and how it moved. */
type DashboardTile = {
  label: string;
  /** Already formatted: "$1,204.10", "38.2K". */
  value: string;
  /**
   * Change against the previous period of the same length, as a fraction
   * (0.12 for 12% more); null or left out when there is nothing to compare.
   */
  change?: number | null;
  pending?: boolean;
};

/** An entry of the page's ⋯ menu: an export, a copy, a link elsewhere. */
type DashboardMenuItem = {
  label: string;
  icon?: React.ReactNode;
  description?: string;
} & ({ onSelect: () => void } | { href: string });

/**
 * The one shape of a dashboard page (Usage, Logs, Nocturne), top to bottom:
 *
 * 1. The page bar: the title, the page's tabs, and on the right the time
 *    range, at most one other filter, and a ⋯ menu for exports.
 * 2. One row of 2 to 4 number tiles of one size.
 * 3. Up to 4 chart cards, each full width or half (halves in pairs).
 * 4. One table, full width, in the kit's table card.
 *
 * The page takes the width beside the sidebar, 16px in from each edge,
 * up to 1440px, centred. A page can't pass widths, columns or anything
 * else: a dashboard holds only these. While developing, a page that breaks
 * the counts throws.
 */
function DashboardPage({
  title,
  tabs,
  timeRange,
  filter,
  menu,
  tiles,
  charts = [],
  table,
  busy = false,
}: {
  title: string;
  tabs?: PageTabsProps;
  /** The kit time range control. */
  timeRange: React.ReactNode;
  /** The one other filter, after the time range. */
  filter?: React.ReactNode;
  menu?: DashboardMenuItem[];
  tiles: DashboardTile[];
  charts?: DashboardChart[];
  /**
   * The table's contents (a kit `Table`, then a foot row such as
   * `Pagination`); the page puts them in the table card.
   */
  table: React.ReactNode;
  /** Something on the page is still loading. */
  busy?: boolean;
}) {
  if (import.meta.env.DEV) checkDashboard({ tiles, charts });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={title}
        tabs={tabs}
        actions={
          <>
            {timeRange}
            {filter}
            {menu && menu.length > 0 && <DashboardMenu items={menu} />}
          </>
        }
      />
      <div
        data-kit
        data-slot="dashboard"
        aria-busy={busy || undefined}
        className="@container/dashboard mx-auto flex w-full max-w-[92rem] min-w-0 flex-col gap-6 px-4 pt-8 pb-12"
      >
        <dl className={cn("grid gap-4", TILE_COLUMNS[tiles.length])}>
          {tiles.map((tile) => (
            <Tile key={tile.label} tile={tile} />
          ))}
        </dl>
        {charts.length > 0 && (
          <div className="grid grid-cols-1 gap-4 @3xl/dashboard:grid-cols-2">
            {charts.map((chart) => (
              <DashboardChartCard key={chart.title} chart={chart} />
            ))}
          </div>
        )}
        <TableCard>{table}</TableCard>
      </div>
    </div>
  );
}

// ===

/** Two to a row on a narrow page; three alone; all side by side when wide. */
const TILE_COLUMNS: Record<number, string> = {
  2: "grid-cols-2",
  3: "grid-cols-1 @lg/dashboard:grid-cols-3",
  4: "grid-cols-2 @3xl/dashboard:grid-cols-4",
};

function Tile({ tile }: { tile: DashboardTile }) {
  const { label, value, change, pending } = tile;
  return (
    <div
      data-kit
      data-slot="dashboard-tile"
      className="flex min-w-0 flex-col gap-1 rounded-lg border bg-card p-4"
    >
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-2xl leading-8 font-medium text-strong tabular-nums">
        {pending ? <Skeleton className="my-1 h-6 w-24" /> : value}
      </dd>
      <dd className="h-4 min-w-0 text-xs text-muted-foreground">
        {!pending && <Change value={change} />}
      </dd>
    </div>
  );
}

function Change({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return null;
  const percent = Math.round(Math.abs(value) * 100);
  const Icon = value > 0 ? ArrowUpRight : ArrowDownRight;
  const words =
    percent === 0
      ? "Same as previous period"
      : `${percent}% ${value > 0 ? "up" : "down"} on previous period`;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {percent > 0 && <Icon aria-hidden className="size-3 shrink-0" />}
      <Truncate>{words}</Truncate>
    </span>
  );
}

function DashboardMenu({ items }: { items: DashboardMenuItem[] }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="md" icon aria-label="More actions">
          <MoreHorizontal />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="min-w-56">
        {items.map((item) =>
          "href" in item ? (
            <MenuItem
              key={item.label}
              icon={item.icon}
              description={item.description}
              asChild
            >
              <Link href={item.href}>{item.label}</Link>
            </MenuItem>
          ) : (
            <MenuItem
              key={item.label}
              icon={item.icon}
              description={item.description}
              onSelect={item.onSelect}
            >
              {item.label}
            </MenuItem>
          ),
        )}
      </MenuContent>
    </Menu>
  );
}

/** The dashboard's counts, enforced while developing. */
function checkDashboard({
  tiles,
  charts,
}: {
  tiles: DashboardTile[];
  charts: DashboardChart[];
}) {
  if (tiles.length < 2 || tiles.length > 4)
    throw new Error(
      `[kit] DashboardPage takes 2 to 4 tiles, not ${tiles.length}.`,
    );
  if (charts.length > 4)
    throw new Error(
      `[kit] DashboardPage takes up to 4 charts, not ${charts.length}.`,
    );
  let run = 0;
  for (const chart of [...charts, { half: false }]) {
    if (chart.half) {
      run += 1;
      continue;
    }
    if (run % 2)
      throw new Error(
        "[kit] DashboardPage: half-width charts come in pairs, side by side.",
      );
    run = 0;
  }
}

export { DashboardPage, type DashboardMenuItem, type DashboardTile };
