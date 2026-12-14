import {
  PaginationQuerySchema,
  StatisticsTimeFrameSchema,
  UNRECORDED_REASONING_EFFORT,
} from "@archestra/shared";
import { z } from "zod";
import { serviceAccountIdFromUserId } from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import UsageStatisticsModel from "@/models/usage-statistics";
import {
  type LlmUsageDimension,
  LlmUsageInvocationSchema,
  type LlmUsageResponse,
} from "@/types";

/** The caller's own usage: a person's, or a service account's. */
type OwnUsageScope = { userId?: string; serviceAccountId?: string };

/**
 * The query grouped LLM usage takes. `groupBy` is the caller's to spell: a
 * query string carries it comma-separated, a tool call as an array.
 */
export function llmUsageQuerySchema<GroupBy extends z.ZodType>(
  groupBy: GroupBy,
) {
  return z.object({
    timeframe: StatisticsTimeFrameSchema.optional().default("24h"),
    limit: PaginationQuerySchema.shape.limit,
    offset: PaginationQuerySchema.shape.offset,
    groupBy,
    teamId: z.string().min(1).optional().describe("Only this team's usage."),
    credentialId: z
      .string()
      .min(1)
      .optional()
      .describe("Only this virtual key, passthrough key or OAuth client."),
    provider: z
      .string()
      .min(1)
      .optional()
      .describe("Only this provider, e.g. anthropic."),
    model: z.string().min(1).optional().describe("Only this billed model."),
    reasoningEffort: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Only this reasoning effort, e.g. high or \`default\`. \`${UNRECORDED_REASONING_EFFORT}\` matches requests that did not record one.`,
      ),
    invocation: LlmUsageInvocationSchema.optional().describe(
      "Only requests agents made as subagents (`delegated`), or only the rest (`direct`).",
    ),
  });
}

type LlmUsageQuery = Omit<
  z.infer<ReturnType<typeof llmUsageQuerySchema>>,
  "groupBy"
> & { groupBy: LlmUsageDimension[] };

/** The dimensions grouped LLM usage is cut by when the caller names none. */
export const DEFAULT_LLM_USAGE_GROUP_BY: LlmUsageDimension[] = [
  "teamId",
  "provider",
  "model",
];

/**
 * Grouped LLM usage as the caller may see it. Per-person and per-credential
 * rows can expose one member's activity, and the agent view is scoped the same
 * way on its own endpoint, so those cuts narrow to the caller's own usage
 * unless `ownUsageScope` resolves empty.
 */
export async function getLlmUsage(params: {
  query: LlmUsageQuery;
  organizationId: string;
  ownUsageScope: () => Promise<OwnUsageScope>;
}): Promise<LlmUsageResponse> {
  const {
    query: { limit, offset, ...filters },
    organizationId,
  } = params;
  const ownUsageOnly =
    filters.groupBy.some((dimension) =>
      [
        "credentialId",
        "agentId",
        "parentAgentId",
        "rootAgentId",
        "userId",
      ].includes(dimension),
    ) || filters.credentialId !== undefined;
  return UsageStatisticsModel.getLlmUsage({
    ...filters,
    reasoningEffort:
      filters.reasoningEffort === UNRECORDED_REASONING_EFFORT
        ? null
        : filters.reasoningEffort,
    pagination: { limit, offset },
    organizationId,
    ...(ownUsageOnly ? await params.ownUsageScope() : {}),
  });
}

/**
 * Narrows a breakdown to the caller's own usage when they lack `member:read`;
 * empty when they may see everyone's. For a caller known only by their ids, as
 * a built-in tool knows them.
 */
export async function ownUsageScopeForUser(params: {
  userId: string;
  organizationId: string;
}): Promise<OwnUsageScope> {
  const { userId, organizationId } = params;
  if (await userHasPermission(userId, organizationId, "member", "read"))
    return {};
  const serviceAccountId = serviceAccountIdFromUserId(userId);
  return serviceAccountId ? { serviceAccountId } : { userId };
}
