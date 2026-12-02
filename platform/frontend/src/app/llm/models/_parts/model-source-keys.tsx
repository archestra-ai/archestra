import { Server } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { LinkedApiKey } from "@/lib/llm-models.query";

/**
 * The provider keys a model is served through, in the models list's Source
 * column.
 *
 * A model that many keys of one provider serve (a shared server with a key
 * per person) used to stack one chip per key and stretch its row to several
 * hundred pixels, so two rows filled the screen. The column now shows the
 * first keys and folds the rest into one "+N more" chip that names them on
 * hover or focus. A single extra key is shown rather than folded: "+1 more"
 * takes the room the key itself would.
 */
export function ModelSourceKeys({ apiKeys }: { apiKeys: LinkedApiKey[] }) {
  const shown =
    apiKeys.length > MAX_KEYS_SHOWN + 1
      ? apiKeys.slice(0, MAX_KEYS_SHOWN)
      : apiKeys;
  const folded = apiKeys.slice(shown.length);
  const named = folded.slice(0, MAX_KEYS_NAMED);

  return (
    <div className="flex flex-wrap gap-1">
      {shown.map((apiKey) => (
        <Badge
          key={apiKey.id}
          variant={apiKey.isSystem ? "secondary" : "outline"}
          className="text-xs gap-1 max-w-full"
        >
          {apiKey.isSystem && <Server className="h-3 w-3 shrink-0" />}
          <span className="truncate">{apiKey.name}</span>
        </Badge>
      ))}
      {folded.length > 0 && (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge
                variant="outline"
                className="text-xs text-muted-foreground"
                tabIndex={0}
              >
                <span>{`+${folded.length} more`}</span>
              </Badge>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              <ul className="space-y-0.5">
                {named.map((apiKey) => (
                  <li key={apiKey.id} className="truncate">
                    {apiKey.name}
                  </li>
                ))}
                {folded.length > named.length && (
                  <li>{`and ${folded.length - named.length} more`}</li>
                )}
              </ul>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </div>
  );
}

/** Keys shown as chips before the rest fold into "+N more". */
const MAX_KEYS_SHOWN = 2;
/** Names listed in the tooltip before it, too, says "and N more". */
const MAX_KEYS_NAMED = 15;
