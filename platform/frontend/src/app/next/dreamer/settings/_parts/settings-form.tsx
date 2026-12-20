"use client";

import {
  type DreamerRepoAccess,
  type PutDreamerSettingsBody,
  PutDreamerSettingsBodySchema,
} from "@archestra/shared/dreamer";
import { type ReactNode, useEffect, useId } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import {
  type DreamerSettings,
  useSaveDreamerSettings,
} from "@/app/dreamer/_parts/dreamer.query";
import {
  CURATOR,
  type DreamerSettingsForm,
  inputOf,
  keepGrouperChoice,
  MINER,
  type RepoAccessValues,
  repoAccessOf,
  repoAccessValuesOf,
  type StageFields,
  THRESHOLDS,
  useChatKeys,
  useKeyModelOptions,
} from "@/app/dreamer/_parts/settings-tab";
import { Card } from "@/components/kit/card";
import { Field, Input, Textarea } from "@/components/kit/field";
import { SaveBar } from "@/components/kit/save-bar";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useGithubAppConfigs,
  useGithubPats,
} from "@/lib/github/github-credentials.query";
import { useOrganization } from "@/lib/organization.query";
import { CleanDataSection } from "./clean-data-section";

/**
 * The settings and, for admins, the repository access (`access`, null for
 * others) and deleting all runs data. One save bar for both forms; they are
 * stored apart, so only a changed one is sent.
 */
export function SettingsForm({
  settings,
  access,
  admin,
}: {
  settings: DreamerSettings;
  access: DreamerRepoAccess | null;
  admin: boolean;
}) {
  const save = useSaveDreamerSettings();
  const form = useForm<PutDreamerSettingsBody>({
    defaultValues: inputOf(settings),
  });
  const { reset } = form;
  useEffect(() => reset(inputOf(settings)), [settings, reset]);
  const values = form.watch();
  const invalidThresholds = THRESHOLDS.filter(
    ({ key, min }) => !isThreshold(values.thresholds?.[key], min),
  );

  const accessForm = useForm<RepoAccessValues>({
    defaultValues: repoAccessValuesOf(access),
  });
  const { reset: resetAccess } = accessForm;
  useEffect(
    () => resetAccess(repoAccessValuesOf(access)),
    [access, resetAccess],
  );

  const dirty = form.formState.dirtyFields;
  const settingsChanged = form.formState.isDirty;
  const accessChanged = accessForm.formState.isDirty;
  const changes = [
    (dirty.minerLlmApiKeyId ||
      dirty.minerModelId ||
      dirty.grouperLlmApiKeyId ||
      dirty.grouperModelId ||
      dirty.runLlmApiKeyId ||
      dirty.runModelId ||
      dirty.minerBatch) &&
      "Models",
    dirty.thresholds && "Thresholds",
    accessChanged && "Repository access",
  ].filter((change): change is string => !!change);
  const problem =
    invalidThresholds.length > 0
      ? "Fix the thresholds to save."
      : PutDreamerSettingsBodySchema.safeParse(values).success
        ? null
        : "Some settings can't be saved as they are.";

  const submit = () => {
    if (problem || save.isPending) return;
    save.mutate({
      settings: settingsChanged ? form.getValues() : undefined,
      repoAccess:
        access && accessChanged
          ? repoAccessOf(accessForm.getValues(), access)
          : undefined,
    });
  };
  const discard = () => {
    reset(inputOf(settings));
    resetAccess(repoAccessValuesOf(access));
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={submit} />
      <Section title="Models">
        <Card className="space-y-6">
          {/* In the order the pipeline runs them. */}
          <StageRow form={form} stage={MINER} />
          <MinerBatch form={form} />
          <GrouperRow form={form} />
          <StageRow form={form} stage={CURATOR} />
          <EmbeddingsRow />
        </Card>
      </Section>
      <Section title="Thresholds">
        <Card className="grid gap-4 @container sm:grid-cols-2">
          {THRESHOLDS.map(({ key, label, min }) => (
            <Field
              key={key}
              label={label}
              hint={`Default: ${settings.defaultThresholds[key]}`}
              error={
                invalidThresholds.some((each) => each.key === key)
                  ? `Enter a whole number from ${min} to ${MAX_THRESHOLD}.`
                  : undefined
              }
            >
              <Input
                type="number"
                min={min}
                step={1}
                {...form.register(`thresholds.${key}`, { valueAsNumber: true })}
              />
            </Field>
          ))}
        </Card>
      </Section>
      {access && <RepoAccessFields form={accessForm} />}
      {admin && <CleanDataSection />}
      <SaveBar
        changes={changes}
        problem={problem}
        saving={save.isPending}
        onDiscard={discard}
        onSave={submit}
      />
    </>
  );
}

