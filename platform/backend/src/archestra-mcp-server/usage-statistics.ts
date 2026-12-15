import {
  createPaginatedResponseSchema,
  RouteId,
  StatisticsTimeFrameSchema,
  TOOL_GET_AGENT_STATISTICS_SHORT_NAME,
  TOOL_GET_AGENT_USAGE_SHORT_NAME,
  TOOL_GET_APP_STATISTICS_SHORT_NAME,
  TOOL_GET_APP_USAGE_SHORT_NAME,
  TOOL_GET_COST_SAVINGS_STATISTICS_SHORT_NAME,
  TOOL_GET_COST_STATISTICS_SHORT_NAME,
  TOOL_GET_LLM_PROXY_STATISTICS_SHORT_NAME,
  TOOL_GET_LLM_USAGE_SHORT_NAME,
  TOOL_GET_MCP_TOOL_CALL_USAGE_SHORT_NAME,
  TOOL_GET_MODEL_STATISTICS_SHORT_NAME,
  TOOL_GET_MODEL_USAGE_SHORT_NAME,
  TOOL_GET_MY_MODEL_USAGE_SHORT_NAME,
  TOOL_GET_MY_STATISTICS_SHORT_NAME,
  TOOL_GET_MY_USAGE_BREAKDOWN_SHORT_NAME,
  TOOL_GET_OVERVIEW_STATISTICS_SHORT_NAME,
  TOOL_GET_SKILL_STATISTICS_SHORT_NAME,
  TOOL_GET_SKILL_USAGE_SHORT_NAME,
  TOOL_GET_TEAM_STATISTICS_SHORT_NAME,
  TOOL_GET_USER_STATISTICS_SHORT_NAME,
} from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import StatisticsModel from "@/models/statistics";
import { getCostAccessForUser } from "@/services/cost-access";
import {
  DEFAULT_LLM_USAGE_GROUP_BY,
  getLlmUsage,
  llmUsageQuerySchema,
  ownUsageScopeForUser,
} from "@/services/llm-usage";
import { requireRoutePermissions } from "@/services/route-permissions";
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
  ProxyCostStatisticsQuerySchema,
  SkillStatisticsQuerySchema,
  SkillUsageFilters,
  StatisticsQuerySchema,
  TeamCostQuerySchema,
  type UsageCaller,
  UsageQuerySchema,
  UserStatisticsQuerySchema,
  usageCallerForUser,
} from "@/services/usage-reports";
import {
  AGENT_USAGE_DIMENSIONS,
  AgentStatisticsSchema,
  AgentUsageResponseSchema,
  APP_USAGE_DIMENSIONS,
  AppStatisticsSchema,
  AppUsageResponseSchema,
  ChatCostBaselineSchema,
  CostSavingsStatisticsSchema,
  CostStatisticsSchema,
  LLM_USAGE_DIMENSIONS,
  LlmUsageResponseSchema,
  MCP_TOOL_CALL_USAGE_DIMENSIONS,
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
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";
import type { ArchestraContext } from "./types";

// === Constants ===

const TIMEFRAME_NOTE =
  "A preset (5m, 15m, 30m, 1h, 24h, 7d, 30d, 90d, 12m, all) or `custom:<start>_<end>` with ISO 8601 bounds. Defaults to 24h.";

const TeamStatisticsToolArgsSchema = z
  .object({
    timeframe: StatisticsTimeFrameSchema.optional()
      .default("24h")
      .describe(TIMEFRAME_NOTE),
    teamId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only requests charged to this team: those billed to it or a sub-team, and those its members made through agents shared with it.",
      ),
  })
  .strict();

const TeamStatisticsToolOutputSchema = z.object({
  teams: z.array(TeamStatisticsSchema),
});

const LlmUsageToolArgsSchema = llmUsageQuerySchema(
  z
    .array(z.enum(LLM_USAGE_DIMENSIONS))
    .min(1)
    .optional()
    .default(DEFAULT_LLM_USAGE_GROUP_BY)
    .describe(
      `Dimensions to group by. Defaults to ${DEFAULT_LLM_USAGE_GROUP_BY.join(", ")}.`,
    ),
)
  .extend({
    timeframe: StatisticsTimeFrameSchema.optional()
      .default("24h")
      .describe(TIMEFRAME_NOTE),
  })
  .strict();

