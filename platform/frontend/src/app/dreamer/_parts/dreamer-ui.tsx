import type { ReactNode } from "react";
import Link from "@/components/link";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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

/**
 * The people and the repos an item comes from, as one row of chips: names
 * first, then repos in mono. Nothing when there are none.
 */
export function SourceChips({
  people = [],
  repos,
}: {
  people?: string[];
  repos: string[];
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

/**
 * A detail page's facts, one per row: a label with a hint, then its value.
 * Labels share one width, so a fact in the title row (HeaderFact) lines up
 * with these.
 */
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
 * The first fact, in the page's title row beside the back arrow. The rest go
 * in a FactList in the description, indented to line up under it.
 */
export function HeaderFact({
  label,
  hint,
  children,
}: {
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <span className="flex min-h-7 items-center text-sm font-normal tracking-normal sm:min-h-8">
      <span className="w-20 shrink-0">
        <FactLabel label={label} hint={hint} />
      </span>
      <span>{children}</span>
    </span>
  );
}

/** How far a FactList under a HeaderFact is indented: the back arrow's width. */
export const FACTS_UNDER_BACK_LINK = "pl-9 sm:pl-10";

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

// === internal ===

/** A fact's name, dotted to say it has a hint, which hover or focus shows. */
function FactLabel({ label, hint }: { label: string; hint: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the hint must open from the keyboard too
          tabIndex={0}
          className="cursor-help text-muted-foreground underline decoration-dotted underline-offset-4"
        >
          {label}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{hint}</TooltipContent>
    </Tooltip>
  );
}
