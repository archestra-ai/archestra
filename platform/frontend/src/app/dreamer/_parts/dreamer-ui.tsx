import type { ReactNode } from "react";
import { cn } from "@/lib/utils/tailwind";
import type { DreamerLabel } from "./dreamer.query";

/** A part of a detail page, under its small uppercase name. */
export function DreamerSection({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </h2>
      {children}
    </section>
  );
}

/** A white bordered card a detail section holds. */
export function DreamerCard({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("rounded-lg border bg-card", className)}>{children}</div>
  );
}

/** A path, a skill or a repo, in a small mono chip. */
export function MonoChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block max-w-full truncate rounded bg-muted px-1.5 py-0.5 align-middle font-mono text-xs">
      {children}
    </span>
  );
}

/** Two lines in a table cell: the name in bold, a muted line below it. */
export function TitleCell({
  title,
  subtitle,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate font-medium">{title}</span>
      {subtitle && (
        <span className="truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
      )}
    </div>
  );
}

/** Good with a green dot, Bad in red with a red dot, or "Not rated". */
export function RatingCell({ label }: { label: DreamerLabel | null }) {
  if (!label) {
    return <span className="text-muted-foreground">Not rated</span>;
  }
  const bad = label.label === "bad";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5",
        bad && "text-destructive",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-2 rounded-full",
          bad ? "bg-destructive" : "bg-green-600",
        )}
      />
      <span>{bad ? "Bad" : "Good"}</span>
    </span>
  );
}
