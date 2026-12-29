"use client";

import {
  allowedIntegrationIds,
  getAgentRuntimeDefaultModelCompatibility,
  isClaudeCodeRuntimeCommand,
  MESSAGING_CHANNEL_LABELS,
  type MessagingChannelId,
  providerSupportsChat,
  type SupportedProvider,
  withAllowedIntegrationIds,
} from "@archestra/shared";
import { useCallback, useMemo, useState } from "react";
import { DefaultModelBlockedBadge } from "@/app/settings/agents/_parts/default-model-blocked-badge";
import type { RuntimeAgent } from "@/app/settings/agents/_parts/runtime-agent";
import {
  type AgentSettingsState,
  buildSavePayload,
  detectChanges,
  resolveInitialState,
} from "@/app/settings/agents/agent-settings-utils";
import { ChannelIcon } from "@/components/channel-icon";
import { KitAgentSelect } from "@/components/kit-agent-select";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Field } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { ModelTierPickers } from "@/components/model-tier-pickers";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrganizationDefaultModel } from "@/lib/hooks/use-organization-default-model";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import { useLlmModels } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useAvailableModelPools } from "@/lib/model-pools.query";
import {
  useDefaultModelRuntimeDependents,
  useIsGlobalAdmin,
  useOrganization,
  useUpdateAgentSettings,
  useUpdateIntegrationSettings,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  ReadOnlyNotice,
  SettingsFrame,
  SwitchRow,
  useCanEditOrgSettings,
  useSettingsDraft,
} from "../_parts/settings-frame";

/**
 * Settings → Agents: the default model and agent, the built-in browser, and
 * the messaging channels agents can be reached on. One save bar for all.
 */
export default function NextAgentSettingsPage() {
  usePageTitle("Agents");
  const organization = useOrganization(true, { fresh: true });
  const apiKeys = useAvailableLlmProviderApiKeys({ toastOnError: false });
  const loadError = organization.isError
    ? organization.error
    : apiKeys.isLoadingError
      ? apiKeys.error
      : null;
  return (
    <SettingsFrame title="Agents">
      {organization.data && apiKeys.data ? (
        <AgentSettingsForm
          organization={organization.data}
          apiKeys={apiKeys.data}
        />
      ) : loadError ? (
        <LoadError
          title="Couldn't load agent settings"
          error={loadError}
          onRetry={() => {
            void organization.refetch();
            void apiKeys.refetch();
          }}
        />
      ) : (
        <SectionStack>
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </SectionStack>
      )}
    </SettingsFrame>
  );
}

// === Internal helpers

type Organization = NonNullable<ReturnType<typeof useOrganization>["data"]>;
type ApiKeys = NonNullable<
  ReturnType<typeof useAvailableLlmProviderApiKeys>["data"]
>;

type Draft = AgentSettingsState & {
  playwright: boolean;
  channels: string[];
};

type ChannelOverrides = NonNullable<
  Parameters<ReturnType<typeof useUpdateIntegrationSettings>["mutateAsync"]>[0]
>["messagingChannelOverrides"];

const CHANNELS = Object.keys(MESSAGING_CHANNEL_LABELS) as MessagingChannelId[];

function sameDraftValue(key: keyof Draft, a: unknown, b: unknown) {
  if (key === "tiers") {
    const x = a as Draft["tiers"];
    const y = b as Draft["tiers"];
    return x.fast === y.fast && x.smart === y.smart;
  }
  if (key === "channels") {
    return (
      [...(a as string[])].sort().join() === [...(b as string[])].sort().join()
    );
  }
  return Object.is(a, b);
}

