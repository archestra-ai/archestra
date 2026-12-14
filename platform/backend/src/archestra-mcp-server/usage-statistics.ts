import {
  StatisticsTimeFrameSchema,
  TOOL_GET_LLM_USAGE_SHORT_NAME,
  TOOL_GET_TEAM_STATISTICS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import StatisticsModel from "@/models/statistics";
import { getCostAccessForUser } from "@/services/cost-access";
import {
  DEFAULT_LLM_USAGE_GROUP_BY,
  getLlmUsage,
  llmUsageQuerySchema,
  ownUsageScopeForUser,
} from "@/services/llm-usage";
import {
  LLM_USAGE_DIMENSIONS,
  LlmUsageResponseSchema,
  TeamStatisticsSchema,
} from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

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
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;
