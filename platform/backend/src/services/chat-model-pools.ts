import {
  getProvidersWithOptionalApiKey,
  type SupportedProvider,
} from "@archestra/shared";
import { isAnthropicKeylessAuthEnabled } from "@/clients/anthropic-keyless-auth";
import { isAzureOpenAiEntraIdEnabled } from "@/clients/azure-openai-credentials";
import config from "@/config";
import {
  AgentModel,
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
  OrganizationModel,
} from "@/models";
import AutoRouterModel from "@/models/auto-router";
import { ApiError, type ModelPool } from "@/types";

/** A pool as the chat picker shows it: no members, only their providers. */
interface ChatModelPool {
  id: string;
  name: string;
  providers: SupportedProvider[];
}

/**
 * The pools a user can pick in chat: those with an enabled member on a key the
 * user may use, the same rule that lets a key into its pool on the proxy.
 */
export async function listChatModelPools(params: {
  organizationId: string;
  userId: string;
}): Promise<ChatModelPool[]> {
  const [pools, keyIds] = await Promise.all([
    ModelPoolModel.list(params.organizationId),
    usableKeyIds(params),
  ]);
  return pools
    .filter((pool) => anchorMember(pool, keyIds, null))
    .map((pool) => ({
      id: pool.id,
      name: pool.name,
      providers: [
        ...new Set(
          pool.members
            .filter((member) => member.enabled)
            .map((member) => member.provider),
        ),
      ],
    }));
}

/**
 * What a conversation stores when the user picks a pool: the pool, plus one
 * member's key and model for everything that needs a single model (context
 * size, attachments, titles).
 */
export async function resolveChatModelPool(params: {
  organizationId: string;
  userId: string;
  modelPoolId: string;
}): Promise<{ modelPoolId: string; chatApiKeyId: string; modelId: string }> {
  return resolveModelPoolSelection(params, false);
}

/**
 * An agent grants use of its pool's shared keys, even without a direct key
 * grant. Personal members still belong only to their owner. Re-anchor for the
 * acting caller before the LLM client checks the selected provider's credential.
 * Callers must already have authorized use of the agent configured to this pool.
 */
export async function resolveAgentModelPool(params: {
  organizationId: string;
  userId: string;
  modelPoolId: string;
}): Promise<{ modelPoolId: string; chatApiKeyId: string; modelId: string }> {
  return resolveModelPoolSelection(params, true);
}

/**
 * Re-anchor a conversation's pool for the acting caller before a call on it:
 * pool membership and key access can change between turns. Only the
 * conversation agent's own configured pool inherits the agent's shared-key
 * access; another pool needs the caller's own grant.
 */
export async function resolveConversationModelPool(params: {
  organizationId: string;
  userId: string;
  agentId: string | null;
  modelPoolId: string;
}): Promise<{ modelPoolId: string; chatApiKeyId: string; modelId: string }> {
  const agent = params.agentId
    ? await AgentModel.findLlmSelectionFieldsById(params.agentId)
    : null;
  return (
    params.modelPoolId === agent?.modelPoolId
      ? resolveAgentModelPool
      : resolveChatModelPool
  )({
    organizationId: params.organizationId,
    userId: params.userId,
    modelPoolId: params.modelPoolId,
  });
}

/**
 * A pool for platform calls made for nobody in particular, such as the
 * Guardrails annotators and review summaries: anchored on its first shared
 * member, because such a call may use nobody's personal connection. The proxy
 * fails over across the members the caller may use.
 */
async function resolveSharedModelPool(params: {
  organizationId: string;
  modelPoolId: string;
}): Promise<{ modelPoolId: string; chatApiKeyId: string; modelId: string }> {
  return resolveModelPoolSelection({ ...params, userId: null }, true);
}

/**
 * Applies a model pool picked for a platform setting in place: the pool's
 * first shared member becomes the setting's model and key, so everything that
 * needs one model keeps working, and calls on it name the pool. Picking a key
 * or model leaves the pool.
 */
export async function applySharedModelPoolSelection<
  P extends string,
  M extends string,
  K extends string,
