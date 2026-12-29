import type { ModelTierSelection } from "@/components/model-tier-pickers";

interface ApiKey {
  id: string;
  provider: string;
  name: string;
  scope: string;
}

interface OrganizationData {
  /** FK to models(id) — the organization's default model. */
  defaultModelId?: string | null;
  defaultLlmApiKeyId?: string | null;
  defaultFastModelId?: string | null;
  defaultSmartModelId?: string | null;
  defaultAutoRouterId?: string | null;
  defaultModelPoolId?: string | null;
  defaultAgentId?: string | null;
}

export interface AgentSettingsState {
  selectedApiKeyId: string;
  /** The models.id UUID of the selected default model. */
  defaultModel: string;
  tiers: ModelTierSelection;
  /**
   * The auto router chats and agents on the default use, or null. The default
   * model and key stay what built-in agents (titles, compaction) run on.
   */
  defaultAutoRouterId: string | null;
  /**
   * The model pool the default runs on, or null. It replaces the key and
   * model: the server keeps one of its members as the default model.
   */
  defaultModelPoolId: string | null;
  defaultAgentId: string;
}

export function resolveInitialState(
  organization: OrganizationData,
  apiKeys: ApiKey[],
): AgentSettingsState {
  let selectedApiKeyId = "";
  const defaultModelPoolId = organization.defaultModelPoolId ?? null;

  if (organization.defaultLlmApiKeyId && !defaultModelPoolId) {
    const exactKey = apiKeys.find(
      (k) => k.id === organization.defaultLlmApiKeyId,
    );
    if (exactKey) {
      selectedApiKeyId = exactKey.id;
    }
  }

  return {
    selectedApiKeyId,
    defaultModel: defaultModelPoolId ? "" : (organization.defaultModelId ?? ""),
    tiers: {
      fast: organization.defaultFastModelId ?? null,
      smart: organization.defaultSmartModelId ?? null,
    },
    defaultAutoRouterId: organization.defaultAutoRouterId ?? null,
    defaultModelPoolId,
    defaultAgentId: organization.defaultAgentId ?? "",
  };
}

export function detectChanges(
  localState: AgentSettingsState,
  savedState: AgentSettingsState,
): {
  hasModelChanges: boolean;
  hasAutoChanges: boolean;
  hasAgentChanges: boolean;
  hasChanges: boolean;
} {
  const hasModelChanges =
    localState.defaultModel !== savedState.defaultModel ||
    localState.tiers.fast !== savedState.tiers.fast ||
    localState.tiers.smart !== savedState.tiers.smart;
  const hasApiKeyChanges =
    localState.selectedApiKeyId !== savedState.selectedApiKeyId;
  const hasAutoChanges =
    localState.defaultAutoRouterId !== savedState.defaultAutoRouterId;
  const hasPoolChanges =
    localState.defaultModelPoolId !== savedState.defaultModelPoolId;
  const hasAgentChanges =
    localState.defaultAgentId !== savedState.defaultAgentId;

  return {
    hasModelChanges: hasModelChanges || hasApiKeyChanges || hasPoolChanges,
    hasAutoChanges,
    hasAgentChanges,
    hasChanges:
      hasModelChanges ||
      hasApiKeyChanges ||
      hasPoolChanges ||
      hasAutoChanges ||
      hasAgentChanges,
  };
}

export function buildSavePayload(
  localState: AgentSettingsState,
  savedState: AgentSettingsState,
): Record<string, unknown> {
  const { hasModelChanges, hasAutoChanges, hasAgentChanges } = detectChanges(
    localState,
    savedState,
  );
  const payload: Record<string, unknown> = {};

  if (hasModelChanges && localState.defaultModelPoolId) {
    // The server sets the default model and key to one of the pool's members.
    payload.defaultModelPoolId = localState.defaultModelPoolId;
    payload.defaultFastModelId = localState.tiers.fast;
    payload.defaultSmartModelId = localState.tiers.smart;
  } else if (hasModelChanges) {
    // The default trio and its API key go together: persist all or nothing.
    const complete = Boolean(
      localState.defaultModel && localState.selectedApiKeyId,
    );
    payload.defaultModelId = complete ? localState.defaultModel : null;
    payload.defaultLlmApiKeyId = complete ? localState.selectedApiKeyId : null;
    payload.defaultFastModelId = complete ? localState.tiers.fast : null;
    // Picking a key or model leaves the pool on the server.
    payload.defaultSmartModelId = complete ? localState.tiers.smart : null;
  }

  if (hasAutoChanges) {
    payload.defaultAutoRouterId = localState.defaultAutoRouterId;
  }

  if (hasAgentChanges) {
    payload.defaultAgentId = localState.defaultAgentId || null;
  }

  return payload;
}
