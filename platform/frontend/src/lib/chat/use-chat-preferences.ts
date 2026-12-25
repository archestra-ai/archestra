import {
  type archestraApiTypes,
  deriveModelSource as deriveModelSourceShared,
  type ModelSelection,
  type ModelSource,
  pickBestModel,
  providerRequiresPerUserCredential,
  type RankedModel,
  resolveModelSelection,
  type SubscriptionCredentialKind,
  type SupportedProvider,
  subscriptionKindFromKeyMetadata,
} from "@archestra/shared";

export type { ModelSource };

/** The agent's resolved LLM config, as returned by the agents API. */
type AgentLlmConfig = archestraApiTypes.GetAgentResponses["200"];

// ===== LocalStorage Keys =====

export const CHAT_STORAGE_KEYS = {
  selectedAgent: "selected-chat-agent",
} as const;

/** Read the saved agent ID from localStorage. */
export function getSavedAgent(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent);
  } catch {
    return null;
  }
}

/** Save the selected agent ID to localStorage. */
export function saveAgent(agentId: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(CHAT_STORAGE_KEYS.selectedAgent, agentId);
  } catch {
    // QuotaExceededError or private browsing restriction
  }
}

// ===== Model auto-selection =====

interface AutoSelectableModel {
  /** The models.id UUID. */
  id: string;
  isBest?: boolean;
  /** A per-user provider (e.g. GitHub Copilot) catalogued for all members. */
  requiresUserConnection?: boolean;
  /** Whether the viewer has connected the per-user provider. */
  isConnected?: boolean;
}

/**
 * Determine whether the model selector should auto-select a different model.
 * Returns the model UUID to switch to, or null if no change is needed.
 *
 * Auto-selection only triggers when the selected model is genuinely
 * unavailable (e.g. the API key changed and the model is no longer offered).
 *
 * Prefers a ready-to-use model over a per-user-provider model the viewer hasn't
 * connected: the latter is catalogued org-wide and flagged "best", so without
 * this it would win the fallback over the viewer's own keyed models (mirrors the
 * ready-to-use fallback in `resolveInitialModel`). Falls back to the full list
 * when nothing is ready, so a connect-only org still gets a selection.
 */
export function resolveAutoSelectedModel(params: {
  selectedModel: string;
  availableModels: AutoSelectableModel[];
  isLoading: boolean;
}): string | null {
  const { selectedModel, availableModels, isLoading } = params;
  if (isLoading || availableModels.length === 0) return null;
  if (!selectedModel) return null;
  if (availableModels.some((m) => m.id === selectedModel)) return null;
  const ready = availableModels.filter(
    (m) => !(m.requiresUserConnection && !m.isConnected),
  );
  const fallback = pickBestModel(ready.length > 0 ? ready : availableModels);
  return fallback && fallback.id !== selectedModel ? fallback.id : null;
}

// ===== Model resolution =====

interface ModelInfo {
  apiKeyIds?: string[];
  /** The models.id UUID. */
  id: string;
  isBest?: boolean;
}

interface AgentInfo {
  modelId?: string | null;
  llmApiKeyId?: string | null;
}

interface OrganizationInfo {
  defaultModelId?: string | null;
  defaultLlmApiKeyId?: string | null;
}

interface ChatContext {
  modelsByProvider: Record<string, ModelInfo[]>;
  /**
   * The keys the viewer may USE (GET /api/llm-provider-api-keys/available),
   * not every key they can see. A key shared as read-only is listed in
   * settings but refused when a chat sends it.
   */
  chatApiKeys: Array<{
    id: string;
    provider: string;
    isGithubAppKey?: boolean;
  }>;
  organization: OrganizationInfo | null;
}

interface ResolveInitialModelParams extends ChatContext {
  agent: AgentInfo | null;
}

interface ResolvedModel {
  modelId: string;
  apiKeyId: string | null;
}

/**
 * Resolve which model to use on initial chat load.
 * Priority: agent default -> organization default ->
 * best available model. Returns null when no model can be resolved.
 *
 * The preview uses the same priority chain as the server. The server resolves
 * the final selection when a chat inherits its configuration.
 */