function AgentSettingsForm({
  organization,
  apiKeys,
}: {
  organization: Organization;
  apiKeys: ApiKeys;
}) {
  const appName = useAppName();
  const canEdit = useCanEditOrgSettings();
  const { isGlobalAdmin } = useIsGlobalAdmin();
  const saved: Draft = {
    ...resolveInitialState(organization, apiKeys),
    playwright: organization.playwrightMcpEnabled,
    channels: allowedIntegrationIds(
      organization.messagingChannelOverrides ?? null,
      CHANNELS,
    ),
  };
  const { draft, changed, update, discard } = useSettingsDraft(
    saved,
    sameDraftValue,
  );
  const [keyOpen, setKeyOpen] = useState(false);

  const updateAgent = useUpdateAgentSettings(
    "Agent settings updated",
    "Failed to update agent settings",
  );
  const updateSecurity = useUpdateSecuritySettings(
    "Agent settings updated",
    "Failed to update agent settings",
  );
  const updateChannels = useUpdateIntegrationSettings(
    "Available messaging channels updated",
    "Failed to update available messaging channels",
  );
  const saving =
    updateAgent.isPending ||
    updateSecurity.isPending ||
    updateChannels.isPending;
  const locked = !canEdit || saving;

  // The default model answers chats, so a key whose provider cannot chat
  // (embeddings-only, decisions-only) is never offered for it.
  const availableKeys = useMemo(
    () => apiKeys.filter((key) => providerSupportsChat(key.provider)),
    [apiKeys],
  );
  const models = useLlmModels({
    apiKeyId: draft.selectedApiKeyId || undefined,
  });
  // After a key switch `data` still holds the previous key's models
  // (placeholder data): that is loading for the new key.
  const modelsPending = models.isPending || models.isPlaceholderData;

  // Agent Runtime agents with no model of their own run on this default, so
  // a model their runtime can't serve would break them. Every option is
  // checked with the rule the server applies on save.
  const dependents = useDefaultModelRuntimeDependents({
    modelId: draft.defaultModel || null,
  });
  const hiddenBlockingCount = dependents.isPlaceholderData
    ? 0
    : (dependents.data?.hiddenBlockingCount ?? 0);
  const blockedBy = useCallback(
    (model: {
      provider: SupportedProvider;
      id: string;
      capabilities?: { supportedEndpoints?: string[] | null };
    }) => {
      const reasonFor = (agent: RuntimeAgent) => {
        const result = getAgentRuntimeDefaultModelCompatibility({
          ...agent,
          provider: model.provider,
          modelId: model.id,
          supportedEndpoints: model.capabilities?.supportedEndpoints,
        });
        return result.compatible ? null : result.message;
      };
      const agents = (dependents.data?.agents ?? []).filter(
        (agent) => reasonFor(agent) !== null,
      );
      return {
        agents,
        reason: agents[0] ? reasonFor(agents[0]) : null,
        allClaudeCode:
          agents.length > 0 &&
          agents.every((agent) =>
            isClaudeCodeRuntimeCommand(agent.runtimeCommand?.[0]),
          ),
      };
    },
    [dependents.data],
  );
  const modelOptions = useMemo(() => {
    if (!models.data || models.isPlaceholderData) return [];
    return models.data.map((model) => {
      const blocking = blockedBy(model).agents.length;
      return {
        value: model.dbId,
        model: model.displayName ?? model.id,
        modelId: model.id,
        provider: model.provider,
        isFree: model.isFree,
        isBest: model.isBest,
        description:
          blocking > 0
            ? `Can't run ${blocking} Agent Runtime ${blocking === 1 ? "agent" : "agents"}`
            : undefined,
      };
    });
  }, [models.data, models.isPlaceholderData, blockedBy]);
  const selectedModel = models.isPlaceholderData
    ? undefined
    : models.data?.find((model) => model.dbId === draft.defaultModel);
  const blocked = selectedModel ? blockedBy(selectedModel) : null;
  const blockingCount = (blocked?.agents.length ?? 0) + hiddenBlockingCount;

  const defaultModel = useOrganizationDefaultModel();
  const { data: modelPools = [] } = useAvailableModelPools();
  const modelPoolName =
    modelPools.find((pool) => pool.id === draft.defaultModelPoolId)?.name ??
    defaultModel.modelPool?.name;
  const autoRouter = defaultModel.autoRouters.find(
    (router) => router.id === draft.defaultAutoRouterId,
  );
  const autoRouterLabel = autoRouter?.label ?? "Auto";
  const modelName =
    modelOptions.find((option) => option.value === draft.defaultModel)?.model ??
    null;
  const selectedKey =
    availableKeys.find((key) => key.id === draft.selectedApiKeyId) ?? null;

  const modelChanges = detectChanges(draft, saved);
  const changes = [
    (modelChanges.hasModelChanges || modelChanges.hasAutoChanges) &&
      "Default model",
    modelChanges.hasAgentChanges && "Default agent",
    changed.includes("playwright") && "Built-in browser",
    changed.includes("channels") && "Messaging channels",
  ].filter((change): change is string => !!change);
  const problem =
    draft.selectedApiKeyId && !draft.defaultModel && !draft.defaultAutoRouterId
      ? "Choose a model for the default key."
      : modelChanges.hasModelChanges && blockingCount > 0
        ? `${blockingCount === 1 ? "1 agent" : `${blockingCount} agents`} can't run the default model.`
        : null;

  const save = async () => {
    if (!canEdit || changes.length === 0 || saving || problem) return;
    if (modelChanges.hasChanges) {
      const result = await updateAgent.mutateAsync(
        buildSavePayload(draft, saved),
      );
      if (!result) return;
    }
    if (changed.includes("playwright") && isGlobalAdmin) {
      const result = await updateSecurity.mutateAsync({
        playwrightMcpEnabled: draft.playwright,
      });
      if (!result) return;
    }
    if (changed.includes("channels")) {
      const result = await updateChannels.mutateAsync({
        messagingChannelOverrides: withAllowedIntegrationIds(
          organization.messagingChannelOverrides ?? null,
          CHANNELS,
          draft.channels,
        ) as ChannelOverrides,
      });
      if (!result) return;
    }
    discard();
  };

  const autoRouters = [
    ...defaultModel.autoRouters,
    // A saved router that is no longer offered stays listed as the
    // selection, so it can be seen and changed.
    ...(draft.defaultAutoRouterId && !autoRouter
      ? [
          {
            id: draft.defaultAutoRouterId,
            label: "Auto",
            description: undefined,
          },
        ]
      : []),
  ].map((router) => ({
    id: router.id,
    label: router.label,
    description: router.description,
    selected: router.id === draft.defaultAutoRouterId,
    onSelect: () => {
      update({ defaultAutoRouterId: router.id, defaultModelPoolId: null });
      setKeyOpen(false);
    },
  }));
  const hasDefault =
    !!draft.selectedApiKeyId ||
    !!draft.defaultModel ||
    !!draft.defaultAutoRouterId ||
    !!draft.defaultModelPoolId;

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {canEdit === false && <ReadOnlyNotice />}
        <Section title="Default model">
          <Card className="@container space-y-4">
            <div
              className={cn(
                "grid gap-4",
                // The free-models switch sits over the model picker, so the
                // two pickers would not line up side by side.
                selectedKey?.provider !== "openrouter" && "@md:grid-cols-2",
              )}
            >
              <Field label="Provider key">
                <LlmProviderApiKeyDropdown
                  triggerVariant="kit"
                  triggerAriaLabel="Default provider key"
                  availableKeys={availableKeys}
                  selectedApiKeyId={draft.selectedApiKeyId || null}
                  disabled={locked}
                  open={keyOpen}
                  onOpenChange={setKeyOpen}
                  onSelectKey={(value) => {
                    // Back from Auto to the key it kept: the model stays.
                    update(
                      value === draft.selectedApiKeyId
                        ? {
                            defaultAutoRouterId: null,
                            defaultModelPoolId: null,
                          }
                        : {
                            defaultAutoRouterId: null,
                            defaultModelPoolId: null,
                            selectedApiKeyId: value,
                            defaultModel: "",
                          },
                    );
                    setKeyOpen(false);
                  }}
                  autoRouters={autoRouters}
                  pools={modelPools}
                  selectedPoolId={draft.defaultModelPoolId}
                  onSelectPool={(poolId) => {
                    update({
                      defaultModelPoolId: poolId,
                      defaultAutoRouterId: null,
                      selectedApiKeyId: "",
                      defaultModel: "",
                    });
                    setKeyOpen(false);
                  }}
                  emptyTriggerLabel="Choose a provider key"
                />
              </Field>
              {!draft.defaultAutoRouterId && !draft.defaultModelPoolId && (
                <Field label="Model">
                  <LlmModelSearchableSelect
                    variant="kit"
                    ariaLabel="Default model"
                    value={draft.defaultModel}
                    onValueChange={(value) => update({ defaultModel: value })}
                    options={modelOptions}
                    freeFilterable={selectedKey?.provider === "openrouter"}
                    placeholder={
                      !draft.selectedApiKeyId
                        ? "Choose a key first"
                        : modelsPending
                          ? "Loading models…"
                          : "Choose a model"
                    }
                    className="w-full"
                    disabled={
                      locked || modelsPending || !draft.selectedApiKeyId
                    }
                  />
                </Field>
              )}
            </div>
            {draft.defaultModelPoolId && (
              <p className="text-sm text-muted-foreground">
                {`New chats, agents and built-in agents on the default use ${modelPoolName ? `the ${modelPoolName} pool` : "this pool"}, failing over across its members.`}
              </p>
            )}
            {draft.defaultAutoRouterId && (
              <p className="text-sm text-muted-foreground">
                {modelName
                  ? `New chats and agents on the default use ${autoRouterLabel}. Built-in agents keep running on ${modelName}.`
                  : `New chats and agents on the default use ${autoRouterLabel}. Built-in agents have no default model yet: pick a key and model, then choose ${autoRouterLabel} again.`}
              </p>
            )}
            {selectedModel && (
              <DefaultModelBlockedBadge
                agents={blocked?.agents ?? []}
                hiddenCount={hiddenBlockingCount}
                reason={
                  blocked?.allClaudeCode
                    ? "Claude Code runs only Anthropic models, or Claude on Bedrock or Vertex."
                    : (blocked?.reason ??
                      "Their Agent Runtime can't use this model.")
                }
                allClaudeCode={blocked?.allClaudeCode ?? false}
                modelName={selectedModel.displayName ?? selectedModel.id}
              />
            )}
            {!draft.defaultAutoRouterId &&
              ((selectedKey && draft.defaultModel) ||
                draft.defaultModelPoolId) && (
                <ModelTierPickers
                  variant="kit"
                  value={draft.tiers}
                  onChange={(tiers) => update({ tiers })}
                  disabled={locked}
                />
              )}
            {selectedKey && isPersonalSubscription(selectedKey) && (
              <Notice tone="info">
                Each person using chat must connect their own subscription
                account. No credential is shared.
              </Notice>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                Also runs {appName}'s{" "}
                <Link
                  href="/agents?scope=built_in"
                  className="text-link hover:underline"
                >
                  built-in agents
                </Link>{" "}
                (chat titles, compaction) that have no model of their own.
              </p>
              {hasDefault && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() =>
                    update({
                      selectedApiKeyId: "",
                      defaultModel: "",
                      tiers: { fast: null, smart: null },
                      defaultAutoRouterId: null,
                      defaultModelPoolId: null,
                    })
                  }
                >
                  Clear default
                </Button>
              )}
            </div>
          </Card>
        </Section>
        <Section title="Default agent">
          <Card className="space-y-2">
            <KitAgentSelect
              aria-label="Default agent"
              value={draft.defaultAgentId || PERSONAL}
              onValueChange={(value) =>
                update({ defaultAgentId: value === PERSONAL ? "" : value })
              }
              filters={{
                agentType: "agent",
                excludeBuiltIn: true,
                scope: "org",
              }}
              sentinel={{
                value: PERSONAL,
                label: "Each user's personal agent",
              }}
              disabled={locked}
            />
            <p className="text-xs text-muted-foreground">
              Preselected in new chats for members without a default agent of
              their own. Only organization-wide agents are listed.
            </p>
          </Card>
        </Section>
        <Section title="Built-in browser">
          <RowList>
            <SwitchRow
              title="Agents can use the built-in browser"
              description={
                isGlobalAdmin
                  ? "Playwright MCP. Off stops browser runtimes in every environment and hides the Browser panel in chat."
                  : "Playwright MCP. Only an admin of the whole platform can change this."
              }
              checked={draft.playwright}
              onCheckedChange={(value) => update({ playwright: value })}
              disabled={locked || !isGlobalAdmin}
            />
          </RowList>
        </Section>
        <MessagingChannels
          value={draft.channels}
          onChange={(channels) => update({ channels })}
          disabled={locked}
        />
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          problem={problem}
          saving={saving}
          onDiscard={discard}
          onSave={() => void save()}
        />
      )}
    </>
  );
}

