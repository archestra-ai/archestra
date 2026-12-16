import { createPaginatedResponseSchema, RouteId } from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasPermission } from "@/auth";
import { StatisticsModel } from "@/models";
import { getCostAccess } from "@/services/cost-access";
import {
  DEFAULT_LLM_USAGE_GROUP_BY,
  getLlmUsage,
  llmUsageQuerySchema,
} from "@/services/llm-usage";
import {
  AppStatisticsQuerySchema,
  AppUsageFilters,
  getAgentStatistics,
  getAgentUsage,
  getAppStatistics,
  getAppUsage,
  getCostStatistics,
  getMcpToolCallUsage,
  getModelUsage,
  getMyUsageBreakdown,
  getOverviewStatistics,
  getProxyCostStatistics,
  getSkillStatistics,
  getSkillUsage,
  getUserStatistics,
  McpToolCallUsageFilters,
  modelUsageQuerySchema,
  ownUsageScope,
  ProxyCostStatisticsQuerySchema,
  SkillStatisticsQuerySchema,
  SkillUsageFilters,
  StatisticsQuerySchema,
  TeamCostQuerySchema,
  type UsageCaller,
  UsageQuerySchema,
  UserStatisticsQuerySchema,
} from "@/services/usage-reports";
import {
  AgentStatisticsSchema,
  APP_USAGE_DIMENSIONS,
  AppStatisticsSchema,
  AGENT_USAGE_DIMENSIONS,
  AgentUsageResponseSchema,
  AppUsageResponseSchema,
  ChatCostBaselineSchema,
  CostSavingsStatisticsSchema,
  CostStatisticsSchema,
  constructResponseSchema,
  LLM_USAGE_DIMENSIONS,
  LlmUsageResponseSchema,
  MCP_TOOL_CALL_USAGE_DIMENSIONS,
  MCP_TOOL_CALL_USAGE_MAX_LIMIT,
  McpToolCallUsageResponseSchema,
  ModelStatisticsSchema,
  ModelUsageRowSchema,
  MyStatisticsSchema,
  MyUsageBreakdownSchema,
  OverviewStatisticsSchema,
  ProxyCostStatisticsSchema,
  SKILL_USAGE_DIMENSIONS,
  SkillStatisticsSchema,
  SkillUsageResponseSchema,
  TeamStatisticsSchema,
  UserStatisticsSchema,
} from "@/types";

const statisticsRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/statistics/llm-proxy",
    {
      schema: {
        operationId: RouteId.GetProxyCostStatistics,
        description:
          "LLM Proxy usage by authentication method and credential, including legacy proxy profiles. Each request is counted once. Billed spend excludes subscription-covered list-price estimates. Credential details are paginated; totals and time series cover the entire filtered result. Null credential IDs mean unavailable or not applicable; provider secrets are never returned. Callers without `member:read` see only their own usage. With labelKey, also return separately paginated label groups. Labels are captured at request admission: authenticated virtual-key or OAuth-client labels override labels on its billing team. Caller metadata cannot override these labels. Label edits and deletions do not rewrite history; requests without a snapshot value form the null/unassigned group. All totals, trends and groupings apply the same label filters. With includeProviderKeys or includeModelPools, also return usage grouped by the provider key that served each call or the model pool it went through; null groups are calls with no recorded key or no pool. A request a model pool failed over writes one row per attempt: failed attempts count as requests at zero cost and tokens, and failedOverAttempts counts them.",
        tags: ["Statistics"],
        querystring: ProxyCostStatisticsQuerySchema,
        response: constructResponseSchema(ProxyCostStatisticsSchema),
      },
    },
    async (request) =>
      getProxyCostStatistics({
        query: request.query,
        caller: await usageCaller(request),
      }),
  );

  fastify.get(
    "/api/statistics/teams",
    {
      schema: {
        operationId: RouteId.GetTeamStatistics,
        description:
          "Get usage statistics for every team in the active organization. A caller without `usage:read` who administers a team gets only the teams they administer and their sub-teams; each request then counts for the teams whose spend limits it charges. Filtering by `teamId` does the same for one team.",
        tags: ["Statistics"],
        querystring: TeamCostQuerySchema,
        response: constructResponseSchema(z.array(TeamStatisticsSchema)),
      },
    },
    async (request, reply) => {
      const {
        query: { timeframe, teamId },
        organizationId,
      } = request;
      return reply.send(
        await StatisticsModel.getTeamStatistics({
          timeframe,
          organizationId,
          teamIds: (await getCostAccess(request, teamId)).teamIds,
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/agents",
    {
      schema: {
        operationId: RouteId.GetAgentStatistics,
        description:
          "Get usage statistics for every agent in the active organization. Callers without `member:read` see only their own usage of each agent.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(z.array(AgentStatisticsSchema)),
      },
    },
    async (request, reply) => {
      return reply.send(
        await getAgentStatistics({
          timeframe: request.query.timeframe,
          caller: await usageCaller(request),
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/models",
    {
      schema: {
        operationId: RouteId.GetModelStatistics,
        description:
          "Get model usage statistics for every interaction in the active organization.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(z.array(ModelStatisticsSchema)),
      },
    },
    async ({ query: { timeframe }, organizationId }, reply) => {
      return reply.send(
        await StatisticsModel.getModelStatistics({
          timeframe,
          organizationId,
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/users",
    {
      schema: {
        operationId: RouteId.GetUserStatistics,
        description:
          "Get organization-wide per-user usage statistics (requests, tokens, cost and model mix), for AI-adoption reporting. Paginated because user cardinality is unbounded. Only traffic that carries a resolved user identity is included; requests authenticated with a shared credential and no user context are not attributed to anyone. Callers without `member:read` see only their own usage.",
        tags: ["Statistics"],
        querystring: UserStatisticsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(UserStatisticsSchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await getUserStatistics({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/me",
    {
      schema: {
        operationId: RouteId.GetMyStatistics,
        description:
          "Get the calling user's own cost and usage for a timeframe: requests, tokens, billed and subscription-covered spend, active days and model mix. Reports only the caller's own activity, so unlike the other statistics endpoints it requires no permission over organization-wide cost data.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(MyStatisticsSchema),
      },
    },
    async ({ query: { timeframe }, user, organizationId }, reply) =>
      reply.send(
        await StatisticsModel.getMyStatistics({
          timeframe,
          userId: user.id,
          organizationId,
        }),
      ),
  );

  fastify.get(
    "/api/statistics/me/breakdown",
    {
      schema: {
        operationId: RouteId.GetMyUsageBreakdown,
        description:
          "Explain the calling user's own usage: the client applications that generated it, the price band their tokens fell into (fresh input, cache read, cache write, output, plus what caching cost and saved), how their requests were distributed across context sizes, and which of their sessions concentrated the spend. Cost here is list price across both billing modes, because this is a consumption view — a caller on a flat-rate plan has no billed spend to apportion. Reports only the caller's own activity, so like `/api/statistics/me` it requires no permission over organization-wide cost data.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(MyUsageBreakdownSchema),
      },
    },
    async ({ query: { timeframe }, user, organizationId }, reply) =>
      reply.send(
        await getMyUsageBreakdown({
          timeframe,
          userId: user.id,
          organizationId,
        }),
      ),
  );

  fastify.get(
    "/api/statistics/apps",
    {
      schema: {
        operationId: RouteId.GetAppStatistics,
        description:
          "Get per-MCP-App cost: what each app cost to build (the LLM spend of the session that authored it) and what it costs to run (its own archestra.llm.complete() calls, plus how often it is opened). Includes an estimated chat-equivalent cost per app, derived from the organization's measured average cost per chat session over the same timeframe — the baseline is returned alongside so the estimate is auditable. Paginated. Apps outside the caller's visibility are excluded.",
        tags: ["Statistics"],
        querystring: AppStatisticsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(AppStatisticsSchema).extend(
            ChatCostBaselineSchema.shape,
          ),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await getAppStatistics({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/skills",
    {
      schema: {
        operationId: RouteId.GetSkillStatistics,
        description:
          "Get per-skill cost. `contextTokens` is the skill's own footprint — the tokens its activation blocks added to the model's context, measured when they were injected. The `attributed*` figures are the spend of the turns that then ran with the skill in context, which is shared with everything else in those turns rather than being the skill's bill alone — they are computed for the returned page, so they are not a sortable column. Paginated; skills outside the caller's scope are excluded.",
        tags: ["Statistics"],
        querystring: SkillStatisticsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(SkillStatisticsSchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await getSkillStatistics({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/overview",
    {
      schema: {
        operationId: RouteId.GetOverviewStatistics,
        description:
          "Get organization-wide usage totals and leaders for the active organization. Agent administration permission is not required. Without `member:read`, the top agent reflects only the caller's own usage, since an agent can be someone's personal one.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(OverviewStatisticsSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await getOverviewStatistics({
          timeframe: request.query.timeframe,
          caller: await usageCaller(request),
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/costs",
    {
      schema: {
        operationId: RouteId.GetCostStatistics,
        description:
          "Get the Costs overview and model chart from shared aggregates. Active user counts are self-scoped without member:read; no user identities are returned. A caller without `usage:read` who administers a team gets only the requests charged to the teams they administer and their sub-teams, with active users counted within them. Filtering by `teamId` does the same for one team.",
        tags: ["Statistics"],
        querystring: TeamCostQuerySchema,
        response: constructResponseSchema(CostStatisticsSchema),
      },
    },
    async (request) =>
      getCostStatistics({
        timeframe: request.query.timeframe,
        caller: await usageCaller(request),
        costAccess: await getCostAccess(request, request.query.teamId),
      }),
  );

  fastify.get(
    "/api/statistics/cost-savings",
    {
      schema: {
        operationId: RouteId.GetCostSavingsStatistics,
        description:
          "Get organization-wide cost savings statistics for the active organization. Agent administration permission is not required.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema,
        response: constructResponseSchema(CostSavingsStatisticsSchema),
      },
    },
    async ({ query: { timeframe }, organizationId }, reply) => {
      return reply.send(
        await StatisticsModel.getCostSavingsStatistics({
          timeframe,
          organizationId,
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/mcp-tool-calls",
    {
      schema: {
        operationId: RouteId.GetMcpToolCallUsage,
        description:
          "Get MCP tool-call counts grouped by any combination of `day`, `mcpServerName`, `toolName`, `userId`, `agentId` and `appId` — one row per group, with its call and error counts. Group by `day` (UTC calendar days) for a daily series, e.g. `groupBy=day,toolName`. Counts `tools/call` requests made by agents, gateways and apps. Callers without `member:read` see only their own calls.",
        tags: ["Statistics"],
        querystring: UsageQuerySchema.extend({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(MCP_TOOL_CALL_USAGE_MAX_LIMIT)
            .default(20),
          groupBy: groupByQuerySchema(MCP_TOOL_CALL_USAGE_DIMENSIONS, [
            "mcpServerName",
            "toolName",
          ]),
          ...McpToolCallUsageFilters,
        }),
        response: constructResponseSchema(McpToolCallUsageResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getMcpToolCallUsage({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/llm-usage",
    {
      schema: {
        operationId: RouteId.GetLlmUsage,
        description:
          "Get LLM requests, failed requests, tokens and spend grouped by any combination of `day`, `teamId`, `agentId`, `userId`, `credentialId` (virtual key, passthrough key or OAuth client), `provider`, `model`, `source` (what sent the requests: chat, the API, a messaging channel, a schedule and so on), `reasoningEffort` (the effort level each request asked for), `invocation` (`delegated` for requests an agent made as a subagent of another agent, otherwise `direct`), `parentAgentId` (the agent that delegated) and `rootAgentId` (the agent that started the run, which rolls subagent usage up into it) — one row per group. For example `groupBy=teamId,provider,model` answers which providers and models each team used and what they cost, `groupBy=agentId,userId` who used each agent, `groupBy=parentAgentId,agentId&invocation=delegated` what each agent's subagents used across sessions, and `groupBy=day,credentialId` gives a daily series per virtual key. Each dimension is attributed as on its own statistics endpoint: team as in GET /api/statistics/teams, agent as in GET /api/statistics/agents, credential as in GET /api/statistics/llm-proxy, model as the billed model of GET /api/statistics/models. Grouped by agent, person or credential, or filtered by credential, callers without `member:read` see only their own usage.",
        tags: ["Statistics"],
        querystring: llmUsageQuerySchema(
          groupByQuerySchema(LLM_USAGE_DIMENSIONS, DEFAULT_LLM_USAGE_GROUP_BY),
        ),
        response: constructResponseSchema(LlmUsageResponseSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await getLlmUsage({
          query: request.query,
          organizationId: request.organizationId,
          ownUsageScope: async () => ownUsageScope(await usageCaller(request)),
        }),
      );
    },
  );

  fastify.get(
    "/api/statistics/agent-usage",
    {
      schema: {
        operationId: RouteId.GetAgentUsage,
        description:
          "Get how much agents are used: LLM requests, failed requests, tokens, spend and MCP tool calls, grouped by any combination of `day`, `agent`, `kind`, `source` and `userId` — one row per group. `agent` is an agent built in the app or a connected client such as Claude Code or Cursor, and `kind` tells the two apart. Client traffic is what members' own clients send through LLM proxies and MCP gateways. Callers without `member:read` see only their own usage.",
        tags: ["Statistics"],
        querystring: StatisticsQuerySchema.extend({
          groupBy: groupByQuerySchema(AGENT_USAGE_DIMENSIONS, ["agent"]),
        }),
        response: constructResponseSchema(AgentUsageResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getAgentUsage({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/app-usage",
    {
      schema: {
        operationId: RouteId.GetAppUsage,
        description:
          "Get app usage grouped by any combination of `day`, `appId` and `userId` — one row per group: times the app was opened, tool calls it made, and the LLM requests, tokens and spend it generated. Group by `day` (UTC calendar days) for a daily series. Apps outside the caller's visibility are excluded, and callers without `member:read` see only their own usage.",
        tags: ["Statistics"],
        querystring: UsageQuerySchema.extend({
          groupBy: groupByQuerySchema(APP_USAGE_DIMENSIONS, ["appId"]),
          ...AppUsageFilters,
        }),
        response: constructResponseSchema(AppUsageResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getAppUsage({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  fastify.get(
    "/api/statistics/skill-usage",
    {
      schema: {
        operationId: RouteId.GetSkillUsage,
        description:
          "Get skill usage grouped by any combination of `day`, `skillId` and `userId` — one row per group: activations, the context tokens they added, and how many distinct people activated a skill. Group by `day` (UTC calendar days) for a daily series. Covers the organization's own skills. Skills outside the caller's scope are excluded, and callers without `member:read` see only their own usage.",
        tags: ["Statistics"],
        querystring: UsageQuerySchema.extend({
          groupBy: groupByQuerySchema(SKILL_USAGE_DIMENSIONS, ["skillId"]),
          ...SkillUsageFilters,
        }),
        response: constructResponseSchema(SkillUsageResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getSkillUsage({
          query: request.query,
          caller: await usageCaller(request),
        }),
      ),
  );

  // Preserve existing OpenAPI schema references when registering these new routes.
  for (const own of [false, true]) {
    fastify.get(
      own ? "/api/statistics/me/model-usage" : "/api/statistics/model-usage",
      {
        schema: {
          operationId: own ? RouteId.GetMyModelUsage : RouteId.GetModelUsage,
          description:
            "Break down one model's recorded usage by person, credential, agent or client. Totals and timelines use the same model and timeframe. Unattributed usage remains visible. The personal endpoint always reports only the caller's activity. Callers without `member:read` see only their own usage, since a key or agent can be someone's personal one.",
          tags: ["Statistics"],
          querystring: modelUsageQuerySchema(own),
          response: constructResponseSchema(
            createPaginatedResponseSchema(ModelUsageRowSchema),
          ),
        },
      },
      async (request) =>
        getModelUsage({
          query: request.query,
          own,
          caller: await usageCaller(request),
        }),
    );
  }
};

export default statisticsRoutes;

// ===== Internal =====

/** A comma-separated `groupBy` list of the endpoint's dimensions. */
function groupByQuerySchema<const D extends readonly [string, ...string[]]>(
  dimensions: D,
  defaultValue: D[number][],
) {
  return z
    .preprocess(
      (value) =>
        typeof value === "string" ? value.split(",").filter(Boolean) : value,
      z.array(z.enum(dimensions)).min(1),
    )
    .optional()
    .default(defaultValue)
    .describe(
      `Comma-separated dimensions to group by: ${dimensions.join(", ")}. Defaults to ${defaultValue.join(",")}.`,
    );
}

/**
 * Who a request asks as. Seeing other people's usage implies seeing the
 * roster, so the reports narrow to the caller's own usage without `member:read`.
 */
async function usageCaller({
  user,
  organizationId,
  headers,
  serviceAccount,
}: FastifyRequest): Promise<UsageCaller> {
  const { success: canReadMembers } = await hasPermission(
    { member: ["read"] },
    headers,
    serviceAccount,
    { userId: user.id, organizationId },
  );
  return {
    userId: user.id,
    organizationId,
    serviceAccountId: serviceAccount?.id,
    canReadMembers,
  };
}
