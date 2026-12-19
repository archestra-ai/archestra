"use client";

import { providerSupportsChat } from "@archestra/shared";
import {
  type DreamerRepoAccess,
  type DreamerThresholds,
  MIN_TEAM_PEOPLE,
  type PutDreamerSettingsBody,
  PutDreamerSettingsBodySchema,
} from "@archestra/shared/dreamer";
import { useEffect, useMemo, useState } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useGithubAppConfigs,
  useGithubPats,
} from "@/lib/github/github-credentials.query";
import { useLlmModels } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useLocalMode } from "@/lib/local-mode.context";
import { useOrganization } from "@/lib/organization.query";
import { CleanDataSection } from "./clean-data-section";
import {
  type DreamerSettings,
  useDreamerRepoAccess,
  useDreamerSettings,
  useSaveDreamerSettings,
} from "./dreamer.query";
import { LocalSettingsTab } from "./local-settings-tab";

/**
 * The organization's dreamer settings: the LLM key and the model of the
 * Miner, of the Grouper and of the Curator (the run's), the Miner's
 * batching, and the thresholds of the steps; for admins, the repository
 * access and the danger zone too. The embedding model is the knowledge base's, shown only.
 */
export function SettingsTab() {
  // The local app has no organization, LLM keys or GitHub: its own form.
  return useLocalMode() ? <LocalSettingsTab /> : <OrganizationSettingsTab />;
}

// === internal ===

