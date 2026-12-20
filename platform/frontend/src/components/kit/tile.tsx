import type * as React from "react";

import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * Equal cards in a grid: pinned agents or gateways above a list, the ways
 * to give an agent work. Columns fill the width at 240px or more each, one
 * column on a phone. `title` is an optional 16px heading over the grid.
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
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-4">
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
 */
function Tile({
  icon,
  title,
  href,
  description,
  chips,
  action,
  menu,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  href?: string;
  description?: React.ReactNode;
  chips?: React.ReactNode;
  action?: React.ReactNode;
  menu?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="tile"
      className={cn(
        "group/tile flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4 text-sm",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {icon && (
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 [&_svg:not([class*='size-'])]:size-4"
          >
            {icon}
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {href ? (
            <Link
              href={href}
              className="truncate font-medium text-strong underline-offset-4 hover:underline"
            >
              {title}
            </Link>
          ) : (
            <span className="truncate font-medium text-strong">{title}</span>
          )}
          {description && (
            <div className="line-clamp-2 text-muted-foreground">
              {description}
            </div>
          )}
        </div>
        {menu && (
          <div className="-mt-1 -mr-2 shrink-0 opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 has-[[data-state=open]]:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100">
            {menu}
          </div>
        )}
      </div>
      {chips && <div className="flex min-w-0 flex-wrap gap-2">{chips}</div>}
      {action && (
        <div className="mt-auto flex items-center gap-2">{action}</div>
      )}
    </div>
  );
}

export { Tile, TileGrid };
