"use client";

import {
  type AgentCatalogId,
  agentCatalogIdForCommand,
  buildCustomAgentRuntime,
  findAgentRuntimeTier,
  getAgentRuntimeAllowedProtocols,
  maintainedImageTagConflict,
  runtimeSupportsClaudeSubscription,
  summarizeAgentRuntimeTier,
  TOOL_TRANSFER_CREDENTIAL_SHORT_NAME,
} from "@archestra/shared";
import { LockKeyhole, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ContainerDeploymentFields } from "@/components/container-deployment-fields";
import { DeploymentEnvironmentVariablesEditor } from "@/components/deployment-environment-variables-editor";
import type { EnvVarDraft } from "@/components/environment-variable-dialog";
import { useCredentialsPageHref } from "@/components/kit/settings-link";
import Link from "@/components/link";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useCredentialBindings } from "@/components/use-credential-bindings";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useAgentRuntimeTiers } from "@/lib/organization.query";

/** A tier name, as the organization's administrators chose it. */
export type AgentRuntimeTier = string;

export type AgentRuntimeConfig = {
  image: string;
  command: string[] | null;
  inferenceProtocol: "openai_responses" | "openai_chat" | "anthropic";
  backend: "kubernetes";
  steerMode: "pipe" | "tmux_keys";
  privileged: boolean;
  /** The default tier of a run's container; absent means the organization's default tier. */
  tier?: AgentRuntimeTier | null;
  /** The scaleup tier, the largest a run may ask for; absent means `tier`. */
  maxTier?: AgentRuntimeTier | null;
  ports?: number[];
  environment: Array<{ key: string; value: string }> | null;
  credentials: Array<{
    key: string;
    credentialId?: string;
    scope: "shared" | "per_user";
    label: string;
    description?: string;
    required: boolean;
  }> | null;
  /** Undefined means enabled. Only an explicit `false` refuses a transfer. */
  allowAgentSuppliedCredentialValues?: boolean;
  claudeCode?: {
    authentication: "provider" | "subscription";
    model?: string;
  };
  /**
   * The model set for each company connection the agent leaves to each
   * person, by connection id.
   */
  connectionModels?: Record<string, string>;
  /**
   * The one account every person's runs use: each person's subscription, or
   * the agent's own key and model. Null leaves each person the choice.
   */
  accountLock?: "subscription" | "key" | null;
  ttlHours: number | null;
  maxCostUsd: number | null;
  idleTimeoutMinutes: number | null;
};

export function defaultAgentRuntime(): AgentRuntimeConfig {
  return buildCustomAgentRuntime({ image: "" });
}

/**
 * Whether people can run this runtime on their own Claude subscription: what
 * the runtime supports (the shared rule the backend applies), or a custom
 * image on the Anthropic protocol, which declares Claude Code settings once
 * someone chooses the subscription for it.
 */
export function supportsClaudeCodeSubscription(
  runtime:
    | Pick<AgentRuntimeConfig, "command" | "claudeCode" | "inferenceProtocol">
    | null
    | undefined,
): boolean {
  return isClaudeCodeRuntimeConfig(runtime);
}

/** Whether a runtime runs Claude Code, or is a custom image that may declare it. */
export function isClaudeCodeRuntimeConfig(
  runtime:
    | Pick<AgentRuntimeConfig, "command" | "claudeCode" | "inferenceProtocol">
    | null
    | undefined,
): boolean {
  if (!runtime) return false;
  if (runtimeSupportsClaudeSubscription(runtime)) return true;
  return (
    !agentCatalogIdForCommand(runtime.command?.[0]) &&
    runtime.inferenceProtocol === "anthropic"
  );
}

