import {
  builtInProviderLabel,
  GITHUB_COPILOT_ORGANIZATION_LABEL,
  isPersonalSubscriptionProvider,
  type ModelProviderOverride,
  type ModelProviderOverrides,
  PERSONAL_SUBSCRIPTION_LABELS,
  type ProviderPlan,
  ProviderPlanSchema,
  providerPlans,
  type SupportedProvider,
  SupportedProviders,
} from "@archestra/shared";

/*
 * The model provider list's rows and their draft: one row per provider, or
 * per plan of a provider with more than one way in, and what a draft saves.
 * Settings → LLM on the old and the redesigned page.
 */

/**
 * One row in the list: a provider, or one plan of a provider with more than
 * one way in.
 */
export type ProviderCard = { provider: SupportedProvider; plan?: ProviderPlan };

export const CARDS: ProviderCard[] = SupportedProviders.flatMap(
  (provider): ProviderCard[] => {
    const plans = providerPlans(provider);
    return plans.length > 0
      ? plans.map((plan) => ({ provider, plan }))
      : [{ provider }];
  },
);

/**
 * The card's id in test ids and control ids. A provider's API key card keeps
 * the provider's own id, as it had before the provider got a second card.
 */
export function cardId({ provider, plan }: ProviderCard): string {
  return plan && plan !== "apiKey" ? `${provider}-${plan}` : provider;
}

/**
 * A card that stands for a person's own subscription: a personal plan, or a
 * provider that is a personal subscription and nothing else.
 */
export function isPersonalCard({ provider, plan }: ProviderCard): boolean {
  return (
    plan === "personal" ||
    (plan === undefined && isPersonalSubscriptionProvider(provider))
  );
}

/**
 * The name a card ships with: the GitHub Copilot enterprise plan and the
 * personal subscriptions beside API keys (ChatGPT, Claude Code, SuperGrok)
 * have their own, every other card the provider's.
 */
export function cardLabel(card: ProviderCard): string {
  if (card.plan === "enterprise") return GITHUB_COPILOT_ORGANIZATION_LABEL;
  if (cardNameField(card) === "personalDisplayName") {
    return PERSONAL_SUBSCRIPTION_LABELS[
      card.provider as keyof typeof PERSONAL_SUBSCRIPTION_LABELS
    ];
  }
  return builtInProviderLabel(card.provider);
}

/** The draft field a card's name input edits. */
export function cardNameField(
  card: ProviderCard,
): "displayName" | "personalDisplayName" | "enterpriseDisplayName" {
  if (card.plan === "enterprise") return "enterpriseDisplayName";
  // GitHub Copilot's personal plan shows under the provider's name.
  if (card.plan === "personal" && card.provider !== "github-copilot") {
    return "personalDisplayName";
  }
  return "displayName";
}

/** The name an admin typed on this card. */
export function cardName(entry: DraftEntry, card: ProviderCard): string {
  return entry[cardNameField(card)];
}

const PERSONAL_SUBSCRIPTION_NOTE = "Personal subscription";
const ENTERPRISE_PLAN_NOTE = "Enterprise plan";
const API_KEYS_NOTE = "API keys";

/**
 * The note beside a card's name, so an admin tells the cards of one provider
 * apart: "API keys", "Personal subscription" or "Enterprise plan". Every
 * personal subscription is noted, from the shared list, so a subscription
 * added later is noted with no edit here.
 */
export function cardNote(card: ProviderCard): string | null {
  if (card.plan === "enterprise") return ENTERPRISE_PLAN_NOTE;
  if (card.plan === "apiKey") return API_KEYS_NOTE;
  return isPersonalCard(card) ? PERSONAL_SUBSCRIPTION_NOTE : null;
}

/**
 * The name inputs are controlled, so the draft holds "" rather than null. The
 * provider's name is `displayName`; the personal subscription beside API keys
 * and the GitHub Copilot enterprise plan have their own.
 */
export type DraftEntry = {
  hidden: boolean;
  displayName: string;
  /** Providers with plans: their cards read and write these, never `hidden`. */
  hiddenPlans: Record<ProviderPlan, boolean>;
  personalDisplayName: string;
  enterpriseDisplayName: string;
};

export const EMPTY_DRAFT_ENTRY: DraftEntry = {
  hidden: false,
  displayName: "",
  hiddenPlans: { apiKey: false, personal: false, enterprise: false },
  personalDisplayName: "",
  enterpriseDisplayName: "",
};

export function toDraft(
  overrides: ModelProviderOverrides | null,
): Record<SupportedProvider, DraftEntry> {
  const draft = {} as Record<SupportedProvider, DraftEntry>;
  for (const provider of SupportedProviders) {
    const override = overrides?.[provider];
    const hidden = override?.hidden === true;
    draft[provider] = {
      hidden,
      displayName: override?.displayName ?? "",
      // A provider switched off as a whole shows every plan card off.
      hiddenPlans: Object.fromEntries(
        ProviderPlanSchema.options.map((plan) => [
          plan,
          hidden || override?.plans?.[plan]?.hidden === true,
        ]),
      ) as Record<ProviderPlan, boolean>,
      personalDisplayName: override?.plans?.personal?.displayName ?? "",
      enterpriseDisplayName: override?.plans?.enterprise?.displayName ?? "",
    };
  }
  return draft;
}

/**
 * What one provider's cards save. Every plan card off is the provider off,
 * stored as the provider switch so every other place reads one answer; the
 * plans' names stay, so switching back on restores them.
 */
export function toOverride(
  provider: SupportedProvider,
  entry: DraftEntry,
): ModelProviderOverride {
  const displayName = entry.displayName.trim() || null;
  const plans = providerPlans(provider);
  if (plans.length === 0) return { hidden: entry.hidden, displayName };
  const allOff = plans.every((plan) => entry.hiddenPlans[plan]);
  const names: Partial<Record<ProviderPlan, string | null>> = {
    personal:
      provider === "github-copilot"
        ? undefined
        : entry.personalDisplayName.trim() || null,
    enterprise: entry.enterpriseDisplayName.trim() || null,
  };
  const planOverrides: NonNullable<ModelProviderOverride["plans"]> = {};
  for (const plan of plans) {
    const name = names[plan];
    planOverrides[plan] = {
      ...(allOff ? {} : { hidden: entry.hiddenPlans[plan] }),
      ...(name !== undefined ? { displayName: name } : {}),
    };
  }
  return allOff
    ? { hidden: true, displayName, plans: planOverrides }
    : { displayName, plans: planOverrides };
}
