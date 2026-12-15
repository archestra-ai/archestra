import { z } from "zod";
import { A2ATaskStateSchema } from "./a2a-task";

/**
 * Metadata-only usage of A2A runs, as the A2A gateway serves it to the
 * credential that started them. Nothing here is content: no prompts, message
 * parts, tool arguments or tool results.
 */

const A2AUsageTokensSchema = z.object({
  input: z
    .number()
    .int()
    .describe(
      "Uncached input tokens. Cache reads and writes are counted in their own fields and never in this one.",
    ),
  inputEstimated: z
    .number()
    .int()
    .describe(
      "The part of `input` that the platform estimated because the provider reported no count.",
    ),
  cacheRead: z.number().int().describe("Tokens read from the prompt cache."),
  cacheWrite: z
    .number()
    .int()
    .describe("Tokens written to the prompt cache, at any lifetime."),
  cacheWrite1h: z
    .number()
    .int()
    .describe(
      "The part of `cacheWrite` written with a one-hour lifetime. A subset, not an addition.",
    ),
  output: z
    .number()
    .int()
    .describe("Output tokens, reasoning tokens included."),
  reasoning: z
    .number()
    .int()
    .nullable()
    .describe(
      "Reasoning tokens, a subset of `output`. Null: the platform does not store this breakdown, so it is unavailable, not zero.",
    ),
  total: z
    .number()
    .int()
    .describe("`input` + `cacheRead` + `cacheWrite` + `output`."),
});

const A2AUsageModelCallsSchema = z.object({
  total: z
    .number()
    .int()
    .describe(
      "Requests sent to a model, one per attempt: a request that a model pool retried on another member counts once for each member it tried.",
    ),
  failed: z
    .number()
    .int()
    .describe(
      "Requests whose final answer was an error. An attempt a model pool recovered from is in `failedOver`, not here.",
    ),
  failedOver: z
    .number()
    .int()
    .describe("Attempts that failed and were retried on another pool member."),
  usageUnavailable: z
    .number()
    .int()
    .describe(
      "Requests with no token counts at all, such as a refused attempt. They add nothing to `tokens`.",
    ),
  inputEstimated: z
    .number()
    .int()
    .describe("Requests whose input token count is an estimate."),
  direct: z
    .number()
    .int()
    .describe("Requests made by the agent the run was sent to."),
  delegated: z
    .number()
    .int()
    .describe(
      "Requests made by subagents the run delegated to. Included in `total`.",
    ),
});

const A2AUsageToolCallsSchema = z.object({
  total: z
    .number()
    .int()
    .describe("`succeeded` + `failed` + `blocked` + `unknown`."),
  succeeded: z.number().int(),
  failed: z
    .number()
    .int()
    .describe("Executed tool calls that returned an error."),
  blocked: z
    .number()
    .int()
    .describe(
      "Tool calls a guardrail refused before they ran. They never executed, so they are in no other count.",
    ),
  unknown: z
    .number()
    .int()
    .describe("Executed tool calls recorded without an outcome."),
});

const A2AUsageToolSchema = z.object({
  toolName: z
    .string()
    .nullable()
    .describe("Null when the tool call was recorded without a name."),
  serverName: z.string(),
  succeeded: z.number().int(),
  failed: z.number().int(),
  unknown: z.number().int(),
});

const A2AUsageAgentSchema = z.object({
  agentId: z
    .string()
    .nullable()
    .describe("Null when the agent has since been deleted."),
  invocation: z.enum(["direct", "delegated"]),
  parentAgentId: z
    .string()
    .nullable()
    .describe("The agent that delegated to this one. Null for a direct call."),
  delegationPath: z
    .array(z.string())
    .describe(
      "Agent ids from the agent the run was sent to down to this one. Empty when the path was not recorded.",
    ),
  modelCalls: z.number().int(),
  tokens: A2AUsageTokensSchema,
});

const A2AUsageTotalsSchema = z.object({
  modelCalls: A2AUsageModelCallsSchema,
  tokens: A2AUsageTokensSchema,
  toolCalls: A2AUsageToolCallsSchema,
  tools: z
    .array(A2AUsageToolSchema)
    .describe(
      "Executed tool calls by tool. Blocked calls are not listed: their names are not stored.",
    ),
  agents: z
    .array(A2AUsageAgentSchema)
    .describe("Model calls by the agent that made them."),
  firstRecordAt: z
    .string()
    .nullable()
    .describe("When the earliest counted model or tool call was recorded."),
  lastRecordAt: z.string().nullable(),
});
export type A2AUsageTotals = z.infer<typeof A2AUsageTotalsSchema>;

const A2AUsageCoverageSchema = z
  .enum(["settled", "partial"])
  .describe(
    "`settled`: the work has ended and the totals will not change. `partial`: it may still be running, so the totals can grow.",
  );

export const A2ARunUsageSchema = z.object({
  runId: z
    .string()
    .describe(
      "The task id when the run has a task, otherwise the `messageId` of the message that started it.",
    ),
  kind: z.enum(["task", "message"]),
  taskId: z.string().nullable(),
  contextId: z.string(),
  agentId: z
    .string()
    .nullable()
    .describe(
      "The agent the run was sent to. Null for a `message` run and for a task whose agent was deleted.",
    ),
  invocationIds: z
    .array(z.string())
    .describe(
      "The `messageId` of every message sent to this run, oldest first.",
    ),
  state: A2ATaskStateSchema.nullable().describe(
    "The task's state. Null for a `message` run.",
  ),
  startedAt: z.string(),
  endedAt: z
    .string()
    .nullable()
    .describe("When the run settled. Null while `coverage` is `partial`."),
  asOf: z.string().describe("When these totals were read."),
  coverage: A2AUsageCoverageSchema,
  usage: A2AUsageTotalsSchema,
});
export type A2ARunUsage = z.infer<typeof A2ARunUsageSchema>;

export const A2AContextUsageSchema = z.object({
  contextId: z.string(),
  asOf: z.string(),
  coverage: A2AUsageCoverageSchema.describe(
    "`settled` only when every run of the conversation is settled.",
  ),
  runCount: z.number().int().describe("Runs in the conversation."),
  runsTruncated: z
    .boolean()
    .describe(
      "True when the conversation has more runs than one response lists. `usage` and `runs` then cover the most recent ones only.",
    ),
  usage: A2AUsageTotalsSchema.describe(
    "The sum of `runs`. Each model and tool call belongs to one run, so nothing is counted twice.",
  ),
  runs: z.array(A2ARunUsageSchema).describe("Newest first."),
});
export type A2AContextUsage = z.infer<typeof A2AContextUsageSchema>;
