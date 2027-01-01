"use client";

import {
  compareModelsForDisplay,
  modelSupportsThinkingEffort,
  providerSupportsChat,
  type SupportedProvider,
  type ThinkingEffortSetting,
} from "@archestra/shared";
import { useEffect, useMemo } from "react";
import {
  filterAndSortInitialAgents,
  groupInitialAgents,
} from "@/components/chat/initial-agent-selector.utils";
import {
  useAgentCredentialReadinessPages,
  useChatAgentPages,
  useChatAgentReferences,
  useChatAgents,
  usePinnedAgentIds,
  useProfile,
} from "@/lib/agent.query";
import { useSession } from "@/lib/auth/auth.query";
import {
  type AgentConnectionGate,
  indexReadinessByAgent,
  resolveAgentConnectionGate,
} from "@/lib/chat/agent-connection-gate";
import { autoModelChoice, autoRouterIdOfChoice } from "@/lib/chat/auto-model";
import { useUpdateConversation } from "@/lib/chat/chat.query";
import { resolveAutoSelectedModel } from "@/lib/chat/use-chat-preferences";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useOrganizationDefaultModel } from "@/lib/hooks/use-organization-default-model";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import { type LlmModel, useLlmModels } from "@/lib/llm-models.query";
import {
  type LlmProviderApiKey,
  useAvailableLlmProviderApiKeys,
} from "@/lib/llm-provider-api-keys.query";
import {
  type AvailableModelPool,
  useAvailableModelPools,
} from "@/lib/model-pools.query";
import {
  isOrganizationSubscription,
  organizationSubscriptionSubtitle,
} from "@/lib/organization-subscription";

export type ChatSetupAgent = NonNullable<
  ReturnType<typeof useChatAgents>["data"]
>[number];

export const REASONING_OPTIONS: {
  value: ThinkingEffortSetting;
  label: string;
  hint: string;
}[] = [
  {
    value: null,
    label: "Auto",
    hint: "Let the model reason as it normally would",
  },
  {
    value: "low",
    label: "Low",
    hint: "As little reasoning as the model allows",
  },
  {
    value: "medium",
    label: "Med",
    hint: "Some reasoning before answering",
  },
  { value: "high", label: "High", hint: "Reason as deeply as the model can" },
];

/**
 * The depths the composer offers for a model: every one except those an
 * administrator hid for it. Auto always stays, since it sends no level. The
 * chat's current depth stays too when it has since been hidden, so the control
 * shows what the next turn sends until the user moves off it.
 */
export function visibleReasoningOptions(params: {
  hidden: readonly string[];
  current: ThinkingEffortSetting;
}) {
  const { hidden, current } = params;
  return REASONING_OPTIONS.filter(
    (option) =>
      option.value === null ||
      option.value === current ||
      !hidden.includes(option.value),
  );
}

/**
 * Lists and actions behind the composer's setup menu. Selection semantics
 * match the standalone pickers: agents grouped like the agent picker, models
 * per provider in display order, chat-capable keys minus other users'
 * personal subscriptions, and conversation key changes routed through
 * `onProviderChange` so the key and model update together.
 */
