import {
  CACHE_PRICE_MULTIPLIERS,
  type SupportedProvider,
} from "@archestra/shared/model-constants";
import { modelsDevClient } from "@/clients/models-dev-client";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import {
  fireworksModelAliases,
  isFireworksEndpoint,
} from "@/services/fireworks-model";
import { githubCopilotCatalogModelId } from "@/services/github-copilot-model";
import type { UsageView } from "@/types/llm-provider";
import {
  type BillingUsage,
  estimateMissingPrices,
  formatMoney,
  moneyUnits,
  type PricedBillingUsage,
  type PricedComponent,
  type PricingQuote,
  priceTokens,
  primaryBillingUsage,
  promptTokens,
  type QuotedPrices,
  scalePrice,
  sumMoney,
  type TokenPrices,
} from "@/utils/billable-usage";

/**
 * Resolve every component's prices for one request in a single batch, each at
 * its own prompt size so long-context prices apply per component.
 */
export async function resolvePricingQuote(params: {
  model: string;
  provider: SupportedProvider;
  usage: UsageView;
  providerApiKeyId?: string;
  billingEndpoint?: "fireworks" | "other";
  requestedModel?: string;
}): Promise<PricingQuote> {
  const { model, provider, usage, providerApiKeyId } = params;
  const key =
    params.billingEndpoint === undefined && providerApiKeyId
      ? await LlmProviderApiKeyModel.findById(providerApiKeyId)
      : null;
  const fireworks =
    params.billingEndpoint === "fireworks" ||
    (params.billingEndpoint === undefined &&
      isFireworksEndpoint(key?.inferenceBaseUrl ?? key?.baseUrl));
  let registryPromise:
    | ReturnType<typeof modelsDevClient.fetchModelsFromApi>
    | undefined;
  const breakdown = billingBreakdown(usage, model, provider);
  const rows = await ModelModel.findByProviderAndModelIds(provider, [
    ...new Set([
      model,
      ...(params.requestedModel ? [params.requestedModel] : []),
      ...breakdown.components.map((item) => item.model),
    ]),
  ]);
  const instancePrices =
    await LlmProviderApiKeyModelLinkModel.findProviderPricing({
      apiKeyId: providerApiKeyId,
      modelIds: [...rows.values()].map((row) => row.id),
    });
  const quote = async (
    modelId: string,
    componentUsage: UsageView,
  ): Promise<QuotedPrices> => {
    const size = promptTokens(componentUsage);
    let row = rows.get(modelId);
    const requested =
      modelId === model && params.requestedModel
        ? rows.get(params.requestedModel)
        : undefined;
    if (requested && requested.modelId !== modelId) {
      row = {
        ...(row ?? requested),
        modelId,
        customPricePerMillionInput:
          requested.customPricePerMillionInput ??
          row?.customPricePerMillionInput ??
          null,
        customPricePerMillionOutput:
          requested.customPricePerMillionOutput ??
          row?.customPricePerMillionOutput ??
          null,
        customPricePerMillionCacheRead:
          requested.customPricePerMillionCacheRead ??
          row?.customPricePerMillionCacheRead ??
          null,
        customPricePerMillionCacheWrite:
          requested.customPricePerMillionCacheWrite ??
          row?.customPricePerMillionCacheWrite ??
          null,
        ...(requested.longContextThreshold != null
          ? {
              longContextThreshold: requested.longContextThreshold,
              longContextPricePerMillionInput:
                requested.longContextPricePerMillionInput,
              longContextPricePerMillionOutput:
                requested.longContextPricePerMillionOutput,
              longContextPricePerMillionCacheRead:
                requested.longContextPricePerMillionCacheRead,
              longContextPricePerMillionCacheWrite:
                requested.longContextPricePerMillionCacheWrite,
            }
          : {}),
      };
    }
    const instance =
      (requested && requested.modelId !== modelId
        ? instancePrices.get(requested.id)
        : null) ?? (row ? instancePrices.get(row.id) : null);
    const projected = row
      ? ModelModel.withProviderPricing(row, [instance ?? null])
      : null;
    const pricing = ModelModel.getEffectivePricing(
      projected,
      modelId,
      provider,
      size,
    );
    if (
      fireworks &&
      !(row?.longContextThreshold != null && size > row.longContextThreshold)
    ) {
      // Configured rates must not depend on registry availability. Fetch only
      // for missing base rates or cache directions this usage actually needs.
      const needsPublished = instance
        ? pricing.pricePerMillionInput === null ||
          pricing.pricePerMillionOutput === null
        : pricing.source !== "custom" ||
          ((componentUsage.cacheReadTokens ?? 0) > 0 &&
            row?.customPricePerMillionCacheRead == null) ||
          ((componentUsage.cacheWriteTokens ?? 0) > 0 &&
            row?.customPricePerMillionCacheWrite == null);
      if (needsPublished && !registryPromise)
        registryPromise = modelsDevClient
          .fetchModelsFromApi()
          .catch(() => ({}));
      const registry = needsPublished ? await registryPromise : null;
      const cost = registry?.["fireworks-ai"]?.models[modelId]?.cost;
      const rate = (value: number | undefined): string | null =>
        value !== undefined && Number.isFinite(value) && value >= 0
          ? String(value)
          : null;
      const published = {
        pricePerMillionInput: rate(cost?.input),
        pricePerMillionOutput: rate(cost?.output),
        pricePerMillionCacheRead:
          row?.customPricePerMillionCacheRead ?? rate(cost?.cache_read),
        pricePerMillionCacheWrite:
          row?.customPricePerMillionCacheWrite ?? rate(cost?.cache_write),
        source: "models_dev" as const,
        cacheSource: "models_dev" as const,
      };
      // Custom base prices do not establish cache prices. Resolve each cache
      // direction from the selected endpoint, preserving explicit custom zeroes.
      const selected = instance
        ? pricing
        : pricing.source === "custom"
          ? {
              ...published,
              pricePerMillionInput: pricing.pricePerMillionInput,
              pricePerMillionOutput: pricing.pricePerMillionOutput,
              source: pricing.source,
              cacheSource:
                row?.customPricePerMillionCacheRead != null ||
                row?.customPricePerMillionCacheWrite != null
                  ? ("custom" as const)
                  : published.cacheSource,
            }
          : published;
      const quoted = quotedPrices({
        model: modelId,
        provider,
        pricing: selected,
        instancePriced: Boolean(instance),
      });
      // A paid endpoint's missing rates use the existing conservative estimate,
      // never the transport's self-hosted zero fallback.
      const fallback = ModelModel.getEffectivePricing(
        null,
        modelId,
        "openai",
        size,
      );
      return {
        ...quoted,
        catalog: {
          input:
            published.pricePerMillionInput ?? fallback.pricePerMillionInput,
          output:
            published.pricePerMillionOutput ?? fallback.pricePerMillionOutput,
        },
      };
    }
    const quoted = quotedPrices({
      model: modelId,
      provider,
      pricing,
      instancePriced:
        projected?.providerPricing !== undefined &&
        projected.providerPricing !== "conflicting",
    });
    if (projected?.providerPricing === undefined) return quoted;
    const catalog = ModelModel.getEffectivePricing(
      row ?? null,
      modelId,
      provider,
      size,
    );
    return {
      ...quoted,
      catalog: {
        input: catalog.pricePerMillionInput,
        output: catalog.pricePerMillionOutput,
      },
    };
  };
  const [request, components] = await Promise.all([
    quote(model, usage),
    Promise.all(
      breakdown.components.map(
        async (item) => [item.id, await quote(item.model, item)] as const,
      ),
    ),
  ]);
  return {
    model,
    provider,
    providerApiKeyId,
    billingEndpoint: fireworks ? "fireworks" : "other",
    requestedModel: params.requestedModel,
    request,
    components: new Map(components),
  };
}

