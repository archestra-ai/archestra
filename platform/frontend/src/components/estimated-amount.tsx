import type * as React from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";

/**
 * A spend amount, marked as approximate when it includes estimated charges:
 * a request used tokens its model has no price for, so that part of the
 * charge was estimated. The mark is the amount itself ("≈$12.30", dotted
 * underline) so it costs no extra line or width beyond one character.
 */
export function EstimatedAmount({
  amount,
  estimated,
  className,
}: {
  /** The formatted amount, e.g. "$2,135.58". */
  amount: string;
  estimated: boolean;
  className?: string;
}): React.ReactElement {
  if (!estimated) return <span className={className}>{amount}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={`About ${amount}, includes estimated costs for models without a price`}
          className={cn(
            "cursor-help rounded-sm underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          {`≈${amount}`}
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72 space-y-1">
        <p className="font-medium">Includes estimates</p>
        <p>
          Some requests used models without a price, so their cost is estimated.
          Set prices on the Models page, then recompute past costs.
        </p>
      </TooltipContent>
    </Tooltip>
  );
}
