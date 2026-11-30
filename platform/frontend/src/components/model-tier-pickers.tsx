"use client";

import { useId } from "react";
import {
  LlmModelSearchableSelect,
  type LlmModelSelectOption,
} from "@/components/llm-model-select";
import { Label } from "@/components/ui/label";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { type LlmModel, useLlmModels } from "@/lib/llm-models.query";

type ModelTier = "fast" | "smart";

/** Fast/smart model ids (models.id) of a trio; null falls back to the default. */
export type ModelTierSelection = Record<ModelTier, string | null>;

export const EMPTY_MODEL_TIERS: ModelTierSelection = {
  fast: null,
  smart: null,
};

const TIERS: ModelTier[] = ["fast", "smart"];
const TIER_LABELS: Record<ModelTier, string> = {
  fast: "Fast model",
  smart: "Smart model",
};
// LlmModelSearchableSelect's value for its includeAllOption entry.
const UNSET = "all";

/**
 * Fast and Smart model pickers of the organization trio: the models a forked
 * subagent runs on when its parent asks for a faster or smarter tier. Each
 * tier may be on any provider; an unset tier falls back to the parent
 * provider's default. Auto routers have tiers of their own.
 *
 * Models of a provider the organization turned off are not offered. A tier
 * already saved on one stays listed, marked, so it can be seen and changed.
 */
export function ModelTierPickers({
  value,
  onChange,
  disabled = false,
}: {
  value: ModelTierSelection;
  onChange: (value: ModelTierSelection) => void;
  disabled?: boolean;
}) {
  const { data, isPending } = useLlmModels();
  const providerCatalog = useModelProviderCatalog();
  const idPrefix = useId();
  const models = data ?? [];
  const candidates = models.filter(
    (model) =>
      model.capabilities?.supportsToolCalling !== false &&
      !providerCatalog.isHidden(model.provider),
  );

  return (
    <div className="flex flex-col gap-2">
      {TIERS.map((tier) => (
        <div key={tier} className="flex min-w-0 flex-col gap-1">
          <Label
            htmlFor={`${idPrefix}-${tier}`}
            className="text-xs text-muted-foreground"
          >
            {TIER_LABELS[tier]}
          </Label>
          <LlmModelSearchableSelect
            id={`${idPrefix}-${tier}`}
            value={isPending ? "" : (value[tier] ?? UNSET)}
            onValueChange={(next) =>
              onChange({ ...value, [tier]: next === UNSET ? null : next })
            }
            options={tierOptions({
              candidates,
              models,
              selected: value[tier],
              isProviderTurnedOff: providerCatalog.isHidden,
            })}
            includeAllOption
            allLabel="Provider default"
            placeholder="Loading models..."
            className="w-full"
            disabled={disabled || isPending}
          />
        </div>
      ))}
    </div>
  );
}

function toOption(model: LlmModel): LlmModelSelectOption {
  return {
    value: model.dbId,
    model: model.displayName ?? model.id,
    modelId: model.id,
    provider: model.provider,
    isBest: model.isBest,
  };
}

// A saved model that is no longer a valid tier choice stays listed (and
// selected) so it can be seen and cleared rather than silently hidden.
function tierOptions(params: {
  candidates: LlmModel[];
  models: LlmModel[];
  selected: string | null;
  isProviderTurnedOff: (provider: LlmModel["provider"]) => boolean;
}): LlmModelSelectOption[] {
  const { candidates, models, selected, isProviderTurnedOff } = params;
  const options = candidates.map(toOption);
  if (!selected || candidates.some((model) => model.dbId === selected)) {
    return options;
  }
  const saved = models.find((model) => model.dbId === selected);
  return saved
    ? [
        ...options,
        {
          ...toOption(saved),
          badge: isProviderTurnedOff(saved.provider)
            ? "Provider turned off"
            : "No tool calling",
        },
      ]
    : options;
}
