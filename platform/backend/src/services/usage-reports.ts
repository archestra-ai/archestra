import {
  PaginationQuerySchema,
  StatisticsTimeFrameSchema,
} from "@archestra/shared";
import { z } from "zod";
import { serviceAccountIdFromUserId } from "@/auth/service-account-user-id";
import { getSkillPermissionChecker } from "@/auth/skill-permissions";
import { userHasPermission } from "@/auth/utils";
import {
  AgentUsageStatisticsModel,
  AppAccessModel,
  SkillTeamModel,
  StatisticsModel,
  UsageStatisticsModel,
} from "@/models";
import { callerIsAppAdmin } from "@/services/apps/app-authorization";
import type { CostAccess } from "@/services/cost-access";
import {
  APP_STATISTICS_SORT_BY,
  ApiError,
  createSortingQuerySchema,
  ModelUsageQuerySchema,
  ProxyCostQuerySchema,
  SKILL_STATISTICS_SORT_BY,
  USER_STATISTICS_SORT_BY,
} from "@/types";

/**
 * The usage reports behind the statistics routes and their built-in tools, as
 * the caller may see them. Both surfaces resolve a {@link UsageCaller} and
 * call these functions, so a report is scoped the same way whichever one asks.
 */

// === Caller ===

/** Who asks for a usage report, and how far they may see. */
export type UsageCaller = {
  userId: string;
  organizationId: string;
  /** Set for a service account: its own usage is recorded against the account, not a user. */
  serviceAccountId?: string;
  /**
   * Whether the caller holds `member:read`. Seeing other people's usage implies
   * seeing the roster, so without it a report narrows to the caller's own usage.
   */
  canReadMembers: boolean;
};

/** A {@link UsageCaller} known only by their ids, as a built-in tool knows them. */
export async function usageCallerForUser(params: {
  userId: string;
  organizationId: string;
}): Promise<UsageCaller> {
  const { userId, organizationId } = params;
  return {
    userId,
    organizationId,
    serviceAccountId: serviceAccountIdFromUserId(userId) ?? undefined,
    canReadMembers: await userHasPermission(
      userId,
      organizationId,
      "member",
      "read",
    ),
  };
}

// === Queries ===

export const StatisticsQuerySchema = z.object({
  timeframe: StatisticsTimeFrameSchema.optional().default("24h"),
});

export const TeamCostQuerySchema = StatisticsQuerySchema.extend({
  teamId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only requests charged to this team: those billed to it or a sub-team, and those its members made through agents shared with it.",
    ),
});

export const ProxyCostStatisticsQuerySchema = StatisticsQuerySchema.merge(
  ProxyCostQuerySchema,
).merge(PaginationQuerySchema);

export const AppStatisticsQuerySchema = StatisticsQuerySchema.merge(
  PaginationQuerySchema,
).merge(createSortingQuerySchema(APP_STATISTICS_SORT_BY));

export const SkillStatisticsQuerySchema = StatisticsQuerySchema.merge(
  PaginationQuerySchema,
).merge(createSortingQuerySchema(SKILL_STATISTICS_SORT_BY));

export const UserStatisticsQuerySchema = StatisticsQuerySchema.extend({
  includeTimeSeries: z
    .stringbool()
    .optional()
    .default(false)
    .describe(
      "Include a per-user cost time series. Off by default: it multiplies the response by the number of time buckets.",
    ),
  includeModels: z
    .stringbool()
    .optional()
    .default(false)
    .describe(
      "Include each user's per-model usage breakdown. Off by default: it costs an extra aggregation.",
    ),
  includeModelTimeSeries: z
    .stringbool()
    .optional()
    .default(false)
    .describe(
      "Include usage time series for each user's models. Implies includeModels. Off by default: it multiplies the response by models and time buckets.",
    ),
})
  .merge(PaginationQuerySchema)
  .merge(createSortingQuerySchema(USER_STATISTICS_SORT_BY));

/** Filters shared by the grouped usage reports. */
export const UsageQuerySchema = StatisticsQuerySchema.extend({
  userId: z.string().min(1).optional().describe("Only this person's usage."),
  teamId: z
    .string()
    .min(1)
    .optional()
    .describe("Only usage by direct members of this team."),
}).merge(PaginationQuerySchema);

/** The filters of grouped MCP tool-call usage, beside {@link UsageQuerySchema}'s. */
export const McpToolCallUsageFilters = {
  agentId: z.string().uuid().optional(),
  appId: z.string().uuid().optional(),
  mcpServerName: z.string().min(1).max(255).optional(),
  toolName: z.string().min(1).max(255).optional(),
};

/** The filter of grouped app usage, beside {@link UsageQuerySchema}'s. */
export const AppUsageFilters = { appId: z.string().uuid().optional() };

