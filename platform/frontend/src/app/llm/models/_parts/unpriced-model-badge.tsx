import { TriangleAlert } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { formatPricePerMillion } from "@/lib/model-price-format";
import { formatThousands } from "@/lib/utils/format-thousands";

/**
 * Marks a model with no price of its own, inline next to its price. Its
 * requests are charged at the default estimate, which the price column would
 * otherwise show as if it were the model's real price.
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
  const explanation = estimate
    ? `No price is set for this model, so its requests are charged at a default estimate of ${estimate} per 1M tokens.`
    : "No price is set for this model, so its requests are recorded at $0.";
  const traffic =
    recentRequests === undefined
      ? null
      : `${formatThousands(recentRequests)} ${recentRequests === 1 ? "request" : "requests"} in 30 days.`;
  const label = estimate
    ? `Unpriced: charged at the default estimate of ${estimate} per 1M tokens`
    : "Unpriced: recorded at $0";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={traffic ? `${label}. ${traffic}` : label}
          className="inline-flex shrink-0 cursor-default items-center rounded-sm text-amber-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-500"
        >
          <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72 space-y-1">
        <p className="font-medium">Unpriced</p>
        <p>{`${explanation} Set its price to track costs accurately.`}</p>
        {traffic && <p>{traffic}</p>}
      </TooltipContent>
    </Tooltip>
  );
}