/** A route's `timeframe`, with the note a tool caller needs to spell one. */
const TimeframeArg = StatisticsTimeFrameSchema.optional()
  .default("24h")
  .describe(TIMEFRAME_NOTE);

const TimeframeToolArgsSchema = StatisticsQuerySchema.extend({
  timeframe: TimeframeArg,
}).strict();

const CostStatisticsToolArgsSchema = TeamCostQuerySchema.extend({
  timeframe: TimeframeArg,
}).strict();

const ProxyCostStatisticsToolArgsSchema = ProxyCostStatisticsQuerySchema.extend(
  {
    timeframe: TimeframeArg,
    ...booleanFlags(ProxyCostStatisticsQuerySchema.shape, [
      "includeProviderKeys",
      "includeModelPools",
      "includeLabelKeys",
      "labelUnassigned",
      "includeGroupTimeSeries",
    ]),
  },
).strict();

const UserStatisticsToolArgsSchema = UserStatisticsQuerySchema.extend({
  timeframe: TimeframeArg,
  ...booleanFlags(UserStatisticsQuerySchema.shape, [
    "includeTimeSeries",
    "includeModels",
    "includeModelTimeSeries",
  ]),
}).strict();

const AppStatisticsToolArgsSchema = AppStatisticsQuerySchema.extend({
  timeframe: TimeframeArg,
}).strict();

const SkillStatisticsToolArgsSchema = SkillStatisticsQuerySchema.extend({
  timeframe: TimeframeArg,
}).strict();

const McpToolCallUsageToolArgsSchema = UsageQuerySchema.extend({
  timeframe: TimeframeArg,
  groupBy: groupByArg(MCP_TOOL_CALL_USAGE_DIMENSIONS, [
    "mcpServerName",
    "toolName",
  ]),
  ...McpToolCallUsageFilters,
}).strict();

const AgentUsageToolArgsSchema = StatisticsQuerySchema.extend({
  timeframe: TimeframeArg,
  groupBy: groupByArg(AGENT_USAGE_DIMENSIONS, ["agent"]),
}).strict();

const AppUsageToolArgsSchema = UsageQuerySchema.extend({
  timeframe: TimeframeArg,
  groupBy: groupByArg(APP_USAGE_DIMENSIONS, ["appId"]),
  ...AppUsageFilters,
}).strict();

const SkillUsageToolArgsSchema = UsageQuerySchema.extend({
  timeframe: TimeframeArg,
  groupBy: groupByArg(SKILL_USAGE_DIMENSIONS, ["skillId"]),
  ...SkillUsageFilters,
}).strict();

const ModelUsageToolArgsSchema = modelUsageQuerySchema(false)
  .extend({ timeframe: TimeframeArg })
  .strict();

// The personal report groups by client only, so the tool takes no `groupBy`.
const MyModelUsageToolArgsSchema = modelUsageQuerySchema(true)
  .omit({ groupBy: true })
  .extend({ timeframe: TimeframeArg })
  .strict();