export function AgentRuntimeFields({
  value,
  onChange,
  locked = false,
  keepsRuntime = false,
}: {
  value: AgentRuntimeConfig | null;
  onChange: (value: AgentRuntimeConfig | null) => void;
  /** Its Agent Runtime sets the container and limits: shown read-only. */
  locked?: boolean;
  /**
   * The agent was saved with a dedicated runtime and keeps it: the switch
   * cannot turn it into a regular chat agent.
   */
  keepsRuntime?: boolean;
}) {
  const enabledId = useId();
  const runtimeEnabled = useFeature("agentRuntime");
  const config = value ?? defaultAgentRuntime();

  return (
    <div data-testid="agent-runtime">
      <SettingsSectionGroup>
        <SettingsSection
          title="Dedicated runtime"
          description="Run this agent in its own container."
        >
          <div className="flex items-start gap-3">
            <Switch
              id={enabledId}
              aria-label="Dedicated Agent runtime"
              className="mt-0.5 shrink-0"
              checked={value !== null}
              disabled={
                (runtimeEnabled !== true && value === null) ||
                (keepsRuntime && value !== null)
              }
              onCheckedChange={(checked) =>
                onChange(checked ? defaultAgentRuntime() : null)
              }
            />
            <div className="min-w-0 space-y-1">
              <Label htmlFor={enabledId}>
                {value ? "Enabled" : "Disabled"}
              </Label>
              <FieldDescription>
                {runtimeEnabled === false
                  ? value === null
                    ? "Unavailable: Agent Runtime has no Kubernetes cluster to run on."
                    : keepsRuntime
                      ? "Agent Runtime is off on this deployment, so runs fail until it is on again."
                      : "Agent Runtime is off on this deployment, so runs fail. Turn this off to answer in regular conversations instead."
                  : keepsRuntime && value !== null
                    ? "Selecting this agent in Chat starts a run in its container. It keeps its runtime: to answer in regular conversations, create another agent."
                    : "Selecting this agent in Chat starts a run in the container instead of a foreground conversation."}
              </FieldDescription>
            </div>
          </div>
        </SettingsSection>
        {value && (
          <AgentRuntimeSettingsSections
            config={config}
            onChange={onChange}
            locked={locked}
          />
        )}
      </SettingsSectionGroup>
    </div>
  );
}

/** The settings of one runtime: its container, environment, limits, access. */
function AgentRuntimeSettingsSections({
  config,
  onChange,
  locked = false,
}: {
  config: AgentRuntimeConfig;
  onChange: (value: AgentRuntimeConfig) => void;
  locked?: boolean;
}) {
  const credentialsHref = useCredentialsPageHref();
  return (
    <>
      <SettingsSection
        title="Container"
        description="The image and client each run starts. It inherits this agent's network egress policy and image pull settings."
      >
        <fieldset disabled={locked} className="space-y-4">
          <AgentRuntimeImageFields value={config} onChange={onChange} />
          <div className="grid gap-4 sm:grid-cols-2">
            <AgentRuntimeProtocolField
              value={config}
              onChange={onChange}
              constrainToHarness
              compact
            />
            <AgentRuntimeSteeringField
              value={config}
              onChange={onChange}
              compact
            />
          </div>
        </fieldset>
      </SettingsSection>
      <SettingsSection
        title="Environment"
        description={
          <>
            Configuration and secrets passed to the container. Manage reusable
            credentials on the{" "}
            <Link
              href={credentialsHref}
              className="underline underline-offset-4"
            >
              Credentials
            </Link>{" "}
            page.
          </>
        }
      >
        <AgentRuntimeEnvironmentFields
          value={config}
          onChange={onChange}
          hideLabel
          hideDescription
        />
      </SettingsSection>
      <SettingsSection
        title="Limits"
        description="Run lifetime, spend and container size. Blank fields use installation defaults."
      >
        <fieldset disabled={locked}>
          <AgentRuntimeLimitFields value={config} onChange={onChange} />
        </fieldset>
      </SettingsSection>
      <SettingsSection
        title="Access"
        description="The ports people can open on a run, and whether its container may reach its host."
      >
        <AgentRuntimeAccessFields value={config} onChange={onChange} />
      </SettingsSection>
    </>
  );
}

const RUNTIME_OPTION_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_RUNTIME_OPTIONS = 8;

export type AgentRuntimeOptionDraft = {
  name: string;
  runtime: AgentRuntimeConfig;
};

