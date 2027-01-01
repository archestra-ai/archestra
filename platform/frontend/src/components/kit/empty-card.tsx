import type { LucideIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";

/**
 * A list with nothing in it yet: a solid card with an icon, a title, one
 * sentence, the main action and at most one secondary action.
 */
export function EmptyCard({
  icon: Icon,
  title,
  description,
  action,
  secondaryAction,
}: {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  title: string;
  description: string;
  action?: ReactNode;
  secondaryAction?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-6 rounded-lg border bg-card p-12 text-center">
      <div className="flex max-w-md flex-col items-center gap-2">
        <span className="mb-2 flex size-10 items-center justify-center rounded-lg bg-muted text-foreground">
          <Icon aria-hidden className="size-5" />
        </span>
        <p className="text-base font-medium text-strong">{title}</p>
        <p className="text-sm/relaxed text-muted-foreground">{description}</p>
      </div>
      {(action || secondaryAction) && (
        <div className="flex items-center gap-2">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