/** The filter of grouped skill usage, beside {@link UsageQuerySchema}'s. */
export const SkillUsageFilters = { skillId: z.string().uuid().optional() };

/**
 * The query of a model's usage breakdown. The personal report (`own`) covers
 * only the caller, so it groups by client unless told otherwise.
 */
export function modelUsageQuerySchema(own: boolean) {
  return StatisticsQuerySchema.merge(
    ModelUsageQuerySchema.extend({
      groupBy: ModelUsageQuerySchema.shape.groupBy.default(
        own ? "client" : "person",
      ),
    }),
  ).merge(PaginationQuerySchema);
}

// === Reports ===

type Paged = { limit: number; offset: number };

/** What a model method takes from the query, with the paging the query carries flat. */
type QueryOf<
  Method extends (params: never) => unknown,
  Scoped extends string,
> = Omit<Parameters<Method>[0], "organizationId" | "pagination" | Scoped> &
  Paged;

export async function getProxyCostStatistics(params: {
  query: QueryOf<
    typeof StatisticsModel.getProxyCostStatistics,
    "userId" | "ownServiceAccountId"
  > & { labelValue?: string; labelUnassigned?: boolean; labelKey?: string };
  caller: UsageCaller;
}) {
  const { query, caller } = params;
  if ((query.labelValue || query.labelUnassigned) && !query.labelKey)
    throw new ApiError(400, "A label key is required for a label filter");
  if (query.labelValue && query.labelUnassigned)
    throw new ApiError(400, "Choose a label value or unassigned, not both");
  const { userId, serviceAccountId } = ownUsageScope(caller);
  return StatisticsModel.getProxyCostStatistics({
    ...query,
    organizationId: caller.organizationId,
    userId,
    // The query has a `serviceAccountId` filter of its own.
    ownServiceAccountId: serviceAccountId,
  });
}

export async function getAgentStatistics(params: {
  timeframe: z.infer<typeof StatisticsTimeFrameSchema>;
  caller: UsageCaller;
}) {
  return StatisticsModel.getAgentStatistics({
    timeframe: params.timeframe,
    organizationId: params.caller.organizationId,
    ...ownUsageScope(params.caller),
  });
}

export async function getUserStatistics(params: {
  query: z.infer<typeof UserStatisticsQuerySchema>;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, sortBy, ...query },
    caller,
  } = params;
  return StatisticsModel.getUserStatistics({
    ...query,
    organizationId: caller.organizationId,
    pagination: { limit, offset },
    sortBy: sortBy ?? "totalTokens",
    requestingUserId: caller.userId,
    canReadAllUsers: caller.canReadMembers,
  });
}

export async function getAppStatistics(params: {
  query: z.infer<typeof AppStatisticsQuerySchema>;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, sortBy, ...query },
    caller,
  } = params;
  return StatisticsModel.getAppStatistics({
    ...query,
    organizationId: caller.organizationId,
    pagination: { limit, offset },
    sortBy: sortBy ?? "totalCost",
    accessibleAppIds: await accessibleAppIds(caller),
  });
}

export async function getSkillStatistics(params: {
  query: z.infer<typeof SkillStatisticsQuerySchema>;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, sortBy, ...query },
    caller,
  } = params;
  return StatisticsModel.getSkillStatistics({
    ...query,
    organizationId: caller.organizationId,
    pagination: { limit, offset },
    sortBy: sortBy ?? "contextTokens",
    accessibleSkillIds: await accessibleSkillIds(caller),
  });
}

export async function getOverviewStatistics(params: {
  timeframe: z.infer<typeof StatisticsTimeFrameSchema>;
  caller: UsageCaller;
}) {
  return StatisticsModel.getOverviewStatistics({
    timeframe: params.timeframe,
    organizationId: params.caller.organizationId,
    topAgentScope: ownUsageScope(params.caller),
  });
}

export async function getCostStatistics(params: {
  timeframe: z.infer<typeof StatisticsTimeFrameSchema>;
  caller: UsageCaller;
  /** The teams whose costs the caller may read, already narrowed to any `teamId` asked for. */
  costAccess: CostAccess;
}) {
  const { timeframe, caller, costAccess } = params;
  return StatisticsModel.getCostStatistics({
    timeframe,
    organizationId: caller.organizationId,
    requestingUserId: caller.userId,
    // A team admin may count who is active within their own teams.
    canReadAllUsers: costAccess.teamAdmin || caller.canReadMembers,
    teamIds: costAccess.teamIds,
  });
}

/**
 * How many of the caller's costliest sessions the breakdown names.
 *
 * Fixed rather than a query parameter: the point of the list is that agentic
 * spend concentrates in a few sessions, and a page that can be widened to
 * hundreds is a log view — which already exists, filterable, at /llm/logs.
 */