// === internal ===

/** A stage's name and what it does, over its key and its model. */
function StageLayout({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="@container space-y-2">
      <div>
        <p className="text-sm font-medium text-strong">{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="grid gap-2 @md:grid-cols-2">{children}</div>
    </div>
  );
}

/** A stage's LLM key and model; "Organization default" clears both. */
function StageRow({
  form,
  stage,
}: {
  form: DreamerSettingsForm;
  stage: StageFields;
}) {
  const keyId = form.watch(stage.keyField);
  const modelId = form.watch(stage.modelField);
  const keys = useChatKeys(keyId);
  const { options, loading } = useKeyModelOptions(keyId);
  const set = (nextKeyId: string | null, nextModelId: string | null) => {
    if (stage.keyField === "runLlmApiKeyId") keepGrouperChoice(form);
    form.setValue(stage.keyField, nextKeyId, { shouldDirty: true });
    form.setValue(stage.modelField, nextModelId, { shouldDirty: true });
  };
  return (
    <StageLayout label={stage.label} hint={stage.description}>
      <LlmProviderApiKeyDropdown
        triggerVariant="kit"
        availableKeys={keys}
        selectedApiKeyId={keyId}
        open={false}
        onOpenChange={() => {}}
        onSelectKey={(value) => {
          if (value !== keyId) set(value, null);
        }}
        allowOrganizationDefault
        organizationDefaultSelected={!keyId}
        onSelectOrganizationDefault={() => set(null, null)}
        triggerAriaLabel={`${stage.label} key`}
      />
      <LlmModelSearchableSelect
        variant="kit"
        ariaLabel={`${stage.label} model`}
        value={keyId ? (modelId ?? "") : ""}
        onValueChange={(value) => set(keyId, value)}
        options={options}
        placeholder={
          !keyId
            ? "Organization default"
            : loading
              ? "Loading models…"
              : "Select model"
        }
        disabled={!keyId || loading}
      />
    </StageLayout>
  );
}

/**
 * The Grouper's key and model. With no key of its own it runs on the
 * Curator's, and shows that key and model as its own.
 */
function GrouperRow({ form }: { form: DreamerSettingsForm }) {
  const { data: organization } = useOrganization();
  const runKeyId = form.watch("runLlmApiKeyId");
  const runModelId = form.watch("runModelId");
  const ownKeyId = form.watch("grouperLlmApiKeyId");
  const ownModelId = form.watch("grouperModelId");
  const keyId = ownKeyId ?? runKeyId;
  const modelId = ownModelId ?? (ownKeyId ? null : runModelId);
  // On the organization's default key, its models can still be picked from.
  const modelsKeyId = keyId ?? organization?.defaultLlmApiKeyId ?? null;
  const keys = useChatKeys(keyId);
  const { options, loading } = useKeyModelOptions(modelsKeyId);
  const setKey = (nextKeyId: string | null) => {
    if (nextKeyId !== null && nextKeyId === keyId) return;
    form.setValue("grouperLlmApiKeyId", nextKeyId, { shouldDirty: true });
    form.setValue("grouperModelId", null, { shouldDirty: true });
  };
  return (
    <StageLayout label="Grouper" hint="Groups records into insights.">
      <LlmProviderApiKeyDropdown
        triggerVariant="kit"
        availableKeys={keys}
        selectedApiKeyId={keyId}
        open={false}
        onOpenChange={() => {}}
        onSelectKey={setKey}
        // No key of its own means the Curator's: the default when it has none.
        allowOrganizationDefault={!runKeyId}
        organizationDefaultSelected={!keyId}
        onSelectOrganizationDefault={() => setKey(null)}
        triggerAriaLabel="Grouper key"
      />
      <LlmModelSearchableSelect
        variant="kit"
        ariaLabel="Grouper model"
        value={modelId ?? ""}
        onValueChange={(value) =>
          form.setValue("grouperModelId", value, { shouldDirty: true })
        }
        options={options}
        placeholder={
          !keyId
            ? "Organization default"
            : loading
              ? "Loading models…"
              : "Select model"
        }
        disabled={!modelsKeyId || loading}
      />
    </StageLayout>
  );
}

/**
 * The Miner's batching. Only an OpenRouter key sends batches, so the switch
 * shows only with one; one already on always shows, to be switched off.
 */
function MinerBatch({ form }: { form: DreamerSettingsForm }) {
  const { data: organization } = useOrganization();
  const keyId =
    form.watch("minerLlmApiKeyId") ?? organization?.defaultLlmApiKeyId ?? null;
  const batch = form.watch("minerBatch");
  const provider = useChatKeys(keyId).find((key) => key.id === keyId)?.provider;
  if (!batch && provider !== "openrouter") return null;
  return (
    <div className="space-y-1">
      <Switch
        label="Batch Miner calls"
        checked={batch}
        onCheckedChange={(value) =>
          form.setValue("minerBatch", value, { shouldDirty: true })
        }
      />
      {batch && (
        <p className="text-xs text-muted-foreground">
          OpenRouter keeps batch inputs for up to 30 days.
        </p>
      )}
    </div>
  );
}

/**
 * The knowledge base's embedding model, read-only: the Grouper embeds
 * insights with it when a repository has too many for one prompt.
 */
function EmbeddingsRow() {
  const { data: organization } = useOrganization();
  const { data: canOpenSettings } = useHasPermissions({
    organizationSettings: ["read"],
  });
  if (!organization) return null;
  const model = organization.embeddingChatApiKeyId
    ? organization.embeddingModel
    : null;
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-1">
      <div className="min-w-0">
        <p className="text-sm font-medium text-strong">Embeddings</p>
        <p className="text-xs text-muted-foreground">
          Set for the whole organization.
        </p>
      </div>
      <p className="min-w-0 text-sm">
        {model ? (
          <span className="break-all">{model}</span>
        ) : (
          <span className="text-warning">Not set</span>
        )}
        {canOpenSettings && (
          <>
            {" "}
            <Link
              href="/settings/knowledge"
              aria-label="Change the embedding model"
              className="text-link underline-offset-4 hover:underline"
            >
              Change
            </Link>
          </>
        )}
      </p>
    </div>
  );
}

