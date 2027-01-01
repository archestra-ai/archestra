"use client";

import { providerSupportsChat } from "@archestra/shared";
import {
  type NocturneRepoAccess,
  type NocturneThresholds,
  MIN_TEAM_PEOPLE,
  type PutNocturneSettingsBody,
  PutNocturneSettingsBodySchema,
} from "@archestra/shared/nocturne";
import { Settings } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import { EmptyCard } from "@/components/kit/empty-card";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { QueryLoadError } from "@/components/query-load-error";
import { FloatingActionBar } from "@/components/settings/settings-block";
import { Button } from "@/components/ui/button";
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
import { useLocalAppView } from "@/lib/local-app-view";
import { useLocalMode } from "@/lib/local-mode.context";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { CleanDataSection } from "./clean-data-section";
import { LocalSettingsTab } from "./local-settings-tab";
import {
  type NocturneSettings,
  useNocturneRepoAccess,
  useNocturneSettings,
  useSaveNocturneSettings,
} from "./nocturne.query";

/**
 * The organization's nocturne settings: the LLM key and the model of the
 * Miner, of the Grouper and of the Curator (the run's), the Miner's
 * batching, and the thresholds of the steps; for admins, the repository
 * access and deleting all runs data too. The embedding model is the knowledge
 * base's, shown only.
 */
export function SettingsTab() {
  // The local app has no organization, LLM keys or GitHub: its own form.
  const local = useLocalMode();
  const isView = useLocalAppView();
  if (!local) return <OrganizationSettingsTab />;
  // Saving the local app's settings here would change the organization's.
  if (isView)
    return (
      <EmptyCard
        icon={Settings}
        title="Settings open in the local app"
        description="This view only shows how the local app looks."
      />
    );
  return <LocalSettingsTab />;
}

// === internal ===

function OrganizationSettingsTab() {
  const settings = useNocturneSettings();
  const { data: admin } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const access = useNocturneRepoAccess({ enabled: !!admin });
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
    <div className="flex max-w-[62rem] flex-col gap-7">
      <SettingsForm settings={settings.data} access={access.data ?? null} />
      {access.isLoadingError ? (
        <QueryLoadError
          title="Couldn't load the repository access"
          onRetry={() => access.refetch()}
        />
      ) : null}
      {admin ? <CleanDataSection /> : null}
    </div>
  );
}

/** A stage that has its own LLM key and model; the Curator's are the run's. */
export type StageFields = {
  label: string;
  description: string;
  keyField: "minerLlmApiKeyId" | "runLlmApiKeyId";
  modelField: "minerModelId" | "runModelId";
};

export const MINER: StageFields = {
  label: "Miner",
  description: "Reads each uploaded session.",
  keyField: "minerLlmApiKeyId",
  modelField: "minerModelId",
};

export const CURATOR: StageFields = {
  label: "Curator",
  description: "Writes proposals from insights.",
  keyField: "runLlmApiKeyId",
  modelField: "runModelId",
};

export const THRESHOLDS: {
  key: keyof NocturneThresholds;
  label: string;
  min: number;
}[] = [
  { key: "minPrompts", label: "Prompts a session needs for a record", min: 0 },
  { key: "minMinutes", label: "Minutes a session needs for a record", min: 0 },
  { key: "insightSessions", label: "Sessions a new insight needs", min: 0 },
  {
    key: "teamPeople",
    label: "People a team change needs",
    min: MIN_TEAM_PEOPLE,
  },
];

export type NocturneSettingsForm = UseFormReturn<PutNocturneSettingsBody>;

/**
 * One Save for the settings and, for admins, the repository access (`access`,
 * null for others), shown once something changed. They are stored apart, so
 * only a changed one is sent.
 */
