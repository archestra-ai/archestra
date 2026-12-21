import type * as Wire from "@archestra/nocturne-rs/wire";
import { isSubscriptionCredential, JEV_MODEL_IDS } from "@archestra/shared";
import {
  NOCTURNE_DECISION_PROVIDERS,
  type NocturneDecisionCost,
  type NocturneDecisionProvider,
} from "@archestra/shared/nocturne";
import { askDecisionQuestions } from "@/decisions/ask";
import type { DecisionState } from "@/decisions/questions";
import type { DecisionCallResult } from "@/decisions/transport";
import logger from "@/logging";
import {
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
} from "@/models";
import NocturneRunModel from "@/models/nocturne-run";
import NocturneSettingsModel from "@/models/nocturne-settings";
import type { NocturneRunLease } from "@/models/nocturne-write";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import type { LlmProviderApiKey } from "@/types";
import {
  nocturneDecisionAnswers,
  nocturneDecisionSpec,
} from "./nocturne-pipeline/core";
import { errorName } from "./nocturne-run-support";

/**
 * Nocturne's System-1 decision model for an organization: the shared key and
 * model the admin settings name, and nothing else (never the chat's or the
 * auto-router's key). `disabled` when the settings name none, or the key
 * cannot be used for decisions (`decisionTarget`): then no decision call is
 * made and Nocturne runs as it did before decisions. `unavailable` when the
 * key's secret cannot be read now: the work that needs it is tried again
 * later, and nothing reads as if decisions were off.
 */
export async function nocturneDecisions(
  organizationId: string,
): Promise<NocturneDecisions> {
  const settings = await NocturneSettingsModel.find(organizationId);
  if (!settings?.decisionLlmApiKeyId) return DISABLED;
  // Checked again on use, not only when saved: a key may have moved, or
  // lost its grant to the whole organization, since.
  const target = await decisionTarget({
    organizationId,
    llmApiKeyId: settings.decisionLlmApiKeyId,
    modelId: settings.decisionModelId,
  });
  if (!target.ok || !target.key.secretId) return DISABLED;
  const { key, provider, model } = target;
  let apiKey: Awaited<ReturnType<typeof getSecretValueForLlmProviderApiKey>>;
  try {
    apiKey = await getSecretValueForLlmProviderApiKey(target.key.secretId);
  } catch (error) {
    logger.warn(
      { organizationId, errorName: errorName(error) },
      "Nocturne: the decision key's secret could not be read",
    );
    return { kind: "unavailable", provider, model };
  }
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
        await NocturneRunModel.admit(lease);
        const result = await askDecisionQuestions({
          caller: "nocturne",
          provider,
          model,
          apiKey,
          baseUrl,
          state,
          questions,
          parseAnswers: nocturneDecisionAnswers(questions),
          timeoutMs: DECISION_TIMEOUT_MS,
          signal,
        });
        if (result.ok) {
          await NocturneRunModel.addDecisionCall({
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

export type NocturneDecisions =
  | { kind: "disabled" }
  | { kind: "enabled"; client: NocturneDecisionClient }
  /** Configured, but its secret could not be read now. */
  | {
      kind: "unavailable";
      provider: NocturneDecisionProvider;
      model: string;
    };

/**
 * The key and model decisions may run on, as the settings name them: a key of
 * the organization that the organization at large may use (a run has no user
 * whose own grants could stand in), of a provider that serves decisions, and
 * a model of that provider; without a model, only a Jev key has a default.
 * Saving the settings and every run check it alike. Only saving also requires
 * the key to offer the model as a decision model (`offersDecisionModel`): a
 * run does not turn decisions off over a model sync.
 */
export async function decisionTarget(params: {
  organizationId: string;
  llmApiKeyId: string;
  modelId: string | null;
}): Promise<
  | {
      ok: true;
      key: LlmProviderApiKey;
      provider: NocturneDecisionProvider;
      model: string;
    }
  | { ok: false; problem: "key" | "model" }
> {
  const { organizationId, llmApiKeyId, modelId } = params;
  const [key, organizationWide] = await Promise.all([
    LlmProviderApiKeyModel.findById(llmApiKeyId),
    LlmProviderApiKeyModel.findOrganizationWideKeyIds(organizationId),
  ]);
  if (
    key?.organizationId !== organizationId ||
    key.userId !== null ||
    !organizationWide.includes(key.id) ||
    !isNocturneDecisionProvider(key.provider)
  ) {
    return { ok: false, problem: "key" };
  }
  const provider = key.provider;
  const model = await modelOf(provider, modelId);
  return model === null
    ? { ok: false, problem: "model" }
    : { ok: true, key, provider, model };
}

/** Whether the key serves `model` as a decision model, as model sync marks them. */
export async function offersDecisionModel(
  key: Pick<LlmProviderApiKey, "id" | "provider">,
  model: string,
): Promise<boolean> {
  const synced = await LlmProviderApiKeyModelLinkModel.findDecisionModelIds(
    key.id,
  );
  // Jev's catalog is fixed, so a Jev key offers it before its first sync.
  return (
    synced.includes(model) ||
    (key.provider === "jev" &&
      (JEV_MODEL_IDS as readonly string[]).includes(model))
  );
}

export interface NocturneDecisionClient {
  provider: NocturneDecisionProvider;
  model: string;
  /**
   * One call, counted in the run's `decision` tokens when answered. Provider
   * failures come back typed; `NocturneLostClaim` is thrown.
   */
  ask(params: {
    questions: Wire.Questions;
    state: DecisionState;
    lease: NocturneRunLease;
    signal: AbortSignal;
  }): Promise<DecisionCallResult<Wire.Answers>>;
}

/** Work that needs the decision key's secret, which could not be read now. */
export class NocturneDecisionsUnavailable extends Error {
  override name = "NocturneDecisionsUnavailable";
}

/** What an answered call cost, as triage and scores keep it. */
export function decisionCostOf(
  result: Extract<DecisionCallResult<unknown>, { ok: true }>,
): NocturneDecisionCost {
  return {
    latencyMs: Math.round(result.latencyMs),
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    costUsd: result.costUsd,
  };
}

// === internal ===

const DISABLED: NocturneDecisions = { kind: "disabled" };

/** One short call: a slow answer is worth less than going on without it. */
const DECISION_TIMEOUT_MS = 30_000;

function isNocturneDecisionProvider(
  provider: string,
): provider is NocturneDecisionProvider {
  return (NOCTURNE_DECISION_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * The model the settings name, when it is the key's provider's; with none, a
 * Jev key asks Jev's default and any other key none.
 */
async function modelOf(
  provider: NocturneDecisionProvider,
  modelId: string | null,
): Promise<string | null> {
  if (modelId === null) {
    return provider === "jev" ? nocturneDecisionSpec().default_jev_model : null;
  }
  const model = await ModelModel.findById(modelId);
  return model?.provider === provider ? model.modelId : null;
}
