import { BUDGET_PRESET_LABELS } from "@/app/llm/auto-routing/_parts/budget-presets";
import type { routerStatus } from "@/app/llm/auto-routing/_parts/router-status";
import type { ChipProps } from "@/components/kit/chip";
import { autoRouterLabel } from "@/lib/auto-router-name";
import type { AutoRouter } from "@/lib/auto-routing.query";
import { formatCurrency } from "@/lib/utils/format-currency";

type Usage = Pick<AutoRouter, "usage" | "virtualApiKeyIds">;

/**
 * Who runs on the router, as a phrase: "Organization default and 2 agents",
 * "1 virtual key", "Not used yet".
 */
export function usagePhrase({ usage, virtualApiKeyIds }: Usage): string {
  const keys = virtualApiKeyIds.length;
  const agents = usage.agentCount;
  const parts = [
    usage.organizationDefault ? "Organization default" : null,
    agents > 0 ? plural(agents, "agent") : null,
    keys > 0 ? plural(keys, "virtual key") : null,
  ].filter((part) => part !== null);
  return parts.length > 0 ? joinWords(parts) : "Not used yet";
}

/** The usage chip under a router's name: "Used by 2 agents and 1 virtual key". */
export function usageChip({ usage, virtualApiKeyIds }: Usage): string {
  const keys = virtualApiKeyIds.length;
  const agents = usage.agentCount;
  const users = [
    agents > 0 ? plural(agents, "agent") : null,
    keys > 0 ? plural(keys, "virtual key") : null,
  ].filter((part) => part !== null);
  if (usage.organizationDefault) {
    return users.length > 0
      ? `Organization default, also used by ${joinWords(users)}`
      : "Organization default";
  }
  return users.length > 0 ? `Used by ${joinWords(users)}` : "Not used yet";
}

/** What runs on the router, in a sentence, and how to put more on it. */
export function usageSentence({
  name,
  usage,
  virtualApiKeyIds,
}: Usage & Pick<AutoRouter, "name">): string {
  const label = autoRouterLabel(name);
  const agents = plural(usage.agentCount, "agent");
  const keyCount = virtualApiKeyIds.length;
  const keysCanCall =
    keyCount === 0
      ? ""
      : ` ${keyCount === 1 ? "1 virtual key has" : `${keyCount} virtual keys have`} it.`;
  if (usage.organizationDefault) {
    const base = `${label} is the organization default: every chat and agent without a model of its own runs on it.`;
    return usage.agentCount > 0
      ? `${base} ${agents} also ${usage.agentCount === 1 ? "has" : "have"} it set directly.${keysCanCall}`
      : `${base}${keysCanCall}`;
  }
  if (usage.agentCount > 0) {
    return `${agents} ${usage.agentCount === 1 ? "runs" : "run"} on ${label}.${keysCanCall} It is not the organization default.`;
  }
  return keyCount > 0
    ? `${keysCanCall.trim()} It is not the organization default.`
    : `Nothing runs on ${label} yet. Pick it for an agent or a chat, or make it the organization default.`;
}

/** The daily budget in a few words: "Balanced", "$50/day", "Not set". */
export function budgetLabel(
  router: Pick<AutoRouter, "budgetPreset" | "budgetUsdPerDay">,
): string {
  if (router.budgetPreset) return BUDGET_PRESET_LABELS[router.budgetPreset];
  return router.budgetUsdPerDay === null
    ? "Not set"
    : `${formatCurrency(router.budgetUsdPerDay)}/day`;
}

type StatusLabel = ReturnType<typeof routerStatus>;

/** Each status as a chip: its tone and dot, so the colour always has words. */
export const STATUS_CHIP: Record<
  StatusLabel,
  { tone: NonNullable<ChipProps["tone"]>; dot: true | "hollow" }
> = {
  Active: { tone: "success", dot: true },
  Evaluating: { tone: "info", dot: true },
  "Fit failed": { tone: "destructive", dot: true },
  "Needs setup": { tone: "warning", dot: true },
  Off: { tone: "neutral", dot: "hollow" },
};

/** The statuses in the order the filter lists them, with their URL values. */
export const STATUS_FILTERS: { value: string; label: StatusLabel }[] = [
  { value: "active", label: "Active" },
  { value: "evaluating", label: "Evaluating" },
  { value: "fit-failed", label: "Fit failed" },
  { value: "needs-setup", label: "Needs setup" },
  { value: "off", label: "Off" },
];

export function plural(value: number, noun: string): string {
  return `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;
}

/** "a", "a and b", "a, b and c". */
function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
