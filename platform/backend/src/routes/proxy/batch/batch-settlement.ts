import type { SupportedProvider } from "@archestra/shared";
import logger from "@/logging";
import { InteractionModel, LlmProviderApiKeyModel } from "@/models";
import InteractionBillingModel from "@/models/interaction-billing";
import LlmThroughputModel from "@/models/llm-throughput";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import { priceBillingUsage } from "@/services/billable-usage";
import type { UsageView } from "@/types/llm-provider";
import type { ProxyProviderBatch } from "@/types/proxy-provider-batch";
import { uuidv5 } from "@/utils/uuid";
import {
  keylessProviderIdentity,
  providerResourceEndpoint,
} from "../llm-proxy-resource-auth";
import { anthropicBatchAdapter } from "./anthropic-batch";
import {
  type BatchResultItem,
  type BatchSettlementAdapter,
  type BatchUpstream,
  batchHandle,
} from "./batch-core";
import { bedrockBatchAdapter } from "./bedrock-batch";
import { geminiBatchAdapter } from "./gemini-batch";
import { azureBatchAdapter, openAiBatchAdapter } from "./openai-batch";
import { vertexBatchAdapter } from "./vertex-batch";

const ADAPTERS: BatchSettlementAdapter[] = [
  anthropicBatchAdapter,
  openAiBatchAdapter,
  azureBatchAdapter,
  geminiBatchAdapter,
  vertexBatchAdapter,
  bedrockBatchAdapter,
];

/** The longest wait between two settlement steps that failed. */
const MAX_RETRY_DELAY_SECONDS = 60 * 60;
/** Providers finish or expire a batch well inside this; past it, stop polling. */
const MAX_BATCH_AGE_MS = 9 * 24 * 60 * 60 * 1000;
const RESULT_CHUNK = 200;

/**
 * Advance one batch's settlement by one step: poll the provider, and once the
 * batch has finished, record and charge every processed item.
 *
 * Safe to run twice or to stop midway: an item is charged through its billing
 * receipt, keyed by an id derived from the batch and the item, and the final
 * token charge commits with the move to `settled`.
 *
 * @param deadline Epoch milliseconds after which the step stops and leaves the
 *   rest for the next run.
 */
export async function settleBatch(
  batchId: string,
  deadline: number,
): Promise<void> {
  const batch = await ProxyProviderBatchModel.findById(batchId);
  if (!batch) return;
  if (batch.state === "creating") {
    // The process died between charging the batch and recording the provider's
    // answer. The provider may hold a batch nobody has a handle to.
    await fail(
      batch,
      "creation was interrupted before the provider confirmed the batch",
      ["creating"],
    );
    return;
  }
  if (batch.state !== "submitted" || !batch.upstreamBatchId) return;
  try {
    await settleSubmitted(batch, deadline);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A provider outage must not cost the batch its billing: failed steps
    // are retried, ever less often, for as long as the batch could still be
    // read, and only then is it given up on.
    const attempts = await ProxyProviderBatchModel.recordSettlementError({
      id: batch.id,
      reason: reason.slice(0, 1000),
      delaySeconds: Math.min(
        MAX_RETRY_DELAY_SECONDS,
        300 * 2 ** Math.min(batch.settlementAttempts, 10),
      ),
    });
    logger.error(
      { err: error, batchId: batch.id, provider: batch.provider, attempts },
      "Batch settlement step failed",
    );
    if (Date.now() - batch.createdAt.getTime() > MAX_BATCH_AGE_MS)
      await fail(batch, `settlement kept failing: ${reason}`);
  }
}

async function settleSubmitted(
  batch: ProxyProviderBatch,
  deadline: number,
): Promise<void> {
  const adapter = ADAPTERS.find(
    (item) => item.provider === batch.provider && item.api === batch.api,
  );
  if (!adapter) throw new Error(`No batch adapter for ${batch.provider}`);
  const upstream = await settlementUpstream(batch, adapter.provider);
  if ("failure" in upstream) {
    await fail(batch, upstream.failure);
    return;
  }
  const status = await adapter.status({ upstream, batch });
  if (status === "gone") {
    await fail(
      batch,
      "the provider has no such batch under the stored provider key",
    );
    return;
  }
  if (status === "running") {
    const age = Date.now() - batch.createdAt.getTime();
    if (age > MAX_BATCH_AGE_MS) {
      await fail(batch, "the provider never finished the batch");
      return;
    }
    await ProxyProviderBatchModel.scheduleNextPoll({
      id: batch.id,
      delaySeconds: age < 15 * 60 * 1000 ? 60 : 300,
    });
    return;
  }
  const tokensByModel: Record<string, number> = {};
  let processed = 0;
  let chunk: BatchResultItem[] = [];
  const flush = async () => {
    await recordItems({ batch, adapter, items: chunk });
    chunk = [];
  };
  for await (const item of adapter.results({ upstream, batch })) {
    if (item.outcome === "succeeded")
      tokensByModel[item.model] =
        (tokensByModel[item.model] ?? 0) + quotaTokens(item.usage);
    chunk.push(item);
    processed++;
    if (chunk.length < RESULT_CHUNK) continue;
    await flush();
    if (Date.now() > deadline) {
      // Recorded items are skipped next time; pick the rest up straight away.
      await ProxyProviderBatchModel.scheduleNextPoll({
        id: batch.id,
        delaySeconds: 0,
      });
      return;
    }
  }
  await flush();
  await LlmThroughputModel.chargeBatchTokens({
    entities: batch.attribution.billing.entities,
    tokensByModel,
    unadmittedRequestsByModel: unadmittedRequests(batch, processed),
    claim: (tx) =>
      ProxyProviderBatchModel.finish({
        id: batch.id,
        from: ["submitted"],
        state: "settled",
        tx,
      }),
  });
  logger.info(
    { batchId: batch.id, provider: batch.provider },
    "Batch usage settled",
  );
}