/** A component's trusted aliases, or none: most receipts carry no aliases. */
function componentAliases(
  aliases: string[],
  routedFrom: string | undefined,
): string[] | undefined {
  const all = routedFrom ? [...new Set([...aliases, routedFrom])] : aliases;
  return all.length ? all : undefined;
}

/**
 * The request's billable components, each under the model id its provider's
 * catalog uses. Copilot's Messages usage names the dashed Claude id it answers
 * with; its catalog, and the request's recorded model, use the dotted one.
 */
function billingBreakdown(
  usage: UsageView,
  model: string,
  provider: SupportedProvider,
): BillingUsage {
  const breakdown = usage.billingUsage ?? primaryBillingUsage(usage, model);
  return {
    ...breakdown,
    components: breakdown.components.map((item) => ({
      ...item,
      model: githubCopilotCatalogModelId(provider, item.model),
    })),
  };
}

/**
 * Whether a request to `model` would be charged at an estimate instead of a
 * real price: no custom, synced, published or instance rate covers its input
 * and output, so the default estimate fills in. A self-hosted provider whose
 * default is free (Ollama) is priced at zero, not estimated.
 */
export async function hasEstimatedModelPrice(params: {
  model: string;
  provider: SupportedProvider;
  providerApiKeyId?: string;
  billingEndpoint?: "fireworks" | "other";
  requestedModel?: string;
}): Promise<boolean> {
  const { prices } = (
    await resolvePricingQuote({
      ...params,
      usage: { inputTokens: 0, outputTokens: 0 },
    })
  ).request;
  return (
    prices.input === null || prices.output === null || isDefaultEstimate(prices)
  );
}

