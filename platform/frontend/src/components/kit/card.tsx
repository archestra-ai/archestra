import type { ComponentProps, ReactNode } from "react";

import { Button } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * The white block with rounded corners every part of a page sits in. Static:
 * a border, no shadow. 16px inside.
 */
export function Card({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-kit
      data-slot="card"
      className={cn("group/card rounded-lg border bg-card p-4", className)}
      {...props}
    />
  );
}

/**
 * An action inside a `Card` that stays hidden until the card, or the section
 * around it (its heading too), is hovered or something in it has focus, so the card reads as facts first. Always shown
 * on touch screens, which have no hover.
 */
export const CARD_ACTION_CLASS =
  "opacity-0 transition-opacity group-focus-within/card:opacity-100 group-hover/card:opacity-100 group-focus-within/section:opacity-100 group-hover/section:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100";

/**
 * A section's facts at a glance, with one Edit on the right. Edit waits for
 * hover or focus, so the card reads as facts first; `revealEdit` shows it at
 * once, for a New page where you should see what you can change.
 */
export function FactCard({
  children,
  onEdit,
  revealEdit = false,
}: {
  children: ReactNode;
  onEdit: () => void;
  revealEdit?: boolean;
}) {
  return (
    <Card className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-1 text-sm text-muted-foreground">
        {children}
      </div>
      <Button
        type="button"
        className={cn("shrink-0", !revealEdit && CARD_ACTION_CLASS)}
        onClick={onEdit}
      >
        Edit
      </Button>
    </Card>
  );
}

/**
 * A fact card opened for editing: the fields, then Cancel, which puts the
 * saved values back and returns to the facts. Saving is the page's save bar.
 */
export function EditCard({
  children,
  onCancel,
}: {
  children: ReactNode;
  onCancel: () => void;
}) {
  return (
    <Card>
      {children}
      <div className="mt-4 flex justify-end">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}