>(
  update: Partial<Record<P | M | K, string | null>>,
  fields: { pool: P; model: M; key: K },
  organizationId: string,
): Promise<void> {
  const modelPoolId = update[fields.pool];
  if (modelPoolId) {
    const anchor = await resolveSharedModelPool({
      organizationId,
      modelPoolId,
    }).catch((error: unknown) => {
      if (error instanceof ApiError && error.statusCode === 404)
        throw new ApiError(
          400,
          "The selected model pool has no enabled member on a shared connection.",
        );
      throw error;
    });
    update[fields.model] = anchor.modelId;
    update[fields.key] = anchor.chatApiKeyId;
  } else if (
    modelPoolId === undefined &&
    (update[fields.model] !== undefined || update[fields.key] !== undefined)
  ) {
    update[fields.pool] = null;
  }
}

/**
 * The organization default's pool, anchored on a member this user may use.
 * Null when the default is not a pool, or none of its members is on a key the
 * user may use: the default then runs on its plain model and key. Agent
 * Runtime agents never follow it: a run is on a pool only when its agent
 * picks one.
 */
export async function resolveOrganizationDefaultModelPool(params: {
  organizationId: string;
  userId: string;
}): Promise<{
  modelPoolId: string;
  chatApiKeyId: string;
  modelId: string;
} | null> {
  const organization = await OrganizationModel.getById(params.organizationId);
  if (!organization?.defaultModelPoolId) return null;
  try {
    return await resolveChatModelPool({
      ...params,
      modelPoolId: organization.defaultModelPoolId,
    });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null;
    throw error;
  }
}

/** The agent has no model, key, pool or router of its own, and no runtime. */
export function followsOrganizationDefaultModel(agent: {
  llmApiKeyId: string | null;
  modelId: string | null;
  modelPoolId?: string | null;
  autoRouterId?: string | null;
  runtime?: unknown;
}): boolean {
  return (
    (agent.runtime === null || agent.runtime === undefined) &&
    !agent.llmApiKeyId &&
    !agent.modelId &&
    !agent.modelPoolId &&
    !agent.autoRouterId
  );
}

async function resolveModelPoolSelection(
  params: {
    organizationId: string;
    userId: string | null;
    modelPoolId: string;
  },
  throughAgent: boolean,
  /** Prefer a member whose key lists its model: see `applyAgentModelPool`. */
  listedFirst = false,
): Promise<{ modelPoolId: string; chatApiKeyId: string; modelId: string }> {
  const pool = await ModelPoolModel.findById({
    organizationId: params.organizationId,
    id: params.modelPoolId,
  });
  if (!pool) throw new ApiError(404, "Model pool not found");
  const { userId } = params;
  const keyIds =
    throughAgent || userId === null
      ? await agentKeyIds(pool, { ...params, userId })
      : await usableKeyIds({ ...params, userId });
  const member = anchorMember(
    pool,
    keyIds,
    listedFirst ? await listedMembers(pool) : null,
  );
  if (!member) throw new ApiError(404, "Model pool not found");
  await ModelModel.ensureModelExists(member.modelId, member.provider);
  const model = await ModelModel.findByProviderAndModelId(
    member.provider,
    member.modelId,
  );
  if (!model) throw new ApiError(404, "Model pool not found");
  return {
    modelPoolId: pool.id,
    chatApiKeyId: member.providerApiKeyId,
    modelId: model.id,
  };
}

/**
 * An auto router replaces the agent's model, key and pool; picking any of
 * them leaves the router. Agent Runtime agents and built-in agents cannot run
 * on one.
 */
export async function applyAgentAutoRouter(
  body: {
    autoRouterId?: string | null;
    modelPoolId?: string | null;
    llmApiKeyId?: string | null;
    modelId?: string | null;
  },
  agent: { organizationId: string; runtime: unknown; builtIn?: boolean },
): Promise<void> {
  const hasRuntime = agent.runtime !== null && agent.runtime !== undefined;
  if (body.autoRouterId) {
    if (hasRuntime) {
      throw new ApiError(
        400,
        "Agent Runtime agents cannot run on an auto router.",
      );
    }
    if (agent.builtIn) {
      throw new ApiError(400, "Built-in agents cannot run on an auto router.");
    }
    if (
      !(await AutoRouterModel.findInOrganization(
        agent.organizationId,
        body.autoRouterId,
      ))
    ) {
      throw new ApiError(400, "The selected auto router no longer exists.");
    }
    body.modelId = null;
    body.llmApiKeyId = null;
    body.modelPoolId = null;
  } else if (
    hasRuntime ||
    (body.autoRouterId === undefined &&
      (body.modelPoolId || body.llmApiKeyId || body.modelId))
  ) {
    // An agent that becomes an Agent Runtime agent leaves its auto router too.
    body.autoRouterId = null;
  }
}