const PERSONAL = "__personal__";

/**
 * The channels agents can be set up on and reached through, one row each.
 * Removing one stops it listening: a Slack bot stops answering, email stops
 * reaching agents.
 */
function MessagingChannels({
  value,
  onChange,
  disabled,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  disabled: boolean;
}) {
  const shown = CHANNELS.filter((channel) => value.includes(channel));
  const hidden = CHANNELS.filter((channel) => !value.includes(channel));
  return (
    <Section
      title="Messaging channels"
      description="Removing a channel stops it listening: a connected Slack bot stops answering, and email stops reaching agents."
    >
      <RowList
        aria-label="Messaging channels"
        add={
          hidden.length > 0 &&
          !disabled && (
            <Menu>
              <MenuTrigger asChild>
                <RowListAdd>Add channel</RowListAdd>
              </MenuTrigger>
              <MenuContent align="start">
                {hidden.map((channel) => (
                  <MenuItem
                    key={channel}
                    onSelect={() => onChange([...value, channel])}
                  >
                    <ChannelIcon channel={channel} className="size-4" />
                    {MESSAGING_CHANNEL_LABELS[channel]}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          )
        }
      >
        {shown.map((channel) => (
          <RowListItem
            key={channel}
            icon={<ChannelIcon channel={channel} className="size-4" />}
            title={MESSAGING_CHANNEL_LABELS[channel]}
            onRemove={
              disabled
                ? undefined
                : () => onChange(value.filter((each) => each !== channel))
            }
            removeLabel={`Remove ${MESSAGING_CHANNEL_LABELS[channel]}`}
          />
        ))}
      </RowList>
    </Section>
  );
}