const ModelUsageToolOutputSchema =
  createPaginatedResponseSchema(ModelUsageRowSchema);

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_GET_TEAM_STATISTICS_SHORT_NAME,
    title: "Get Team Statistics",
    description:
      "Get each team's LLM usage for a timeframe: requests, tokens, cost, member and agent counts, and a cost time series. Covers every team with `usage:read`; a team admin without it gets the teams they administer and their sub-teams. Pass `teamId` for one team.",
    schema: TeamStatisticsToolArgsSchema,
    outputSchema: TeamStatisticsToolOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("getting team statistics", async () => {
        const { teamIds } = await getCostAccessForUser({
          ...caller,
          teamId: args.teamId,
        });
        return structuredSuccessResult({
          teams: await StatisticsModel.getTeamStatistics({
            timeframe: args.timeframe,
            organizationId: caller.organizationId,
            teamIds,
          }),
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_LLM_USAGE_SHORT_NAME,
    title: "Get LLM Usage",
    description:
      "Get LLM requests, failed requests, tokens and spend, one row per group. Group by any combination of day, teamId, agentId, userId, credentialId, provider, model, source, reasoningEffort, invocation (`delegated` for requests an agent made as a subagent of another agent, otherwise `direct`), parentAgentId (the agent that delegated) and rootAgentId (the agent that started the run, which rolls subagent usage up into it): `[teamId, provider, model]` shows which models each team used and what they cost, `[day, teamId]` gives a daily series per team, `[parentAgentId, agentId]` with invocation `delegated` what each agent's subagents used. Filter by team, credential, provider, model, reasoning effort or invocation. Grouped by agent, person or credential, or filtered by credential, callers without `member:read` see only their own usage.",
    schema: LlmUsageToolArgsSchema,
    outputSchema: LlmUsageResponseSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("getting LLM usage", async () =>
        structuredSuccessResult({
          ...(await getLlmUsage({
            query: args,
            organizationId: caller.organizationId,
            ownUsageScope: () => ownUsageScopeForUser(caller),
          })),
        }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_COST_STATISTICS_SHORT_NAME,
    title: "Get Cost Statistics",
    description:
      "Get the cost overview for a timeframe: totals for requests, tokens and spend, active users, and a per-model series. Covers the organization with `usage:read`; a team admin without it gets the requests charged to the teams they administer and their sub-teams. Pass `teamId` for one team. Active users count only the caller without `member:read`.",
    schema: CostStatisticsToolArgsSchema,
    outputSchema: CostStatisticsSchema,
    handler: report("getting cost statistics", async (args, caller) =>
      getCostStatistics({
        timeframe: args.timeframe,
        caller,
        costAccess: await getCostAccessForUser({
          userId: caller.userId,
          organizationId: caller.organizationId,
          teamId: args.teamId,
        }),
      }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_OVERVIEW_STATISTICS_SHORT_NAME,
    title: "Get Overview Statistics",
    description:
      "Get organization-wide usage totals and leaders for a timeframe. Without `member:read`, the top agent reflects only the caller's own usage.",
    schema: TimeframeToolArgsSchema,
    outputSchema: OverviewStatisticsSchema,
    handler: report("getting overview statistics", (args, caller) =>
      getOverviewStatistics({ timeframe: args.timeframe, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_COST_SAVINGS_STATISTICS_SHORT_NAME,
    title: "Get Cost Savings Statistics",
    description:
      "Get organization-wide cost savings for a timeframe: what cost optimization and caching saved against the baseline spend.",
    schema: TimeframeToolArgsSchema,
    outputSchema: CostSavingsStatisticsSchema,
    handler: report("getting cost savings statistics", (args, caller) =>
      StatisticsModel.getCostSavingsStatistics({
        timeframe: args.timeframe,
        organizationId: caller.organizationId,
      }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_AGENT_STATISTICS_SHORT_NAME,
    title: "Get Agent Statistics",
    description:
      "Get each agent's LLM usage for a timeframe: requests, tokens, cost and a cost time series. Callers without `member:read` see only their own usage of each agent.",
    schema: TimeframeToolArgsSchema,
    outputSchema: z.object({ agents: z.array(AgentStatisticsSchema) }),
    handler: report("getting agent statistics", async (args, caller) => ({
      agents: await getAgentStatistics({ timeframe: args.timeframe, caller }),
    })),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MODEL_STATISTICS_SHORT_NAME,
    title: "Get Model Statistics",
    description:
      "Get each model's usage across the organization for a timeframe: requests, tokens, cost and a cost time series.",
    schema: TimeframeToolArgsSchema,
    outputSchema: z.object({ models: z.array(ModelStatisticsSchema) }),
    handler: report("getting model statistics", async (args, caller) => ({
      models: await StatisticsModel.getModelStatistics({
        timeframe: args.timeframe,
        organizationId: caller.organizationId,
      }),
    })),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_USER_STATISTICS_SHORT_NAME,
    title: "Get User Statistics",
    description:
      "Get per-person LLM usage for a timeframe: requests, tokens, cost and model mix, paginated and sortable. Only traffic that carries a resolved user identity is counted. Callers without `member:read` see only their own usage.",
    schema: UserStatisticsToolArgsSchema,
    outputSchema: createPaginatedResponseSchema(UserStatisticsSchema),
    handler: report("getting user statistics", (args, caller) =>
      getUserStatistics({ query: args, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_LLM_PROXY_STATISTICS_SHORT_NAME,
    title: "Get LLM Proxy Statistics",
    description:
      "Get LLM Proxy usage by authentication method and credential for a timeframe, each request counted once. Credential rows are paginated; totals and the time series cover the whole filtered result. Pass `labelKey` to also group by a label captured when each request was admitted, and `includeProviderKeys` or `includeModelPools` to group by the provider key that served a call or the model pool it went through. No provider secret is returned. Callers without `member:read` see only their own usage.",
    schema: ProxyCostStatisticsToolArgsSchema,
    outputSchema: ProxyCostStatisticsSchema,
    handler: report("getting LLM proxy statistics", (args, caller) =>
      getProxyCostStatistics({ query: args, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MODEL_USAGE_SHORT_NAME,
    title: "Get Model Usage",
    description:
      "Break one model's usage down by person, key, agent or client for a timeframe, paginated. Unattributed usage stays visible. Callers without `member:read` see only their own usage.",
    schema: ModelUsageToolArgsSchema,
    outputSchema: ModelUsageToolOutputSchema,
    handler: report("getting model usage", (args, caller) =>
      getModelUsage({ query: args, own: false, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MY_STATISTICS_SHORT_NAME,
    title: "Get My Statistics",
    description:
      "Get the caller's own usage for a timeframe: requests, tokens, billed and subscription-covered spend, active days and model mix. Needs no permission over organization-wide cost data.",
    schema: TimeframeToolArgsSchema,
    outputSchema: MyStatisticsSchema,
    handler: report("getting your statistics", (args, caller) =>
      StatisticsModel.getMyStatistics({
        timeframe: args.timeframe,
        userId: caller.userId,
        organizationId: caller.organizationId,
      }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MY_USAGE_BREAKDOWN_SHORT_NAME,
    title: "Get My Usage Breakdown",
    description:
      "Explain the caller's own usage for a timeframe: the client applications behind it, how tokens split across fresh input, cache reads, cache writes and output, how requests spread across context sizes, and the sessions that cost the most. Cost is list price across both billing modes.",
    schema: TimeframeToolArgsSchema,
    outputSchema: MyUsageBreakdownSchema,
    handler: report("getting your usage breakdown", (args, caller) =>
      getMyUsageBreakdown({
        timeframe: args.timeframe,
        userId: caller.userId,
        organizationId: caller.organizationId,
      }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MY_MODEL_USAGE_SHORT_NAME,
    title: "Get My Model Usage",
    description:
      "Break the caller's own usage of one model down by client for a timeframe, paginated.",
    schema: MyModelUsageToolArgsSchema,
    outputSchema: ModelUsageToolOutputSchema,
    handler: report("getting your model usage", (args, caller) =>
      getModelUsage({
        query: { ...args, groupBy: "client" },
        own: true,
        caller,
      }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_AGENT_USAGE_SHORT_NAME,
    title: "Get Agent Usage",
    description:
      "Get how much agents are used: LLM requests, failed requests, tokens, spend and MCP tool calls, one row per group. Group by any combination of day, agent, kind, source and userId. `agent` is an agent built in the app or a connected client such as Claude Code or Cursor, and `kind` tells the two apart. Callers without `member:read` see only their own usage.",
    schema: AgentUsageToolArgsSchema,
    outputSchema: AgentUsageResponseSchema,
    handler: report("getting agent usage", (args, caller) =>
      getAgentUsage({ query: args, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MCP_TOOL_CALL_USAGE_SHORT_NAME,
    title: "Get MCP Tool Call Usage",
    description:
      "Get MCP tool-call counts with their error counts, one row per group. Group by any combination of day, mcpServerName, toolName, userId, agentId and appId: `[day, toolName]` gives a daily series per tool. Counts the `tools/call` requests agents, gateways and apps made. Filter by person, team, agent, app, server or tool. Callers without `member:read` see only their own calls.",
    schema: McpToolCallUsageToolArgsSchema,
    outputSchema: McpToolCallUsageResponseSchema,
    handler: report("getting MCP tool call usage", (args, caller) =>
      getMcpToolCallUsage({ query: args, caller }),
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_APP_STATISTICS_SHORT_NAME,
    title: "Get App Statistics",
    description:
      "Get per-app cost for a timeframe, paginated and sortable: what each app cost to build, what it costs to run, how often it is opened, and an estimated chat-equivalent cost. The organization's average cost per chat session comes back alongside as the baseline of that estimate. Apps the caller cannot see are left out.",
    schema: AppStatisticsToolArgsSchema,
    outputSchema: createPaginatedResponseSchema(AppStatisticsSchema).extend(
      ChatCostBaselineSchema.shape,
    ),
    handler: report(
      "getting app statistics",
      (args, caller) => getAppStatistics({ query: args, caller }),
      RouteId.GetAppStatistics,
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_APP_USAGE_SHORT_NAME,
    title: "Get App Usage",
    description:
      "Get app usage, one row per group: times an app was opened, the tool calls it made, and the LLM requests, tokens and spend it generated. Group by any combination of day, appId and userId. Filter by person, team or app. Apps the caller cannot see are left out, and callers without `member:read` see only their own usage.",
    schema: AppUsageToolArgsSchema,
    outputSchema: AppUsageResponseSchema,
    handler: report(
      "getting app usage",
      (args, caller) => getAppUsage({ query: args, caller }),
      RouteId.GetAppUsage,
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_SKILL_STATISTICS_SHORT_NAME,
    title: "Get Skill Statistics",
    description:
      "Get per-skill cost for a timeframe, paginated and sortable. `contextTokens` is the skill's own footprint: the tokens its activation added to the model's context. The `attributed*` figures are the spend of the turns that ran with the skill in context, which the skill shares with everything else in those turns. Skills outside the caller's scope are left out.",
    schema: SkillStatisticsToolArgsSchema,
    outputSchema: createPaginatedResponseSchema(SkillStatisticsSchema),
    handler: report(
      "getting skill statistics",
      (args, caller) => getSkillStatistics({ query: args, caller }),
      RouteId.GetSkillStatistics,
    ),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_SKILL_USAGE_SHORT_NAME,
    title: "Get Skill Usage",
    description:
      "Get skill usage, one row per group: activations, the context tokens they added, and how many distinct people activated a skill. Group by any combination of day, skillId and userId. Filter by person, team or skill. Skills outside the caller's scope are left out, and callers without `member:read` see only their own usage.",
    schema: SkillUsageToolArgsSchema,
    outputSchema: SkillUsageResponseSchema,
    handler: report(
      "getting skill usage",
      (args, caller) => getSkillUsage({ query: args, caller }),
      RouteId.GetSkillUsage,
    ),
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal ===

/**
 * A usage report as a tool handler: the caller is resolved once, and a refusal
 * from the service reaches the agent as the reason the API gives.
 *
 * `routeId` names the route a report mirrors when that route requires more
 * than the one permission the tool's own gate checks.
 */
function report<Args>(
  action: string,
  run: (args: Args, caller: UsageCaller) => Promise<object>,
  routeId?: RouteId,
) {
  return async (params: {
    args: Args;
    context: ArchestraContext;
  }): Promise<CallToolResult> => {
    const ids = toolCaller(params.context);
    if (!ids) return errorResult(NO_CALLER_MESSAGE);
    return callService(action, async () => {
      if (routeId) await requireRoutePermissions({ ...ids, routeId });
      return structuredSuccessResult({
        ...(await run(params.args, await usageCallerForUser(ids))),
      });
    });
  };
}

/** The dimensions a grouped report is cut by, as the array a tool call carries. */
function groupByArg<const D extends readonly [string, ...string[]]>(
  dimensions: D,
  defaultValue: D[number][],
) {
  return z
    .array(z.enum(dimensions))
    .min(1)
    .optional()
    .default(defaultValue)
    .describe(
      `Dimensions to group by. Defaults to ${defaultValue.join(", ")}.`,
    );
}

/**
 * A route query's `true`/`false` string flags, as the booleans a tool call
 * carries. Each keeps the route's description and default.
 */
function booleanFlags<
  Shape extends Record<string, z.ZodType>,
  const Key extends keyof Shape & string,
>(shape: Shape, keys: readonly Key[]): Pick<Shape, Key> {
  return Object.fromEntries(
    keys.map((key) => {
      const flag = shape[key];
      const fallback = flag.parse(undefined);
      const boolean = z.boolean().optional();
      return [
        key,
        (typeof fallback === "boolean"
          ? boolean.default(fallback)
          : boolean
        ).describe(flag.description ?? ""),
      ];
    }),
  ) as unknown as Pick<Shape, Key>;
}
