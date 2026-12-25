import { CheckCircle2, Circle } from "lucide-react";
import { Button as KitButton } from "@/components/kit/button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils/tailwind";
import { useChannelVariant } from "./channel-variant.context";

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
  const variant = useChannelVariant();
  if (variant === "kit") {
    return (
      <KitSetupStep
        title={title}
        description={description}
        done={done}
        ctaLabel={ctaLabel}
        ctaDisabled={ctaDisabled}
        onAction={onAction}
        doneActionLabel={doneActionLabel}
        onDoneAction={onDoneAction}
        secondaryDoneAction={secondaryDoneAction}
      >
        {children}
      </KitSetupStep>
    );
  }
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

/**
 * A step as a row of the Setup card on `/next`: done or not, what it is, its
 * one button on the right, and its details (saved values, a form) under it.
 */
function KitSetupStep({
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
}: Omit<Parameters<typeof SetupStep>[0], "children"> & {
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        {done ? (
          <CheckCircle2
            aria-label="Done"
            className="size-4 shrink-0 text-success"
          />
        ) : (
          <Circle
            aria-label="Not done"
            className="size-4 shrink-0 text-muted-foreground"
          />
        )}
        <div className="min-w-0 flex-1 basis-48">
          <p className="font-medium text-strong">{title}</p>
          {description && (
            <p className="text-xs text-muted-foreground">{description}</p>
          )}
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
          {done && secondaryDoneAction && (
            <KitButton
              variant="ghost"
              size="sm"
              onClick={secondaryDoneAction.onClick}
            >
              {secondaryDoneAction.label}
            </KitButton>
          )}
          {done && onDoneAction ? (
            <KitButton variant="secondary" size="sm" onClick={onDoneAction}>
              {doneActionLabel}
            </KitButton>
          ) : !done && onAction && ctaLabel ? (
            <KitButton
              variant="secondary"
              size="sm"
              onClick={onAction}
              disabled={ctaDisabled}
            >
              {ctaLabel}
            </KitButton>
          ) : !done && ctaLabel ? (
            <span className="text-sm text-muted-foreground">{ctaLabel}</span>
          ) : null}
        </div>
      </div>
      {children && (
        <div className="pl-7 text-xs text-muted-foreground">{children}</div>
      )}
    </div>
  );
}