/**
 * Admins only: the GitHub App or GitHub token that the Curator reads the
 * listed repositories with and that opens pull requests in them, and those
 * repositories.
 */
function RepoAccessFields({ form }: { form: UseFormReturn<RepoAccessValues> }) {
  const apps = useGithubAppConfigs();
  const tokens = useGithubPats();
  const id = useId();
  return (
    <Section
      title="Repository access"
      description="The Curator reads these repositories to check its proposals, and Open pull request opens pull requests in them. With no list, it reads only public github.com repositories and no pull request opens."
    >
      <Card className="space-y-4">
        <Field
          label="GitHub App or token"
          hint="Needs write access to contents and pull requests to open them."
          id={`${id}-app`}
        >
          <Controller
            control={form.control}
            name="appId"
            render={({ field }) => (
              <Select
                id={`${id}-app`}
                value={field.value ?? NO_APP}
                onValueChange={(value) =>
                  field.onChange(value === NO_APP ? null : value)
                }
                loading={apps.isPending || tokens.isPending}
                options={[
                  { value: NO_APP, label: "None" },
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
              />
            )}
          />
        </Field>
        <Field
          label="Repositories"
          hint="One per line, as host/owner/repo. Anyone whose sessions mention a listed repository can see proposals derived from it."
          optional
        >
          <Textarea
            rows={4}
            placeholder="github.com/owner/repo"
            {...form.register("allowlist")}
          />
        </Field>
      </Card>
    </Section>
  );
}

const NO_APP = "none";

/** The highest threshold the server takes (`ThresholdSchema`). */
const MAX_THRESHOLD = 1000;

function isThreshold(value: unknown, min: number): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= MAX_THRESHOLD
  );
}
