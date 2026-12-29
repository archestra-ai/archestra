import type { ReactNode } from "react";
import Link from "@/components/link";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils/tailwind";
import type { NocturneLabel } from "./nocturne.query";

/** A part of a proposal's page, under its name. */
export function ProposalSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** A part of a detail page, under its small uppercase name. */
export function NocturneSection({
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
export function NocturneCard({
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

/** People, then repos in mono, as one row of chips. */
export function SourceChips({
  people = [],
  repos = [],
}: {
  people?: string[];
  repos?: string[];
}) {
  if (people.length === 0 && repos.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {people.map((name) => (
        <span
          key={name}
          className="inline-block max-w-full truncate rounded bg-muted px-1.5 py-0.5 align-middle text-xs text-foreground"
        >
          {name}
        </span>
      ))}
      {repos.map((repo) => (
        <MonoChip key={repo}>{repo}</MonoChip>
      ))}
    </div>
  );
}

/** A detail page's facts, one per row: a label with a hint, then its value. */
export function FactList({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-y-2 text-sm text-foreground">
      {children}
    </dl>
  );
}

/** One row of a FactList. */
export function Fact({
  label,
  hint,
  children,
}: {
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <dt>
        <FactLabel label={label} hint={hint} />
      </dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/**
 * Two lines in a table cell: the name in bold, a muted line below it. With
 * `href` the name is a link, so the browser offers to open it in a new tab.
 */
export function TitleCell({
  title,
  subtitle,
  href,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  href?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {href ? (
        <Link
          href={href}
          // The row opens the item on click too; let the link do it alone.
          onClick={(event) => event.stopPropagation()}
          className="truncate font-medium underline-offset-4 hover:underline"
        >
          {title}
        </Link>
      ) : (
        <span className="truncate font-medium">{title}</span>
      )}
      {subtitle && (
        <span className="truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
      )}
    </div>
  );
}

/** Good with a green dot, Bad in red with a red dot, or "Not rated". */
export function RatingCell({ label }: { label: NocturneLabel | null }) {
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

// === internal ===

/** A fact's name; hover or focus shows its hint. */
function FactLabel({ label, hint }: { label: string; hint: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the hint must open from the keyboard too
          tabIndex={0}
          className="cursor-help text-muted-foreground"
        >
          {label}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{hint}</TooltipContent>
    </Tooltip>
  );
}
