import { isSubscriptionCredential } from "@archestra/shared";
import {
  DREAMER_DECISION_PROVIDERS,
  type DreamerDecisionCost,
  type DreamerDecisionProvider,
} from "@archestra/shared/dreamer";
import { DREAMER_DEFAULT_JEV_DECISION_MODEL } from "@archestra/shared/dreamer-decisions";
import { askDecisionQuestions, type DecisionAnswers } from "@/decisions/ask";
import type { DecisionQuestions, DecisionState } from "@/decisions/questions";
import type { DecisionCallResult } from "@/decisions/transport";
import logger from "@/logging";
import { LlmProviderApiKeyModel, ModelModel } from "@/models";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerSettingsModel from "@/models/dreamer-settings";
import type { DreamerRunLease } from "@/models/dreamer-write";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import { errorName } from "./dreamer-run-support";

/**
 * Dreamer's System-1 decision model for an organization: the shared key and
 * model the admin settings name, and nothing else (never the chat's or the
 * auto-router's key). `disabled` when the settings name none, or the key
 * cannot be used for decisions: then no decision call is made and Dreamer
 * runs as it did before decisions.
 */
export async function dreamerDecisions(
  organizationId: string,
): Promise<DreamerDecisions> {
  const settings = await DreamerSettingsModel.find(organizationId);
  if (!settings?.decisionLlmApiKeyId) return DISABLED;
  const key = await LlmProviderApiKeyModel.findById(
    settings.decisionLlmApiKeyId,
  );
  // Checked again on use, not only when saved: a key may have moved since.
  if (
    key?.organizationId !== organizationId ||
    key.userId !== null ||
    !isDreamerDecisionProvider(key.provider) ||
    !key.secretId
  ) {
    return DISABLED;
  }
  const provider = key.provider;
  const model = await modelOf(provider, settings.decisionModelId);
  if (model === null) return DISABLED;
  const apiKey = await getSecretValueForLlmProviderApiKey(key.secretId).catch(
    (error: unknown) => {
      // Decisions are optional: an unreadable secret runs Dreamer without them.
      logger.warn(
        { organizationId, errorName: errorName(error) },
        "Dreamer: the decision key's secret could not be read",
      );
      return undefined;
    },
  );
  // A subscription's marker is a refresh token, never a bearer to send.
  if (typeof apiKey !== "string" || !apiKey || isSubscriptionCredential(apiKey))
    return DISABLED;
  // The key's own endpoint; null lets the transport use the provider's.
  const baseUrl = key.inferenceBaseUrl || key.baseUrl || null;
  return {
    kind: "enabled",
    client: {
      provider,
      model,
      ask: async ({ questions, state, lease, signal }) => {
        // A worker that lost the run pays for no call.
        await DreamerRunModel.admit(lease);
        const result = await askDecisionQuestions({
          caller: "dreamer",
          provider,
          model,
          apiKey,
          baseUrl,
          state,
          questions,
          timeoutMs: DECISION_TIMEOUT_MS,
          signal,
        });
        if (result.ok) {
          await DreamerRunModel.addDecisionCall({
            ...lease,
            usage: {
              inputTokens: result.usage.inputTokens ?? 0,
              outputTokens: result.usage.outputTokens ?? 0,
            },
          });
        }
        return result;
      },
    },
  };
}

export type DreamerDecisions =
  | { kind: "disabled" }
  | { kind: "enabled"; client: DreamerDecisionClient };

export interface DreamerDecisionClient {
  provider: DreamerDecisionProvider;
  model: string;
  /**
   * One call, counted in the run's `decision` tokens when answered. Provider
   * failures come back typed; `DreamerLostClaim` is thrown.
   */
  ask<const Qs extends DecisionQuestions>(params: {
    questions: Qs;
    state: DecisionState;
    lease: DreamerRunLease;
    signal: AbortSignal;
  }): Promise<DecisionCallResult<DecisionAnswers<Qs>>>;
}

/** What an answered call cost, as triage and scores keep it. */
export function decisionCostOf(
  result: Extract<DecisionCallResult<unknown>, { ok: true }>,
): DreamerDecisionCost {
  return {
    latencyMs: Math.round(result.latencyMs),
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    costUsd: result.costUsd,
  };
}

// === internal ===

const DISABLED: DreamerDecisions = { kind: "disabled" };

/** One short call: a slow answer is worth less than going on without it. */
const DECISION_TIMEOUT_MS = 30_000;

function isDreamerDecisionProvider(
  provider: string,
): provider is DreamerDecisionProvider {
  return (DREAMER_DECISION_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * The model the settings name, when it is the key's provider's; with none, a
 * Jev key asks Jev's default and any other key none.
 */
async function modelOf(
  provider: DreamerDecisionProvider,
  modelId: string | null,
): Promise<string | null> {
  if (modelId === null) {
    return provider === "jev" ? DREAMER_DEFAULT_JEV_DECISION_MODEL : null;
  }
  const model = await ModelModel.findById(modelId);
  return model?.provider === provider ? model.modelId : null;
}