function OrganizationSettingsTab() {
  const settings = useDreamerSettings();
  const { data: admin } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const access = useDreamerRepoAccess({ enabled: !!admin });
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
type StageFields = {
  label: string;
  description: string;
  keyField: "minerLlmApiKeyId" | "runLlmApiKeyId";
  modelField: "minerModelId" | "runModelId";
};

const MINER: StageFields = {
  label: "Miner",
  description: "Reads each uploaded session.",
  keyField: "minerLlmApiKeyId",
  modelField: "minerModelId",
};

const CURATOR: StageFields = {
  label: "Curator",
  description: "Writes proposals from insights.",
  keyField: "runLlmApiKeyId",
  modelField: "runModelId",
};

const THRESHOLDS: {
  key: keyof DreamerThresholds;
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

type DreamerSettingsForm = UseFormReturn<PutDreamerSettingsBody>;

/**
 * One Save for the settings and, for admins, the repository access (`access`,
 * null for others). They are stored apart, so only a changed one is sent.
 */
function SettingsForm({
  settings,
  access,
}: {
  settings: DreamerSettings;
  access: DreamerRepoAccess | null;
}) {
  const save = useSaveDreamerSettings();
  const form = useForm<PutDreamerSettingsBody>({
    defaultValues: inputOf(settings),
  });
  const { reset } = form;
  useEffect(() => reset(inputOf(settings)), [settings, reset]);
  const valid = PutDreamerSettingsBodySchema.safeParse(form.watch()).success;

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

  return (
    <form
      className="flex max-w-3xl flex-col gap-8"
      onSubmit={form.handleSubmit((values) =>
        save.mutate({
          settings: settingsChanged ? values : undefined,
          repoAccess:
            access && accessChanged
              ? repoAccessOf(accessForm.getValues(), access)
              : undefined,
        }),
      )}
    >
      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Models</h2>
        {/* The table's edges line up with the heading and the fields below,
            and the Key and Model selects are equally wide. */}
        <Table className="[&_:is(th,td)]:px-0 [&_:is(th,td):nth-child(1)]:pr-4 [&_:is(th,td):nth-child(2)]:pr-2 [&_:is(th,td):nth-child(3)]:pl-2">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-1/4">Stage</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>Model</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {/* In the order the pipeline runs them, one control per cell. */}
            <StageRow form={form} stage={MINER} />
            <GrouperRow form={form} />
            <StageRow form={form} stage={CURATOR} />
          </TableBody>
        </Table>
        <MinerBatch form={form} />
        <EmbeddingsLine />
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold">Thresholds</h2>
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

      {access ? <RepoAccessFields form={accessForm} /> : null}

      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={
            !valid || !(settingsChanged || accessChanged) || save.isPending
          }
        >
          Save
        </Button>
      </div>
    </form>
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
  const [open, setOpen] = useState(false);
  const keys = useChatKeys(keyId);
  const { options, loading } = useKeyModelOptions(keyId);
  const set = (nextKeyId: string | null, nextModelId: string | null) => {
    form.setValue(stage.keyField, nextKeyId, { shouldDirty: true });
    form.setValue(stage.modelField, nextModelId, { shouldDirty: true });
    // With no key of its own, the Grouper's model is one of the Curator's key.
    if (
      stage.keyField === "runLlmApiKeyId" &&
      nextKeyId !== keyId &&
      !form.getValues("grouperLlmApiKeyId")
    ) {
      form.setValue("grouperModelId", null, { shouldDirty: true });
    }
  };
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell>
        <div className="font-medium">{stage.label}</div>
        <div className="text-xs text-muted-foreground">{stage.description}</div>
      </TableCell>
      <TableCell>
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
      </TableCell>
      <TableCell>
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
      </TableCell>
    </TableRow>
  );
}

/**
 * The Grouper's key and model. "Same as Curator" as the key keeps the
 * Curator's key (the organization's default when it has none), and then as the
 * model keeps its model too.
 */
function GrouperRow({ form }: { form: DreamerSettingsForm }) {
  const { data: organization } = useOrganization();
  const runKeyId = form.watch("runLlmApiKeyId");
  const ownKeyId = form.watch("grouperLlmApiKeyId");
  const modelId = form.watch("grouperModelId");
  const keyId =
    ownKeyId ?? runKeyId ?? organization?.defaultLlmApiKeyId ?? null;
  const [open, setOpen] = useState(false);
  const keys = useChatKeys(ownKeyId);
  const { options, loading } = useKeyModelOptions(keyId);
  const setKey = (nextKeyId: string | null) => {
    setOpen(false);
    if (nextKeyId === ownKeyId) return;
    form.setValue("grouperLlmApiKeyId", nextKeyId, { shouldDirty: true });
    form.setValue("grouperModelId", null, { shouldDirty: true });
  };
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell>
        <div className="font-medium">Grouper</div>
        <div className="text-xs text-muted-foreground">
          Groups records into insights.
        </div>
      </TableCell>
      <TableCell>
        <LlmProviderApiKeyDropdown
          availableKeys={keys}
          selectedApiKeyId={ownKeyId}
          open={open}
          onOpenChange={setOpen}
          onSelectKey={setKey}
          allOptionLabel={SAME_AS_CURATOR_LABEL}
          allOptionSelected={!ownKeyId}
          onSelectAllOption={() => setKey(null)}
          triggerVariant="select"
          triggerAriaLabel="Grouper key"
          triggerClassName="w-full"
          popoverClassName="w-80"
        />
      </TableCell>
      <TableCell>
        <LlmModelSearchableSelect
          ariaLabel="Grouper model"
          value={modelId ?? ""}
          onValueChange={(value) =>
            form.setValue(
              "grouperModelId",
              value === SAME_AS_CURATOR ? null : value,
              { shouldDirty: true },
            )
          }
          options={options}
          includeAllOption={!ownKeyId}
          allLabel={SAME_AS_CURATOR_LABEL}
          placeholder={
            !ownKeyId
              ? SAME_AS_CURATOR_LABEL
              : loading
                ? "Loading models..."
                : "Select model..."
          }
          disabled={!keyId || loading}
        />
      </TableCell>
    </TableRow>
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
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id="dreamer-miner-batch"
          checked={batch}
          onCheckedChange={(value) =>
            form.setValue("minerBatch", value, { shouldDirty: true })
          }
        />
        <Label htmlFor="dreamer-miner-batch">Batch Miner calls</Label>
      </div>
      {batch && (
        <p role="note" className="text-xs text-muted-foreground">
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
function EmbeddingsLine() {
  const { data: organization } = useOrganization();
  const { data: canOpenSettings } = useHasPermissions({
    organizationSettings: ["read"],
  });
  if (!organization) return null;
  const model = organization.embeddingChatApiKeyId
    ? organization.embeddingModel
    : null;
  return (
    <p className="text-sm text-muted-foreground">
      <span>Embeddings: </span>
      {model ? (
        <span className="text-foreground">{model}</span>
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
  );
}

/** The keys a chat can run on, `keyId` among them even when not shared. */
function useChatKeys(keyId: string | null) {
  const { data: apiKeys } = useAvailableLlmProviderApiKeys({
    includeKeyId: keyId ?? undefined,
    toastOnError: false,
  });
  return useMemo(
    () => (apiKeys ?? []).filter((key) => providerSupportsChat(key.provider)),
    [apiKeys],
  );
}

/** `LlmModelSearchableSelect`'s value for its "all" option. */
const SAME_AS_CURATOR = "all";
const SAME_AS_CURATOR_LABEL = "Same as Curator";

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

type RepoAccessValues = { appId: string | null; allowlist: string };

/**
 * Admins only: the GitHub App or GitHub token that the Curator reads the
 * listed repositories with and that opens pull requests in them, and those
 * repositories.
 */
function RepoAccessFields({ form }: { form: UseFormReturn<RepoAccessValues> }) {
  const apps = useGithubAppConfigs();
  const tokens = useGithubPats();
  return (
    <section className="flex flex-col gap-4">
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
    </section>
  );
}

const NO_APP = "none";

function repoAccessValuesOf(
  access: DreamerRepoAccess | null,
): RepoAccessValues {
  return {
    appId: access?.githubAppConfigId ?? null,
    allowlist: (access?.repoAllowlist ?? []).join("\n"),
  };
}

/** The repository access to store; `stored` is what the form was loaded from. */
function repoAccessOf(
  { appId, allowlist }: RepoAccessValues,
  stored: DreamerRepoAccess,
): DreamerRepoAccess {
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

function inputOf(settings: DreamerSettings): PutDreamerSettingsBody {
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
