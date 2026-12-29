import { cn } from "@/lib/utils/tailwind";

/**
 * How far a task has got toward done (sessions toward a first plan). A 4px
 * bar in the strong text colour on a muted track; it is not a status, so it
 * takes no green. Give it a name, or put the words beside it.
 */
function Progress({
  value,
  max = 100,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: {
  value: number;
  max?: number;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  const percent = clampPercent((value / (max || 1)) * 100);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-kit
      data-slot="progress"
      className={cn(
        "h-1 w-full overflow-hidden rounded-full bg-muted",
        className,
      )}
    >
      <div
        className="h-full rounded-full bg-strong transition-[width] motion-reduce:transition-none"
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

/**
 * A share of a whole, such as a member's share of a pool's traffic: the
 * percent in body type with a thin bar under it, or beside it with
 * `inline`. The value is 0 to 100. Screen readers hear the words; the bar
 * is decoration.
 */
function Meter({
  value,
  label,
  inline = false,
  className,
}: {
  value: number;
  /** The words for the value; "75%" by default. */
  label?: string;
  inline?: boolean;
  className?: string;
}) {
  const percent = clampPercent(value);
  const text = label ?? `${Math.round(percent)}%`;
  return (
    <div
      data-kit
      data-slot="meter"
      className={cn(
        "flex min-w-0",
        inline ? "items-center gap-2" : "flex-col gap-1",
        className,
      )}
    >
      <span className="text-sm tabular-nums">{text}</span>
      <span
        aria-hidden
        className={cn(
          "block h-1 overflow-hidden rounded-full bg-muted",
          inline ? "w-12" : "w-full",
        )}
      >
        <span
          className="block h-full rounded-full bg-muted-foreground"
          style={{ width: `${percent}%` }}
        />
      </span>
    </div>
  );
}

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export { Meter, Progress };