/**
 * Requests the provider processed beyond those counted at creation. Only an
 * input the provider reads from the caller's own storage can grow after the
 * count, and such a batch runs one model.
 */
function unadmittedRequests(
  batch: ProxyProviderBatch,
  processed: number,
): Record<string, number> {
  const models = Object.keys(batch.requestsByModel);
  const extra = processed - batch.requestCount;
  return extra > 0 && models.length === 1 ? { [models[0]]: extra } : {};
}

/** Write the log row of each item not recorded yet, charging succeeded ones. */
async function recordItems(params: {
  batch: ProxyProviderBatch;
  adapter: BatchSettlementAdapter;
  items: BatchResultItem[];
}): Promise<void> {
  const { batch, adapter, items } = params;
  if (!items.length) return;
  const ids = new Map(
    items.map((item) => [item.customId, uuidv5(item.customId, batch.id)]),
  );
  const charged = new Set(
    (await InteractionBillingModel.findMany([...ids.values()])).map(
      (receipt) => receipt.interactionId,
    ),
  );
  const { attribution } = batch;
  for (const item of items) {
    const id = ids.get(item.customId) as string;
    if (charged.has(id)) continue;
    const billingUsage =
      item.outcome === "succeeded"
        ? await priceBillingUsage({
            model: item.model,
            provider: adapter.provider,
            usage: item.usage,
            mode: "enforce",
            providerApiKeyId: batch.providerApiKeyId,
            batch: true,
          })
        : undefined;
    await InteractionModel.record({
      id,
      profileId: batch.agentId,
      type: adapter.interactionType,
      model: item.outcome === "succeeded" ? item.model : null,
      baselineModel: item.outcome === "succeeded" ? item.model : null,
      request: {
        batch_id:
          adapter.providerNamed && batch.upstreamBatchId
            ? batch.upstreamBatchId
            : batchHandle(batch),
        custom_id: item.customId,
      },
      response:
        item.outcome === "succeeded"
          ? { status: "succeeded" }
          : { error: item.error },
      billingUsage,
      billingAttribution: billingUsage ? attribution.billing : undefined,
      billingMode: "metered",
      inputTokens: item.outcome === "succeeded" ? item.usage.inputTokens : null,
      outputTokens:
        item.outcome === "succeeded" ? item.usage.outputTokens : null,
      cacheReadTokens:
        item.outcome === "succeeded"
          ? (item.usage.cacheReadTokens ?? null)
          : null,
      cacheWriteTokens:
        item.outcome === "succeeded"
          ? (item.usage.cacheWriteTokens ?? null)
          : null,
      cacheWrite1hTokens:
        item.outcome === "succeeded"
          ? (item.usage.cacheWrite1hTokens ?? null)
          : null,
      cost: billingUsage?.cost ?? null,
      baselineCost: billingUsage?.cost ?? null,
      authMethod: attribution.authMethod,
      userId: attribution.userId,
      serviceAccountId: attribution.serviceAccountId,
      virtualKeyId: attribution.virtualKeyId,
      passthroughVirtualKeyId: attribution.passthroughVirtualKeyId,
      authenticatedAppId: attribution.authenticatedApp?.id,
      authenticatedAppName: attribution.authenticatedApp?.name,
      billingTeamId: attribution.billingTeamId,
      attributionLabels: attribution.attributionLabels,
      source: "api",
    });
  }
}

/**
 * Tokens a request counts against a token quota, as for synchronous calls:
 * cache reads use no allowance, cache writes are new work.
 */
function quotaTokens(usage: UsageView): number {
  return usage.inputTokens + usage.outputTokens + (usage.cacheWriteTokens ?? 0);
}

/** The stored provider key the batch was created with, as it stands now. */
async function settlementUpstream(
  batch: ProxyProviderBatch,
  provider: SupportedProvider,
): Promise<BatchUpstream | { failure: string }> {
  const key = await LlmProviderApiKeyModel.findById(batch.providerApiKeyId);
  if (!key || key.organizationId !== batch.organizationId)
    return {
      failure: "the provider key the batch was created with was deleted",
    };
  if (key.requiresReauthentication)
    return { failure: "the provider key needs to be reconnected" };
  const apiKey = key.secretId
    ? await getSecretValueForLlmProviderApiKey(key.secretId)
    : undefined;
  const keylessIdentity = apiKey ? null : keylessProviderIdentity(provider);
  if (!apiKey && !key.azureIdentity && !keylessIdentity)
    return { failure: "the provider key no longer holds a stored credential" };
  return {
    baseUrl: providerResourceEndpoint(provider, key).baseUrl,
    apiKey,
    defaultHeaders: key.extraHeaders ?? {},
    azureIdentity: key.azureIdentity,
    keylessIdentity,
    vertexAiSettings: key.vertexAiSettings,
  };
}

async function fail(
  batch: ProxyProviderBatch,
  reason: string,
  from: ProxyProviderBatch["state"][] = ["submitted"],
): Promise<void> {
  const finished = await ProxyProviderBatchModel.finish({
    id: batch.id,
    from,
    state: "settlement_failed",
    failureReason: reason,
  });
  if (finished)
    logger.error(
      { batchId: batch.id, provider: batch.provider, reason },
      "Batch usage could not be settled; its spend is not recorded",
    );
}
