import { isModelPoolProvider } from "@archestra/shared";
import { AUTO_MODEL, isAutoModel } from "@/auto-routing/router";
import {
  extractAzureDeploymentName,
  isAzureOpenAiV1BaseUrl,
} from "@/clients/azure-url";
import config from "@/config";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelPoolModel from "@/models/model-pool";
import { syncApiKeyModelsOnMiss } from "@/services/model-sync-schedule";
import {
  ApiError,
  type ListedModelPool,
  type LlmProviderApiKey,
  type ModelPool,
  type ModelPoolInput,
} from "@/types";

/**
 * Model pool reads and writes, for the REST routes and the built-in tools
 * alike: the reserved names, the one-pool-per-name rule and which provider
 * keys a caller may add as members all live here.
 */

type ModelPoolCaller = { userId: string; organizationId: string };

export async function listModelPools(
  organizationId: string,
): Promise<ListedModelPool[]> {
  return withMemberListing(await ModelPoolModel.list(organizationId));
}

export async function createModelPool(params: {
  caller: ModelPoolCaller;
  input: ModelPoolInput;
}) {
  const { organizationId, userId } = params.caller;
  const { input } = params;
  assertNameNotReserved(input);
  await assertValidMembers({ organizationId, userId, input });
  await assertNameHasNoOtherPool({ organizationId, input });
  const pool = await ModelPoolModel.create({ organizationId, input });
  return (await withMemberListing([pool]))[0];
}

export async function updateModelPool(params: {
  caller: ModelPoolCaller;
  id: string;
  input: ModelPoolInput;
}) {
  const { organizationId, userId } = params.caller;
  const { id, input } = params;
  assertNameNotReserved(input);
  const existing = await ModelPoolModel.findById({ organizationId, id });
  if (!existing) throw new ApiError(404, "Model pool not found");
  await assertValidMembers({
    organizationId,
    userId,
    input,
    retainedMembers: existing.members,
  });
  await assertNameHasNoOtherPool({ organizationId, input, poolId: id });
  const pool = await ModelPoolModel.update({ organizationId, id, input });
  if (!pool) throw new ApiError(404, "Model pool not found");
  return (await withMemberListing([pool]))[0];
}

export async function deleteModelPool(params: {
  organizationId: string;
  id: string;
}): Promise<void> {
  if (!(await ModelPoolModel.delete(params))) {
    throw new ApiError(404, "Model pool not found");
  }
}

// === Internal helpers ===

/**
 * Marks each member whose key has synced models, none of them the member's.
 * From what the last sync stored: reading a pool does not call a provider.
 */
async function withMemberListing(
  pools: ModelPool[],
): Promise<ListedModelPool[]> {
  const listed = await LlmProviderApiKeyModelLinkModel.findListedModelIds([
    ...new Set(
      pools.flatMap((pool) => pool.members.map((m) => m.providerApiKeyId)),
    ),
  ]);
  return pools.map((pool) => ({
    ...pool,
    members: pool.members.map((member) => ({
      ...member,
      notListed:
        listed.get(member.providerApiKeyId)?.has(member.modelId) === false,
    })),
  }));
}

/** "auto" and "auto:<name>" name auto routers, which a pool must not shadow. */
function assertNameNotReserved(input: ModelPoolInput): void {
  if (isAutoModel(input.name)) {
    throw new ApiError(
      400,
      `"${AUTO_MODEL}" and names starting with "${AUTO_MODEL}:" are reserved for auto routers. Pick another pool name.`,
    );
  }
}

/** One pool per name: a request has to know which pool it belongs to. */
async function assertNameHasNoOtherPool(params: {
  organizationId: string;
  input: ModelPoolInput;
  poolId?: string;
}): Promise<void> {
  const existing = await ModelPoolModel.findIdByName({
    organizationId: params.organizationId,
    name: params.input.name,
  });
  if (existing && existing !== params.poolId) {
    throw new ApiError(
      409,
      `A pool named ${params.input.name} already exists.`,
    );
  }
}

/**
 * Members must be distinct keys of this organization on a reachable provider,
 * and a member being added must name a model its key can serve, where that is
 * knowable. Users may add their own personal subscriptions/keys; request
 * planning keeps those members private even when the pool is granted to
 * another caller.
 */
