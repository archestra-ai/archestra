import {
  BUILT_IN_AGENT_IDS,
  TOOL_APP_LLM_COMPLETE_SHORT_NAME,
} from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { APICallError, generateText } from "ai";
import { z } from "zod";
import { agentAutoRouterId } from "@/auto-routing/organization-default";
import { createLLMModel, isApiKeyRequired } from "@/clients/llm-client";
import logger from "@/logging";
import { AgentModel } from "@/models";
import { resolveAgentLlmOrDefault } from "@/utils/llm-resolution";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import type { ArchestraContext } from "./types";

/**
 * `archestra.llm.complete()` — a single LLM completion an MCP App requests from
 * the host. The org's APP_RUNTIME built-in agent is the proxy identity (so the
 * call goes through the limit-enforcing LLM proxy), while the viewer's userId is
 * carried for per-user attribution — usage counts against existing per-user/org
 * limits and is recorded like any other interaction. The model is the
 * host-resolved default (the app cannot pick one); the app supplies only the
 * prompt, an optional system instruction, and a JSON-output hint.
 */
const PROMPT_MAX_LENGTH = 100_000;
const SYSTEM_MAX_LENGTH = 10_000;

// Provider-agnostic steer (not a per-model response_format knob): the call
// still returns raw text and the app parses it, mirroring Spark's jsonMode.
const JSON_MODE_DIRECTIVE =
  "Respond with a single valid JSON value and nothing else — no prose, no markdown, no code fences.";

const CompleteSchema = z.strictObject({
  prompt: z
    .string()
    .min(1)
    .max(PROMPT_MAX_LENGTH)
    .describe("The prompt to complete."),
  system: z
    .string()
    .max(SYSTEM_MAX_LENGTH)
    .optional()
    .describe("Optional system instruction that frames the completion."),
  jsonMode: z
    .boolean()
    .optional()
    .describe(
      "When true, steer the model to return a single valid JSON value (the caller still parses the returned string).",
    ),
});