/**
 * Applies an agent's model choice in place: a picked pool stores one of its
 * members as the agent's key and model, and picking a key or model leaves the
 * pool. An Agent Runtime agent's runs start on that member, so `runtime`
 * takes the first one whose key lists its model: a run cannot start on a
 * model its key no longer has, while a request can fail over from one.
 */
export async function applyAgentModelPool(
  body: {
    modelPoolId?: string | null;
    llmApiKeyId?: string | null;
    modelId?: string | null;
  },
  params: { organizationId: string; userId: string; runtime?: boolean },
): Promise<void> {
  if (body.modelPoolId) {
    const pooled = await resolveModelPoolSelection(
      {
        organizationId: params.organizationId,
        userId: params.userId,
        modelPoolId: body.modelPoolId,
      },
      false,
      params.runtime,
    );
    body.llmApiKeyId = pooled.chatApiKeyId;
    body.modelId = pooled.modelId;
  } else if (
    body.modelPoolId === undefined &&
    (body.llmApiKeyId !== undefined || body.modelId !== undefined)
  ) {
    body.modelPoolId = null;
  }
}

/**
 * Current metadata is sufficient to skip disconnected keys without reading
 * secrets. With no user, only shared keys.
 */
async function agentKeyIds(
  pool: ModelPool,
  params: { organizationId: string; userId: string | null },
): Promise<Set<string>> {
  const keys = await LlmProviderApiKeyModel.findByIds(
    pool.members
      .filter((member) => member.enabled)
      .map((member) => member.providerApiKeyId),
  );
  const keylessProviders = new Set<SupportedProvider>(
    getProvidersWithOptionalApiKey({
      azureEntraIdEnabled: isAzureOpenAiEntraIdEnabled(),
      anthropicKeylessAuthEnabled: isAnthropicKeylessAuthEnabled(),
    }),
  );
  if (config.llm.gemini.vertexAi.enabled) keylessProviders.add("gemini");
  if (config.llm.bedrock.iamAuthEnabled) keylessProviders.add("bedrock");
  return new Set(
    keys
      .filter(
        (key) =>
          key.organizationId === params.organizationId &&
          (key.userId === null ||
            (params.userId !== null && key.userId === params.userId)) &&
          !key.requiresReauthentication &&
          (key.secretId !== null || keylessProviders.has(key.provider)),
      )
      .map((key) => key.id),
  );
}

async function usableKeyIds(params: {
  organizationId: string;
  userId: string;
}): Promise<Set<string>> {
  const keys = await LlmProviderApiKeyModel.getAvailableKeysForUser(
    params.organizationId,
    params.userId,
    [],
  );
  return new Set(keys.map((key) => key.id));
}

/**
 * The member a pooled chat is anchored on: the first one the user can use, in
 * the pool's order. Bedrock members come last, because a request in Bedrock's
 * own format can't be translated for the other members. With `listed`, the
 * members in it come before the rest.
 */
function anchorMember(
  pool: ModelPool,
  keyIds: Set<string>,
  listed: Set<ModelPool["members"][number]> | null,
) {
  return pool.members
    .filter((member) => member.enabled && keyIds.has(member.providerApiKeyId))
    .sort(
      (a, b) =>
        Number(!!listed && !listed.has(a)) -
          Number(!!listed && !listed.has(b)) ||
        Number(a.provider === "bedrock") - Number(b.provider === "bedrock") ||
        a.priority - b.priority,
    )[0];
}

/** The members whose key lists their model. */
async function listedMembers(
  pool: ModelPool,
): Promise<Set<ModelPool["members"][number]>> {
  const listed = new Set(
    (
      await LlmProviderApiKeyModelLinkModel.getModelsForApiKeyIds(
        pool.members.map((member) => member.providerApiKeyId),
      )
    ).flatMap(({ model, apiKeyIds }) =>
      apiKeyIds.map((apiKeyId) => `${apiKeyId}:${model.modelId}`),
    ),
  );
  return new Set(
    pool.members.filter((member) =>
      listed.has(`${member.providerApiKeyId}:${member.modelId}`),
    ),
  );
}
