import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatPricePerMillion } from "@/lib/model-price-format";
import { formatThousands } from "@/lib/utils/format-thousands";

/**
 * Marks a model with no price of its own. Its requests are charged at the
 * default estimate, which the price column would otherwise show as if it were
 * the model's real price.
 */
export function UnpricedModelBadge({
  pricePerMillionInput,
  pricePerMillionOutput,
  recentRequests,
}: {
  pricePerMillionInput: string | null;
  pricePerMillionOutput: string | null;
  /** Requests in the recent window, shown when the page filters by traffic. */
  recentRequests?: number;
}) {
  const estimate =
    pricePerMillionInput !== null && pricePerMillionOutput !== null
      ? `$${formatPricePerMillion(pricePerMillionInput)} / $${formatPricePerMillion(pricePerMillionOutput)}`
      : null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant="outline"
            className="cursor-default text-xs font-normal"
            tabIndex={0}
          >
            Unpriced
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-72">
          {estimate ? (
            <span>
              {`No price is set for this model, so its requests are charged at a default estimate of ${estimate} per 1M tokens. Set its price to track costs accurately.`}
            </span>
          ) : (
            <span>
              No price is set for this model, so its requests are recorded at
              $0. Set its price to track costs accurately.
            </span>
          )}
        </TooltipContent>
      </Tooltip>
      {recentRequests !== undefined && (
        <span className="text-xs text-muted-foreground">
          {`${formatThousands(recentRequests)} ${recentRequests === 1 ? "request" : "requests"} in 30 days`}
        </span>
      )}
    </div>
  );
}