/** The default estimate, as opposed to a self-hosted provider's free default. */
function isDefaultEstimate(prices: QuotedPrices["prices"]): boolean {
  return (
    prices.source === "default" &&
    (prices.input !== "0.00" || prices.output !== "0.00")
  );
}

/** Resolved per-million prices as a quote; the 1h write rate derives from the 5m one. */
export function quotedPrices(params: {
  model: string;
  provider: SupportedProvider;
  pricing: ReturnType<typeof ModelModel.getEffectivePricing>;
  instancePriced: boolean;
}): QuotedPrices {
  const { pricing } = params;
  const multiplier = CACHE_PRICE_MULTIPLIERS[params.provider];
  return {
    model: params.model,
    prices: {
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
    },
    cacheSource: pricing.cacheSource,
    instancePriced: params.instancePriced,
  };
}

/** The request's quote, resolved once and retained on its usage snapshot. */
async function quoteUsagePricing(params: {
  model: string;
  provider: SupportedProvider;
  usage: UsageView;
  providerApiKeyId?: string;
  billingEndpoint?: "fireworks" | "other";
  requestedModel?: string;
}): Promise<PricingQuote> {
  const memo = params.usage.billingQuote?.pricing;
  if (
    memo?.model === params.model &&
    memo.provider === params.provider &&
    memo.providerApiKeyId === params.providerApiKeyId &&
    (params.billingEndpoint === undefined ||
      memo.billingEndpoint === params.billingEndpoint) &&
    memo.requestedModel === params.requestedModel
  )
    return memo;
  const pricing = await resolvePricingQuote(params);
  params.usage.billingQuote = { pricing };
  return pricing;
}

