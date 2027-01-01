import type { ReactNode } from "react";
import { Card, FactCard } from "@/components/kit/card";
import { STACKED_HOVER_BAND_CLASS } from "@/components/kit/hover-band";
import { RowList, RowListAdd } from "@/components/kit/row-list";
import { cn } from "@/lib/utils/tailwind";

/**
 * One part of a record's page: its name, then a white card. A section most
 * people leave at its default stays closed. A closed list is just its add
 * row ("+ Add label"), which already says it is empty. A closed fact card
 * is its summary (`summary`), which brings its own button ("Edit"). Opened,
 * its content brings its own card (`Card`, or a component that draws one):
 * the section never adds one, so there is never a card inside a card. The
 * page reads as a column of blocks, 32px apart (`SectionStack`), where the
 * margins on both sides of a section show its controls too.
 */
export function Section({
  title,
  aside,
  description,
  summary,
  action,
  open = true,
  onOpen,
  onEdit,
  revealEdit,
  error,
  children,
}: {
  title: string;
  /** Small things beside the name: a status chip, a lock. */
  aside?: ReactNode;
  /** One sentence under the name, for a section that needs it (Connect). */
  description?: ReactNode;
  /** What a closed fact card says (no `action`): the facts, in words. */
  summary?: ReactNode;
  /** A closed list's add row, which opens the section ("Add label"). */
  action?: string;
  /** Closed sections show their summary card only. */
  open?: boolean;
  onOpen?: () => void;
  /** Makes the closed summary a `FactCard` with Edit, which calls this. */
  onEdit?: () => void;
  /** Shows Edit at once instead of on hover (New pages). */
  revealEdit?: boolean;
  /** Why the page cannot be saved as this section stands, under its name. */
  error?: string | null;
  /** The open section's content. It brings its own card (`Card`, or a
   *  component that draws one); the section adds none. */
  children?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn("group/section space-y-3", STACKED_HOVER_BAND_CLASS)}
    >
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SectionTitle>{title}</SectionTitle>
          {aside}
        </div>
        {description && (
          <div className="text-sm text-muted-foreground">{description}</div>
        )}
      </div>
      {error && (
        <p role="alert" data-field-error className="text-xs text-danger">
          {error}
        </p>
      )}
      {open ? (
        children
      ) : action && onOpen ? (
        // An empty list is just its add row: "+ Add label" already says
        // there are none, so no "No labels" line above it.
        <RowList add={<RowListAdd onClick={onOpen}>{action}</RowListAdd>} />
      ) : onEdit ? (
        <FactCard onEdit={onEdit} revealEdit={revealEdit}>
          {summary}
        </FactCard>
      ) : (
        <Card>
          <div className="text-sm text-muted-foreground">{summary}</div>
        </Card>
      )}
    </section>
  );
}

/**
 * A section's name on its own, for a part of a page that is not a `Section`:
 * a list with buttons or a link beside its name.
 */
export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h2
      data-kit
      data-slot="section-title"
      className="text-base leading-6 font-medium text-strong"
    >
      {children}
    </h2>
  );
}

/** The column of sections on a record's page, 32px apart. */
export function SectionStack({ children }: { children: ReactNode }) {
  return (
    <div data-kit data-slot="section-stack" className="flex flex-col gap-8">
      {children}
    </div>
  );
}
