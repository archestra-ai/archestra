import { createPaginatedResponseSchema } from "@archestra/shared";
import { z } from "zod";

/**
 * Grouped usage rows: each endpoint returns one row per distinct combination
 * of the requested `groupBy` dimensions, with that group's metrics. Grouping by
 * `day` (a UTC calendar day) turns any breakdown into a daily series.
 * A dimension field is present on a row only when it was grouped by.
 */

// ===== Dimensions =====

export const MCP_TOOL_CALL_USAGE_DIMENSIONS = [
  "day",
  "mcpServerName",
  "toolName",
  "userId",
  "agentId",
  "appId",
] as const;
export type McpToolCallUsageDimension =
  (typeof MCP_TOOL_CALL_USAGE_DIMENSIONS)[number];

/**
 * Largest page of grouped MCP tool-call usage. Every page aggregates all calls
 * of the timeframe, so callers that need every group (such as the Cost
 * Explorer) should take them in as few pages as possible.
 */
export const MCP_TOOL_CALL_USAGE_MAX_LIMIT = 10_000;

export const APP_USAGE_DIMENSIONS = ["day", "appId", "userId"] as const;
export type AppUsageDimension = (typeof APP_USAGE_DIMENSIONS)[number];

export const SKILL_USAGE_DIMENSIONS = ["day", "skillId", "userId"] as const;
export type SkillUsageDimension = (typeof SKILL_USAGE_DIMENSIONS)[number];

export const LLM_USAGE_DIMENSIONS = [
  "day",
  "teamId",
  "agentId",
  "userId",
  "credentialId",
  "provider",
  "model",
  "source",
  "reasoningEffort",
  "invocation",
  "parentAgentId",
  "rootAgentId",
] as const;
export type LlmUsageDimension = (typeof LLM_USAGE_DIMENSIONS)[number];

/**
 * What agent usage groups by. `agent` is an agent built in the app or a
 * connected client such as Claude Code; `kind` tells the two apart.
 */
export const AGENT_USAGE_DIMENSIONS = [
  "day",
  "agent",
  "kind",
  "source",
  "userId",
] as const;
export type AgentUsageDimension = (typeof AGENT_USAGE_DIMENSIONS)[number];

/**
 * How an agent's requests came about: `direct` when the agent ran at the top
 * of its run, `delegated` when another agent called it as a subagent.
 */
export const LlmUsageInvocationSchema = z.enum(["direct", "delegated"]);
export type LlmUsageInvocation = z.infer<typeof LlmUsageInvocationSchema>;

// ===== Rows =====

const DayField = z
  .string()
  .describe("UTC calendar day (YYYY-MM-DD). Present when grouped by day.");

const UserFields = {
  userId: z
    .string()
    .nullable()
    .describe(
      "Who made the calls. Null for usage without a resolved user. Present when grouped by userId.",
    ),
  userName: z.string().nullable(),
};

export const McpToolCallUsageRowSchema = z.object({
  day: DayField.optional(),
  mcpServerName: z.string().optional(),
  toolName: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Tool name as called, including its server prefix. Null when the name is not readable by the server (encrypted chats).",
    ),
  userId: UserFields.userId.optional(),
  userName: UserFields.userName.optional(),
  agentId: z
    .string()
    .nullable()
    .optional()
    .describe("Agent or gateway that made the calls. Null for app calls."),
  agentName: z.string().nullable().optional(),
  appId: z
    .string()
    .nullable()
    .optional()
    .describe("App that made the calls. Null for agent calls."),
  appName: z.string().nullable().optional(),
  calls: z.number(),
  errors: z.number().describe("Calls whose result was an error."),
});

export const McpToolCallUsageTotalsSchema = z.object({
  calls: z.number(),
  errors: z.number(),
});

