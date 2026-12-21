// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

"use client";

import type { SupportedProvider } from "@archestra/shared";
import { Plus } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AddKnowledgeKeyDialog } from "@/app/settings/knowledge/_parts/add-knowledge-key-dialog";
import { Button } from "@/components/kit/button";
import { Field } from "@/components/kit/field";
import {
  LlmModelSearchableSelect,
  type LlmModelSelectOption,
} from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import type { ModelCapabilities } from "@/lib/llm-models.query";
import type { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";

export type KnowledgeKey = NonNullable<
  ReturnType<typeof useAvailableLlmProviderApiKeys>["data"]
>[number];

/**
 * A section's key and model, side by side on a wide card and stacked on a
 * narrow one.
 */
export function KeyModelFields({
  keyField,
  modelField,
}: {
  keyField: ReactNode;
  modelField: ReactNode;
}) {
  return (
    <div className="@container">
      <div className="grid gap-4 @md:grid-cols-2">
        <Field label="Key">{keyField}</Field>
        <Field label="Model">{modelField}</Field>
      </div>
    </div>
  );
}

/**
 * The organization key a section runs on. With none to pick from it is the
 * way to add one (the page's first step when nothing is set up, so
 * `primaryAdd` makes it the primary button). A key that appears where there
 * were none (just added) is picked, unless `autoSelectFirstKey` is off: an
 * optional section would otherwise be left half set up, a key with no model.
 */
export function KeyPicker({
  label,
  keys,
  value,
  onChange,
  disabled,
  forEmbedding = false,
  autoSelectFirstKey = true,
  primaryAdd = false,
}: {
  label: string;
  keys: KnowledgeKey[];
  value: string | null;
  onChange: (keyId: string | null) => void;
  disabled: boolean;
  forEmbedding?: boolean;
  autoSelectFirstKey?: boolean;
  primaryAdd?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const previousCount = useRef<number | null>(null);
  useEffect(() => {
    const previous = previousCount.current;
    previousCount.current = keys.length;
    if (autoSelectFirstKey && previous === 0 && keys.length > 0 && !value) {
      onChange(keys[0].id);
    }
  }, [keys, value, onChange, autoSelectFirstKey]);

  return (
    <>
      {keys.length === 0 ? (
        disabled ? (
          <p className="flex h-8 items-center text-sm text-muted-foreground">
            No key yet
          </p>
        ) : (
          <Button
            type="button"
            variant={primaryAdd ? "primary" : "secondary"}
            className="w-full"
            onClick={() => setAdding(true)}
          >
            <Plus aria-hidden />
            Add provider key
          </Button>
        )
      ) : (
        <LlmProviderApiKeyDropdown
          triggerVariant="kit"
          availableKeys={keys}
          selectedApiKeyId={value}
          disabled={disabled}
          open={false}
          onOpenChange={() => {}}
          onSelectKey={onChange}
          onAddApiKey={disabled ? undefined : () => setAdding(true)}
          triggerAriaLabel={label}
          emptyTriggerLabel="Select a key"
          triggerClassName="w-full"
        />
      )}
      <AddKnowledgeKeyDialog
        open={adding}
        onOpenChange={setAdding}
        forEmbedding={forEmbedding}
      />
    </>
  );
}

/** A section's model, from the models of its key's provider. */
export function ModelPicker({
  label,
  value,
  onChange,
  options,
  loading,
  hasKey,
  disabled,
  emptyMessage,
}: {
  label: string;
  value: string | null;
  onChange: (model: string | null) => void;
  options: LlmModelSelectOption[];
  loading: boolean;
  hasKey: boolean;
  disabled: boolean;
  emptyMessage?: string;
}) {
  return (
    <LlmModelSearchableSelect
      variant="kit"
      ariaLabel={label}
      value={hasKey ? (value ?? "") : ""}
      onValueChange={(next) => onChange(next || null)}
      options={options}
      placeholder={
        !hasKey
          ? "Pick a key first"
          : loading
            ? "Loading models…"
            : "Select a model"
      }
      emptyMessage={emptyMessage}
      className="w-full"
      disabled={disabled || !hasKey || loading}
    />
  );
}

/** A model as a picker option, with its id as the second line when renamed. */
export function modelOption(
  model: {
    id: string;
    provider: SupportedProvider;
    displayName?: string | null;
    capabilities?: ModelCapabilities;
    isFree?: boolean;
    isBest?: boolean;
  },
  badge?: string,
): LlmModelSelectOption {
  const name = model.displayName ?? model.id;
  return {
    value: model.id,
    model: name,
    modelId: model.id,
    provider: model.provider,
    description: name === model.id ? undefined : model.id,
    capabilities: model.capabilities,
    isFree: model.isFree,
    isBest: model.isBest,
    badge,
  };
}
