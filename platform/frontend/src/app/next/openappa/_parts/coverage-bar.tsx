"use client";

import { RULE_BUCKETS } from "@/app/openappa/_parts/rule-coverage-bar";
import { Tooltip } from "@/components/kit/tooltip";
import type { CoverageRuleCounts } from "@/lib/openappa-coverage.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * One server's tools as a thin stacked bar, by what judges them; hover
 * names each part. Screen readers hear the same breakdown as words.
 */
export function CoverageBar({
  counts,
  total,
  className,
}: {
  counts: CoverageRuleCounts;
  total: number;
  className?: string;
}) {
  const parts = RULE_BUCKETS.map((bucket) => ({
    ...bucket,
    value: bucket.count(counts),
  })).filter((part) => part.value > 0);
  const words =
    total === 0
      ? "No tools"
      : parts.map((part) => `${part.label}: ${part.value}`).join(", ");
  return (
    <Tooltip
      content={
        total === 0 ? (
          "No tools"
        ) : (
          <dl className="flex flex-col gap-1">
            {parts.map((part) => (
              <div key={part.key} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: part.color }}
                />
                <dt>{part.label}</dt>
                <dd className="ml-auto pl-3 tabular-nums">{part.value}</dd>
              </div>
            ))}
          </dl>
        )
      }
    >
      <span
        role="img"
        aria-label={words}
        className={cn(
          "flex h-2 min-w-0 overflow-hidden rounded-full bg-muted",
          className,
        )}
      >
        {total > 0 &&
          parts.map((part) => (
            <span
              key={part.key}
              className="h-full not-last:border-r-2 not-last:border-card"
              style={{
                width: `${(part.value / total) * 100}%`,
                background: part.color,
              }}
            />
          ))}
      </span>
    </Tooltip>
  );
}

/** Tools a specific rule, a battery or the catch-all judges. */
export function coveredCount(counts: CoverageRuleCounts) {
  return counts.root + counts.battery + counts.catchAll;
}