export const AppUsageRowSchema = z.object({
  day: DayField.optional(),
  appId: z.string().optional(),
  appName: z.string().nullable().optional(),
  userId: UserFields.userId.optional(),
  userName: UserFields.userName.optional(),
  runs: z.number().describe("Times the app was opened."),
  toolCalls: z.number().describe("Tool calls the app made."),
  llmRequests: z.number().describe("LLM requests the app made."),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  totalTokens: z.number(),
  billedCost: z.number(),
  subscriptionCost: z.number(),
});

export const AppUsageTotalsSchema = AppUsageRowSchema.pick({
  runs: true,
  toolCalls: true,
  llmRequests: true,
  inputTokens: true,
  outputTokens: true,
  billedCost: true,
  subscriptionCost: true,
});

export const SkillUsageRowSchema = z.object({
  day: DayField.optional(),
  skillId: z.string().optional(),
  skillName: z.string().optional(),
  userId: UserFields.userId.optional(),
  userName: UserFields.userName.optional(),
  activations: z.number(),
  contextTokens: z
    .number()
    .describe("Tokens the activations added to the model's context."),
  users: z.number().describe("Distinct people who activated a skill."),
});

export const SkillUsageTotalsSchema = SkillUsageRowSchema.pick({
  activations: true,
  contextTokens: true,
  users: true,
});

export const LlmUsageRowSchema = z.object({
  day: DayField.optional(),
  teamId: z
    .string()
    .optional()
    .describe(
      "Team the usage is attributed to: the credential's billing team, otherwise each team the agent is shared with (the same attribution as GET /api/statistics/teams). Present when grouped by teamId.",
    ),
  teamName: z.string().optional(),
  agentId: z
    .string()
    .optional()
    .describe(
      "Agent, MCP gateway or LLM proxy that made the requests, as in GET /api/statistics/agents: legacy proxy rows count under the organization's LLM proxy. Present when grouped by agentId.",
    ),
  agentName: z.string().optional(),
  userId: UserFields.userId.optional(),
  userName: UserFields.userName.optional(),
  authMethod: z
    .string()
    .optional()
    .describe(
      "How the request authenticated, e.g. virtual_key. Present when grouped by credentialId.",
    ),
  credentialId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Virtual key, passthrough key or OAuth client that made the requests. Null when the access method has no individual credential. Present when grouped by credentialId.",
    ),
  credentialName: z.string().nullable().optional(),
  provider: z
    .string()
    .optional()
    .describe(
      "LLM provider, e.g. anthropic. Present when grouped by provider.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      "Billed model. A request that billed several models counts its tokens and spend under each one, and its request under the model it asked for. Present when grouped by model.",
    ),
  source: z
    .string()
    .nullable()
    .optional()
    .describe(
      "What sent the requests, e.g. chat, api, chatops:slack or schedule-trigger. Null for requests recorded before the source was kept. Present when grouped by source.",
    ),
  reasoningEffort: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Reasoning effort the requests asked for, as the provider names it (e.g. low, high, xhigh, max), after routing and overrides. `default` when the request set none and the provider's default applied. Null when not recorded: requests from before it was kept. Present when grouped by reasoningEffort.",
    ),
  invocation: LlmUsageInvocationSchema.optional().describe(
    "`delegated` for requests an agent made while running as a subagent of another agent, `direct` for everything else. Present when grouped by invocation.",
  ),
  parentAgentId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Agent that delegated to the one that made the requests: its immediate caller. An agent that forked itself is its own parent. Null for direct requests. Present when grouped by parentAgentId.",
    ),
  parentAgentName: z
    .string()
    .nullable()
    .optional()
    .describe("Null for direct requests, and when the agent no longer exists."),
  rootAgentId: z
    .string()
    .optional()
    .describe(
      "Agent whose run the requests belong to: for delegated requests the agent at the start of the delegation chain, otherwise the same agent as `agentId`. Grouping by it rolls every subagent's usage up into the agent that started the run. Present when grouped by rootAgentId.",
    ),
  rootAgentName: z
    .string()
    .nullable()
    .optional()
    .describe("Null when the agent no longer exists."),
  requests: z.number(),
  failedRequests: z.number().describe("Requests whose response was an error."),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  totalTokens: z
    .number()
    .describe("Newly processed input, cache writes and output."),
  billedCost: z.number().describe("Spend on metered API keys."),
  subscriptionCost: z
    .number()
    .describe("Subscription usage valued at API rates; not a bill."),
});