/** Why `name` cannot be saved as a runtime alternative's name, if it cannot. */
export function runtimeOptionNameError(
  name: string,
  options: AgentRuntimeOptionDraft[],
): string | null {
  if (!name) return "Give this runtime a name.";
  if (name.length > 40 || !RUNTIME_OPTION_NAME.test(name)) {
    return "Use up to 40 lowercase letters, digits and single hyphens.";
  }
  if (name === "default") return "“default” names the agent's own runtime.";
  if (options.filter((option) => option.name === name).length > 1) {
    return "Another runtime already has this name.";
  }
  return null;
}

/**
 * The runtimes a caller may pick for one run in place of the agent's own: each
 * a name and a whole runtime. The agent's own runtime stays the default.
 */
export function AgentRuntimeOptionsFields({
  value,
  onChange,
  defaultRuntime,
}: {
  value: AgentRuntimeOptionDraft[];
  onChange: (value: AgentRuntimeOptionDraft[]) => void;
  /** The agent's own runtime: what a new alternative starts as a copy of. */
  defaultRuntime: AgentRuntimeConfig;
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  // A row's name is what is being typed, so rows are keyed by an ID of their
  // own, kept in step with the list as rows are added and removed.
  const rowKeys = useRef<string[]>([]);
  while (rowKeys.current.length < value.length) {
    rowKeys.current.push(crypto.randomUUID());
  }
  rowKeys.current.length = value.length;
  const replace = (index: number, next: AgentRuntimeOptionDraft) =>
    onChange(value.map((option, i) => (i === index ? next : option)));

  return (
    <div data-testid="agent-runtime-options">
      <SettingsSection
        title="Alternative runtimes"
        description="Other runtimes a caller may pick for one run, by name. A run that names none uses the runtime above."
      >
        <div className="space-y-3">
          {value.length === 0 && (
            <FieldDescription>
              No alternatives: every run uses this agent's runtime.
            </FieldDescription>
          )}
          {value.map((option, index) => {
            const nameError = runtimeOptionNameError(option.name, value);
            const open = openIndex === index;
            return (
              <div
                key={rowKeys.current[index]}
                className="rounded-md border"
                data-testid="agent-runtime-option"
              >
                <div className="flex items-start gap-2 p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <Input
                      aria-label="Runtime name"
                      placeholder="e.g. large-context"
                      value={option.name}
                      aria-invalid={nameError !== null}
                      onChange={(event) =>
                        replace(index, { ...option, name: event.target.value })
                      }
                    />
                    <FieldDescription>
                      {nameError ??
                        (option.runtime.image || "No image set yet")}
                    </FieldDescription>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded={open}
                    onClick={() => setOpenIndex(open ? null : index)}
                  >
                    {open ? "Hide settings" : "Edit settings"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove runtime ${option.name || index + 1}`}
                    onClick={() => {
                      setOpenIndex(null);
                      rowKeys.current.splice(index, 1);
                      onChange(value.filter((_, i) => i !== index));
                    }}
                  >
                    <Trash2 />
                  </Button>
                </div>
                {open && (
                  <div className="border-t p-3">
                    <SettingsSectionGroup>
                      <AgentRuntimeSettingsSections
                        config={option.runtime}
                        onChange={(runtime) =>
                          replace(index, { ...option, runtime })
                        }
                      />
                    </SettingsSectionGroup>
                  </div>
                )}
              </div>
            );
          })}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={value.length >= MAX_RUNTIME_OPTIONS}
            onClick={() => {
              onChange([
                ...value,
                { name: "", runtime: structuredClone(defaultRuntime) },
              ]);
              setOpenIndex(value.length);
            }}
          >
            <Plus />
            Add a runtime
          </Button>
        </div>
      </SettingsSection>
    </div>
  );
}

/**
 * Says which Agent Runtime sets the settings shown read-only: the reader may
 * use it but not configure it.
 */
export function RuntimeSettingsNotice({
  name,
  accountsLeftToAgent = false,
  fixes = null,
}: {
  name: string;
  /**
   * The runtime names no account, so the agent's accounts are its own to
   * choose and need no `configure` on the runtime.
   */
  accountsLeftToAgent?: boolean;
  /** What the runtime fixes of the agent's company account, if anything. */
  fixes?: "connection" | "connection-and-model" | null;
}) {
  // Only what this runtime sets is named as its to change.
  const set = [
    "launch command",
    "protocol",
    "follow-up delivery",
    "limits",
    "tiers",
    ...(accountsLeftToAgent ? [] : ["accounts"]),
    ...(fixes ? ["connection"] : []),
    ...(fixes === "connection-and-model" ? ["model"] : []),
  ];
  const own = [
    "Environment",
    "credentials",
    "ports",
    ...(accountsLeftToAgent ? ["accounts"] : []),
  ];
  return (
    <InlineNotice variant="info">
      <LockKeyhole />
      <span className="font-medium">Set by the {name} runtime</span>
      <InlineNoticeText>
        <span>{`Changing its ${listed(set, "or")} needs `}</span>
        <code>agentRuntime:configure</code>
        <span>{` on it. ${listed(own, "and")} stay this agent's own.`}</span>
      </InlineNoticeText>
    </InlineNotice>
  );
}

/** "a, b and c", with the last two joined by `word`. */
function listed(items: string[], word: "and" | "or"): string {
  return `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`;
}

type RuntimeSectionProps = {
  value: AgentRuntimeConfig;
  onChange: (value: AgentRuntimeConfig) => void;
};

/** Section descriptions shared by the agent form and the runtime dialog. */
export const agentRuntimeSectionDescriptions = (appName: string) => ({
  inference: `How the coding agent calls models, always through the ${appName} LLM proxy.`,
  followUps: "How a message you send while the coding agent works reaches it.",
});

export const AGENT_RUNTIME_PROTOCOL_LABELS = {
  openai_responses: "OpenAI Responses",
  openai_chat: "OpenAI Chat Completions",
  anthropic: "Anthropic Messages",
};

export function AgentRuntimeImageFields({
  value,
  onChange,
}: RuntimeSectionProps) {
  const config = value;
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...config, ...patch });
  const command = config.command?.[0] ?? "";
  const argumentsValue = (config.command ?? []).slice(1).join("\n");
  const catalogImages = useFeature("agentRuntimeCatalogImages") as
    | Record<AgentCatalogId, string>
    | undefined;
  // Another tag of a maintained image runs as this deployment's release.
  // Say which image runs; saving a newly typed tag is refused with the same
  // words, while an agent saved on an older release keeps saving.
  const imageConflict =
    catalogImages && config.image.trim()
      ? maintainedImageTagConflict({
          image: config.image.trim(),
          catalogImages,
        })
      : null;
  return (
    <ContainerDeploymentFields
      ids={{
        image: "agent-runtime-image",
        command: "agent-runtime-command",
        arguments: "agent-runtime-arguments",
      }}
      value={{
        image: config.image,
        command,
        arguments: argumentsValue,
      }}
      onChange={(next) =>
        update({
          image: next.image,
          command: toCommand(next.command, next.arguments),
        })
      }
      image={{
        placeholder: "registry.example.com/my-agent:latest",
        description: imageConflict ?? undefined,
      }}
      command={{
        placeholder: "my-agent",
        description: "The executable that starts your Agent client.",
      }}
      arguments={{
        placeholder: "--permission-mode\nbypassPermissions",
      }}
    />
  );
}

export function AgentRuntimeEnvironmentFields({
  value,
  onChange,
  hideLabel = false,
  hideDescription = false,
}: RuntimeSectionProps & { hideLabel?: boolean; hideDescription?: boolean }) {
  const appName = useAppName();
  const credentialsHref = useCredentialsPageHref();
  const config = value;
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...config, ...patch });
  const runtimeEnabled = useFeature("agentRuntime");
  const credentials = useCredentialBindings({
    enabled: runtimeEnabled === true,
  });
  return (
    <div className="space-y-4">
      <DeploymentEnvironmentVariablesEditor
        createCredential={credentials.createCredential}
        connectCredential={credentials.connectCredential}
        connectGitHub={credentials.connectGitHub}
        hideHeading={hideLabel}
        value={toEnvironmentDrafts(config)}
        onChange={(drafts) => update(fromEnvironmentDrafts(config, drafts))}
        description={
          hideDescription ? null : (
            <>
              What the agent logs in with inside its container, and the settings
              it reads. Without a token it can use your tools through {appName}{" "}
              but can&apos;t push to a repo. Reusable credentials live on the{" "}
              <Link
                href={credentialsHref}
                className="font-medium text-foreground underline underline-offset-4"
              >
                Credentials
              </Link>{" "}
              page.
            </>
          )
        }
        targetLabel="dedicated runtime"
        installationLabel="Per user"
        staticLabel="Shared"
        installationDescription="Each user provides their own value."
        staticDescription="The same value is used for every run."
        requiredDescription="Required credentials are checked before every run. Chat prompts the user to connect a missing value; other callers receive an error and can retry after it is connected."
        promptedValueLabel="per-user"
        deferStaticSecretValue
        installationOnlyForSecrets
        allowRequiredStaticSecret
        normalizeKey={uppercase}
        credentialBindingOptions={credentials.options}
      />

      <RuntimeClientCredentialsField value={config} onChange={onChange} />
    </div>
  );
}

function RuntimeClientCredentialsField({
  value,
  onChange,
}: RuntimeSectionProps) {
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...value, ...patch });
  return (
    <div className="flex items-start gap-3 border-t pt-4">
      <Switch
        id="agent-runtime-allow-client-credentials"
        className="mt-0.5 shrink-0"
        checked={value.allowAgentSuppliedCredentialValues !== false}
        onCheckedChange={(allowed) =>
          update({ allowAgentSuppliedCredentialValues: allowed })
        }
      />
      <div className="min-w-0 space-y-1">
        <Label htmlFor="agent-runtime-allow-client-credentials">
          Accept credentials from a connected client
        </Label>
        <FieldDescription>
          During a handoff your laptop agent can pass its own token with{" "}
          <code>{TOOL_TRANSFER_CREDENTIAL_SHORT_NAME}</code>. It serves only
          that person&apos;s runs, but the model sees the value and the client
          keeps it in its chat history.
        </FieldDescription>
      </div>
    </div>
  );
}

