import { isModelPoolProvider } from "@archestra/shared";
import { AUTO_MODEL, isAutoModel } from "@/auto-routing/router";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelPoolModel from "@/models/model-pool";
import { syncApiKeyModelsOnMiss } from "@/services/model-sync-schedule";
import {
  ApiError,
  type ListedModelPool,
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
  return withRefreshedMemberListing({ pool, retainedMembers: [] });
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
  return withRefreshedMemberListing({
    pool,
    retainedMembers: existing.members,
  });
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
  const members = pools.flatMap((pool) => pool.members);
  const listed = await LlmProviderApiKeyModelLinkModel.findListedModelIds({
    apiKeyIds: [...new Set(members.map((m) => m.providerApiKeyId))],
    modelIds: [...new Set(members.map((m) => m.modelId))],
  });
  return pools.map((pool) => ({
    ...pool,
    members: pool.members.map((member) => ({
      ...member,
      notListed:
        listed.get(member.providerApiKeyId)?.has(member.modelId) === false,
    })),
  }));
}

/**
 * A pool that was just saved, with its members marked. A member the save
 * added or changed may name a model the provider got after the key's last
 * sync, so a key that does not list such a member is synced first: at most
 * once per key per cooldown, and a sync that fails leaves the mark as it was.
 */
async function withRefreshedMemberListing(params: {
  pool: ModelPool;
  retainedMembers: ModelPoolInput["members"];
}): Promise<ListedModelPool> {
  const [listed] = await withMemberListing([params.pool]);
  const retained = new Set(
    params.retainedMembers.map(
      (member) => `${member.providerApiKeyId}:${member.modelId}`,
    ),
  );
  const keyIds = new Set(
    listed.members
      .filter(
        (member) =>
          member.notListed &&
          !retained.has(`${member.providerApiKeyId}:${member.modelId}`),
      )
      .map((member) => member.providerApiKeyId),
  );
  if (keyIds.size === 0) return listed;
  const keys = await LlmProviderApiKeyModel.findByIds([...keyIds]);
  const synced = await Promise.all(keys.map(syncApiKeyModelsOnMiss));
  return synced.some(Boolean)
    ? (await withMemberListing([params.pool]))[0]
    : listed;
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
 * Members must be distinct keys of this organization on a reachable provider.
 * Users may add their own personal subscriptions/keys; request planning keeps
 * those members private even when the pool is granted to another caller.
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
}
