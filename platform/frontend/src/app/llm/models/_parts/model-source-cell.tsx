import type { ResourceVisibilityScope } from "@archestra/shared";
import { ArrowLeftRight, Info, KeyRound, Server } from "lucide-react";
import { scopeLabel } from "@/components/scope-vocabulary";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import type { LinkedApiKey } from "@/lib/llm-models.query";

type ModelSource = {
  apiKeys: readonly LinkedApiKey[];
  discoveredViaLlmProxy: boolean;
};

const OBSERVED_DESCRIPTION =
  "Seen in requests; no configured key lists this model.";

const FOCUS_RING =
  "rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Where a model comes from, on one line: the first provider key it is listed
 * under (with a count of any others), or that it was only seen in requests.
 * The full list of keys and what each one is lives in the tooltip.
 */
export function ModelSourceCell({
  apiKeys,
  discoveredViaLlmProxy,
}: ModelSource) {
  if (apiKeys.length === 0) {
    if (!discoveredViaLlmProxy) {
      return <span className="text-sm text-muted-foreground">-</span>;
    }
    return (
      <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
        <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Observed</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <UnstyledButton
              aria-label={sourceLabel({ apiKeys, discoveredViaLlmProxy })}
              className={`inline-flex shrink-0 cursor-default ${FOCUS_RING}`}
            >
              <Info className="h-3.5 w-3.5" aria-hidden />
            </UnstyledButton>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">
            <p>{OBSERVED_DESCRIPTION}</p>
          </TooltipContent>
        </Tooltip>
      </span>
    );
  }

  const [first, ...others] = apiKeys;
  const Icon = first.isSystem ? Server : KeyRound;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={sourceLabel({ apiKeys, discoveredViaLlmProxy })}
          className={`inline-flex max-w-full cursor-default items-center gap-1 text-sm ${FOCUS_RING}`}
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
        <KeyList apiKeys={apiKeys} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The source as a single icon, for beside the model ID when the table is too
 * narrow for the Source column. Same tooltip as the column.
 */
export function ModelSourceIcon({
  apiKeys,
  discoveredViaLlmProxy,
}: ModelSource) {
  if (apiKeys.length === 0 && !discoveredViaLlmProxy) return null;
  const Icon =
    apiKeys.length === 0
      ? ArrowLeftRight
      : apiKeys[0].isSystem
        ? Server
        : KeyRound;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={sourceLabel({ apiKeys, discoveredViaLlmProxy })}
          className={`inline-flex shrink-0 cursor-default text-muted-foreground ${FOCUS_RING}`}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72 space-y-1">
        {apiKeys.length === 0 ? (
          <p>{OBSERVED_DESCRIPTION}</p>
        ) : (
          <KeyList apiKeys={apiKeys} />
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function KeyList({ apiKeys }: { apiKeys: readonly LinkedApiKey[] }) {
  return (
    <>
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
    </>
  );
}

function sourceLabel({ apiKeys, discoveredViaLlmProxy }: ModelSource): string {
  if (apiKeys.length > 0) {
    return `Source: ${apiKeys.map((key) => key.name).join(", ")}`;
  }
  return discoveredViaLlmProxy
    ? `Source: observed in requests. ${OBSERVED_DESCRIPTION}`
    : "Source: none";
}

function keyKindLabel(key: LinkedApiKey): string {
  if (key.isSystem) return "System";
  return isVisibilityScope(key.scope) ? scopeLabel(key.scope) : key.scope;
}

function isVisibilityScope(scope: string): scope is ResourceVisibilityScope {
  return scope === "personal" || scope === "team" || scope === "org";
}