export function AgentRuntimeProtocolField({
  value,
  onChange,
  constrainToHarness = false,
  hideLabel = false,
  compact = false,
}: RuntimeSectionProps & {
  constrainToHarness?: boolean;
  hideLabel?: boolean;
  /** Label above, one short line below: for a field sharing a row. */
  compact?: boolean;
}) {
  const config = value;
  const appName = useAppName();
  const allowedProtocols = getAgentRuntimeAllowedProtocols(
    constrainToHarness ? value.command : null,
  );
  return (
    <div className="space-y-2">
      <Label
        htmlFor="agent-runtime-inference-protocol"
        className={hideLabel ? "sr-only" : undefined}
      >
        Inference API
      </Label>
      {!compact && !hideLabel && (
        <FieldDescription>
          Choose the API protocol the container&apos;s Agent client expects.
          Every option stays behind the {appName} LLM proxy.
        </FieldDescription>
      )}
      {!compact && constrainToHarness && allowedProtocols.length === 1 && (
        <FieldDescription>
          Claude Code only speaks the Anthropic Messages API, so this cannot be
          changed.
        </FieldDescription>
      )}
      <Select
        disabled={allowedProtocols.length === 1}
        value={config.inferenceProtocol}
        onValueChange={(
          inferenceProtocol: "openai_responses" | "openai_chat" | "anthropic",
        ) => {
          const { claudeCode: _claudeCode, ...withoutClaudeCode } = config;
          onChange({
            ...(inferenceProtocol === "anthropic" ? config : withoutClaudeCode),
            inferenceProtocol,
          });
        }}
      >
        <SelectTrigger id="agent-runtime-inference-protocol" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {allowedProtocols.map((protocol) => (
            <SelectItem
              key={protocol}
              value={protocol}
              description={PROTOCOL_DESCRIPTIONS[protocol]}
            >
              {AGENT_RUNTIME_PROTOCOL_LABELS[protocol]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {compact && (
        <FieldDescription>
          {allowedProtocols.length === 1 && constrainToHarness
            ? "Fixed by the coding agent in this image."
            : `What the coding agent speaks to the ${appName} LLM proxy.`}
        </FieldDescription>
      )}
    </div>
  );
}

export function AgentRuntimeSteeringField({
  value,
  onChange,
  hideLabel = false,
  compact = false,
}: RuntimeSectionProps & { hideLabel?: boolean; compact?: boolean }) {
  const config = value;
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...config, ...patch });
  return (
    <div className="space-y-2">
      <Label
        htmlFor="agent-runtime-steering"
        className={hideLabel ? "sr-only" : undefined}
      >
        Steering
      </Label>
      <Select
        value={config.steerMode}
        onValueChange={(steerMode: "pipe" | "tmux_keys") =>
          update({ steerMode })
        }
      >
        <SelectTrigger id="agent-runtime-steering" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem
            value="pipe"
            description="Delivers follow-up instructions between Agent turns."
          >
            Turn boundary
          </SelectItem>
          <SelectItem
            value="tmux_keys"
            description="Types follow-ups directly into an interactive CLI."
          >
            Terminal input
          </SelectItem>
        </SelectContent>
      </Select>
      {compact && (
        <FieldDescription>
          {config.steerMode === "tmux_keys"
            ? "Follow-ups are typed into the coding agent's terminal."
            : "Follow-ups are delivered between turns."}
        </FieldDescription>
      )}
    </div>
  );
}

/** Limits and tiers: what an Agent Runtime's settings set for its runs. */
export function AgentRuntimeLimitFields({
  value,
  onChange,
}: RuntimeSectionProps) {
  return (
    <div className="space-y-5">
      <AgentRuntimeRunLimits value={value} onChange={onChange} />
      <AgentRuntimeTierFields value={value} onChange={onChange} />
    </div>
  );
}

function AgentRuntimeRunLimits({ value, onChange }: RuntimeSectionProps) {
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...value, ...patch });
  const runtimeDefaults = useFeature("agentRuntimeBackend");
  return (
    <div className="grid gap-x-4 gap-y-5 sm:grid-cols-3">
      <NumberField
        id="runtime-idle-timeout"
        label="Idle timeout"
        unit="min"
        value={value.idleTimeoutMinutes}
        defaultValue={runtimeDefaults?.defaultIdleTimeoutMinutes}
        min={1}
        max={1440}
        onChange={(idleTimeoutMinutes) => update({ idleTimeoutMinutes })}
        description="Stops the run after it finishes a task and gets no follow-up for this long."
      />
      <NumberField
        id="agent-runtime-max-duration"
        label="Maximum duration"
        unit="hours"
        value={value.ttlHours}
        defaultValue={runtimeDefaults?.defaultTtlHours}
        min={1}
        max={720}
        onChange={(ttlHours) => update({ ttlHours })}
        description="Hard lifetime cap, including idle time."
      />
      <NumberField
        id="agent-runtime-cost-budget"
        label="Metered LLM budget"
        unit="USD"
        value={value.maxCostUsd}
        defaultValue="No limit"
        min={1}
        max={100000}
        onChange={(maxCostUsd) => update({ maxCostUsd })}
        description="Blocks further metered model calls once a run spends this much."
      />
    </div>
  );
}

