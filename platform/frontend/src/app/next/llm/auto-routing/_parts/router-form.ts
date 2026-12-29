import {
  modelLacksChatCompletions,
  modelRequiresResponsesApi,
} from "@archestra/shared";
import {
  BUDGET_PRESET_LABELS,
  type BudgetPreset,
} from "@/app/llm/auto-routing/_parts/budget-presets";
import {
  MAX_BUDGET,
  MIN_BUDGET,
} from "@/app/llm/auto-routing/_parts/budget-scale";
import { TIER_NAMES, type TierName } from "@/app/llm/auto-routing/_parts/tiers";
import {
  AUTO_ROUTER_NAME,
  AUTO_ROUTER_NAME_PREFIX,
} from "@/lib/auto-router-name";
import type {
  AutoRouter,
  AutoRouterCreate,
  AutoRouterUpdate,
} from "@/lib/auto-routing.query";

// The auto router's form, as the old Configure dialog had it
// (app/llm/auto-routing/_parts/configure-dialog.tsx), for the page that edits
// a router in place. The rules and request bodies are the same.

export type TierValue = { providerApiKeyId: string; modelId: string };
export type BudgetMode = BudgetPreset | "custom";
export type DecisionValue = { apiKeyId: string; model: string };

/** Everything the page edits about one router. */
export type RouterDraft = {
  /** What follows `auto:`; empty for the router named `auto`. */
  nameSuffix: string;
  decision: DecisionValue;
  budgetMode: BudgetMode;
  budgetUsdPerDay: string;
  learnFromPastSessions: boolean;
  expectedTrafficFactor: string;
  tiers: Record<TierName, TierValue>;
};

/** The section names the save bar lists, in page order. */
export type RouterSectionName =
  | "Name"
  | "Models"
  | "Budget"
  | "Learning"
  | "Decision model";

export const BUDGET_MODES: {
  value: BudgetMode;
  label: string;
  hint: string;
}[] = [
  {
    value: "cost_efficient",
    label: BUDGET_PRESET_LABELS.cost_efficient,
    hint: "Mostly the fast model, sized to your traffic on every refit.",
  },
  {
    value: "balanced",
    label: BUDGET_PRESET_LABELS.balanced,
    hint: "A mix of all three models, sized to your traffic on every refit.",
  },
  {
    value: "intelligence",
    label: BUDGET_PRESET_LABELS.intelligence,
    hint: "Mostly the smart model, sized to your traffic on every refit.",
  },
  {
    value: "custom",
    label: "Custom",
    hint: "The router spends up to this much a day, sending the sessions that benefit most to the bigger models.",
  },
];

export const TIER_HINTS: Record<TierName, string> = {
  fast: "Short, simple sessions",
  normal: "Most sessions, and every session until the first plan",
  smart: "The hardest sessions",
};

/** The key a router scores with when none is picked: the organization's own. */
export const DEFAULT_DECISION_KEY = "default";

const NAME_SUFFIX_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_TRAFFIC_FACTOR = 100;

/** The saved router as a draft, or a new router's defaults. */
export function toDraft({
  router,
  defaultDecisionModel,
}: {
  router: AutoRouter | null;
  defaultDecisionModel: string;
}): RouterDraft {
  const tier = (name: TierName): TierValue => ({
    providerApiKeyId: router?.tiers[name]?.apiKey.id ?? "",
    modelId: router?.tiers[name]?.id ?? "",
  });
  return {
    nameSuffix: router?.name.startsWith(AUTO_ROUTER_NAME_PREFIX)
      ? router.name.slice(AUTO_ROUTER_NAME_PREFIX.length)
      : "",
    // Nothing chosen yet starts on Balanced.
    budgetMode:
      router?.budgetPreset ??
      (router?.budgetUsdPerDay == null ? "balanced" : "custom"),
    budgetUsdPerDay: router?.budgetUsdPerDay?.toString() ?? "",
    learnFromPastSessions: router?.learnFromPastSessions ?? true,
    expectedTrafficFactor: (router?.expectedTrafficFactor ?? 1).toString(),
    tiers: { fast: tier("fast"), normal: tier("normal"), smart: tier("smart") },
    // A router without a key of its own asks Jev on the organization's key.
    decision: {
      apiKeyId: router?.decisionModel.apiKeyId ?? DEFAULT_DECISION_KEY,
      model: router?.decisionModel.model ?? defaultDecisionModel,
    },
  };
}

/** The model name clients request: `auto`, or `auto:` and the suffix. */
export function toName(suffix: string): string {
  const trimmed = suffix.trim();
  return trimmed ? `${AUTO_ROUTER_NAME_PREFIX}${trimmed}` : AUTO_ROUTER_NAME;
}

export function validateName({
  suffix,
  savedName,
  otherNames,
}: {
  suffix: string;
  /** The saved router's name; null while creating. */
  savedName: string | null;
  /** The other routers' names, which this one may not repeat. */
  otherNames: string[];
}): string | null {
  const trimmed = suffix.trim();
  if (trimmed && !NAME_SUFFIX_PATTERN.test(trimmed)) {
    return "Use lowercase letters, numbers, dots, dashes and underscores in the name.";
  }
  const name = toName(suffix);
  if (name !== savedName && otherNames.includes(name)) {
    return trimmed
      ? `Another router is already named ${name}.`
      : "Give the router a name.";
  }
  return null;
}