function SettingsForm({
  settings,
  access,
}: {
  settings: NocturneSettings;
  access: NocturneRepoAccess | null;
}) {
  const save = useSaveNocturneSettings();
  const form = useForm<PutNocturneSettingsBody>({
    defaultValues: inputOf(settings),
  });
  const { reset } = form;
  useEffect(() => reset(inputOf(settings)), [settings, reset]);
  const valid = PutNocturneSettingsBodySchema.safeParse(form.watch()).success;

  const accessForm = useForm<RepoAccessValues>({
    defaultValues: repoAccessValuesOf(access),
  });
  const { reset: resetAccess } = accessForm;
  useEffect(
    () => resetAccess(repoAccessValuesOf(access)),
    [access, resetAccess],
  );

  const settingsChanged = form.formState.isDirty;
  const accessChanged = accessForm.formState.isDirty;

  const submit = form.handleSubmit((values) =>
    save.mutate({
      settings: settingsChanged ? values : undefined,
      repoAccess:
        access && accessChanged
          ? repoAccessOf(accessForm.getValues(), access)
          : undefined,
    }),
  );
  const cancel = () => {
    reset(inputOf(settings));
    resetAccess(repoAccessValuesOf(access));
  };

  return (
    <form className="flex flex-col gap-7" onSubmit={submit}>
      <SettingsSection title="Models">
        <div
          aria-hidden
          className={cn(
            SETTING_GRID,
            "-mb-3 hidden text-xs text-muted-foreground sm:grid",
          )}
        >
          <span />
          <span>Key</span>
          <span>Model</span>
        </div>
        {/* In the order the pipeline runs them. */}
        <StageRow form={form} stage={MINER} />
        <MinerBatch form={form} />
        <GrouperRow form={form} />
        <StageRow form={form} stage={CURATOR} />
        <EmbeddingsRow />
      </SettingsSection>

      <SettingsSection title="Thresholds">
        {THRESHOLDS.map(({ key, label, min }) => (
          <SettingRow
            key={key}
            label={label}
            description={`Default: ${settings.defaultThresholds[key]}`}
            htmlFor={`nocturne-${key}`}
          >
            <Input
              id={`nocturne-${key}`}
              type="number"
              min={min}
              step={1}
              {...form.register(`thresholds.${key}`, { valueAsNumber: true })}
            />
          </SettingRow>
        ))}
      </SettingsSection>

      {access ? <RepoAccessFields form={accessForm} /> : null}

      {settingsChanged || accessChanged ? (
        <FloatingActionBar>
          <Button
            type="button"
            size="sm"
            disabled={!valid || save.isPending}
            onClick={() => submit()}
          >
            Save
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={save.isPending}
            onClick={cancel}
          >
            Cancel
          </Button>
        </FloatingActionBar>
      ) : null}
    </form>
  );
}

/** A setting's name, then its key and its model, or one wide control. */
const SETTING_GRID =
  "grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1fr)]";

