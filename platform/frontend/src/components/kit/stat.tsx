import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * A row of figures in one card (Expected spend, Quality, Sessions a day).
 * The tiles share the card, divided by the row rule: side by side once the
 * card is wide enough, two to a row on a narrow card. Numbers stay body
 * size: a figure is never the largest text on the page.
 */
function StatGrid({
  className,
  children,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-kit
      data-slot="stat-grid"
      className={cn(
        "@container overflow-hidden rounded-lg border bg-card",
        className,
      )}
      {...props}
    >
      <dl className="grid grid-cols-2 @lg:auto-cols-fr @lg:grid-flow-col @lg:grid-cols-none">
        {children}
      </dl>
    </div>
  );
}

/**
 * One figure: a muted 12px label, the value in medium body type, and a
 * muted note under it. `pending` shows "–" in place of a value still being
 * worked out.
 */
function Stat({
  label,
  value,
  note,
  pending = false,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  note?: React.ReactNode;
  pending?: boolean;
}) {
  return (
    <div
      data-kit
      data-slot="stat"
      className={cn(
        "flex min-w-0 flex-col gap-1 border-divider p-4",
        // Two to a row: a rule left of each second tile, and above every row
        // after the first. Side by side: a rule left of every tile but one.
        "even:border-l [&:nth-child(n+3)]:border-t",
        "@lg:[&:not(:first-child)]:border-l @lg:[&:nth-child(n+3)]:border-t-0",
      )}
    >
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm font-medium text-strong tabular-nums">
        {pending ? (
          <span className="text-muted-foreground" aria-label="Not known yet">
            –
          </span>
        ) : (
          value
        )}
      </dd>
      {note && (
        <dd className="truncate text-xs text-muted-foreground">{note}</dd>
      )}
    </div>
  );
}

export { Stat, StatGrid };