const CompleteOutputSchema = z.object({ text: z.string() });

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_APP_LLM_COMPLETE_SHORT_NAME,
    title: "App LLM Completion",
    description:
      "Run a single LLM completion for the calling app (backs archestra.llm.complete).",
    schema: CompleteSchema,
    outputSchema: CompleteOutputSchema,
    async handler({ args, context }) {
      return runAppLlmCompletion(args, context);
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// =============================================================================
// Internal helpers
// =============================================================================

async function runAppLlmCompletion(
  args: z.infer<typeof CompleteSchema>,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { appId, userId, organizationId } = context;
  if (!appId) {
    return errorResult("LLM completion is only available to a running app.");
  }
  if (!userId || !organizationId) {
    return errorResult("LLM completion requires an authenticated viewer.");
  }

  const agent = await AgentModel.getBuiltInAgent(
    BUILT_IN_AGENT_IDS.APP_RUNTIME,
    organizationId,
  );
  if (!agent) {
    return llmErrorResult(
      "llm_unavailable",
      "The app runtime LLM agent is not configured for this organization.",
    );
  }

  // No `inheritFrom`: unlike the chat subagents, an app completion has no
  // calling agent whose model it could follow — the same app runs from any
  // chat and standalone from its own page. The App Runtime LLM Agent's own
  // model is therefore the only per-organization control over which model
  // serves apps; without one it falls through to the organization default.
  const selection = await resolveAgentLlmOrDefault({
    agent,
    organizationId,
    userId,
  });
  if (isApiKeyRequired(selection.provider, selection.apiKey)) {
    return llmErrorResult(
      "llm_unavailable",
      "No LLM provider API key is configured for this organization.",
    );
  }

  const model = createLLMModel({
    provider: selection.provider,
    apiKey: selection.apiKey,
    agentId: agent.id,
    modelName: selection.modelName,
    userId,
    source: "app:llm_complete",
    baseUrl: selection.baseUrl,
    chatApiKeyId: selection.chatApiKeyId,
    // Attribute the spend to the calling app, not just to the org-wide App
    // Runtime agent every app shares — without this an app's runtime cost is
    // unattributable, and "what does this app cost to run" has no answer.
    appId,
    // Fails over across a pool when the App Runtime agent is on one, itself
    // or through the organization default.
    modelPoolId: selection.modelPoolId,
    // Routed when the App Runtime agent is on an auto router, itself or
    // through the organization default.
    autoRouterId: selection.modelPoolId
      ? null
      : await agentAutoRouterId(agent, organizationId),
  });

  const system = args.jsonMode
    ? [args.system, JSON_MODE_DIRECTIVE].filter(Boolean).join("\n\n")
    : args.system;

  try {
    const result = await generateText({
      model,
      system: system || undefined,
      prompt: args.prompt,
      abortSignal: context.abortSignal,
    });
    return structuredSuccessResult({ text: result.text }, result.text);
  } catch (error) {
    // The caller gave up (its request timeout fired, or the app was torn
    // down): nobody receives this result, so stop the completion without
    // treating the abort as a provider failure.
    if (context.abortSignal?.aborted) {
      return errorResult("The LLM completion was cancelled.");
    }
    // 429 is an upstream provider rate limit; 402 is the Archestra token-cost
    // limit block. Both surface to apps as llm_quota — the app-visible action
    // (stop and back off) is the same, so the message does not assert a
    // single cause.
    if (
      APICallError.isInstance(error) &&
      (error.statusCode === 429 || error.statusCode === 402)
    ) {
      return llmErrorResult(
        "llm_quota",
        "The LLM call was rate-limited or has reached its usage limit — back off and retry.",
      );
    }
    // Name the provider and model: an app author reports "every completion
    // fails" and the only question that matters is WHICH resolved LLM is
    // failing — the chat's, the agent's, or the org default they never chose.
    logger.error(
      {
        err: error,
        appId,
        provider: selection.provider,
        model: selection.modelName,
        statusCode: APICallError.isInstance(error)
          ? error.statusCode
          : undefined,
      },
      "App LLM completion failed",
    );
    return llmErrorResult("llm_unavailable", appLlmFailureMessage(error));
  }
}

// Mirrors app-data's typed-error envelope: a machine-readable code in both
// _meta.archestraError and structuredContent.archestraError so the guest SDK
// can throw a typed { code } the app branches on.
function llmErrorResult(
  type: "llm_quota" | "llm_unavailable",
  message: string,
): CallToolResult {
  const archestraError = { type, message } as const;
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    structuredContent: { archestraError },
    _meta: { archestraError },
    isError: true,
  };
}

/** The generic ending, kept for failures that describe themselves no better. */
const UNKNOWN_FAILURE_MESSAGE = "The LLM completion could not be produced.";

/**
 * How much of the provider's own explanation travels back to the app. Long
 * enough to carry a real reason ("context length exceeded", "model not found"),
 * short enough that a provider echoing the request back cannot become the
 * error message.
 */
const UPSTREAM_REASON_MAX_LENGTH = 300;

/**
 * What the app is told when a completion fails for anything other than a quota
 * block.
 *
 * One sentence used to cover every such failure, which left an app author with
 * no way to tell a prompt too long for the model from a revoked org credential
 * from a provider outage — the actual cause reached only a server log they
 * cannot read, so a fixable mistake in their own app looked exactly like a
 * platform fault. The cause travels with the error instead.
 *
 * Assembled from the status code and the provider's own response body only.
 * Deliberately NOT from `APICallError.message` or `.url`, which embed the
 * resolved provider endpoint, nor from `requestBodyValues`: how the platform
 * routes and authenticates its LLM calls is not the app's business.
 */
function appLlmFailureMessage(error: unknown): string {
  if (!APICallError.isInstance(error)) return UNKNOWN_FAILURE_MESSAGE;

  const status = error.statusCode;
  const cause =
    status === undefined
      ? UNKNOWN_FAILURE_MESSAGE
      : status === 400 || status === 422
        ? "The LLM provider rejected the request — the prompt may be too long for the model."
        : status === 401 || status === 403
          ? "The LLM provider rejected this organization's credential."
          : status === 404
            ? "The configured model is not available from the LLM provider."
            : status >= 500
              ? "The LLM provider is unavailable right now — retry shortly."
              : UNKNOWN_FAILURE_MESSAGE;

  const reason = error.responseBody
    ?.trim()
    .slice(0, UPSTREAM_REASON_MAX_LENGTH);
  return reason ? `${cause} (provider said: ${reason})` : cause;
}