export function resolveInitialModel(
  params: ResolveInitialModelParams,
): ResolvedModel | null {
  const { modelsByProvider, agent, chatApiKeys, organization } = params;

  const findKeyForModel = (provider: string, model: ModelInfo): string | null =>
    chatApiKeys.find(
      (key) =>
        key.provider === provider &&
        (model.apiKeyIds?.includes(key.id) ?? true),
    )?.id ?? null;

  const allModels = Object.values(modelsByProvider).flat();
  if (allModels.length === 0) {
    return null;
  }

  const providerForModel = (
    modelId: string | null | undefined,
  ): string | null => {
    if (!modelId) return null;
    return (
      Object.keys(modelsByProvider).find((provider) =>
        modelsByProvider[provider]?.some((m) => m.id === modelId),
      ) ?? null
    );
  };

  // A per-user provider (e.g. GitHub Copilot) is catalogued org-wide, but its
  // credential is the viewer's own and resolved at send time — the viewer holds
  // no key for it. So a per-user model is selectable by model alone: pairing it
  // with a required key would otherwise drop it from the catalog
  // and leave an org/agent default pointing at one half-pinned and skipped.
  const isPerUserModel = (
    modelId: string | null | undefined,
    apiKeyId?: string | null,
  ): boolean => {
    const provider = providerForModel(modelId);
    return (
      provider != null &&
      providerRequiresPerUserCredential(provider as SupportedProvider) &&
      // Paired with a GitHub App key, a Copilot model is an ordinary keyed
      // model; only the personal sign-in path is per-user.
      !chatApiKeys.some((key) => key.id === apiKeyId && key.isGithubAppKey)
    );
  };

  // Flatten the catalog into RankedModel[], pairing each model with a key for
  // its provider so the shared resolver can attach an apiKeyId. Per-user models
  // have no viewer key and are intentionally excluded here: this list only
  // backs the "best available, ready-to-use" fallback, which should prefer a
  // keyed model over one the viewer would still have to connect. A configured
  // default pointing at a per-user model is handled by `toLevel` below.
  const availableModels: RankedModel[] = [];
  for (const [provider, models] of Object.entries(modelsByProvider)) {
    for (const model of models) {
      const apiKeyId = findKeyForModel(provider, model);
      if (apiKeyId)
        availableModels.push({
          modelId: model.id,
          apiKeyId,
          isBest: model.isBest,
        });
    }
  }

  // Build the priority chain. A per-user level is completed with the placeholder
  // key so it wins by model alone (mirroring the backend, which honors a
  // resolved per-user model and then nulls the key) instead of being skipped as
  // half-pinned. The placeholder — and any real configured key, e.g. the admin's
  // on an org default — is dropped below.
  const toLevel = (
    modelId: string | null | undefined,
    apiKeyId: string | null | undefined,
  ): ModelSelection => ({
    modelId,
    apiKeyId: isPerUserModel(modelId, apiKeyId)
      ? PER_USER_PLACEHOLDER_KEY
      : apiKeyId,
  });

  // The organization default stores a key chosen by someone, at some point,
  // that the viewer may not be allowed to use now (an admin's choice, a key
  // whose grant was narrowed to read-only). Sending it is
  // refused, so keep the level's model and pair it with a key the viewer can
  // use for that provider instead, or skip the level when there is none. The
  // agent's own key needs no grant — it is used through the agent — so the
  // agent level, and any level naming that same key, is kept as is.
  const toUsableLevel = (
    modelId: string | null | undefined,
    apiKeyId: string | null | undefined,
  ): ModelSelection => {
    if (
      !modelId ||
      !apiKeyId ||
      isPerUserModel(modelId, apiKeyId) ||
      apiKeyId === agent?.llmApiKeyId ||
      chatApiKeys.some((k) => k.id === apiKeyId)
    ) {
      return toLevel(modelId, apiKeyId);
    }
    return {
      modelId,
      apiKeyId:
        availableModels.find((model) => model.modelId === modelId)?.apiKeyId ??
        null,
    };
  };

  const levels: ModelSelection[] = [
    toLevel(agent?.modelId, agent?.llmApiKeyId),
    toUsableLevel(
      organization?.defaultModelId,
      organization?.defaultLlmApiKeyId,
    ),
  ];

  const resolved = resolveModelSelection({ levels, availableModels });
  if (!resolved?.modelId) {
    // Catalog has models but none are linked to an accessible key — fall back
    // to the best model regardless of key.
    const best = pickBestModel(allModels);
    return best ? { modelId: best.id, apiKeyId: null } : null;
  }
  // A per-user provider model (e.g. an org default pointing at GitHub Copilot)
  // must not carry the configured key — that key belongs to whoever set it (the
  // admin) and isn't accessible to the viewer. Drop it so the selector resolves
  // the model on its own and the send falls through to per-user credential
  // resolution (which surfaces the inline connect prompt).
  return {
    modelId: resolved.modelId,
    apiKeyId: isPerUserModel(resolved.modelId, resolved.apiKeyId)
      ? null
      : (resolved.apiKeyId ?? null),
  };
}

