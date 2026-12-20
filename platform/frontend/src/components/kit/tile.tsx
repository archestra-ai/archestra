import type * as React from "react";

import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * Equal cards in a grid: pinned agents or gateways above a list, the ways
 * to give an agent work. Columns fill the width at 240px or more each, one
 * column on a phone. Every tile has the same width and the same height
 * (the tallest tile's), so the grid never shows cards that differ by a few
 * pixels. `title` is an optional 16px heading; leave it out when the tiles
 * explain themselves (pinned tiles carry an unpin button), and name the grid
 * with `aria-label` instead.
 */
function TileGrid({
  title,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  title?: React.ReactNode;
}) {
  return (
    <section
      data-slot="tile-grid"
      className={cn("flex flex-col gap-3", className)}
      {...props}
    >
      {title && <h2 className="text-base font-medium text-strong">{title}</h2>}
      <div className="grid auto-rows-fr grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-4">
        {children}
      </div>
    </section>
  );
}

/**
 * One card in a `TileGrid`: an icon, a title (a link with `href`), a line
 * or two about it, optional chips, and at its foot one action. `menu` (a
 * kit `Menu` trigger) sits top right and waits for hover, like a row's
 * controls; touch screens always show it.
 *
 * With `hover`, the tile is compact: the title, an optional grey line, and
 * one bottom row that shows `chips`, swapped on hover or focus for `hover`
 * (when it was last used, its buttons) at the bottom right.
 */
function Tile({
  icon,
  title,
  href,
  description,
  chips,
  action,
  hover,
  menu,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  href?: string;
  description?: React.ReactNode;
  chips?: React.ReactNode;
  action?: React.ReactNode;
  /** Compact tile: shown bottom right on hover, in place of the chips. */
  hover?: React.ReactNode;
  menu?: React.ReactNode;
  className?: string;
}) {
  if (hover) {
    return (
      <div
        data-slot="tile"
        className={cn(
          "group/tile relative flex min-w-0 flex-col gap-1 rounded-lg border bg-card p-3 text-sm",
          className,
        )}
      >
        <div className="flex min-w-0 items-start gap-3">
          {icon && <TileIcon>{icon}</TileIcon>}
          <div className="flex min-w-0 flex-1 flex-col">
            <TileTitle title={title} href={href} />
            {description && (
              <Truncate className="text-muted-foreground">
                {description}
              </Truncate>
            )}
          </div>
          {menu && (
            // Floats in the corner, so the hidden menu keeps no room
            // from the name and line.
            <div
              className={cn(
                "absolute top-2 right-2 rounded-md bg-card",
                HOVER_CLASS,
              )}
            >
              {menu}
            </div>
          )}
        </div>
        {/* Chips and the hover row share one line: hovering swaps them. The
            chips take no clicks, so they never cover the buttons. */}
        <div className="mt-auto grid min-w-0 [&>*]:col-start-1 [&>*]:row-start-1">
          <div className="pointer-events-none flex h-7 min-w-0 items-center gap-2 overflow-hidden transition-opacity group-focus-within/tile:opacity-0 group-hover/tile:opacity-0 has-[[data-state=open]]:opacity-0 motion-reduce:transition-none [@media(hover:none)]:hidden">
            {chips}
          </div>
          <div
            className={cn(
              "flex h-7 min-w-0 items-center justify-end gap-2",
              HOVER_CLASS,
            )}
          >
            {hover}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div
      data-slot="tile"
      className={cn(
        "group/tile flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4 text-sm",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {icon && <TileIcon>{icon}</TileIcon>}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <TileTitle title={title} href={href} />
          {description && (
            <div className="line-clamp-2 text-muted-foreground">
              {description}
            </div>
          )}
        </div>
        {menu && (
          <div className={cn("-mt-1 -mr-2 shrink-0", HOVER_CLASS)}>{menu}</div>
        )}
      </div>
      {chips && <div className="flex min-w-0 flex-wrap gap-2">{chips}</div>}
      {action && (
        <div className="mt-auto flex items-center gap-2">{action}</div>
      )}
    </div>
  );
}

function TileIcon({ children }: { children: React.ReactNode }) {
  return (
    <span
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 [&_svg:not([class*='size-'])]:size-4"
    >
      {children}
    </span>
  );
}

function TileTitle({ title, href }: { title: React.ReactNode; href?: string }) {
  return href ? (
    <Link
      href={href}
      className="min-w-0 font-medium text-strong underline-offset-4 hover:underline"
    >
      <Truncate>{title}</Truncate>
    </Link>
  ) : (
    <Truncate className="font-medium text-strong">{title}</Truncate>
  );
}

/** Waits for hover or focus, like a row's controls; touch screens always show it. */
const HOVER_CLASS =
  "opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 has-[[data-state=open]]:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100";

export { Tile, TileGrid };
