import { TrendingUp } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { formatPricePerMillion } from "@/lib/model-price-format";
import { formatThousands } from "@/lib/utils/format-thousands";

type TieredModel = {
  longContextThreshold: number | null;
  longContextPricePerMillionInput: string | null;
  longContextPricePerMillionOutput: string | null;
  syncedLongContextPricing: {
    threshold: number;
    pricePerMillionInput: string;
    pricePerMillionOutput: string;
  } | null;
};

/**
 * Marks a model whose long prompts are charged at a higher tier, inline next
 * to its price. The threshold and the tier's prices are in the tooltip.
 */
export function PriceTierMarker({ model }: { model: TieredModel }) {
  const custom = model.longContextThreshold !== null;
  const synced = model.syncedLongContextPricing;
  const threshold = model.longContextThreshold ?? synced?.threshold;
  if (threshold == null) return null;
  // A custom tier leaves a price empty to keep the synced one.
  const input =
    model.longContextPricePerMillionInput ?? synced?.pricePerMillionInput;
  const output =
    model.longContextPricePerMillionOutput ?? synced?.pricePerMillionOutput;
  const title = `${custom ? "Custom" : "Synced"} tier above ${formatThousands(threshold)} tokens`;
  const prices =
    input != null && output != null
      ? `Prompts over ${formatThousands(threshold)} tokens are charged $${formatPricePerMillion(input)} / $${formatPricePerMillion(output)} per 1M tokens.`
      : null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={prices ? `${title}. ${prices}` : title}
          className="inline-flex shrink-0 cursor-default items-center rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <TrendingUp className="h-3.5 w-3.5" aria-hidden />
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72 space-y-1">
        <p className="font-medium">{title}</p>
        {prices && <p>{prices}</p>}
      </TooltipContent>
    </Tooltip>
  );
}
