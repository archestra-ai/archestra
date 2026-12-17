import {
  CACHE_PRICE_MULTIPLIERS,
  type SupportedProvider,
} from "@archestra/shared/model-constants";
import ModelModel from "@/models/model";
import type { UsageView } from "@/types/llm-provider";
import {
  estimateCachePrices,
  formatMoney,
  moneyUnits,
  type PricedBillingUsage,
  type PricedComponent,
  priceTokens,
  primaryBillingUsage,
  scalePrice,
  sumMoney,
} from "@/utils/billable-usage";

/**
 * The model whose prices a request is charged at when a provider routed it.
 *
 * A provider's router model (OpenRouter's `openrouter/auto`, a Fireworks
 * router, a client's "auto" choice) has no price of its own, so it falls back
 * to the default estimate. Its reply names the model that actually served the
 * request: when that model has a price and the requested one does not, the
 * request is priced as the served model. Otherwise, including every request
 * whose own model is priced, the requested model stands.
 */
export async function servedBillingModel(params: {
  model: string;
  /** The model the provider's reply says served the request. */
  responseModel: string | undefined;
  provider: SupportedProvider;
  usage: UsageView;
}): Promise<string> {
  const { model, responseModel, provider, usage } = params;
  // A provider's own billing breakdown already names the models it charged.
  if (!responseModel || responseModel === model || usage.billingUsage)
    return model;
  const rows = await ModelModel.findByProviderAndModelIds(provider, [
    model,
    responseModel,
  ]);
  const own = ModelModel.getEffectivePricing(
    rows.get(model) ?? null,
    model,
    provider,
  );
  const ownUnpriced =
    own.source === "default" ||
    (own.pricePerMillionInput === null && own.pricePerMillionOutput === null);
  if (!ownUnpriced) return model;
  const served = ModelModel.getEffectivePricing(
    rows.get(responseModel) ?? null,
    responseModel,
    provider,
  );
  return served.source !== "default" &&
    served.pricePerMillionInput !== null &&
    served.pricePerMillionOutput !== null
    ? responseModel
    : model;
}

/** Resolve a batch of model prices once, then retain the quote with each charge. */
export async function priceBillingUsage(params: {
  model: string;
  provider: SupportedProvider;
  usage: UsageView;
  mode: PricedBillingUsage["mode"];
  /**
   * The model whose prices the request's own component is charged at, when a
   * router model is priced as the model that served it (see
   * {@link servedBillingModel}). The component keeps the requested model, so
   * limits scoped to the router model still count the request.
   */
  pricedAs?: string;
}): Promise<PricedBillingUsage> {
  const { provider, usage, model, mode } = params;
  const pricedAs =
    params.pricedAs && params.pricedAs !== model && !usage.billingUsage
      ? params.pricedAs
      : undefined;
  if (
    usage.billingQuote?.model === model &&
    usage.billingQuote.provider === provider &&
    // A caller that does not name a served model reuses the request's quote.
    (pricedAs === undefined || usage.billingQuote.pricedAs === pricedAs) &&
    usage.billingQuote.priced.mode === mode
  )
    return usage.billingQuote.priced;
  const breakdown = usage.billingUsage ?? primaryBillingUsage(usage, model);
  const priceModel = (componentModel: string) =>
    pricedAs && componentModel === model ? pricedAs : componentModel;
  const models = await ModelModel.findByProviderAndModelIds(provider, [
    ...new Set(breakdown.components.map((item) => priceModel(item.model))),
  ]);
  const issues = [...breakdown.issues];
  const components: PricedComponent[] = [];
  for (const component of breakdown.components) {
    const pricing = ModelModel.getEffectivePricing(
      models.get(priceModel(component.model)) ?? null,
      priceModel(component.model),
      provider,
    );
    const multiplier = CACHE_PRICE_MULTIPLIERS[provider];
    const prices = {
      input: pricing.pricePerMillionInput,
      output: pricing.pricePerMillionOutput,
      cacheRead: pricing.pricePerMillionCacheRead,
      cacheWrite: pricing.pricePerMillionCacheWrite,
      cacheWrite1h:
        pricing.pricePerMillionCacheWrite === null
          ? null
          : multiplier?.write1h && multiplier.write > 0
            ? scalePrice(
                pricing.pricePerMillionCacheWrite,
                BigInt(Math.round(multiplier.write1h * 100)),
                BigInt(Math.round(multiplier.write * 100)),
              )
            : pricing.pricePerMillionCacheWrite,
      source: pricing.source,
    };
    const authoritative =
      usage.providerReportedCost !== undefined &&
      components.length === 0 &&
      breakdown.components.length === 1 &&
      Number.isFinite(usage.providerReportedCost) &&
      usage.providerReportedCost >= 0;
    if (
      !authoritative &&
      pricing.source === "default" &&
      (prices.input !== "0.00" || prices.output !== "0.00")
    ) {
      issues.push("estimated_model_price");
    }
    // A missing cache rate is estimated, never left unpriced: an unpriced
    // charge would leave its budgets unable to say what was spent.
    let cost = "0.0000000000";
    try {
      const estimate = estimateCachePrices({
        usage: component,
        prices,
        provider,
      });
      if (!authoritative && estimate.estimated)
        issues.push("estimated_cache_price");
      cost = priceTokens(component, estimate.prices);
    } catch {
      if (!authoritative) issues.push("unpriced_usage");
    }
    // The receipt keeps the rates that were known; the estimate is in the cost.
    components.push({ ...component, provider, prices, cost });
  }
  if (usage.inputTokensEstimated) issues.push("estimated_input_tokens");
  if (usage.providerReportedCost !== undefined) {
    const reported = usage.providerReportedCost;
    if (!Number.isFinite(reported) || reported < 0) {
      issues.push("invalid_provider_cost");
    } else if (components.length === 1) {
      components[0].cost = reported.toFixed(10);
      components[0].prices.source = "provider";
    } else {
      // A total charge cannot supply an authoritative per-model allocation.
      issues.push("unallocated_provider_cost");
      if (components.length) {
        const total = moneyUnits(reported.toFixed(10));
        const weights = components.map((item) => moneyUnits(item.cost));
        const denominator = weights.reduce((sum, item) => sum + item, 0n);
        let remainder = total;
        for (let index = 0; index < components.length; index++) {
          // With no price weights, retain the total on the final component.
          // Allocation remains incomplete, so budgets cannot trust that split.
          const allocated =
            index === components.length - 1
              ? remainder
              : denominator > 0n
                ? (total * weights[index]) / denominator
                : 0n;
          components[index].cost = formatMoney(allocated);
          remainder -= allocated;
        }
      }
    }
  }
  const priced: PricedBillingUsage = {
    version: 1,
    mode,
    status:
      breakdown.status === "complete" && !issues.length
        ? "complete"
        : "incomplete",
    issues: [...new Set(issues)],
    components,
    cost: sumMoney(components.map((item) => item.cost)),
  };
  // Request-scoped memoization keeps later metrics and settlement on this quote.
  usage.billingQuote = { model, provider, pricedAs, priced };
  return priced;
}
