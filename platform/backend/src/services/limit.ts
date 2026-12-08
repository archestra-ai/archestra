import { TimeInMs } from "@archestra/shared";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { LRUCacheManager } from "@/cache-manager";
import AgentModel from "@/models/agent";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import {
  assertLimitTarget,
  getLimitAccess,
  type LimitCaller,
} from "@/services/limit-access";
import { ApiError } from "@/types";
import type {
  CreateLimit,
  LimitEntityType,
  LimitType,
  UpdateLimit,
} from "@/types/limit";

async function createLimit(data: CreateLimit & { teamManaged?: boolean }) {
  if (data.entityType === "agent" && data.limitType === "token_cost") {
    const agent = await AgentModel.findById(data.entityId);
    if (agent?.agentType === "llm_proxy") {
      throw new ApiError(
        400,
        "LLM Proxy cost limits are no longer supported. Use an organization limit instead.",
      );
    }
  }
  return LimitModel.create(data);
}

/**
 * Resets elapsed limit windows before a limit read reports usage, at most
 * once per {@link READ_CLEANUP_INTERVAL_MS} per selection in this process,
 * since pages poll limits every few seconds. Enforcement does not rely on it:
 * the LLM proxy resets a request's own limits before checking them.
 */
class LimitReadCleanup {
  private readonly lastRuns = new LRUCacheManager<true>({
    maxSize: 1_000,
    defaultTtl: READ_CLEANUP_INTERVAL_MS,
  });

  async run(options: {
    organizationId: string;
    entityType?: LimitEntityType;
    entityId?: string;
    limitType?: LimitType;
  }): Promise<void> {
    const key = [
      options.organizationId,
      options.entityType ?? "",
      options.entityId ?? "",
      options.limitType ?? "",
    ].join(":");
    if (this.lastRuns.get(key)) return;
    this.lastRuns.set(key, true);
    try {
      await LimitModel.cleanupLimitsIfNeeded({
        allForOrganizationId: options.organizationId,
        entityType: options.entityType,
        entityId: options.entityId,
        limitType: options.limitType,
      });
    } catch (error) {
      // A failed cleanup must not hold off the next read's attempt.
      this.lastRuns.delete(key);
      throw error;
    }
  }
}

// Limit pages poll every 5 s, so one cleanup per 30 s still shows an elapsed
// window as reset within half a minute. Enforcement does not wait for it.
const READ_CLEANUP_INTERVAL_MS = 30 * TimeInMs.Second;

export const limitReadCleanup = new LimitReadCleanup();

// === Limits as a caller sees them ===

/** Fields an update may change: the target and the reset schedule are fixed. */
export type LimitChanges = Omit<
  Partial<UpdateLimit>,
  "entityType" | "entityId" | "lastCleanup"
>;

/** The caller's limits, with usage, after resetting elapsed windows. */
export async function listLimitsWithUsage(params: {
  caller: LimitCaller;
  entityType?: LimitEntityType;
  entityId?: string;
  limitType?: LimitType;
  labels?: Parameters<typeof LimitModel.findAll>[4];
}) {
  const { caller, entityType, entityId, limitType, labels } = params;
  const { organizationId } = caller;
  const teamIds = await getLimitAccess(caller, "read");
  // Reset elapsed windows before reporting usage.
  await limitReadCleanup.run({
    organizationId,
    entityType,
    entityId,
    limitType,
  });

  const limits = await LimitModel.findAll(
    entityType,
    entityId,
    limitType,
    organizationId,
    labels,
    teamIds,
  );

  // Add per-model usage breakdown for token_cost limits
  const spend = await LimitModel.getSpendUsage(
    limits
      .filter((limit) => limit.limitType === "token_cost")
      .map((limit) => limit.id),
  );

  const throughput = await LlmThroughputModel.usage(limits);
  return limits.map((limit) => ({
    ...limit,
    ...spend.get(limit.id),
    throughputUsage: throughput.get(limit.id),
  }));
}

/** One limit the caller may read, with usage. */
export async function getLimitWithUsage(params: {
  caller: LimitCaller;
  id: string;
}) {
  const { caller, id } = params;
  const { organizationId } = caller;
  const teamIds = await getLimitAccess(caller, "read");
  // Same cleanup the list read performs, so an elapsed reset window is
  // applied before the usage counters are reported either way.
  await limitReadCleanup.run({ organizationId });

  const limit = await LimitModel.findByIdInOrganization(id, organizationId);
  if (!limit) {
    throw new ApiError(404, "Limit not found");
  }

  assertLimitTarget(teamIds, limit);
  if (limit.limitType !== "token_cost" || limit.cleanupInterval === "minute") {
    const throughput = await LlmThroughputModel.usage([limit]);
    return { ...limit, throughputUsage: throughput.get(limit.id) };
  }

  const spend = await LimitModel.getSpendUsage([limit.id]);
  return { ...limit, ...spend.get(limit.id) };
}

/** A new limit on an entity of the caller's organization. */
export async function createLimitForCaller(params: {
  caller: LimitCaller;
  body: CreateLimit;
}) {
  const { caller, body } = params;
  const teamIds = await getLimitAccess(caller, "create");
  assertLimitTarget(teamIds, body);
  // Org-scoping: the limit's target entity must belong to the caller's
  // organization (limitsTable has no org column, so this is the tenancy
  // guard for cross-tenant entity IDs).
  const inOrg = await LimitModel.isEntityInOrganization(
    body.entityType,
    body.entityId,
    caller.organizationId,
  );
  if (!inOrg) {
    throw new ApiError(404, `${body.entityType} not found`);
  }
  await assertLabelsWritable({
    organizationId: caller.organizationId,
    kind: "limit",
    currentIds: [],
    nextLabels: body.labels,
  });

  return createLimit({ ...body, teamManaged: !!teamIds });
}

async function findLimitForChange(params: {
  caller: LimitCaller;
  id: string;
  action: "update" | "delete";
}) {
  const teamIds = await getLimitAccess(params.caller, params.action);
  const existing = await LimitModel.findByIdInOrganization(
    params.id,
    params.caller.organizationId,
  );
  if (!existing) {
    throw new ApiError(404, "Limit not found");
  }
  assertLimitTarget(teamIds, existing);
  await assertNotManaged({
    organizationId: params.caller.organizationId,
    kind: "limit",
    ids: [existing.id],
  });
  return existing;
}

export async function updateLimitForCaller(params: {
  caller: LimitCaller;
  id: string;
  changes: LimitChanges;
}) {
  await findLimitForChange({ ...params, action: "update" });
  await assertLabelsWritable({
    organizationId: params.caller.organizationId,
    kind: "limit",
    currentIds: [params.id],
    nextLabels: params.changes.labels,
  });
  const limit = await LimitModel.patch(params.id, params.changes);
  if (!limit) {
    throw new ApiError(404, "Limit not found");
  }
  return limit;
}

export async function deleteLimitForCaller(params: {
  caller: LimitCaller;
  id: string;
}) {
  await findLimitForChange({ ...params, action: "delete" });
  if (!(await LimitModel.delete(params.id))) {
    throw new ApiError(404, "Limit not found");
  }
}
