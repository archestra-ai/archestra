import {
  BUILT_IN_AGENT_IDS,
  type ThinkingEffortSetting,
} from "@archestra/shared";
import { autoModelChoice, autoRouterIdOfChoice } from "@/lib/chat/auto-model";
import {
  resolveInitialModel,
  resolveModelForAgent,
} from "@/lib/chat/use-chat-preferences";
import type { LlmModel } from "@/lib/llm-models.query";
import type { SupportedProvider } from "@/lib/llm-provider-api-keys.query";

type AgentInfo = {
  id: string;
  builtIn?: boolean | null;
  builtInAgentConfig?: { name: string } | null;
  scope?: string;
  modelId?: string | null;
  llmApiKeyId?: string | null;
};

type ChatApiKeyInfo = {
  id: string;
  provider: string;
};

type OrganizationInfo = {
  defaultModelId?: string | null;
  defaultLlmApiKeyId?: string | null;
} | null;

/** A model identifier is the models.id UUID throughout the chat model flow. */
export type ResolvedInitialAgentState = {
  agentId: string;
  modelId: string;
  apiKeyId: string | null;
};

export type ResolvedChatModelState = {
  modelId: string;
  apiKeyId: string | null;
};

export type CreateConversationInput = {
  agentId: string;
  modelId?: string;
  chatApiKeyId?: string | null;
  /** A model pool picked in place of the key and model. */
  modelPoolId?: string | null;
  /** An auto router picked in place of the key and model. */
  autoRouterId?: string;
  title?: string;
  /** Project the chat is started in (carried from /chat?project=...). */
  projectId?: string;
  thinkingEffort?: ThinkingEffortSetting;
  strictModelSelection?: boolean;
};

/**
 * Which agent a new chat starts on. `fromProjectDefault` tells the caller the
 * winner came from the project rather than a user-level preference, so it can
 * be kept out of the (global) saved-agent store.
 */
export type InitialAgentSelection<TAgent> = {
  agent: TAgent;
  /** The rule that chose the agent, in the order they are tried below. */
  source: "project" | "member" | "organization" | "saved" | "fallback";
  fromProjectDefault: boolean;
};

export function resolveInitialAgentSelection<TAgent extends AgentInfo>(params: {
  agents: TAgent[];
  /** The project's pinned agent, when the chat is being started in one. */
  projectDefaultAgentId?: string | null;
  organizationDefaultAgentId?: string | null;
  savedAgentId?: string | null;
  memberDefaultAgentId?: string | null;
  canUseSavedAgent: boolean;
}): InitialAgentSelection<TAgent> | null {
  const agents = params.agents.filter(
    (agent) =>
      !agent.builtIn ||
      agent.builtInAgentConfig?.name === BUILT_IN_AGENT_IDS.SRE,
  );
  if (agents.length === 0) {
    return null;
  }

  // Outranks everything: a project is the narrower workspace, and its agent
  // is chosen for the work the project's chats do.
  const projectDefaultAgent = agents.find(
    (agent) => agent.id === params.projectDefaultAgentId,
  );
  if (projectDefaultAgent) {
    return {
      agent: projectDefaultAgent,
      source: "project",
      fromProjectDefault: true,
    };
  }

  // The member's own personal default beats the org-wide default: it is set
  // only by a deliberate pick (PUT /api/members/default-agent), so it speaks
  // for the member the way the org default speaks for the admin. A member who
  // never picked one, or who cleared theirs, falls through to the org default —
  // nothing adopts an agent into this slot on their behalf.
  const memberDefaultAgent = agents.find(
    (agent) => agent.id === params.memberDefaultAgentId,
  );
  if (memberDefaultAgent) {
    return {
      agent: memberDefaultAgent,
      source: "member",
      fromProjectDefault: false,
    };
  }

  const organizationDefaultAgent = agents.find(
    (agent) => agent.id === params.organizationDefaultAgentId,
  );
  if (organizationDefaultAgent) {
    return {
      agent: organizationDefaultAgent,
      source: "organization",
      fromProjectDefault: false,
    };
  }

  if (params.canUseSavedAgent) {
    const savedAgent = agents.find((agent) => agent.id === params.savedAgentId);
    if (savedAgent) {
      return { agent: savedAgent, source: "saved", fromProjectDefault: false };
    }
  }

  return {
    agent: agents.find((agent) => agent.scope === "personal") ?? agents[0],
    source: "fallback",
    fromProjectDefault: false,
  };
}

export function resolveInitialAgentState(params: {
  agent: AgentInfo;
  modelsByProvider: Record<string, LlmModel[]>;
  chatApiKeys: ChatApiKeyInfo[];
  organization: OrganizationInfo;
}): ResolvedInitialAgentState | null {
  const resolved = resolveChatModelState({
    agent: params.agent,
    modelsByProvider: params.modelsByProvider,
    chatApiKeys: params.chatApiKeys,
    organization: params.organization,
  });

  if (!resolved) {
    return null;
  }

  return {
    agentId: params.agent.id,
    modelId: resolved.modelId,
    apiKeyId: resolved.apiKeyId,
  };
}