export const LlmUsageTotalsSchema = LlmUsageRowSchema.pick({
  requests: true,
  failedRequests: true,
  inputTokens: true,
  outputTokens: true,
  cacheReadTokens: true,
  cacheWriteTokens: true,
  totalTokens: true,
  billedCost: true,
  subscriptionCost: true,
});

// ===== Responses =====

export const McpToolCallUsageResponseSchema = createPaginatedResponseSchema(
  McpToolCallUsageRowSchema,
).extend({ totals: McpToolCallUsageTotalsSchema });

export const AppUsageResponseSchema = createPaginatedResponseSchema(
  AppUsageRowSchema,
).extend({ totals: AppUsageTotalsSchema });

export const SkillUsageResponseSchema = createPaginatedResponseSchema(
  SkillUsageRowSchema,
).extend({ totals: SkillUsageTotalsSchema });

export const LlmUsageResponseSchema = createPaginatedResponseSchema(
  LlmUsageRowSchema,
).extend({ totals: LlmUsageTotalsSchema });

export type McpToolCallUsageRow = z.infer<typeof McpToolCallUsageRowSchema>;
export type McpToolCallUsageResponse = z.infer<
  typeof McpToolCallUsageResponseSchema
>;
export type AppUsageRow = z.infer<typeof AppUsageRowSchema>;
export type AppUsageResponse = z.infer<typeof AppUsageResponseSchema>;
export type SkillUsageRow = z.infer<typeof SkillUsageRowSchema>;
export type SkillUsageResponse = z.infer<typeof SkillUsageResponseSchema>;
export type LlmUsageResponse = z.infer<typeof LlmUsageResponseSchema>;

// ===== Agent usage =====

export const AgentUsageKindSchema = z.enum(["agent", "client"]);
export type AgentUsageKind = z.infer<typeof AgentUsageKindSchema>;

const AgentUsageNumbers = {
  requests: z.number().describe("LLM requests."),
  failedRequests: z.number().describe("LLM requests the model failed."),
  toolCalls: z.number().describe("MCP tool calls."),
  sessions: z
    .number()
    .describe(
      "Sessions started: each session counts once, where its first LLM request in the range falls.",
    ),
  totalTokens: z.number(),
  billedCost: z.number(),
  subscriptionCost: z.number(),
};

export const AgentUsageRowSchema = z.object({
  day: DayField.optional(),
  kind: AgentUsageKindSchema.optional().describe(
    "`agent` for an agent built in the app, `client` for a connected client. Present when grouped by kind or agent.",
  ),
  agentKey: z
    .string()
    .optional()
    .describe(
      "Stable key of the agent or client. Present when grouped by agent.",
    ),
  agentName: z.string().optional(),
  agentId: z
    .string()
    .nullable()
    .optional()
    .describe("The agent's id; null for a connected client."),
  clientId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "The connected client's id when it is a known one; null otherwise.",
    ),
  source: z
    .string()
    .nullable()
    .optional()
    .describe(
      "What started the request or call: chat, a messaging channel, a schedule, the API and so on. For a connected client, the door it came through: `llm_proxy` or `mcp_gateway`.",
    ),
  userId: z.string().nullable().optional(),
  userName: z.string().nullable().optional(),
  ...AgentUsageNumbers,
});
export type AgentUsageRow = z.infer<typeof AgentUsageRowSchema>;

export const AgentUsageResponseSchema = z.object({
  data: z.array(AgentUsageRowSchema),
  totals: z.object(AgentUsageNumbers),
});
export type AgentUsageResponse = z.infer<typeof AgentUsageResponseSchema>;
