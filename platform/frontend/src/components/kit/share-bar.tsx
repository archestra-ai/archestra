import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

type ShareSeries = {
  key: string;
  label: string;
  /** A CSS colour, such as "var(--chart-1)". */
  color: string;
};

type ShareRow = {
  name: string;
  /** One number per series, in the series' order; any scale. */
  shares: number[];
};

/**
 * How a whole splits into parts, one bar per row: the tier split of
 * sessions, tokens and spend. Each row is a name, then a stacked 8px bar of
 * its shares; a legend with each series' colour and words sits under the
 * rows, so colour never carries the meaning alone. Each part names itself
 * on hover, and screen readers hear each row as words.
 *
 * `legend(index)` writes the legend's words for a series (with a total, say);
 * the series' label by default. `dimmed` greys the bars, for an estimate
 * that is out of date.
 */
function ShareBar({
  rows,
  series,
  legend,
  dimmed = false,
  className,
}: {
  rows: ShareRow[];
  series: ShareSeries[];
  legend?: (index: number) => React.ReactNode;
  dimmed?: boolean;
  className?: string;
}) {
  return (
    <div
      data-kit
      data-slot="share-bar"
      className={cn("flex flex-col gap-3", className)}
    >
      <ul className="flex flex-col gap-2">
        {rows.map((row) => {
          const total = row.shares.reduce(
            (sum, value) => sum + Math.max(0, value),
            0,
          );
          const parts = series.map((each, index) => {
            const value = Math.max(0, row.shares[index] ?? 0);
            return {
              ...each,
              percent: total > 0 ? (value / total) * 100 : 0,
            };
          });
          const words = parts
            .filter((part) => part.percent > 0)
            .map((part) => `${part.label} ${Math.round(part.percent)}%`)
            .join(", ");
          return (
            <li
              key={row.name}
              className="grid grid-cols-[96px_1fr] items-center gap-3 text-sm"
            >
              <span className="truncate text-muted-foreground">{row.name}</span>
              <span className="sr-only">{words || "None"}</span>
              <span
                aria-hidden
                className={cn(
                  "flex h-2 min-w-0 overflow-hidden rounded-full bg-muted",
                  dimmed && "opacity-50 grayscale",
                )}
              >
                {parts.map((part) =>
                  part.percent > 0 ? (
                    <span
                      key={part.key}
                      title={`${part.label} ${Math.round(part.percent)}%`}
                      className="h-full not-last:border-r-2 not-last:border-card"
                      style={{
                        width: `${part.percent}%`,
                        background: part.color,
                      }}
                    />
                  ) : null,
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <ul
        aria-label="Legend"
        className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
      >
        {series.map((each, index) => (
          <li
            key={each.key}
            className="flex items-center gap-2 whitespace-nowrap"
          >
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full"
              style={{ background: each.color }}
            />
            {legend ? legend(index) : each.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

export { ShareBar, type ShareRow, type ShareSeries };
