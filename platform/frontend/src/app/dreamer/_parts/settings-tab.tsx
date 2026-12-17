"use client";

import { providerSupportsChat } from "@archestra/shared";
import { Info } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
import { useLlmModels } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import { useRuntimeCredentials } from "@/lib/runtime-credentials.query";
import {
  type DreamerRepoAccess,
  type DreamerSettings,
  type DreamerSettingsInput,
  type DreamerThresholds,
  useDreamerRepoAccess,
  useDreamerSettings,
  useGithubAppConfigs,
  useSaveDreamerRepoAccess,
  useSaveDreamerSettings,
} from "./dreamer.query";

/**
 * The organization's dreamer settings: the LLM key and the model of the
 * Miner and of the run, the Grouper's model, the Miner's batching, the
 * thresholds of the steps, and the credential that opens pull requests; for
 * admins, the repository access too.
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
  { key: "teamPeople", label: "People a team change needs" },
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
                // The Grouper's model is one of the run's key.
                ...(key === "run" &&
                  keyId !== form.runLlmApiKeyId && { grouperModelId: null }),
              })
            }
          />
        ))}
        <GrouperModel
          runKeyId={form.runLlmApiKeyId}
          modelId={form.grouperModelId}
          onChange={(grouperModelId) => setForm({ ...form, grouperModelId })}
        />
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Switch
              id="dreamer-miner-batch"
              checked={form.minerBatch}
              onCheckedChange={(minerBatch) => setForm({ ...form, minerBatch })}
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

      <PullRequestCredential
        value={form.pullRequestCredentialId ?? null}
        onChange={(pullRequestCredentialId) =>
          setForm({ ...form, pullRequestCredentialId })
        }
      />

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
  const { options, loading } = useKeyModelOptions(keyId);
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

/**
 * The Grouper's model: one of the run's key, or of the organization's
 * default key when the run has none; "Same as the run model" clears it.
 */
function GrouperModel(props: {
  runKeyId: string | null;
  modelId: string | null;
  onChange: (modelId: string | null) => void;
}) {
  const { data: organization } = useOrganization();
  const keyId = props.runKeyId ?? organization?.defaultLlmApiKeyId ?? null;
  const { options, loading } = useKeyModelOptions(keyId);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Grouper</Label>
      <LlmModelSearchableSelect
        value={props.modelId ?? SAME_AS_RUN}
        onValueChange={(value) =>
          props.onChange(value === SAME_AS_RUN ? null : value)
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
 * Admins only: the GitHub App the Curator reads private repositories with,
 * and the only repositories it reads. Saved apart from the settings above.
 */
function RepoAccessSection() {
  const access = useDreamerRepoAccess(true);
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

function RepoAccessForm({ access }: { access: DreamerRepoAccess }) {
  const save = useSaveDreamerRepoAccess();
  const apps = useGithubAppConfigs(true);
  const [appId, setAppId] = useState(access.githubAppConfigId);
  const [allowlist, setAllowlist] = useState(
    (access.repoAllowlist ?? []).join("\n"),
  );
  useEffect(() => {
    setAppId(access.githubAppConfigId);
    setAllowlist((access.repoAllowlist ?? []).join("\n"));
  }, [access]);

  return (
    <form
      className="flex max-w-2xl flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const repos = allowlist
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        save.mutate({
          githubAppConfigId: appId,
          repoAllowlist: repos.length > 0 ? repos : null,
        });
      }}
    >
      <h2 className="text-base font-semibold">Repository access</h2>
      <p className="text-sm text-muted-foreground">
        The Curator reads a repository to check its proposals. Only the
        repositories listed below are read with the GitHub App. Anyone in the
        organization whose sessions mention a listed repository can see
        proposals derived from it. With no list, the Curator reads public
        github.com repositories only, anonymously.
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="dreamer-github-app">GitHub App</Label>
        <SearchableSelect
          id="dreamer-github-app"
          value={appId ?? NO_APP}
          onValueChange={(value) => setAppId(value === NO_APP ? null : value)}
          items={(apps.data ?? []).map((app) => ({
            value: app.id,
            label: app.name,
          }))}
          pinnedItems={[{ value: NO_APP, label: "None" }]}
          placeholder={apps.isPending ? "Loading..." : "Select a GitHub App"}
          className="w-full sm:w-80"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="dreamer-repo-allowlist">Repositories</Label>
        <Textarea
          id="dreamer-repo-allowlist"
          rows={4}
          value={allowlist}
          onChange={(event) => setAllowlist(event.target.value)}
          placeholder="github.com/owner/repo"
        />
        <p className="text-xs text-muted-foreground">
          One per line, as host/owner/repo. Empty: no repository is read with
          the App.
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

/**
 * The credential that opens pull requests with shared changes: a GitHub App,
 * a GitHub sign-in or a GitHub token. A personal one opens them as the person
 * who clicks.
 */
function PullRequestCredential(props: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const credentials = useRuntimeCredentials();
  const items = (credentials.data ?? [])
    .filter((credential) => PULL_REQUEST_KINDS.has(credential.kind))
    .map((credential) => ({
      value: credential.id,
      label: credential.name,
      description: credential.allowPersonal
        ? "Personal: opens it as the person who clicks"
        : "Organization",
    }));
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">Pull requests</h2>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="dreamer-pull-request-credential">Credential</Label>
        <SearchableSelect
          id="dreamer-pull-request-credential"
          className="w-full sm:w-80"
          value={props.value ?? NO_CREDENTIAL}
          onValueChange={(value) =>
            props.onChange(value === NO_CREDENTIAL ? null : value)
          }
          items={items}
          pinnedItems={[{ value: NO_CREDENTIAL, label: "None" }]}
          placeholder={credentials.isPending ? "Loading…" : "None"}
        />
        <p className="text-xs text-muted-foreground">
          Opens the pull request of a shared change when you click Open pull
          request on it. It needs write access to the repo's contents and pull
          requests. A personal credential opens it as you, once you connect it.
        </p>
      </div>
    </section>
  );
}

const NO_CREDENTIAL = "none";

/** The credential kinds that give a GitHub token. */
const PULL_REQUEST_KINDS = new Set(["github_app", "github_app_user", "secret"]);

function inputOf(settings: DreamerSettings): DreamerSettingsInput {
  return {
    minerLlmApiKeyId: settings.minerLlmApiKeyId,
    minerModelId: settings.minerModelId,
    runLlmApiKeyId: settings.runLlmApiKeyId,
    runModelId: settings.runModelId,
    grouperModelId: settings.grouperModelId,
    minerBatch: settings.minerBatch,
    thresholds: settings.thresholds,
    pullRequestCredentialId: settings.pullRequestCredentialId,
  };
}
