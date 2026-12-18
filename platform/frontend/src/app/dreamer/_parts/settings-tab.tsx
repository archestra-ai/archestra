"use client";

import { providerSupportsChat } from "@archestra/shared";
import type {
  DreamerRepoAccess,
  DreamerThresholds,
  PutDreamerSettingsBody,
} from "@archestra/shared/dreamer";
import { Info } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useGithubAppConfigs,
  useGithubPats,
} from "@/lib/github/github-credentials.query";
import { useLlmModels } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import {
  type DreamerSettings,
  useDreamerRepoAccess,
  useDreamerSettings,
  useSaveDreamerRepoAccess,
  useSaveDreamerSettings,
} from "./dreamer.query";

/**
 * The organization's dreamer settings: the LLM key and the model of the
 * Miner and of the run, the Grouper's model, the Miner's batching, and the
 * thresholds of the steps; for admins, the repository access too.
 */
export function SettingsTab() {
  const settings = useDreamerSettings();
  const { data: admin } = useHasPermissions({
    organizationSettings: ["update"],
  });
  if (settings.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the settings"
        onRetry={() => settings.refetch()}
      />
    );
  }
  if (!settings.data) return null;
  return (
    <div className="flex flex-col gap-12">
      <SettingsForm settings={settings.data} />
      {admin ? <RepoAccessSection /> : null}
    </div>
  );
}

// === internal ===

/** A step's LLM key and its model, two fields of the settings that go together. */
type StepFields = {
  label: string;
  description: string;
  keyField: "minerLlmApiKeyId" | "runLlmApiKeyId";
  modelField: "minerModelId" | "runModelId";
};

const STEPS: StepFields[] = [
  {
    label: "Miner",
    description: "Reviews each uploaded session and writes its record.",
    keyField: "minerLlmApiKeyId",
    modelField: "minerModelId",
  },
  {
    label: "Run",
    description:
      "Groups the records into insights and writes the proposals (the Grouper and the Curator).",
    keyField: "runLlmApiKeyId",
    modelField: "runModelId",
  },
];

const THRESHOLDS: {
  key: keyof DreamerThresholds;
  label: string;
  min: number;
}[] = [
  { key: "minPrompts", label: "Prompts a session needs for a record", min: 0 },
  { key: "minMinutes", label: "Minutes a session needs for a record", min: 0 },
  { key: "insightSessions", label: "Sessions a new insight needs", min: 0 },
  // One person is never a team.
  { key: "teamPeople", label: "People a team change needs", min: 2 },
];

type DreamerSettingsForm = UseFormReturn<PutDreamerSettingsBody>;

