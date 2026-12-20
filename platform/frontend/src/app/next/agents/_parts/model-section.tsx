"use client";

import { useMemo, useState } from "react";
import { pickConnectionModel } from "@/components/agent-form.utils";
import { Card } from "@/components/kit/card";
import { Field } from "@/components/kit/field";
import { Section } from "@/components/kit/section";
import {
  LlmModelSearchableSelect,
  type LlmModelSelectOption,
} from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { useLlmProviderApiKeyCreateDialog } from "@/components/use-llm-provider-api-key-create-dialog";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useOrganizationDefaultModel } from "@/lib/hooks/use-organization-default-model";
import { useModelsWithApiKeys } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useAvailableModelPools } from "@/lib/model-pools.query";
import { EMPTY_MODEL, type ModelChoice } from "./agent-draft";

/**
 * Which model the agent answers with: the organization default, a model
 * pool, an auto router, or a provider key and one of its models. Held in
 * the page's draft and saved with its bar.
 */
export function ModelSection({
  value,
  onChange,
  disabled,
  isBuiltIn,
}: {
  value: ModelChoice;
  onChange: (next: ModelChoice) => void;
  disabled: boolean;
  /** Built-in agents are not offered auto routers, as before. */
  isBuiltIn: boolean;
}) {
  const [keyOpen, setKeyOpen] = useState(false);
  const { data: canReadKeys } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const { data: canReadModels } = useHasPermissions({ llmModel: ["read"] });
  const { data: keys = [] } = useAvailableLlmProviderApiKeys({
    includeKeyId: value.llmApiKeyId ?? undefined,
    enabled: !!canReadKeys,
  });
  const { data: models = [] } = useModelsWithApiKeys({
    includeAssignments: false,
    enabled: !!canReadModels,
  });
  const { data: pools = [] } = useAvailableModelPools();
  const organizationDefault = useOrganizationDefaultModel();

  const modelsByKey = useMemo(() => {
    const byKey = new Map<string, LlmModelSelectOption[]>();
    for (const model of models) {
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
          },
        ]);
      }
    }
    return byKey;
  }, [models]);

  const selectKey = (keyId: string) => {
    const key = keys.find((each) => each.id === keyId);
    const options = modelsByKey.get(keyId) ?? [];
    // A new key has other models: its best one is picked for a start.
    const modelId = pickConnectionModel({
      bestModelId: key?.bestModelId,
      compatibleModels: options.map((option) => ({ dbId: option.value })),
    });
    onChange({ ...EMPTY_MODEL, llmApiKeyId: keyId, modelId });
  };
  const { onAddApiKey, createDialog, cancelPendingCreatedKeySelection } =
    useLlmProviderApiKeyCreateDialog({
      availableKeys: keys,
      onSelectKey: selectKey,
      onBeforeOpen: () => setKeyOpen(false),
    });

  const autoRouters = isBuiltIn ? [] : organizationDefault.autoRouters;
  const savedRouterMissing =
    !!value.autoRouterId &&
    !autoRouters.some((router) => router.id === value.autoRouterId);
  const routers = [
    ...autoRouters,
    // A saved router that is no longer offered stays listed as the
    // selection, so the reader can see it and move off it.
    ...(savedRouterMissing && value.autoRouterId
      ? [{ id: value.autoRouterId, label: "Auto", description: undefined }]
      : []),
  ];
  const onKey = !!value.llmApiKeyId;
  const pick = (next: ModelChoice) => {
    cancelPendingCreatedKeySelection();
    onChange(next);
    setKeyOpen(false);
  };

  return (
    <Section title="Model">
      <Card className="@container">
        <div className="grid gap-4 @lg:grid-cols-2">
          <Field label="Provider key">
            <LlmProviderApiKeyDropdown
              triggerVariant="kit"
              availableKeys={keys}
              selectedApiKeyId={value.llmApiKeyId}
              open={keyOpen}
              onOpenChange={setKeyOpen}
              disabled={disabled}
              onSelectKey={(keyId) => {
                cancelPendingCreatedKeySelection();
                selectKey(keyId);
                setKeyOpen(false);
              }}
              onAddApiKey={onAddApiKey}
              pools={pools}
              selectedPoolId={value.modelPoolId}
              onSelectPool={(poolId) =>
                pick({ ...EMPTY_MODEL, modelPoolId: poolId })
              }
              autoRouters={routers.map((router) => ({
                id: router.id,
                label: router.label,
                description: router.description,
                selected: router.id === value.autoRouterId,
                onSelect: () =>
                  pick({ ...EMPTY_MODEL, autoRouterId: router.id }),
              }))}
              allowOrganizationDefault
              organizationDefaultSelected={
                !value.llmApiKeyId && !value.modelPoolId && !value.autoRouterId
              }
              organizationDefaultDescription={
                organizationDefault.label ?? undefined
              }
              onSelectOrganizationDefault={() => pick(EMPTY_MODEL)}
              triggerAriaLabel="Provider key"
            />
          </Field>
          <Field label="Model">
            <LlmModelSearchableSelect
              variant="kit"
              options={
                value.llmApiKeyId
                  ? (modelsByKey.get(value.llmApiKeyId) ?? [])
                  : []
              }
              value={value.modelId ?? ""}
              onValueChange={(modelId) => onChange({ ...value, modelId })}
              disabled={disabled || !onKey}
              placeholder={
                onKey
                  ? "Select a model"
                  : value.modelPoolId
                    ? "Set by the model pool"
                    : value.autoRouterId
                      ? "Picked per session"
                      : (organizationDefault.label ?? "Organization default")
              }
              emptyMessage="This key has no synced models."
              ariaLabel="Model"
            />
          </Field>
        </div>
      </Card>
      {createDialog}
    </Section>
  );
}