/**
 * The model a request is priced and recorded under when a provider routed it.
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
  providerApiKeyId?: string;
  billingEndpoint?: "fireworks" | "other";
  requestedModel?: string;
}): Promise<string> {
  const { model, responseModel, usage } = params;
  // A provider's own billing breakdown already names the models it charged.
  if (!responseModel || responseModel === model || usage.billingUsage)
    return model;
  const own = (await quoteUsagePricing(params)).request.prices;
  const ownUnpriced =
    own.source === "default" || (own.input === null && own.output === null);
  if (!ownUnpriced) return model;
  const served = (
    await resolvePricingQuote({
      ...params,
      model: responseModel,
      // The requested spelling's own prices belong to the requested model.
      requestedModel: undefined,
    })
  ).request.prices;
  return served.source !== "default" &&
    served.input !== null &&
    served.output !== null
    ? responseModel
    : model;
}

/** Price the request's billable components from its quote. */
export async function priceBillingUsage(params: {
  model: string;
  provider: SupportedProvider;
  usage: UsageView;
  mode: PricedBillingUsage["mode"];
  providerApiKeyId?: string;
  billingEndpoint?: "fireworks" | "other";
  requestedModel?: string;
  /**
   * The router model the request named, when it is priced as the model that
   * served it (see {@link servedBillingModel}). Kept as an alias, so limits
   * scoped to the router model still count the request.
   */
  routedFrom?: string;
  /**
   * The usage came from a provider batch, which every supported provider
   * bills at {@link BATCH_PRICE_FRACTION} of its synchronous rates.
   */
  batch?: boolean;
}): Promise<PricedBillingUsage> {
  const { provider, usage, model, mode } = params;
  const pricing = await quoteUsagePricing(params);
  const memo = usage.billingQuote;
  // A batch price is never the memoized synchronous one for the same usage.
  if (!params.batch && memo?.pricing === pricing && memo.priced?.mode === mode)
    return memo.priced;
  const breakdown = billingBreakdown(usage, model, provider);
  const issues = [...breakdown.issues];
  const components: PricedComponent[] = [];
  for (const component of breakdown.components) {
    const quoted = pricing.components.get(component.id);
    if (!quoted) throw new Error("Billing component missing from its quote");
    const prices = params.batch
      ? batchPrices(quoted.prices)
      : { ...quoted.prices };
    const authoritative =
      usage.providerReportedCost !== undefined &&
      components.length === 0 &&
      breakdown.components.length === 1 &&
      Number.isFinite(usage.providerReportedCost) &&
      usage.providerReportedCost >= 0;
    if (!authoritative && isDefaultEstimate(prices)) {
      issues.push("estimated_model_price");
    }
    // A missing rate is estimated, never left unpriced: an unpriced request
    // would leave its budgets unable to say what was spent.
    const estimate = estimateMissingPrices({
      usage: component,
      prices,
      provider,
      fallback:
        params.batch && quoted.catalog
          ? {
              input: batchRate(quoted.catalog.input),
              output: batchRate(quoted.catalog.output),
            }
          : quoted.catalog,
    });
    if (!authoritative && estimate.model) issues.push("estimated_model_price");
    if (!authoritative && estimate.cache) issues.push("estimated_cache_price");
    let cost = "0.0000000000";
    try {
      cost = priceTokens(component, estimate.prices);
    } catch {
      if (!authoritative) issues.push("invalid_token_count");
    }
    // The receipt keeps the rates that were known; the estimate is in the cost.
    components.push({
      ...component,
      modelAliases: componentAliases(
        pricing.billingEndpoint === "fireworks"
          ? fireworksModelAliases(component.model)
          : [],
        params.routedFrom,
      ),
      provider,
      prices,
      cost,
    });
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
  if (!params.batch) usage.billingQuote = { pricing, priced };
  return priced;
}

/**
 * OpenAI, Anthropic, Azure OpenAI, Gemini, Vertex AI and Bedrock each bill
 * batch usage at half their synchronous token rates, cache rates included.
 */
const BATCH_PRICE_FRACTION = { numerator: 1n, denominator: 2n } as const;

function batchRate(rate: string | null): string | null {
  return rate === null
    ? null
    : scalePrice(
        rate,
        BATCH_PRICE_FRACTION.numerator,
        BATCH_PRICE_FRACTION.denominator,
      );
}

function batchPrices(prices: TokenPrices): TokenPrices {
  return {
    ...prices,
    input: batchRate(prices.input),
    output: batchRate(prices.output),
    cacheRead: batchRate(prices.cacheRead),
    cacheWrite: batchRate(prices.cacheWrite),
    cacheWrite1h: batchRate(prices.cacheWrite1h),
  };
}