async function assertValidMembers(params: {
  organizationId: string;
  userId: string;
  input: ModelPoolInput;
  retainedMembers?: ModelPoolInput["members"];
}): Promise<void> {
  const retained = new Set(
    params.retainedMembers?.map(
      (member) => `${member.providerApiKeyId}:${member.modelId}`,
    ),
  );
  const seen = new Set<string>();
  for (const member of params.input.members) {
    const id = `${member.providerApiKeyId}:${member.modelId}`;
    if (seen.has(id)) {
      throw new ApiError(
        400,
        "A provider key can serve a model in a pool only once.",
      );
    }
    seen.add(id);
  }
  const ids = [...new Set(params.input.members.map((m) => m.providerApiKeyId))];
  const keys = await LlmProviderApiKeyModel.findByIds(ids);
  const byId = new Map(keys.map((key) => [key.id, key]));
  for (const id of ids) {
    const key = byId.get(id);
    if (!key || key.organizationId !== params.organizationId) {
      throw new ApiError(400, `Provider key ${id} not found.`);
    }
    const addsMember = params.input.members.some(
      (member) =>
        member.providerApiKeyId === id &&
        !retained.has(`${id}:${member.modelId}`),
    );
    if (key.userId !== null && key.userId !== params.userId && addsMember) {
      throw new ApiError(
        400,
        `Provider key "${key.name}" belongs to another user; only your own personal connections can be added.`,
      );
    }
    if (!isModelPoolProvider(key.provider)) {
      throw new ApiError(
        400,
        `Provider key "${key.name}" is on ${key.provider}, which a pool can't send requests to yet.`,
      );
    }
  }
  await assertAddedMembersAreListed({
    keys: byId,
    added: params.input.members.filter(
      (member) => !retained.has(`${member.providerApiKeyId}:${member.modelId}`),
    ),
  });
}

/**
 * A member being added must name a model its key can serve, where the
 * platform can tell: on a key that lists everything its endpoint serves, an
 * unlisted model is a typo or a deployment that is gone, and would cost every
 * request a failed attempt. The key is synced once first, so a deployment
 * created since its last sync passes. Members already in the pool are not
 * checked, so a pool that has such a member can still be edited.
 */
async function assertAddedMembersAreListed(params: {
  keys: Map<string, LlmProviderApiKey>;
  added: ModelPoolInput["members"];
}): Promise<void> {
  const checked = params.added.filter((member) => {
    const key = params.keys.get(member.providerApiKeyId);
    return key && listsEveryModelItServes(key);
  });
  if (checked.length === 0) return;
  const keyIds = [...new Set(checked.map((m) => m.providerApiKeyId))];
  const unlisted = async () => {
    const listed =
      await LlmProviderApiKeyModelLinkModel.findListedModelIds(keyIds);
    return checked.filter((member) => {
      const models = listed.get(member.providerApiKeyId);
      // A key with no models at all has no listing to go by.
      return models !== undefined && !models.has(member.modelId);
    });
  };
  let missing = await unlisted();
  if (missing.length === 0) return;
  const synced = await Promise.all(
    [...new Set(missing.map((m) => m.providerApiKeyId))].map((id) =>
      syncApiKeyModelsOnMiss(params.keys.get(id) as LlmProviderApiKey),
    ),
  );
  if (synced.some(Boolean)) missing = await unlisted();
  const [member] = missing;
  if (!member) return;
  const key = params.keys.get(member.providerApiKeyId) as LlmProviderApiKey;
  throw new ApiError(
    400,
    `Provider key "${key.name}" has no model named "${member.modelId}". Check the name against the key's models. If the model was added at the provider in the last few minutes, refresh the models (Model providers > Refresh models, or POST /api/llm-models/sync) and save again.`,
  );
}

/**
 * Whether a key's synced models are all its endpoint can serve. Only an Azure
 * resource addressed by its classic data-plane URL qualifies: its list is the
 * resource's deployments, and a request for any other name is a 404. Every
 * other listing can leave out a model the key serves: provider catalogs are
 * filtered, paged or fixed, an Azure `/openai/v1` URL may list the regional
 * catalog instead of the deployments, and a URL that pins one deployment
 * lists only that one when the listing fails.
 */
function listsEveryModelItServes(key: LlmProviderApiKey): boolean {
  if (key.provider !== "azure") return false;
  // Requests go to a different endpoint than the one the list came from, or
  // the list is one a save can't bring up to date.
  if (key.inferenceBaseUrl || key.isSystem) return false;
  const baseUrl = key.baseUrl ?? config.llm.azure.baseUrl;
  return (
    !!baseUrl &&
    !isAzureOpenAiV1BaseUrl(baseUrl) &&
    extractAzureDeploymentName(baseUrl) === null
  );
}
