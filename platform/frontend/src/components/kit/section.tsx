import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * One part of a record's page. A section most people leave at its default is
 * a single line until it is opened: its name, the default in grey ("Only
 * you"), and the action that opens it ("Add access"). Opened, it shows its
 * fields below the name. Sections stand 16px apart while closed and 48px
 * apart once open, which `SectionStack` takes care of.
 */
export function Section({
  title,
  summary,
  action,
  open = true,
  onOpen,
  children,
}: {
  title: string;
  /** The value in grey beside the name, while closed or always. */
  summary?: ReactNode;
  /** The text action that opens the section ("Set spend cap"). */
  action?: string;
  /** Closed sections show only their one line. */
  open?: boolean;
  onOpen?: () => void;
  children?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      data-open={open || undefined}
      className="group/section space-y-3"
    >
      <div className="flex min-h-8 items-center justify-between gap-4">
        <div className="flex min-w-0 items-baseline gap-3">
          <h2 className="text-base font-semibold leading-6">{title}</h2>
          {summary && (
            <span className="truncate text-sm text-muted-foreground">
              {summary}
            </span>
          )}
        </div>
        {!open && action && onOpen && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-mr-2 shrink-0 font-normal text-muted-foreground"
            onClick={onOpen}
          >
            {action}
          </Button>
        )}
      </div>
      {open && children}
    </section>
  );
}

/**
 * The column of sections on a record's page: 16px between closed sections,
 * 48px around an open one, so the one-liners read as a list and an open
 * section reads as a block of its own.
 */
export function SectionStack({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col [&>*+*]:mt-4 [&>[data-open]+*]:mt-12 [&>*+[data-open]]:mt-12">
      {children}
    </div>
  );
}