/**
 * The key an existing conversation should run a newly picked model through.
 * Keeps the current key when it serves the model's provider and the viewer may
 * send it — a key they may use, or the agent's own key, which works through
 * the agent. Otherwise takes the first key the viewer may use for the
 * provider, or null when they have none.
 */
export function resolveConversationKeyForModel(params: {
  currentKeyId: string | null | undefined;
  /** Provider of the conversation's current model (and so of its key). */
  currentModelProvider: string | undefined;
  agentApiKeyId: string | null | undefined;
  modelProvider: string | undefined;
  modelApiKeyIds?: string[];
  usableKeys: Array<{ id: string; provider: string; isGithubAppKey?: boolean }>;
}): string | null {
  const {
    currentKeyId,
    currentModelProvider,
    agentApiKeyId,
    modelProvider,
    modelApiKeyIds,
    usableKeys,
  } = params;
  if (!modelProvider) return null;
  if (currentKeyId) {
    const usableCurrentKey = usableKeys.find((k) => k.id === currentKeyId);
    const currentKeyProvider =
      usableCurrentKey?.provider ??
      (currentKeyId === agentApiKeyId ? currentModelProvider : undefined);
    if (
      currentKeyProvider === modelProvider &&
      (currentKeyId === agentApiKeyId ||
        (modelApiKeyIds?.includes(currentKeyId) ?? true))
    )
      return currentKeyId;
  }
  return (
    usableKeys.find(
      (k) =>
        k.provider === modelProvider &&
        (modelApiKeyIds?.includes(k.id) ?? true),
    )?.id ?? null
  );
}

/**
 * Placeholder key paired with per-user-provider models inside
 * `resolveInitialModel` so they remain selectable even though the viewer holds
 * no real key for them. It is purely internal — never persisted or surfaced.
 */
const PER_USER_PLACEHOLDER_KEY = "__per_user_placeholder__";

/**
 * Resolve the model and API key to use when switching to a given agent.
 * Applies the same priority chain as initial load.
 */
export function resolveModelForAgent(params: {
  agent: AgentInfo;
  context: ChatContext;
}): ResolvedModel | null {
  return resolveInitialModel({ ...params.context, agent: params.agent });
}

// ===== Per-user-credential agent gating =====

/**
 * True when a (shared) agent pins a model from a per-user-credential provider
 * (e.g. GitHub Copilot) that the viewer hasn't connected. These models remain
 * in the catalog with `isConnected: false`, so catalog presence alone does not
 * mean the viewer can use one. The gate only applies while the agent's model is
 * selected; a deliberate model override remains usable.
 */
export function agentRequiresPerUserConnect(params: {
  agent:
    | Pick<AgentLlmConfig, "modelId" | "llmProviderRequiresPerUserCredential">
    | undefined;
  selectedModelId: string | null | undefined;
  selectedModel:
    | {
        dbId: string;
        requiresUserConnection?: boolean;
        isConnected?: boolean;
      }
    | undefined;
  requiresPerUserCredential?: boolean;
  isCredentialConnected?: boolean;
  /** The server chooses a caller-usable member, not this stored anchor. */
  modelPoolSelected?: boolean;
}): boolean {
  const {
    agent,
    selectedModelId,
    selectedModel,
    requiresPerUserCredential,
    isCredentialConnected,
  } = params;
  if (!agent || params.modelPoolSelected) return false;
  if (
    !(requiresPerUserCredential ?? agent.llmProviderRequiresPerUserCredential)
  ) {
    return false;
  }
  if (!selectedModelId || selectedModelId !== agent.modelId) return false;
  if (isCredentialConnected !== undefined) return !isCredentialConnected;
  return selectedModel?.isConnected !== true;
}

/** Structural subset of an available-keys row (LlmProviderApiKeyWithScopeInfo). */
interface AgentSubscriptionCredential {
  id: string;
  provider: SupportedProvider;
  name: string;
  userId?: string | null;
  subscriptionKind?: SubscriptionCredentialKind | null;
  isGithubAppKey?: boolean;
}

/**
 * Whether the agent's pinned credential requires the viewer to connect their
 * own per-user account, and — if so — whether they already have. Feeds
 * `agentRequiresPerUserConnect` (which additionally gates on the agent's model
 * staying selected).
 */
