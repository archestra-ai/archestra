import {
  isModelSelectionComplete,
  type StoredAgentRuntimeTierSettings,
} from "@archestra/shared";
import type { z } from "zod";
import { assertModelTrioTiers } from "@/agents/subagent-tiers";
import { type Transaction, withDbTransaction } from "@/database";
import {
  AgentModel,
  LlmProviderApiKeyModel,
  OrganizationModel,
  LlmProviderApiKeyModelLinkModel,
} from "@/models";
import AutoRouterModel from "@/models/auto-router";
import { assertRuntimeAgentsSupportOrganizationDefault } from "@/services/agent-runtime/model-compatibility";
import { prepareAgentRuntimeTierChange } from "@/services/agent-runtime/runtime-tier-settings";
import { resolveChatModelPool } from "@/services/chat-model-pools";
import type { UpdateAgentSettingsSchema } from "@/types";
import { ApiError } from "@/types";

/**
 * The agent settings group of the organization, for the organization route
 * and the built-in tool alike. It sits with the agents because it checks the
 * default model trio against the subagent tiers.
 */
async function assertOrganizationDefaultModelSelection(params: {
  organizationId: string;
  modelId: string | null;
  apiKeyId: string | null;
}): Promise<void> {
  if (!params.modelId && !params.apiKeyId) return;
  if (!params.modelId || !params.apiKeyId) {
    throw new ApiError(
      400,
      "The default model and API key must be set together",
    );
  }
  const apiKey = await LlmProviderApiKeyModel.findById(params.apiKeyId);
  if (!apiKey || apiKey.organizationId !== params.organizationId) {
    throw new ApiError(404, "API key not found");
  }
  const modelIsLinked = (
    await LlmProviderApiKeyModelLinkModel.getModelsForApiKeyIds([apiKey.id])
  ).some(({ model }) => model.id === params.modelId);
  if (!modelIsLinked) {
    throw new ApiError(400, "The default model and API key must be linked");
  }
}

/** The agent settings group: default models, a model pool or auto routing, default agent, slash commands, Agent Runtime tiers. */
export async function updateAgentSettings(params: {
  organizationId: string;
  userId: string;
  body: z.infer<typeof UpdateAgentSettingsSchema>;
}) {
  const { organizationId, userId } = params;
  const body = { ...params.body };
  // A pool replaces the default model and key with one of its members, and
  // the auto router; picking a key, model or router leaves the pool.
  let pooledDefault = false;
  if (body.defaultModelPoolId) {
    const pooled = await resolveChatModelPool({
      organizationId,
      userId,
      modelPoolId: body.defaultModelPoolId,
    });
    body.defaultModelId = pooled.modelId;
    body.defaultLlmApiKeyId = pooled.chatApiKeyId;
    body.defaultAutoRouterId = null;
    pooledDefault = true;
  } else if (
    body.defaultModelPoolId === undefined &&
    (body.defaultModelId !== undefined ||
      body.defaultLlmApiKeyId !== undefined ||
      body.defaultAutoRouterId)
  ) {
    body.defaultModelPoolId = null;
  }
  // Tier changes are checked here and written with the patch below, in
  // its transaction: renamed tiers are followed by the agents that name
  // them, and a tier still in use cannot go.
  let writeTierChanges: ((tx: Transaction) => Promise<void>) | null = null;
  // What the organization stores for its tiers differs from the request
  // (a pooled flag becomes a spare count), so it travels apart from body.
  let storedTiers: StoredAgentRuntimeTierSettings | null | undefined;
  if (body.agentRuntimeTiers !== undefined) {
    // A reset (null) restores the defaults and is checked like any other
    // change: a custom tier still in use cannot vanish from under its
    // agents.
    const prepared = await prepareAgentRuntimeTierChange({
      organizationId,
      input: body.agentRuntimeTiers,
    });
    storedTiers = prepared.settings;
    writeTierChanges = prepared.write;
  }
  const { agentRuntimeTiers: _requestedTiers, ...rest } = body;
  const data =
    storedTiers === undefined
      ? rest
      : { ...rest, agentRuntimeTiers: storedTiers };
  // The default model and its API key are a pair: persist both or neither.
  const currentOrg =
    body.defaultModelId !== undefined ||
    body.defaultLlmApiKeyId !== undefined ||
    body.defaultFastModelId !== undefined ||
    body.defaultSmartModelId !== undefined
      ? await OrganizationModel.getById(organizationId)
      : null;
  const merged = {
    modelId:
      body.defaultModelId !== undefined
        ? body.defaultModelId
        : (currentOrg?.defaultModelId ?? null),
    apiKeyId:
      body.defaultLlmApiKeyId !== undefined
        ? body.defaultLlmApiKeyId
        : (currentOrg?.defaultLlmApiKeyId ?? null),
    fastModelId:
      body.defaultFastModelId !== undefined
        ? body.defaultFastModelId
        : (currentOrg?.defaultFastModelId ?? null),
    smartModelId:
      body.defaultSmartModelId !== undefined
        ? body.defaultSmartModelId
        : (currentOrg?.defaultSmartModelId ?? null),
  };

  // Validate the merged result only when this update touches either field.
  if (
    body.defaultModelId !== undefined ||
    body.defaultLlmApiKeyId !== undefined
  ) {
    if (
      !isModelSelectionComplete({
        modelId: merged.modelId,
        apiKeyId: merged.apiKeyId,
      })
    ) {
      throw new ApiError(
        400,
        "The default model and API key must be set together",
      );
    }
    // A pool's member is checked by the pool itself, not by key links.
    if (!pooledDefault) {
      await assertOrganizationDefaultModelSelection({
        organizationId,
        modelId: merged.modelId,
        apiKeyId: merged.apiKeyId,
      });
    }
    await assertRuntimeAgentsSupportOrganizationDefault({
      organizationId,
      userId: userId,
      modelId: merged.modelId,
    });
  }

  if (
    body.defaultFastModelId !== undefined ||
    body.defaultSmartModelId !== undefined
  ) {
    await assertModelTrioTiers(merged);
  }

  if (
    body.defaultAutoRouterId &&
    !(await AutoRouterModel.findInOrganization(
      organizationId,
      body.defaultAutoRouterId,
    ))
  ) {
    throw new ApiError(400, "The selected auto router no longer exists.");
  }

  if (body.defaultAgentId) {
    const agent = await AgentModel.findById(body.defaultAgentId);
    if (!agent || agent.organizationId !== organizationId) {
      throw new ApiError(404, "Agent not found");
    }
  }

  const write = async (tx: Transaction) => {
    await writeTierChanges?.(tx);
    return OrganizationModel.patchInTransaction({
      id: organizationId,
      data,
      tx,
    });
  };
  const organization = writeTierChanges
    ? await withDbTransaction(write).finally(() =>
        OrganizationModel.invalidateSettingsCaches(organizationId),
      )
    : await OrganizationModel.patch(organizationId, data);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}