/** A part of the settings, with a line under it. */
function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-5 border-b pb-7">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">{title}</h2>
        {description ? (
          <p className="text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** One setting: its name and what it is on the left, its controls beside. */
function SettingRow({
  label,
  description,
  htmlFor,
  alignTop = false,
  children,
}: {
  label: string;
  description?: string;
  /** The control the name is of; without it the controls name themselves. */
  htmlFor?: string;
  /** For a tall control: the name starts level with its first line. */
  alignTop?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(SETTING_GRID, alignTop ? "items-start" : "items-center")}
    >
      <div className={cn("flex flex-col gap-1", alignTop && "sm:pt-2")}>
        {htmlFor ? (
          <Label htmlFor={htmlFor}>{label}</Label>
        ) : (
          <span className="text-sm leading-none font-medium">{label}</span>
        )}
        {description ? (
          <p className="text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** A stage's LLM key and model; "Organization default" clears both. */
function StageRow({
  form,
  stage,
}: {
  form: NocturneSettingsForm;
  stage: StageFields;
}) {
  const keyId = form.watch(stage.keyField);
  const modelId = form.watch(stage.modelField);
  const [open, setOpen] = useState(false);
  const keys = useChatKeys(keyId);
  const { options, loading } = useKeyModelOptions(keyId);
  const set = (nextKeyId: string | null, nextModelId: string | null) => {
    if (stage.keyField === "runLlmApiKeyId") keepGrouperChoice(form);
    form.setValue(stage.keyField, nextKeyId, { shouldDirty: true });
    form.setValue(stage.modelField, nextModelId, { shouldDirty: true });
  };
  return (
    <SettingRow label={stage.label} description={stage.description}>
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
        triggerAriaLabel={`${stage.label} key`}
        triggerClassName="w-full"
        popoverClassName="w-80"
      />
      <LlmModelSearchableSelect
        ariaLabel={`${stage.label} model`}
        value={keyId ? (modelId ?? "") : ""}
        onValueChange={(value) => set(keyId, value)}
        options={options}
        placeholder={
          !keyId
            ? "Organization default"
            : loading
              ? "Loading models..."
              : "Select model..."
        }
        disabled={!keyId || loading}
      />
    </SettingRow>
  );
}

/**
 * The Grouper's key and model. With no key of its own it runs on the
 * Curator's, and shows that key and model as its own.
 */
function GrouperRow({ form }: { form: NocturneSettingsForm }) {
  const { data: organization } = useOrganization();
  const runKeyId = form.watch("runLlmApiKeyId");
  const runModelId = form.watch("runModelId");
  const ownKeyId = form.watch("grouperLlmApiKeyId");
  const ownModelId = form.watch("grouperModelId");
  const keyId = ownKeyId ?? runKeyId;
  const modelId = ownModelId ?? (ownKeyId ? null : runModelId);
  // On the organization's default key, its models can still be picked from.
  const modelsKeyId = keyId ?? organization?.defaultLlmApiKeyId ?? null;
  const [open, setOpen] = useState(false);
  const keys = useChatKeys(keyId);
  const { options, loading } = useKeyModelOptions(modelsKeyId);
  const setKey = (nextKeyId: string | null) => {
    setOpen(false);
    if (nextKeyId !== null && nextKeyId === keyId) return;
    form.setValue("grouperLlmApiKeyId", nextKeyId, { shouldDirty: true });
    form.setValue("grouperModelId", null, { shouldDirty: true });
  };
  return (
    <SettingRow label="Grouper" description="Groups records into insights.">
      <LlmProviderApiKeyDropdown
        availableKeys={keys}
        selectedApiKeyId={keyId}
        open={open}
        onOpenChange={setOpen}
        onSelectKey={setKey}
        // No key of its own means the Curator's: the default when it has none.
        allowOrganizationDefault={!runKeyId}
        organizationDefaultSelected={!keyId}
        onSelectOrganizationDefault={() => setKey(null)}
        triggerVariant="select"
        triggerAriaLabel="Grouper key"
        triggerClassName="w-full"
        popoverClassName="w-80"
      />
      <LlmModelSearchableSelect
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
              ? "Loading models..."
              : "Select model..."
        }
        disabled={!modelsKeyId || loading}
      />
    </SettingRow>
  );
}

/**
 * Before the Curator's key or model changes: a Grouper that runs on them gets
 * them as its own, so it stays on what it showed.
 */
export function keepGrouperChoice(form: NocturneSettingsForm) {
  const { grouperLlmApiKeyId, grouperModelId, runLlmApiKeyId, runModelId } =
    form.getValues();
  if (grouperLlmApiKeyId) return;
  const modelId = grouperModelId ?? runModelId;
  if (runLlmApiKeyId && modelId) {
    form.setValue("grouperLlmApiKeyId", runLlmApiKeyId, { shouldDirty: true });
    form.setValue("grouperModelId", modelId, { shouldDirty: true });
  } else {
    // A model of the default key is not one of the Curator's new key.
    form.setValue("grouperModelId", null, { shouldDirty: true });
  }
}

/**
 * The Miner's batching. Only an OpenRouter key sends batches, so the switch
 * shows only with one; one already on always shows, to be switched off.
 */
function MinerBatch({ form }: { form: NocturneSettingsForm }) {
  const { data: organization } = useOrganization();
  const keyId =
    form.watch("minerLlmApiKeyId") ?? organization?.defaultLlmApiKeyId ?? null;
  const batch = form.watch("minerBatch");
  const provider = useChatKeys(keyId).find((key) => key.id === keyId)?.provider;
  if (!batch && provider !== "openrouter") return null;
  return (
    <SettingRow
      label="Batch Miner calls"
      description={
        batch ? "OpenRouter keeps batch inputs for up to 30 days." : undefined
      }
      htmlFor="nocturne-miner-batch"
    >
      <Switch
        id="nocturne-miner-batch"
        checked={batch}
        onCheckedChange={(value) =>
          form.setValue("minerBatch", value, { shouldDirty: true })
        }
      />
    </SettingRow>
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
    <SettingRow
      label="Embeddings"
      description="Set for the whole organization."
    >
      <p className="text-sm sm:col-span-2">
        {model ? (
          <span>{model}</span>
        ) : (
          <span className="text-amber-600 dark:text-amber-400">Not set</span>
        )}
        {canOpenSettings ? (
          <span>
            {" · "}
            <Link
              href="/settings/knowledge"
              aria-label="Change the embedding model"
              className="underline underline-offset-2"
            >
              Change
            </Link>
          </span>
        ) : null}
      </p>
    </SettingRow>
  );
}

/** The keys a chat can run on, `keyId` among them even when not shared. */
export function useChatKeys(keyId: string | null) {
  const { data: apiKeys } = useAvailableLlmProviderApiKeys({
    includeKeyId: keyId ?? undefined,
    toastOnError: false,
  });
  return useMemo(
    () => (apiKeys ?? []).filter((key) => providerSupportsChat(key.provider)),
    [apiKeys],
  );
}

/** The models of a key, as the model select lists them. */
export function useKeyModelOptions(keyId: string | null) {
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

export type RepoAccessValues = { appId: string | null; allowlist: string };

/**
 * Admins only: the GitHub App or GitHub token that the Curator reads the
 * listed repositories with and that opens pull requests in them, and those
 * repositories.
 */
function RepoAccessFields({ form }: { form: UseFormReturn<RepoAccessValues> }) {
  const apps = useGithubAppConfigs();
  const tokens = useGithubPats();
  return (
    <SettingsSection
      title="Repository access"
      description="The Curator reads these repositories to check its proposals, and Open pull request opens pull requests in them. With no list, it reads only public github.com repositories and no pull request opens."
    >
      <SettingRow
        label="GitHub App or token"
        description="Needs write access to contents and pull requests to open them."
        htmlFor="nocturne-github-app"
      >
        <Controller
          control={form.control}
          name="appId"
          render={({ field }) => (
            <SearchableSelect
              id="nocturne-github-app"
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
              className="w-full sm:col-span-2"
            />
          )}
        />
      </SettingRow>
      <SettingRow
        label="Repositories"
        description="One per line, as host/owner/repo. Anyone whose sessions mention a listed repository can see proposals derived from it."
        htmlFor="nocturne-repo-allowlist"
        alignTop
      >
        <Textarea
          id="nocturne-repo-allowlist"
          rows={4}
          className="sm:col-span-2"
          {...form.register("allowlist")}
          placeholder="github.com/owner/repo"
        />
      </SettingRow>
    </SettingsSection>
  );
}

const NO_APP = "none";

export function repoAccessValuesOf(
  access: NocturneRepoAccess | null,
): RepoAccessValues {
  return {
    appId: access?.githubAppConfigId ?? null,
    allowlist: (access?.repoAllowlist ?? []).join("\n"),
  };
}

/** The repository access to store; `stored` is what the form was loaded from. */
export function repoAccessOf(
  { appId, allowlist }: RepoAccessValues,
  stored: NocturneRepoAccess,
): NocturneRepoAccess {
  // An untouched list keeps the stored one: a migrated `[]` denies all.
  if (allowlist === repoAccessValuesOf(stored).allowlist) {
    return { githubAppConfigId: appId, repoAllowlist: stored.repoAllowlist };
  }
  const repos = allowlist
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    githubAppConfigId: appId,
    repoAllowlist: repos.length > 0 ? repos : null,
  };
}

export function inputOf(settings: NocturneSettings): PutNocturneSettingsBody {
  return {
    minerLlmApiKeyId: settings.minerLlmApiKeyId,
    minerModelId: settings.minerModelId,
    runLlmApiKeyId: settings.runLlmApiKeyId,
    runModelId: settings.runModelId,
    grouperLlmApiKeyId: settings.grouperLlmApiKeyId,
    grouperModelId: settings.grouperModelId,
    minerBatch: settings.minerBatch,
    thresholds: settings.thresholds,
  };
}