/** The tier a run's container gets, and the largest tier a run may ask for. */
function AgentRuntimeTierFields({ value, onChange }: RuntimeSectionProps) {
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...value, ...patch });
  // The organization's tiers, smallest first, with the memory each gives and
  // its workspace: its own size, else the deployment's default.
  const { data: resolved } = useAgentRuntimeTiers();
  const tiers = resolved?.tiers ?? [];
  const defaultTier =
    findAgentRuntimeTier(tiers, value.tier)?.name ?? resolved?.defaultTier;
  const defaultRank = tiers.findIndex((tier) => tier.name === defaultTier);
  // Never below the default tier: a smaller value counts as the default tier.
  const saved = findAgentRuntimeTier(tiers, value.maxTier);
  const scaleupTier =
    saved && tiers.indexOf(saved) > defaultRank ? saved.name : defaultTier;
  const label = (tier: (typeof tiers)[number]) =>
    `${tier.name}: ${summarizeAgentRuntimeTier(tier, resolved?.defaultWorkspaceGiB)}`;
  return (
    <div className="grid gap-x-4 gap-y-5 sm:grid-cols-2">
      <div className="space-y-2">
        <Label htmlFor="agent-runtime-tier">Default tier</Label>
        <Select
          value={defaultTier ?? ""}
          disabled={!resolved}
          onValueChange={(tier) => {
            // A default tier above the saved scaleup tier raises it too, so
            // the saved pair matches what the form shows. A fixed tier
            // (maxTier equal to tier) stays fixed at the new default.
            const rank = tiers.findIndex((entry) => entry.name === tier);
            const scaleupRank = tiers.findIndex(
              (entry) => entry.name === scaleupTier,
            );
            const fixed =
              value.maxTier === defaultTier || value.maxTier == null;
            update(
              rank > scaleupRank || fixed ? { tier, maxTier: tier } : { tier },
            );
          }}
        >
          <SelectTrigger id="agent-runtime-tier" className="w-full">
            <SelectValue placeholder="Loading tiers…" />
          </SelectTrigger>
          <SelectContent>
            {tiers.map((tier) => (
              <SelectItem key={tier.name} value={tier.name}>
                {label(tier)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>
          The CPU and memory of a run's container, and the size of its
          workspace. A caller that starts a run can ask for another tier, up to
          the scaleup tier.
        </FieldDescription>
      </div>
      <div className="space-y-2">
        <Label htmlFor="agent-runtime-max-tier">Scaleup tier</Label>
        <Select
          value={scaleupTier ?? ""}
          disabled={!resolved}
          onValueChange={(maxTier) => update({ maxTier })}
        >
          <SelectTrigger id="agent-runtime-max-tier" className="w-full">
            <SelectValue placeholder="Loading tiers…" />
          </SelectTrigger>
          <SelectContent>
            {tiers.slice(Math.max(defaultRank, 0)).map((tier) => (
              <SelectItem key={tier.name} value={tier.name}>
                {tier.name === defaultTier
                  ? "Disable autoscaling"
                  : label(tier)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>
          The largest tier a run may ask for. Choose &quot;Disable
          autoscaling&quot; to disable scaling up. A run whose work needs more
          CPU or memory starts a run of this agent at a larger tier and hands
          its work over.
        </FieldDescription>
      </div>
    </div>
  );
}

/** The ports people can open on a run, and host access. */
export function AgentRuntimeAccessFields({
  value,
  onChange,
}: RuntimeSectionProps) {
  const update = (patch: Partial<AgentRuntimeConfig>) =>
    onChange({ ...value, ...patch });
  return (
    <div className="space-y-5">
      <RuntimePortsField
        value={value.ports ?? []}
        onChange={(ports) => update({ ports })}
      />
      <div className="flex items-start gap-3">
        <Switch
          id="agent-runtime-privileged"
          className="mt-0.5 shrink-0"
          checked={value.privileged}
          onCheckedChange={(privileged) => update({ privileged })}
        />
        <div className="min-w-0 space-y-1">
          <Label htmlFor="agent-runtime-privileged">Privileged mode</Label>
          <FieldDescription>
            Gives the container elevated access to its host. Only Agent
            administrators can turn it on.
          </FieldDescription>
        </div>
      </div>
    </div>
  );
}

function RuntimePortsField({
  value,
  onChange,
}: {
  value: number[];
  onChange: (ports: number[]) => void;
}) {
  const [draft, setDraft] = useState(value.join(", "));
  const lastEmitted = useRef<string | null>(null);
  useEffect(() => {
    const incoming = value.join(", ");
    if (incoming !== lastEmitted.current) setDraft(incoming);
  }, [value]);
  const parts = draft.trim() ? draft.split(/[\s,]+/).filter(Boolean) : [];
  const ports = parts.map(Number);
  const valid =
    ports.length <= 20 &&
    ports.every(
      (port) => Number.isInteger(port) && port >= 1 && port <= 65_535,
    );

  return (
    <div className="space-y-2">
      <Label htmlFor="agent-runtime-ports">Ports to forward</Label>
      <Input
        id="agent-runtime-ports"
        inputMode="numeric"
        placeholder="3000, 9000"
        value={draft}
        aria-invalid={!valid}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          const parsed = next.trim()
            ? next
                .split(/[\s,]+/)
                .filter(Boolean)
                .map(Number)
            : [];
          if (
            parsed.length <= 20 &&
            parsed.every(
              (port) => Number.isInteger(port) && port >= 1 && port <= 65_535,
            )
          ) {
            const unique = [...new Set(parsed)];
            lastEmitted.current = unique.join(", ");
            onChange(unique);
          }
        }}
      />
      <FieldDescription>
        {valid
          ? "Comma-separated, up to 20. Shown in the run's connection details."
          : "Use up to 20 port numbers from 1 to 65535."}
      </FieldDescription>
    </div>
  );
}

function toCommand(commandValue: string, argumentsValue: string) {
  const command = commandValue.trim();
  if (!command) return null;
  const args = argumentsValue
    .split("\n")
    .map((argument) => argument.trim())
    .filter(Boolean);
  return [command, ...args];
}

function toEnvironmentDrafts(config: AgentRuntimeConfig): EnvVarDraft[] {
  return [
    ...(config.environment ?? []).map(({ key, value }): EnvVarDraft => ({
      key,
      type: "plain_text",
      scope: "static",
      required: false,
      description: "",
      value,
    })),
    ...(config.credentials ?? []).map((credential): EnvVarDraft => ({
      key: credential.key,
      type: "secret",
      scope: credential.scope === "per_user" ? "installation" : "static",
      required: credential.required,
      description: credential.description ?? "",
      value: "",
      credentialId: credential.credentialId,
    })),
  ];
}

function fromEnvironmentDrafts(
  current: AgentRuntimeConfig,
  drafts: EnvVarDraft[],
): Pick<AgentRuntimeConfig, "environment" | "credentials"> {
  const environment = drafts
    .filter((draft) => draft.type !== "secret")
    .map((draft) => ({ key: draft.key, value: draft.value }));
  const credentials = drafts
    .filter((draft) => draft.type === "secret")
    .map((draft) => ({
      key: draft.key,
      credentialId: draft.credentialId,
      scope:
        draft.scope === "installation"
          ? ("per_user" as const)
          : ("shared" as const),
      label:
        current.credentials?.find((credential) => credential.key === draft.key)
          ?.label ?? humanizeEnvironmentKey(draft.key),
      description: draft.description || undefined,
      required: draft.required,
    }));
  return {
    environment: environment.length > 0 ? environment : null,
    credentials: credentials.length > 0 ? credentials : null,
  };
}

function humanizeEnvironmentKey(key: string): string {
  return key
    .split("_")
    .filter(Boolean)
    .map(
      (part) =>
        ENVIRONMENT_KEY_LABELS[part] ??
        `${part[0]?.toUpperCase()}${part.slice(1).toLowerCase()}`,
    )
    .join(" ");
}

function uppercase(value: string): string {
  return value.toUpperCase();
}

function NumberField({
  id,
  label,
  unit,
  value,
  min,
  max,
  onChange,
  description,
  defaultValue,
}: {
  id: string;
  label: string;
  unit: string;
  value: number | null;
  min: number;
  max: number;
  onChange: (value: number | null) => void;
  description: string;
  defaultValue: string | number | undefined;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <InputGroup>
        <InputGroupInput
          id={id}
          type="number"
          min={min}
          max={max}
          value={value ?? ""}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            onChange(
              Number.isFinite(next) ? Math.min(max, Math.max(min, next)) : null,
            );
          }}
          placeholder={installationDefaultPlaceholder(defaultValue)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{unit}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <FieldDescription>{description}</FieldDescription>
    </div>
  );
}

const ENVIRONMENT_KEY_LABELS: Record<string, string> = {
  API: "API",
  AWS: "AWS",
  GCP: "GCP",
  GITHUB: "GitHub",
  ID: "ID",
  SSH: "SSH",
  URL: "URL",
};

function installationDefaultPlaceholder(
  value: string | number | undefined,
): string {
  return value === undefined ? "Loading default…" : `${value} (default)`;
}

const PROTOCOL_DESCRIPTIONS = {
  openai_responses: "/v1/responses, used by Codex and OpenCode.",
  openai_chat: "/v1/chat/completions, used by most OpenAI-compatible clients.",
  anthropic: "/v1/messages, used by Claude Code.",
};