export function resolveChatModelState(params: {
  agent: AgentInfo | null;
  modelsByProvider: Record<string, LlmModel[]>;
  chatApiKeys: ChatApiKeyInfo[];
  organization: OrganizationInfo;
}): ResolvedChatModelState | null {
  // The resolver identifies models by their models.id UUID.
  const modelsByProvider = Object.fromEntries(
    Object.entries(params.modelsByProvider).map(([provider, models]) => [
      provider,
      models.map((m) => ({
        id: m.dbId,
        isBest: m.isBest,
        apiKeyIds: m.apiKeyIds,
      })),
    ]),
  );

  const resolved = params.agent
    ? resolveModelForAgent({
        agent: params.agent,
        context: {
          modelsByProvider,
          chatApiKeys: params.chatApiKeys,
          organization: params.organization,
        },
      })
    : resolveInitialModel({
        modelsByProvider,
        chatApiKeys: params.chatApiKeys,
        organization: params.organization,
        agent: null,
      });

  if (!resolved) {
    return null;
  }

  return {
    modelId: resolved.modelId,
    apiKeyId: resolved.apiKeyId,
  };
}

export function resolvePreferredModelForProvider(params: {
  provider: SupportedProvider;
  apiKeyId?: string;
  allowPersonalModels?: boolean;
  modelsByProvider: Record<string, LlmModel[]>;
}): { modelId: string; provider: SupportedProvider } | null {
  const providerModels = params.modelsByProvider[params.provider]?.filter(
    (model) =>
      !params.apiKeyId ||
      (params.allowPersonalModels && model.requiresUserConnection) ||
      (model.apiKeyIds?.includes(params.apiKeyId) ?? true),
  );
  if (!providerModels || providerModels.length === 0) {
    return null;
  }

  const bestModel = providerModels.find((model) => model.isBest);

  return {
    modelId: bestModel?.dbId ?? providerModels[0].dbId,
    provider: params.provider,
  };
}

export function inheritedChatModelChoice(
  agent:
    | (AgentInfo & {
        autoRouterId?: string | null;
        modelPoolId?: string | null;
        runtime?: unknown;
      })
    | null
    | undefined,
  organizationDefault: {
    defaultAutoRouterId: string | null;
    autoRouters: { id: string }[];
    /** The model pool the organization default runs on, when it is one. */
    modelPool?: { id: string } | null;
  },
): string | null {
  if (!agent || agent.runtime != null) return null;
  if (agent.modelPoolId) return agent.modelPoolId;
  if (
    !agent.modelId &&
    !agent.llmApiKeyId &&
    !agent.autoRouterId &&
    organizationDefault.modelPool
  )
    return organizationDefault.modelPool.id;
  const routerId =
    agent.autoRouterId ??
    (!agent.modelId && !agent.llmApiKeyId
      ? organizationDefault.defaultAutoRouterId
      : null);
  return routerId &&
    organizationDefault.autoRouters.some((router) => router.id === routerId)
    ? autoModelChoice(routerId)
    : null;
}

export function buildCreateConversationInput(params: {
  agentId: string | null;
  followDefaults?: boolean;
  modelId: string;
  chatApiKeyId: string | null;
  modelPoolId?: string | null;
  title?: string;
  projectId?: string | null;
  thinkingEffort?: ThinkingEffortSetting;
}): CreateConversationInput | null {
  if (!params.agentId) {
    return null;
  }

  if (params.followDefaults) {
    return {
      agentId: params.agentId,
      title: params.title,
      projectId: params.projectId ?? undefined,
      thinkingEffort: params.thinkingEffort,
    };
  }

  const autoRouterId = autoRouterIdOfChoice(params.modelPoolId);
  if (autoRouterId) {
    return {
      agentId: params.agentId,
      autoRouterId,
      title: params.title,
      projectId: params.projectId ?? undefined,
      thinkingEffort: params.thinkingEffort,
    };
  }
  return {
    agentId: params.agentId,
    modelId: params.modelId || undefined,
    chatApiKeyId: params.chatApiKeyId ?? undefined,
    ...(params.followDefaults === false &&
      !params.modelPoolId && { strictModelSelection: true }),
    modelPoolId: params.modelPoolId ?? undefined,
    title: params.title,
    projectId: params.projectId ?? undefined,
    thinkingEffort: params.thinkingEffort,
  };
}

export function shouldResetInitialChatState(params: {
  previousRouteConversationId?: string;
  routeConversationId?: string;
}): boolean {
  return !params.routeConversationId && !!params.previousRouteConversationId;
}

/**
 * Whether `/chat` is mid-handoff: it arrived carrying a `user_prompt` (or a
 * stashed-attachments marker whose files are still in memory) and is about to —
 * or already is — auto-creating a conversation before navigating to
 * `/chat/<id>`. During this window the centered New Chat splash must not render,
 * or the empty home flashes before the conversation view mounts.
 *
 * Mirrors the auto-send effect's trigger conditions. `autoSendTriggered` (the
 * effect's ref, set synchronously before the create fires) keeps it true from
 * the frame where `user_prompt` is stripped from the URL through the whole
 * create request. A files-only handoff whose stashed files were lost (e.g. a
 * hard reload) has no prompt and no pending files, so this stays false and the
 * composer shows.
 *
 * Deliberately NOT keyed on the create mutation being pending: an interactive
 * submit from the splash also runs that mutation, and the splash must stay on
 * screen during it — the composer keeps focus and is the "old" half of the
 * shared-element morph into the conversation view. Only true handoffs (which
 * always set one of the signals below) suppress the splash.
 */
export function isAutoSendHandoffInProgress(params: {
  conversationId?: string;
  initialUserPrompt?: string;
  hasAttachmentsMarker: boolean;
  hasPendingHandoffFiles: boolean;
  autoSendTriggered: boolean;
}): boolean {
  if (params.conversationId) {
    return false;
  }

  return (
    Boolean(params.initialUserPrompt) ||
    (params.hasAttachmentsMarker && params.hasPendingHandoffFiles) ||
    params.autoSendTriggered
  );
}
