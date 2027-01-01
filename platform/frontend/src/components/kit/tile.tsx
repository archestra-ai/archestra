import type * as React from "react";

import { PlainButton } from "@/components/kit/button";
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
      data-kit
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
 * One card in a `TileGrid`, always compact: an icon, a title (a link with
 * `href`), an optional grey line, and one bottom row. At rest the row shows
 * `chips`; on hover or focus it shows `actions` (when it was last used, its
 * buttons) at the bottom right instead. `menu` (a kit `Menu` trigger) waits
 * for hover in the top right corner. Touch screens always show the actions.
 */
function Tile({
  icon,
  title,
  href,
  description,
  chips,
  actions,
  menu,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  href?: string;
  /** One line, cut off with its full text on hover. */
  description?: React.ReactNode;
  chips?: React.ReactNode;
  /** Shown bottom right on hover, in place of the chips. */
  actions?: React.ReactNode;
  menu?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-kit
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
            <Truncate className="text-muted-foreground">{description}</Truncate>
          )}
        </div>
        {menu && (
          // Floats in the corner, so the hidden menu keeps no room from the
          // name and line.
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
      {/* Chips and the actions share one place: hovering swaps them. Chips
          wrap rather than cut off; the actions sit on the last line. The
          chips take no clicks, so they never cover the buttons. */}
      <div className="mt-auto grid min-w-0 [&>*]:col-start-1 [&>*]:row-start-1">
        <div className="pointer-events-none flex min-h-7 min-w-0 flex-wrap items-center gap-2 transition-opacity group-focus-within/tile:opacity-0 group-hover/tile:opacity-0 has-[[data-state=open]]:opacity-0 motion-reduce:transition-none [@media(hover:none)]:hidden">
          {chips}
        </div>
        <div
          className={cn(
            "flex h-7 min-w-0 items-center justify-end gap-2 self-end",
            HOVER_CLASS,
          )}
        >
          {actions}
        </div>
      </div>
    </div>
  );
}

/**
 * Small upright cards side by side: things known by their icon, such as
 * pinned apps and projects. As many columns as fit at 128px or more.
 */
function SmallTileGrid({ children }: { children: React.ReactNode }) {
  return (
    <div
      data-kit
      data-slot="small-tile-grid"
      className="grid auto-rows-fr grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-3"
    >
      {children}
    </div>
  );
}

/**
 * One card in a `SmallTileGrid`: an icon over a name of up to two lines. The
 * whole card opens it, with `href` or, for what has no address, `onOpen`.
 * `action` waits for hover in the top right corner.
 */
function SmallTile({
  icon,
  title,
  href,
  onOpen,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  href?: string;
  onOpen?: () => void;
  action?: React.ReactNode;
}) {
  // Stretched over the card, so the card is one click target.
  const className =
    "line-clamp-2 text-left font-medium break-words text-strong outline-none after:absolute after:inset-0 after:content-['']";
  return (
    <div
      data-kit
      data-slot="small-tile"
      className="group/tile relative flex min-h-24 min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-sm transition-colors hover:bg-muted has-[:focus-visible]:border-ring motion-reduce:transition-none"
    >
      <TileIcon>{icon}</TileIcon>
      {href ? (
        <Link href={href} className={className}>
          {title}
        </Link>
      ) : (
        <PlainButton onClick={onOpen} className={className}>
          {title}
        </PlainButton>
      )}
      {action && (
        <div className={cn("absolute top-2 right-2", HOVER_CLASS)}>
          {action}
        </div>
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

export { SmallTile, SmallTileGrid, Tile, TileGrid };