export function useChatSetupOptions(params: {
  conversationId?: string;
  agentId: string | null | undefined;
  onAgentChange?: (agentId: string) => void;
  /** The menu's query while the agent tab is open; searched server-side. */
  agentSearch: string;
  selectedModel: string;
  onModelChange: (dbId: string, automatic?: true, personal?: true) => void;
  fallbackModelName?: string;
  /** Keep a pinned per-user model selected instead of auto-switching away. */
  suppressAutoSelect: boolean;
  apiKeyId: string | null;
  currentProvider?: SupportedProvider;
  onApiKeyChange?: (apiKeyId: string) => void;
  onProviderChange?: (provider: SupportedProvider, apiKeyId: string) => void;
  onThinkingEffortChange?: (effort: ThinkingEffortSetting) => void;
  /** The model pool the chat is set to; it stands in for the key and model. */
  modelPoolId?: string | null;
  onModelPoolChange?: (modelPoolId: string | null) => void;
  /**
   * Narrows the pools on offer, for a caller that can only run some. Such a
   * caller sets a pool alone: no auto router is offered.
   */
  poolFilter?: (pool: AvailableModelPool) => boolean;
  /** Narrows the keys on offer, for a caller that can only use some. */
  keyFilter?: (key: LlmProviderApiKey) => boolean;
  /** Narrows the models on offer; the selected one keeps its name either way. */
  modelFilter?: (model: LlmModel) => boolean;
  /**
   * The models on offer, for a caller whose list is not the catalog's, such
   * as the models of a person's own subscription. Nothing is fetched then.
   */
  models?: LlmModel[];
}) {
  const catalog = useModelProviderCatalog();
  const { data: session } = useSession();
  const userId = session?.user?.id;

  // ---- agents: the same sources as the agent picker — the bounded roster,
  // the user's pins, and server-side pages that load on scroll or search.
  const agentsEnabled = !!params.onAgentChange;
  const agentSearch = useDebouncedValue(params.agentSearch, 250);
  const agentPages = useChatAgentPages({
    search: agentSearch,
    enabled: agentsEnabled,
  });
  // A caller with no agent and no way to switch to one has no roster to read.
  const { data: roster = [] } = useChatAgents({
    ids: [params.agentId],
    enabled: agentsEnabled || !!params.agentId,
  });
  const { data: pinnedIds, icons: pinnedIcons } = usePinnedAgentIds({
    enabled: agentsEnabled,
  });
  const { data: pinnedAgents = [] } = useChatAgentReferences(
    pinnedIds ?? [],
    agentsEnabled,
  );
  const pagedAgents = useMemo(
    () => agentPages.data?.pages.flatMap((page) => page?.data ?? []) ?? [],
    [agentPages.data],
  );
  const allAgents = useMemo(
    () =>
      [
        ...new Map(
          [...roster, ...pinnedAgents, ...pagedAgents].map((agent) => [
            agent.id,
            agent,
          ]),
        ).values(),
      ].map((agent) =>
        pinnedIcons?.has(agent.id)
          ? { ...agent, icon: pinnedIcons.get(agent.id) ?? null }
          : agent,
      ),
    [roster, pinnedAgents, pagedAgents, pinnedIcons],
  );
  const { data: readiness } = useAgentCredentialReadinessPages({
    enabled: agentsEnabled,
    batches: [
      [...roster, ...pinnedAgents].map((agent) => agent.id),
      ...(agentPages.data?.pages.map(
        (page) => page?.data.map((agent) => agent.id) ?? [],
      ) ?? []),
    ],
  });
  const readinessByAgent = useMemo(
    () => indexReadinessByAgent(readiness),
    [readiness],
  );
  // Only the chosen agent: falling back to another one while the choice
  // resolves would show that agent's name and tools for a moment.
  const activeAgent = params.agentId
    ? allAgents.find((a) => a.id === params.agentId)
    : undefined;
  const { data: agentDetail } = useProfile(params.agentId ?? undefined);
  const agentGroups = useMemo(
    () =>
      groupInitialAgents({
        agents: filterAndSortInitialAgents({
          allAgents,
          currentAgentId: params.agentId ?? null,
          search: "",
          userId,
        }),
        userId,
        pinnedIds: pinnedIds ?? [],
      }),
    [allAgents, params.agentId, userId, pinnedIds],
  );
  const loadMoreAgents = () => {
    if (
      params.agentSearch === agentSearch &&
      agentPages.hasNextPage &&
      !agentPages.isFetching &&
      !agentPages.isError
    ) {
      void agentPages.fetchNextPage({ cancelRefetch: false });
    }
  };
  // Only the hydrated profile knows the agent's tools; never guess from the
  // roster, which omits them.
  const agentToolsSummary =
    agentDetail && agentDetail.id === params.agentId
      ? agentDetail.accessAllTools
        ? "All tools"
        : toolServerCount(agentDetail.tools)
      : null;
  const agentGate = (agentId: string): AgentConnectionGate =>
    resolveAgentConnectionGate(readinessByAgent.get(agentId));

  // ---- models
  const {
    data: catalogModels = [],
    isLoading: modelsLoading,
    isPlaceholderData,
  } = useLlmModels({
    apiKeyId: params.apiKeyId ?? undefined,
    enabled: !params.models,
  });
  const models = params.models ?? catalogModels;
  const activeModel = models.find((m) => m.dbId === params.selectedModel);
  const { keyFilter, modelFilter } = params;
  const modelSections = useMemo(
    () =>
      groupByProvider({
        items: modelFilter ? models.filter(modelFilter) : models,
        currentProvider: params.currentProvider,
        label: catalog.label,
      }).map(({ provider, label, items }) => ({
        provider,
        label,
        models: [...items].sort((a, b) =>
          compareModelsForDisplay(
            { modelId: a.id, isBest: a.isBest },
            { modelId: b.id, isBest: b.isBest },
          ),
        ),
      })),
    [models, modelFilter, catalog, params.currentProvider],
  );

  // Same guard as the model picker: when the key changes and the selected
  // model is no longer offered, fall back to the best available one.
  // A pool's member model need not be in its key's list; the pool keeps it.
  const { selectedModel, onModelChange, suppressAutoSelect, modelPoolId } =
    params;
  useEffect(() => {
    if (isPlaceholderData || suppressAutoSelect || modelPoolId) return;
    const next = resolveAutoSelectedModel({
      selectedModel,
      availableModels: models.map((m) => ({
        id: m.dbId,
        isBest: m.isBest,
        requiresUserConnection: m.requiresUserConnection,
        isConnected: m.isConnected,
      })),
      isLoading: modelsLoading,
    });
    if (next) onModelChange(next, true);
  }, [
    isPlaceholderData,
    suppressAutoSelect,
    modelPoolId,
    selectedModel,
    models,
    modelsLoading,
    onModelChange,
  ]);

  // ---- credentials
  const { data: allKeys = [] } = useAvailableLlmProviderApiKeys({
    includeKeyId: params.apiKeyId ?? undefined,
    toastOnError: false,
  });
  const keys = useMemo(
    () =>
      allKeys.filter(
        (k) =>
          providerSupportsChat(k.provider) &&
          // A key follows its own plan's switch: API keys, a personal
          // subscription, or a GitHub Copilot plan.
          !catalog.isKeyHidden(k) &&
          (!isPersonalSubscription(k) || k.userId === userId) &&
          (!keyFilter || keyFilter(k)),
      ),
    [allKeys, catalog, userId, keyFilter],
  );
  const keySections = useMemo(
    () =>
      groupByProvider({
        items: keys,
        currentProvider: params.currentProvider,
        label: catalog.label,
      }).map(({ provider, label, items }) => ({
        provider,
        label,
        keys: items,
      })),
    [keys, catalog, params.currentProvider],
  );

  // ---- model pools: picked in place of a key, and the pool picks the model.
  // A caller with no way to set a pool shows none: a disabled query still
  // returns whatever an earlier screen cached.
  const poolsSupported = !!params.onModelPoolChange;
  const { data: availablePools = [] } = useAvailableModelPools({
    enabled: poolsSupported,
  });
  const { poolFilter } = params;
  const pools = useMemo(
    () =>
      !poolsSupported
        ? NO_POOLS
        : poolFilter
          ? availablePools.filter(poolFilter)
          : availablePools,
    [poolsSupported, availablePools, poolFilter],
  );
  // ---- auto routers: picked in place of a key like a pool
  const organizationDefault = useOrganizationDefaultModel({
    enabled: poolsSupported,
    forChat: true,
  });
  const selectedAutoRouterId = poolsSupported
    ? autoRouterIdOfChoice(params.modelPoolId)
    : null;
  const autoSelected = selectedAutoRouterId !== null;
  const autoRouters =
    poolsSupported && !poolFilter && activeAgent?.runtime == null
      ? organizationDefault.autoRouters
      : NO_AUTO_ROUTERS;
  const selectedAutoRouter = poolsSupported
    ? organizationDefault.autoRouters.find(
        (router) => router.id === selectedAutoRouterId,
      )
    : undefined;
  const autoModelName = selectedAutoRouter?.normalOnlyReason
    ? selectedAutoRouter.tiers.normal.displayName
    : (selectedAutoRouter?.label ?? "Auto");
  const activePool =
    poolsSupported && params.modelPoolId && !autoSelected
      ? pools.find((pool) => pool.id === params.modelPoolId)
      : undefined;

  // ---- reasoning
  const supportsReasoning =
    !activePool &&
    !autoSelected &&
    !!activeModel &&
    !!params.onThinkingEffortChange &&
    modelSupportsThinkingEffort({
      provider: activeModel.provider,
      modelId: activeModel.id,
      supportsReasoningEffort:
        activeModel.capabilities?.supportsReasoningEffort,
      supportedReasoningEfforts:
        activeModel.capabilities?.supportedReasoningEfforts,
    });

  // ---- actions
  const updateConversation = useUpdateConversation();
  const selectKey = (key: LlmProviderApiKey) => {
    if (key.id === params.apiKeyId) {
      // The pool's (or auto's) own key: back to it, alone.
      if (params.modelPoolId) params.onModelPoolChange?.(null);
      return;
    }
    if (params.conversationId) {
      if (params.onProviderChange) {
        params.onProviderChange(key.provider, key.id);
      } else {
        updateConversation.mutate({
          id: params.conversationId,
          chatApiKeyId: key.id,
        });
      }
      return;
    }
    params.onApiKeyChange?.(key.id);
    params.onProviderChange?.(key.provider, key.id);
  };

  return {
    providerLabel: catalog.label,
    // agents
    activeAgent,
    agentName: agentDetail?.name ?? activeAgent?.name ?? "Choose an agent",
    agentIcon: agentDetail?.icon ?? activeAgent?.icon ?? null,
    agentToolsSummary,
    agentGroups,
    agentGate,
    loadMoreAgents,
    selectAgent: (id: string) => {
      if (id !== params.agentId) params.onAgentChange?.(id);
    },
    // models
    modelsLoading,
    activeModel,
    modelName:
      (autoSelected ? autoModelName : undefined) ??
      activePool?.name ??
      activeModel?.displayName ??
      params.fallbackModelName ??
      "Choose a model",
    modelSections,
    selectModel: (model: LlmModel) => {
      if (isPlaceholderData) return;
      if (model.requiresUserConnection) {
        params.onModelChange(model.dbId, undefined, true);
      } else if (
        model.dbId !== params.selectedModel ||
        !params.conversationId
      ) {
        params.onModelChange(model.dbId);
      }
    },
    // model pools
    pools,
    activePool,
    selectPool: (id: string) => {
      if (id !== params.modelPoolId) params.onModelPoolChange?.(id);
    },
    // auto routers
    autoRouters,
    autoSelected,
    selectedAutoRouterId,
    selectAutoRouter: (id: string) => {
      if (id !== selectedAutoRouterId) {
        params.onModelPoolChange?.(autoModelChoice(id));
      }
    },
    // credentials
    keys,
    activeKey: keys.find((k) => k.id === params.apiKeyId),
    keySections,
    keyScopeLabel,
    selectKey,
    // reasoning
    supportsReasoning,
    hiddenReasoningEfforts:
      activeModel?.capabilities?.hiddenReasoningEfforts ?? NO_HIDDEN_EFFORTS,
  };
}