export function validateBudget(value: string): string | null {
  if (!value.trim()) return "Set a daily budget.";
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < MIN_BUDGET || parsed > MAX_BUDGET) {
    return `Enter a budget between ${MIN_BUDGET} and ${MAX_BUDGET.toLocaleString("en-US")}.`;
  }
  return null;
}

export function validateFactor(value: string): string | null {
  const parsed = Number(value);
  if (
    !value.trim() ||
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > MAX_TRAFFIC_FACTOR
  ) {
    return `Enter an expected traffic multiple above 0 and up to ${MAX_TRAFFIC_FACTOR}.`;
  }
  return null;
}

/** Whether any tier's key or model differs from the saved one. */
export function tiersChanged(draft: RouterDraft, saved: RouterDraft): boolean {
  return TIER_NAMES.some(
    (tier) =>
      draft.tiers[tier].providerApiKeyId !==
        saved.tiers[tier].providerApiKeyId ||
      draft.tiers[tier].modelId !== saved.tiers[tier].modelId,
  );
}

/** The first tier without both a key and a model, if any. */
export function missingTier(draft: RouterDraft): TierName | undefined {
  return TIER_NAMES.find(
    (tier) => !draft.tiers[tier].providerApiKeyId || !draft.tiers[tier].modelId,
  );
}

/** The names of the sections whose draft differs from what is saved. */
export function changedSections(
  draft: RouterDraft,
  saved: RouterDraft,
): RouterSectionName[] {
  const names: RouterSectionName[] = [];
  if (toName(draft.nameSuffix) !== toName(saved.nameSuffix)) names.push("Name");
  if (tiersChanged(draft, saved)) names.push("Models");
  if (
    draft.budgetMode !== saved.budgetMode ||
    (draft.budgetMode === "custom" &&
      draft.budgetUsdPerDay !== saved.budgetUsdPerDay)
  ) {
    names.push("Budget");
  }
  if (
    draft.learnFromPastSessions !== saved.learnFromPastSessions ||
    (draft.learnFromPastSessions &&
      Number(draft.expectedTrafficFactor) !==
        Number(saved.expectedTrafficFactor))
  ) {
    names.push("Learning");
  }
  if (
    draft.decision.apiKeyId !== saved.decision.apiKeyId ||
    draft.decision.model !== saved.decision.model
  ) {
    names.push("Decision model");
  }
  return names;
}

export function toCreateBody(draft: RouterDraft): AutoRouterCreate {
  return {
    name: toName(draft.nameSuffix),
    ...(draft.budgetMode === "custom"
      ? { budgetUsdPerDay: Number(draft.budgetUsdPerDay) }
      : { budgetPreset: draft.budgetMode }),
    tiers: draft.tiers,
    decisionModel: toDecisionBody(draft.decision),
    learnFromPastSessions: draft.learnFromPastSessions,
    ...(draft.learnFromPastSessions && {
      expectedTrafficFactor: Number(draft.expectedTrafficFactor),
    }),
  };
}

/** Only edited fields go out; the tiers go together. */
export function changedFields({
  draft,
  router,
  saved,
}: {
  draft: RouterDraft;
  router: AutoRouter;
  saved: RouterDraft;
}): AutoRouterUpdate {
  const custom = draft.budgetMode === "custom";
  const savedMode =
    router.budgetPreset ?? (router.budgetUsdPerDay === null ? null : "custom");
  const name = toName(draft.nameSuffix);
  return {
    ...(name !== router.name ? { name } : {}),
    ...(draft.budgetMode !== savedMode
      ? {
          budgetPreset: draft.budgetMode === "custom" ? null : draft.budgetMode,
        }
      : {}),
    ...(custom && draft.budgetUsdPerDay !== saved.budgetUsdPerDay
      ? { budgetUsdPerDay: Number(draft.budgetUsdPerDay) }
      : {}),
    ...(tiersChanged(draft, saved) ? { tiers: draft.tiers } : {}),
    ...(draft.decision.apiKeyId !== saved.decision.apiKeyId ||
    draft.decision.model !== saved.decision.model
      ? { decisionModel: toDecisionBody(draft.decision) }
      : {}),
    ...(draft.learnFromPastSessions !== saved.learnFromPastSessions
      ? { learnFromPastSessions: draft.learnFromPastSessions }
      : {}),
    ...(draft.learnFromPastSessions &&
    Number(draft.expectedTrafficFactor) !== Number(saved.expectedTrafficFactor)
      ? { expectedTrafficFactor: Number(draft.expectedTrafficFactor) }
      : {}),
  };
}

/**
 * How a model as a tier limits its router. "responses-only": the provider has
 * no chat-completions endpoint for it, so those requests are refused.
 * "no-chat-tools": its chat-completions endpoint rejects tools, which the
 * platform's own chats and agents send. Both take chats and agents off the
 * router.
 */
export function chatLimit(model: {
  provider: string;
  modelId: string;
  supportedEndpoints: unknown;
}): "responses-only" | "no-chat-tools" | null {
  const { supportedEndpoints } = model;
  const described = {
    provider: model.provider,
    modelId: model.modelId,
    supportedEndpoints: Array.isArray(supportedEndpoints)
      ? supportedEndpoints.filter((entry) => typeof entry === "string")
      : null,
  };
  if (modelLacksChatCompletions(described)) return "responses-only";
  return modelRequiresResponsesApi(described) ? "no-chat-tools" : null;
}

function toDecisionBody(decision: DecisionValue) {
  return {
    apiKeyId:
      decision.apiKeyId === DEFAULT_DECISION_KEY ? null : decision.apiKeyId,
    model: decision.model,
  };
}
