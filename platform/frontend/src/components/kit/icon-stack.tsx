"use client";

import type * as React from "react";

import { Tooltip } from "@/components/kit/tooltip";
import { cn } from "@/lib/utils/tailwind";

type IconStackItem = {
  key: string;
  icon: React.ReactNode;
  /** Its name: the tooltip, and what screen readers hear. */
  label: string;
};

/**
 * A few logos overlapping, then "+3" for the rest: the providers in a pool,
 * the servers an agent's tools come from. Each logo names itself on hover;
 * "+3" lists the others. Screen readers hear every name once, as a list.
 *
 * `sm` tiles are 20px, `md` 24px, on the tile colour with a ring in the
 * card colour so they read apart where they overlap.
 */
function IconStack({
  items,
  max = 3,
  size = "sm",
  className,
}: {
  items: IconStackItem[];
  max?: number;
  size?: "sm" | "md";
  className?: string;
}) {
  if (items.length === 0) return null;
  // "+1" takes a tile's place, so show the last icon instead.
  const shownCount = items.length === max + 1 ? items.length : max;
  const shown = items.slice(0, shownCount);
  const rest = items.slice(shownCount);
  const tile = cn(
    "flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted ring-2 ring-card [&:not(:first-child)]:-ml-1",
    size === "sm"
      ? "size-5 [&_svg:not([class*='size-'])]:size-3"
      : "size-6 [&_svg:not([class*='size-'])]:size-4",
  );
  return (
    <span
      data-kit
      data-slot="icon-stack"
      className={cn("inline-flex min-w-0 items-center", className)}
    >
      <span className="sr-only">
        {items.map((item) => item.label).join(", ")}
      </span>
      {shown.map((item) => (
        <Tooltip key={item.key} content={item.label}>
          <span aria-hidden className={tile}>
            {item.icon}
          </span>
        </Tooltip>
      ))}
      {rest.length > 0 && (
        <Tooltip content={rest.map((item) => item.label).join(", ")}>
          <span
            aria-hidden
            className={cn(tile, "px-1 text-xs text-muted-foreground", "w-auto")}
          >
            +{rest.length}
          </span>
        </Tooltip>
      )}
    </span>
  );
}

export { IconStack, type IconStackItem };