const TOP_SESSION_LIMIT = 8;

/** The caller's own usage, explained. It names no one else's activity. */
export async function getMyUsageBreakdown(params: {
  timeframe: z.infer<typeof StatisticsTimeFrameSchema>;
  userId: string;
  organizationId: string;
}) {
  return StatisticsModel.getMyUsageBreakdown({
    ...params,
    sessionLimit: TOP_SESSION_LIMIT,
  });
}

export async function getMcpToolCallUsage(params: {
  query: QueryOf<
    typeof UsageStatisticsModel.getMcpToolCallUsage,
    "restrictToUserId"
  >;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, ...filters },
    caller,
  } = params;
  return UsageStatisticsModel.getMcpToolCallUsage({
    ...filters,
    pagination: { limit, offset },
    ...usageScope(caller),
    organizationId: caller.organizationId,
  });
}

export async function getAgentUsage(params: {
  query: Omit<
    Parameters<typeof AgentUsageStatisticsModel.getUsage>[0],
    "organizationId" | "restrictToUserId"
  >;
  caller: UsageCaller;
}) {
  return AgentUsageStatisticsModel.getUsage({
    ...params.query,
    organizationId: params.caller.organizationId,
    ...usageScope(params.caller),
  });
}

export async function getAppUsage(params: {
  query: QueryOf<
    typeof UsageStatisticsModel.getAppUsage,
    "restrictToUserId" | "accessibleAppIds"
  >;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, ...filters },
    caller,
  } = params;
  return UsageStatisticsModel.getAppUsage({
    ...filters,
    pagination: { limit, offset },
    ...usageScope(caller),
    organizationId: caller.organizationId,
    accessibleAppIds: await accessibleAppIds(caller),
  });
}

export async function getSkillUsage(params: {
  query: QueryOf<
    typeof UsageStatisticsModel.getSkillUsage,
    "restrictToUserId" | "accessibleSkillIds"
  >;
  caller: UsageCaller;
}) {
  const {
    query: { limit, offset, ...filters },
    caller,
  } = params;
  return UsageStatisticsModel.getSkillUsage({
    ...filters,
    pagination: { limit, offset },
    ...usageScope(caller),
    organizationId: caller.organizationId,
    accessibleSkillIds: await accessibleSkillIds(caller),
  });
}

/**
 * One model's usage, broken down. The personal report (`own`) always covers
 * only the caller, and only by client.
 */
export async function getModelUsage(params: {
  query: z.infer<ReturnType<typeof modelUsageQuerySchema>>;
  own: boolean;
  caller: UsageCaller;
}) {
  const { query, own, caller } = params;
  if (own && query.groupBy !== "client")
    throw new ApiError(400, "Personal model usage can be grouped by client.");
  return StatisticsModel.getModelUsage({
    ...query,
    organizationId: caller.organizationId,
    ...(own ? { userId: caller.userId } : ownUsageScope(caller)),
  });
}

// === Internal ===

/**
 * Narrows a grouped report to the caller's own usage when they lack
 * `member:read`; empty when they may see everyone's.
 */
function usageScope(caller: UsageCaller): { restrictToUserId?: string } {
  return caller.canReadMembers ? {} : { restrictToUserId: caller.userId };
}

/**
 * Narrows a breakdown to the caller's own usage when they lack `member:read`;
 * empty when they may see everyone's. Breakdowns by agent or credential count
 * here too: an agent or virtual key can be one person's own, and its row would
 * then be that person's spend. A service account's own usage is recorded
 * against the account, not a user, so it is matched by account.
 */
export function ownUsageScope(caller: UsageCaller): {
  userId?: string;
  serviceAccountId?: string;
} {
  if (caller.canReadMembers) return {};
  return caller.serviceAccountId
    ? { serviceAccountId: caller.serviceAccountId }
    : { userId: caller.userId };
}

/**
 * The apps the caller may see, or undefined for all of them. The same model
 * the Apps page uses: scope on the backing catalog, with an `app:admin`
 * bypass, so cost reporting never lists an app the caller cannot otherwise see.
 */
async function accessibleAppIds(
  caller: UsageCaller,
): Promise<string[] | undefined> {
  const { userId, organizationId } = caller;
  return (await callerIsAppAdmin(userId, organizationId))
    ? undefined
    : AppAccessModel.getUserAccessibleAppIds({ organizationId, userId });
}

/** The skills in the caller's scope, or undefined for all of them. */
async function accessibleSkillIds(
  caller: UsageCaller,
): Promise<string[] | undefined> {
  const { userId, organizationId } = caller;
  const checker = await getSkillPermissionChecker({ userId, organizationId });
  return checker.isAdmin
    ? undefined
    : SkillTeamModel.getUserAccessibleSkillIds({ organizationId, userId });
}
