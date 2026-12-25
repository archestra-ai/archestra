"use client";

import { providerSupportsChat } from "@archestra/shared";
import { useMemo } from "react";
import { TIER_NAMES } from "@/app/llm/auto-routing/_parts/tiers";
import type { LlmModelSelectOption } from "@/components/llm-model-select";
import type { AutoRouter, AutoRoutingState } from "@/lib/auto-routing.query";
import { useModelsWithApiKeys } from "@/lib/llm-models.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { chatLimit } from "./router-form";

export type TierOptions = ReturnType<typeof useTierOptions>;

/**
 * The organization-wide keys a tier may run on, plus any key a tier is saved
 * on so the page can name it, and each key's chat models by catalog id.
 */
export function useTierOptions(
  router: AutoRouter | null,
  state: AutoRoutingState,
) {
  const { eligibleApiKeyIds } = state;
  const tiers = router?.tiers;
  // Only a key list that loaded proves the organization has no key.
  const { data: allKeys = [], isSuccess: keysLoaded } = useLlmProviderApiKeys();
  const { data: models = [] } = useModelsWithApiKeys({
    includeAssignments: false,
  });
  const eligible = useMemo(
    () => new Set(eligibleApiKeyIds),
    [eligibleApiKeyIds],
  );
  const keys = useMemo(() => {
    const saved = new Set(TIER_NAMES.map((tier) => tiers?.[tier]?.apiKey.id));
    return allKeys.filter(
      (key) =>
        (eligible.has(key.id) || saved.has(key.id)) &&
        providerSupportsChat(key.provider),
    );
  }, [allKeys, eligible, tiers]);
  const modelsByKey = useMemo(() => {
    const byKey = new Map<string, LlmModelSelectOption[]>();
    for (const model of models) {
      // Decision-only models answer no chat: they are decision models.
      if (
        model.ignored ||
        model.embeddingDimensions ||
        (model.outputModalities && !model.outputModalities.includes("text"))
      ) {
        continue;
      }
      for (const key of model.apiKeys) {
        byKey.set(key.id, [
          ...(byKey.get(key.id) ?? []),
          {
            value: model.id,
            model: model.description || model.modelId,
            modelId: model.modelId,
            provider: model.provider,
            badge:
              chatLimit(model) === "responses-only"
                ? "Responses only"
                : undefined,
          },
        ]);
      }
    }
    return byKey;
  }, [models]);
  const chatLimits = useMemo(
    () =>
      new Map(
        models.flatMap((model) => {
          const kind = chatLimit(model);
          const name = model.description || model.modelId;
          return kind ? [[model.id, { kind, name }] as const] : [];
        }),
      ),
    [models],
  );
  /** A model's provider id by catalog id, for the facts. */
  const modelName = (id: string) =>
    models.find((each) => each.id === id)?.modelId ?? null;
  return { keys, keysLoaded, eligible, modelsByKey, chatLimits, modelName };
}

/**
 * The organization-wide keys of decision providers that serve a decision
 * model (plus the saved key, so the page can name it), and each key's
 * decision models by provider model id, the name a router stores.
 */
export function useDecisionOptions(
  state: AutoRoutingState,
  savedKeyId: string,
) {
  const { data: allKeys = [] } = useLlmProviderApiKeys();
  const { data: models = [] } = useModelsWithApiKeys({
    includeAssignments: false,
  });
  const modelsByKey = useMemo(() => {
    const byKey = new Map<string, LlmModelSelectOption[]>();
    for (const model of models) {
      if (model.ignored || !model.outputModalities?.includes("decisions")) {
        continue;
      }
      for (const key of model.apiKeys) {
        byKey.set(key.id, [
          ...(byKey.get(key.id) ?? []),
          {
            value: model.modelId,
            model: model.description || model.modelId,
            modelId: model.modelId,
            provider: model.provider,
          },
        ]);
      }
    }
    // Jev's catalog is fixed, so a Jev key offers its default model before
    // its first sync, as the backend accepts.
    for (const key of allKeys) {
      if (key.provider === "jev" && !byKey.has(key.id)) {
        byKey.set(key.id, [
          {
            value: state.defaultDecisionModel,
            model: state.defaultDecisionModel,
            modelId: state.defaultDecisionModel,
            provider: "jev",
          },
        ]);
      }
    }
    return byKey;
  }, [models, allKeys, state.defaultDecisionModel]);
  const keys = useMemo(() => {
    const offered = new Set(
      state.decisionProviders.flatMap((provider) =>
        provider.apiKeys.map((key) => key.id),
      ),
    );
    return allKeys.filter(
      (key) =>
        key.id === savedKeyId ||
        (offered.has(key.id) && modelsByKey.has(key.id)),
    );
  }, [allKeys, state.decisionProviders, modelsByKey, savedKeyId]);
  return { keys, modelsByKey };
}
