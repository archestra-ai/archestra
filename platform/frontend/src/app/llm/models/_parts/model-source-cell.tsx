import type { ResourceVisibilityScope } from "@archestra/shared";
import { ArrowLeftRight, KeyRound, Server } from "lucide-react";
import { scopeLabel } from "@/components/scope-vocabulary";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import type { LinkedApiKey } from "@/lib/llm-models.query";
import {
  OBSERVED_MODEL_SOURCE_DESCRIPTION,
  OBSERVED_MODEL_SOURCE_LABEL,
} from "../models-page-utils";

const TRIGGER_CLASS =
  "inline-flex max-w-full cursor-default items-center gap-1 rounded-sm text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Where a model comes from, on one line: the first provider key it is listed
 * under (with a count of any others), or that it was only seen in requests.
 * The full list of keys and what each one is lives in the tooltip.
 */
export function ModelSourceCell({
  apiKeys,
  discoveredViaLlmProxy,
}: {
  apiKeys: readonly LinkedApiKey[];
  discoveredViaLlmProxy: boolean;
}) {
  if (apiKeys.length === 0) {
    if (!discoveredViaLlmProxy) {
      return <span className="text-sm text-muted-foreground">-</span>;
    }
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <UnstyledButton
            aria-label={`${OBSERVED_MODEL_SOURCE_LABEL}. ${OBSERVED_MODEL_SOURCE_DESCRIPTION}`}
            className={`${TRIGGER_CLASS} text-muted-foreground`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="truncate">Observed</span>
          </UnstyledButton>
        </TooltipTrigger>
        <TooltipContent className="max-w-72 space-y-1">
          <p className="font-medium">{OBSERVED_MODEL_SOURCE_LABEL}</p>
          <p>{OBSERVED_MODEL_SOURCE_DESCRIPTION}</p>
        </TooltipContent>
      </Tooltip>
    );
  }

  const [first, ...others] = apiKeys;
  const Icon = first.isSystem ? Server : KeyRound;
  const names = apiKeys.map((key) => key.name).join(", ");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={`Source: ${names}`}
          className={TRIGGER_CLASS}
        >
          <Icon
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="truncate">{first.name}</span>
          {others.length > 0 && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              +{others.length}
            </span>
          )}
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72 space-y-1">
        <p className="font-medium">
          {apiKeys.length === 1
            ? "Listed under 1 provider key"
            : `Listed under ${apiKeys.length} provider keys`}
        </p>
        <ul className="space-y-0.5">
          {apiKeys.map((key) => (
            <li key={key.id} className="flex items-baseline gap-2">
              <span className="min-w-0 break-words">{key.name}</span>
              <span className="ml-auto shrink-0 opacity-70">
                {keyKindLabel(key)}
              </span>
            </li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

function keyKindLabel(key: LinkedApiKey): string {
  if (key.isSystem) return "System";
  return isVisibilityScope(key.scope) ? scopeLabel(key.scope) : key.scope;
}

function isVisibilityScope(scope: string): scope is ResourceVisibilityScope {
  return scope === "personal" || scope === "team" || scope === "org";
}
