import { CheckCircle2, Circle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils/tailwind";

/**
 * One step of a provider's Setup section: whether it is done, what it is, the
 * button that does it, and below a rule its details (saved values, a form).
 */
export function SetupStep({
  title,
  description,
  done,
  ctaLabel,
  ctaDisabled,
  onAction,
  doneActionLabel,
  onDoneAction,
  secondaryDoneAction,
  children,
}: {
  title: string;
  description?: string;
  done: boolean;
  ctaLabel?: string;
  /** The step cannot be started yet, e.g. an earlier step comes first. */
  ctaDisabled?: boolean;
  onAction?: () => void;
  doneActionLabel?: string;
  onDoneAction?: () => void;
  /** Extra action shown beside the done action (e.g. "Unlink" next to "Relink"). */
  secondaryDoneAction?: { label: string; onClick: () => void };
  children?: React.ReactNode;
}) {
  // Beside the title where there is room. On a phone the title keeps the full
  // width and the buttons go under it, in line with its text.
  const hasAction =
    (done && (secondaryDoneAction || onDoneAction)) || (!done && ctaLabel);
  const actions = hasAction ? (
    <div className="flex shrink-0 flex-wrap items-center gap-2 pl-9 sm:pl-0">
      {done && secondaryDoneAction && (
        <Button
          variant="outline"
          onClick={secondaryDoneAction.onClick}
          size="sm"
          className="text-xs"
        >
          {secondaryDoneAction.label}
        </Button>
      )}
      {done && onDoneAction ? (
        <Button variant="outline" onClick={onDoneAction} size="sm">
          {doneActionLabel}
        </Button>
      ) : !done && onAction && ctaLabel ? (
        <Button
          variant="outline"
          onClick={onAction}
          size="sm"
          disabled={ctaDisabled}
        >
          {ctaLabel}
        </Button>
      ) : !done ? (
        <span className="text-muted-foreground text-sm">{ctaLabel}</span>
      ) : null}
    </div>
  ) : null;

  return (
    <Card className="py-3 gap-0">
      <CardHeader className="px-4 gap-0">
        <div
          className={cn(
            "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
            children && description && "pb-2 border-b",
          )}
        >
          <CardTitle>
            <div className="flex gap-4">
              {done ? (
                <CheckCircle2 className="size-5 shrink-0 text-green-500" />
              ) : (
                <Circle className="text-muted-foreground size-5 shrink-0" />
              )}
              <div className="flex flex-col gap-1">
                <div className="font-medium text-sm">{title}</div>
                {description && (
                  <div className="text-muted-foreground text-xs font-normal">
                    {description}
                  </div>
                )}
              </div>
            </div>
          </CardTitle>
          {actions}
        </div>
      </CardHeader>
      {children && (
        <CardContent className="text-xs text-muted-foreground px-4 mt-2">
          {children}
        </CardContent>
      )}
    </Card>
  );
}