export function getAgentSubscriptionConnection(params: {
  agent:
    | {
        llmApiKeyId?: string | null;
        resolvedLlmProvider?: SupportedProvider;
        llmProviderRequiresPerUserCredential?: boolean;
      }
    | undefined;
  credentials: AgentSubscriptionCredential[];
  userId?: string;
}) {
  const { agent, credentials, userId } = params;
  const pinnedCredential = credentials.find(
    (credential) => credential.id === agent?.llmApiKeyId,
  );
  // An organization GitHub App key is shared: the send path uses it as-is,
  // so nobody has to connect a personal Copilot account first.
  if (pinnedCredential?.isGithubAppKey) {
    return { requiresConnection: false, isConnected: undefined };
  }
  // Which subscription the pinned credential encodes, from the server-derived
  // metadata (populated for included agent keys too).
  const pinnedSubscriptionKind = pinnedCredential
    ? subscriptionKindFromKeyMetadata(pinnedCredential)
    : null;
  const requiresConnection = Boolean(
    agent?.llmProviderRequiresPerUserCredential ||
    pinnedSubscriptionKind != null,
  );
  if (!requiresConnection) {
    return { requiresConnection: false, isConnected: undefined };
  }

  const provider = pinnedCredential?.provider ?? agent?.resolvedLlmProvider;
  // Mirror the send path (resolveProviderApiKey → substituteOwnSubscriptionKey):
  // a credential-level subscription is only satisfied by the viewer's own
  // personal key of the SAME kind — a plain xAI console key does not connect an
  // X Premium agent. Provider-level subscriptions (Copilot) accept any personal
  // key of the provider, because every key of that provider is per-user.
  const isConnected = Boolean(
    userId &&
    credentials.some(
      (credential) =>
        credential.userId === userId &&
        (pinnedSubscriptionKind != null
          ? subscriptionKindFromKeyMetadata(credential) ===
            pinnedSubscriptionKind
          : credential.provider === provider),
    ),
  );
  return { requiresConnection, isConnected };
}

/**
 * True when the selected model can't take tools (supportsToolCalling is
 * synced as false, e.g. Microsoft 365 Copilot) while the selected agent
 * brings some (Auto mode or assigned tools). The chat still works — the
 * backend omits tools for such models — but the pairing deserves an up-front
 * notice instead of the agent's tools silently never firing.
 */
export function agentToolsUnavailableForModel(params: {
  /** Structural subset of the agents-API row (AgentLlmConfig). */
  agent: { accessAllTools: boolean; tools: readonly unknown[] } | undefined;
  selectedModelId: string | null | undefined;
  models: Array<{
    dbId: string;
    capabilities?: { supportsToolCalling?: boolean | null } | null;
  }>;
}): boolean {
  const { agent, selectedModelId, models } = params;
  if (!agent) return false;
  if (!agent.accessAllTools && agent.tools.length === 0) return false;
  if (!selectedModelId) return false;
  const model = models.find((m) => m.dbId === selectedModelId);
  return model?.capabilities?.supportsToolCalling === false;
}

/**
 * True when the backend's sync judged the selected model a poor fit for agent
 * work, while the selected agent brings tools. Gated on the agent having tools
 * for the same reason as {@link agentToolsUnavailableForModel}: the verdict only
 * matters because the turn is agentic, and such a model doing plain chat needs
 * no warning.
 *
 * Strictly `=== false`: `true` is the column default and cannot distinguish a
 * model with no evidence from one known to be fine, so only an explicit
 * negative verdict is surfaced.
 *
 * Suppressed when the model already reports no tool calling at all — that is
 * the stronger, more actionable statement, and two chips side by side in the
 * composer is noise.
 */
export function agentNotRecommendedForModel(params: {
  /** Structural subset of the agents-API row (AgentLlmConfig). */
  agent: { accessAllTools: boolean; tools: readonly unknown[] } | undefined;
  selectedModelId: string | null | undefined;
  models: Array<{
    dbId: string;
    capabilities?: {
      recommendedForAgents?: boolean | null;
      supportsToolCalling?: boolean | null;
    } | null;
  }>;
}): boolean {
  const { agent, selectedModelId, models } = params;
  if (!agent) return false;
  if (!agent.accessAllTools && agent.tools.length === 0) return false;
  if (!selectedModelId) return false;
  const model = models.find((m) => m.dbId === selectedModelId);
  if (model?.capabilities?.supportsToolCalling === false) return false;
  return model?.capabilities?.recommendedForAgents === false;
}

// ===== Model source =====

/**
 * Determine where the selected model came from, by comparison with the
 * configured defaults. See the shared `deriveModelSource`.
 */
export function deriveModelSource(params: {
  selectedModelId: string | null | undefined;
  agentModelId: string | null | undefined;
  orgModelId: string | null | undefined;
}): ModelSource | null {
  return deriveModelSourceShared(params);
}
