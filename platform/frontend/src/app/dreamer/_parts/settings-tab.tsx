"use client";

import { providerSupportsChat } from "@archestra/shared";
import { useEffect, useMemo, useState } from "react";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLlmModels } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import {
  type DreamerSettings,
  type DreamerSettingsInput,
  type DreamerThresholds,
  useDreamerSettings,
  useSaveDreamerSettings,
} from "./dreamer.query";

/**
 * The organization's dreamer settings: the LLM key and the model of the
 * Miner and of the run, and the thresholds of the steps.
 */
export function SettingsTab() {
  const settings = useDreamerSettings();
  if (settings.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the settings"
        onRetry={() => settings.refetch()}
      />
    );
  }
  if (!settings.data) return null;
  return <SettingsForm settings={settings.data} />;
}

// === internal ===

const STEPS: {
  key: "miner" | "run";
  label: string;
  description: string;
}[] = [
  {
    key: "miner",
    label: "Miner",
    description: "Reviews each uploaded session and writes its record.",
  },
  {
    key: "run",
    label: "Run",
    description:
      "Groups the records into insights and writes the proposals (the Grouper and the Curator).",
  },
];

const THRESHOLDS: { key: keyof DreamerThresholds; label: string }[] = [
  { key: "minPrompts", label: "Prompts a session needs for a record" },
  { key: "minMinutes", label: "Minutes a session needs for a record" },
  { key: "insightSessions", label: "Sessions a new insight needs" },
  { key: "ruleSessions", label: "Sessions a rule needs" },
  { key: "editSessions", label: "Sessions a skill edit needs" },
  { key: "setupSessions", label: "Sessions a fix by a coding agent needs" },
  { key: "skillSessions", label: "Sessions a new skill needs" },
  { key: "skillDays", label: "Days a new skill needs" },
  { key: "teamPeople", label: "People a shared change needs" },
];

function SettingsForm({ settings }: { settings: DreamerSettings }) {
  const save = useSaveDreamerSettings();
  const [form, setForm] = useState<DreamerSettingsInput>(() =>
    inputOf(settings),
  );
  useEffect(() => setForm(inputOf(settings)), [settings]);

  const valid =
    THRESHOLDS.every(({ key }) => Number.isInteger(form.thresholds[key])) &&
    !!form.minerLlmApiKeyId === !!form.minerModelId &&
    !!form.runLlmApiKeyId === !!form.runModelId;

  return (
    <form
      className="flex max-w-2xl flex-col gap-8"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(form);
      }}
    >
      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Models</h2>
        {STEPS.map(({ key, label, description }) => (
          <StepModel
            key={key}
            label={label}
            description={description}
            keyId={form[`${key}LlmApiKeyId`]}
            modelId={form[`${key}ModelId`]}
            onChange={(keyId, modelId) =>
              setForm({
                ...form,
                [`${key}LlmApiKeyId`]: keyId,
                [`${key}ModelId`]: modelId,
              })
            }
          />
        ))}
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Thresholds</h2>
        <p className="text-sm text-muted-foreground">
          The next review of a session and the next run use them. Records the
          Miner already wrote stay as they are.
        </p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {THRESHOLDS.map(({ key, label }) => (
            <div key={key} className="flex flex-col gap-1.5">
              <Label htmlFor={`dreamer-${key}`}>{label}</Label>
              <Input
                id={`dreamer-${key}`}
                type="number"
                min={0}
                step={1}
                value={
                  Number.isNaN(form.thresholds[key]) ? "" : form.thresholds[key]
                }
                onChange={(event) =>
                  setForm({
                    ...form,
                    thresholds: {
                      ...form.thresholds,
                      [key]: event.target.valueAsNumber,
                    },
                  })
                }
              />
              <p className="text-xs text-muted-foreground">
                Default: {settings.defaultThresholds[key]}
              </p>
            </div>
          ))}
        </div>
      </section>

      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!valid || save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

/** A step's LLM key and model; "Organization default" clears both. */
function StepModel(props: {
  label: string;
  description: string;
  keyId: string | null;
  modelId: string | null;
  onChange: (keyId: string | null, modelId: string | null) => void;
}) {
  const { keyId } = props;
  const [open, setOpen] = useState(false);
  const { data: apiKeys } = useAvailableLlmProviderApiKeys({
    includeKeyId: keyId ?? undefined,
    toastOnError: false,
  });
  const keys = useMemo(
    () => (apiKeys ?? []).filter((key) => providerSupportsChat(key.provider)),
    [apiKeys],
  );
  const {
    data: models,
    isPending,
    isPlaceholderData,
  } = useLlmModels({ apiKeyId: keyId ?? undefined });
  const options = useMemo(
    () =>
      !keyId || !models || isPlaceholderData
        ? []
        : models.map((model) => ({
            value: model.dbId,
            model: model.displayName ?? model.id,
            modelId: model.id,
            provider: model.provider,
            isFree: model.isFree,
            isBest: model.isBest,
          })),
    [keyId, models, isPlaceholderData],
  );
  const loading = !!keyId && (isPending || isPlaceholderData);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{props.label}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <LlmProviderApiKeyDropdown
          availableKeys={keys}
          selectedApiKeyId={keyId}
          open={open}
          onOpenChange={setOpen}
          onSelectKey={(value) => {
            setOpen(false);
            if (value !== keyId) props.onChange(value, null);
          }}
          allowOrganizationDefault
          organizationDefaultSelected={!keyId}
          onSelectOrganizationDefault={() => {
            setOpen(false);
            props.onChange(null, null);
          }}
          triggerVariant="select"
          triggerAriaLabel={`${props.label} LLM API key`}
          triggerClassName="w-full sm:w-80"
          popoverClassName="w-80"
        />
        {keyId ? (
          <LlmModelSearchableSelect
            value={props.modelId ?? ""}
            onValueChange={(value) => props.onChange(keyId, value)}
            options={options}
            placeholder={loading ? "Loading models..." : "Select model..."}
            className="w-full sm:w-80"
            disabled={loading}
          />
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">{props.description}</p>
    </div>
  );
}

function inputOf(settings: DreamerSettings): DreamerSettingsInput {
  return {
    minerLlmApiKeyId: settings.minerLlmApiKeyId,
    minerModelId: settings.minerModelId,
    runLlmApiKeyId: settings.runLlmApiKeyId,
    runModelId: settings.runModelId,
    thresholds: settings.thresholds,
  };
}