function SettingsForm({ settings }: { settings: DreamerSettings }) {
  const save = useSaveDreamerSettings();
  const form = useForm<PutDreamerSettingsBody>({
    defaultValues: inputOf(settings),
  });
  const { reset } = form;
  useEffect(() => reset(inputOf(settings)), [settings, reset]);
  const valid = isValidInput(form.watch());

  return (
    <form
      className="flex max-w-2xl flex-col gap-8"
      onSubmit={form.handleSubmit((values) => save.mutate(values))}
    >
      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Models</h2>
        {STEPS.map((step) => (
          <StepModel key={step.keyField} form={form} step={step} />
        ))}
        <GrouperModel form={form} />
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Controller
              control={form.control}
              name="minerBatch"
              render={({ field }) => (
                <Switch
                  id="dreamer-miner-batch"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <Label htmlFor="dreamer-miner-batch">Batch the Miner</Label>
          </div>
          <InlineNotice variant="info">
            <Info />
            <InlineNoticeText>
              Only when the Miner's model is served by OpenRouter. OpenRouter
              keeps batch inputs for up to 30 days.
            </InlineNoticeText>
          </InlineNotice>
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Thresholds</h2>
        <p className="text-sm text-muted-foreground">
          The next review of a session and the next run use them. Records the
          Miner already wrote stay as they are.
        </p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {THRESHOLDS.map(({ key, label, min }) => (
            <div key={key} className="flex flex-col gap-1.5">
              <Label htmlFor={`dreamer-${key}`}>{label}</Label>
              <Input
                id={`dreamer-${key}`}
                type="number"
                min={min}
                step={1}
                {...form.register(`thresholds.${key}`, { valueAsNumber: true })}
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

/** Whole thresholds at their minimums, and each step's key with a model or neither. */
function isValidInput(input: PutDreamerSettingsBody): boolean {
  return (
    THRESHOLDS.every(
      ({ key, min }) =>
        Number.isInteger(input.thresholds[key]) && input.thresholds[key] >= min,
    ) &&
    STEPS.every(
      ({ keyField, modelField }) => !!input[keyField] === !!input[modelField],
    )
  );
}

/** A step's LLM key and model; "Organization default" clears both. */
function StepModel({
  form,
  step,
}: {
  form: DreamerSettingsForm;
  step: StepFields;
}) {
  const keyId = form.watch(step.keyField);
  const modelId = form.watch(step.modelField);
  const [open, setOpen] = useState(false);
  const { data: apiKeys } = useAvailableLlmProviderApiKeys({
    includeKeyId: keyId ?? undefined,
    toastOnError: false,
  });
  const keys = useMemo(
    () => (apiKeys ?? []).filter((key) => providerSupportsChat(key.provider)),
    [apiKeys],
  );
  const { options, loading } = useKeyModelOptions(keyId);
  const set = (nextKeyId: string | null, nextModelId: string | null) => {
    form.setValue(step.keyField, nextKeyId, { shouldDirty: true });
    form.setValue(step.modelField, nextModelId, { shouldDirty: true });
    // The Grouper's model is one of the run's key.
    if (step.keyField === "runLlmApiKeyId" && nextKeyId !== keyId) {
      form.setValue("grouperModelId", null, { shouldDirty: true });
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{step.label}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <LlmProviderApiKeyDropdown
          availableKeys={keys}
          selectedApiKeyId={keyId}
          open={open}
          onOpenChange={setOpen}
          onSelectKey={(value) => {
            setOpen(false);
            if (value !== keyId) set(value, null);
          }}
          allowOrganizationDefault
          organizationDefaultSelected={!keyId}
          onSelectOrganizationDefault={() => {
            setOpen(false);
            set(null, null);
          }}
          triggerVariant="select"
          triggerAriaLabel={`${step.label} LLM API key`}
          triggerClassName="w-full sm:w-80"
          popoverClassName="w-80"
        />
        {keyId ? (
          <LlmModelSearchableSelect
            value={modelId ?? ""}
            onValueChange={(value) => set(keyId, value)}
            options={options}
            placeholder={loading ? "Loading models..." : "Select model..."}
            className="w-full sm:w-80"
            disabled={loading}
          />
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">{step.description}</p>
    </div>
  );
}

/**
 * The Grouper's model: one of the run's key, or of the organization's
 * default key when the run has none; "Same as the run model" clears it.
 */
function GrouperModel({ form }: { form: DreamerSettingsForm }) {
  const { data: organization } = useOrganization();
  const runKeyId = form.watch("runLlmApiKeyId");
  const modelId = form.watch("grouperModelId");
  const keyId = runKeyId ?? organization?.defaultLlmApiKeyId ?? null;
  const { options, loading } = useKeyModelOptions(keyId);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Grouper</Label>
      <LlmModelSearchableSelect
        value={modelId ?? SAME_AS_RUN}
        onValueChange={(value) =>
          form.setValue(
            "grouperModelId",
            value === SAME_AS_RUN ? null : value,
            { shouldDirty: true },
          )
        }
        options={options}
        includeAllOption
        allLabel="Same as the run model"
        placeholder={loading ? "Loading models..." : "Select model..."}
        className="w-full sm:w-80"
        disabled={!keyId || loading}
      />
      <p className="text-xs text-muted-foreground">
        Groups the records into insights. A model of the run's key.
      </p>
    </div>
  );
}

/** `LlmModelSearchableSelect`'s value for its "all" option. */
const SAME_AS_RUN = "all";

/** The models of a key, as the model select lists them. */
function useKeyModelOptions(keyId: string | null) {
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
  return { options, loading: !!keyId && (isPending || isPlaceholderData) };
}

/**
 * Admins only: the GitHub App or GitHub token that the Curator reads the
 * listed repositories with and that opens pull requests in them, and those
 * repositories. Saved apart from the settings above.
 */
function RepoAccessSection() {
  const access = useDreamerRepoAccess();
  if (access.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the repository access"
        onRetry={() => access.refetch()}
      />
    );
  }
  if (!access.data) return null;
  return <RepoAccessForm access={access.data} />;
}

type RepoAccessValues = { appId: string | null; allowlist: string };

function RepoAccessForm({ access }: { access: DreamerRepoAccess }) {
  const save = useSaveDreamerRepoAccess();
  const apps = useGithubAppConfigs();
  const tokens = useGithubPats();
  const form = useForm<RepoAccessValues>({
    defaultValues: repoAccessValuesOf(access),
  });
  const { reset } = form;
  useEffect(() => reset(repoAccessValuesOf(access)), [access, reset]);

  return (
    <form
      className="flex max-w-2xl flex-col gap-4"
      onSubmit={form.handleSubmit(({ appId, allowlist }) => {
        const repos = allowlist
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        save.mutate({
          githubAppConfigId: appId,
          repoAllowlist: repos.length > 0 ? repos : null,
        });
      })}
    >
      <h2 className="text-base font-semibold">Repository access</h2>
      <p className="text-sm text-muted-foreground">
        The Curator reads a repository to check its proposals, and Open pull
        request opens the pull request of a shared change in it. Both use the
        GitHub App or GitHub token below, and only in the repositories listed
        below. Anyone in the organization whose sessions mention a listed
        repository can see proposals derived from it. With no list, the Curator
        reads public github.com repositories only, anonymously, and no pull
        request opens.
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="dreamer-github-app">GitHub App or token</Label>
        <Controller
          control={form.control}
          name="appId"
          render={({ field }) => (
            <SearchableSelect
              id="dreamer-github-app"
              value={field.value ?? NO_APP}
              onValueChange={(value) =>
                field.onChange(value === NO_APP ? null : value)
              }
              items={[
                ...(apps.data ?? []).map((app) => ({
                  value: app.id,
                  label: app.name,
                  description: "GitHub App",
                })),
                ...(tokens.data ?? []).map((token) => ({
                  value: token.id,
                  label: token.name,
                  description: "GitHub token",
                })),
              ]}
              pinnedItems={[{ value: NO_APP, label: "None" }]}
              placeholder={
                apps.isPending || tokens.isPending
                  ? "Loading..."
                  : "Select a GitHub App or token"
              }
              className="w-full sm:w-80"
            />
          )}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="dreamer-repo-allowlist">Repositories</Label>
        <Textarea
          id="dreamer-repo-allowlist"
          rows={4}
          {...form.register("allowlist")}
          placeholder="github.com/owner/repo"
        />
        <p className="text-xs text-muted-foreground">
          One per line, as host/owner/repo. Empty: no repository is read with
          the App or token. To open pull requests, it needs write access to
          their contents and pull requests.
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

const NO_APP = "none";

function repoAccessValuesOf(access: DreamerRepoAccess): RepoAccessValues {
  return {
    appId: access.githubAppConfigId,
    allowlist: (access.repoAllowlist ?? []).join("\n"),
  };
}

function inputOf(settings: DreamerSettings): PutDreamerSettingsBody {
  return {
    minerLlmApiKeyId: settings.minerLlmApiKeyId,
    minerModelId: settings.minerModelId,
    runLlmApiKeyId: settings.runLlmApiKeyId,
    runModelId: settings.runModelId,
    grouperModelId: settings.grouperModelId,
    minerBatch: settings.minerBatch,
    thresholds: settings.thresholds,
  };
}