// ============================================================================

const NO_POOLS: never[] = [];
const NO_HIDDEN_EFFORTS: never[] = [];
const NO_AUTO_ROUTERS: never[] = [];

function keyScopeLabel(key: LlmProviderApiKey) {
  if (isOrganizationSubscription(key))
    return organizationSubscriptionSubtitle(key);
  if (isPersonalSubscription(key)) return "Your subscription";
  if (key.scope === "personal") return "Personal key";
  if (key.scope === "team") return key.teamName ?? "Team key";
  return "Organization key";
}

function toolServerCount(tools: { catalogId: string | null }[] | undefined) {
  const count = new Set(tools?.map((tool) => tool.catalogId)).size;
  if (count === 0) return "No tools";
  return `${count} tool server${count === 1 ? "" : "s"}`;
}

function groupByProvider<T extends { provider: SupportedProvider }>(params: {
  items: T[];
  currentProvider?: SupportedProvider;
  label: (provider: SupportedProvider) => string;
}) {
  const { items, currentProvider, label } = params;
  const byProvider = new Map<SupportedProvider, T[]>();
  for (const item of items) {
    const list = byProvider.get(item.provider) ?? [];
    list.push(item);
    byProvider.set(item.provider, list);
  }
  return [...byProvider.entries()]
    .map(([provider, grouped]) => ({
      provider,
      label: label(provider),
      items: grouped,
    }))
    .sort((a, b) => {
      if (a.provider === currentProvider) return -1;
      if (b.provider === currentProvider) return 1;
      return a.label.localeCompare(b.label);
    });
}
