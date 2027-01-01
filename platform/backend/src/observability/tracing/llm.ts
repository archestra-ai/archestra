import type { InteractionSource, SupportedProvider } from "@archestra/shared";
import {
  type Context,
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import config from "@/config";
import logger from "@/logging";
import { SESSION_ID_KEY } from "@/observability/request-context";
import type {
  GatewayAgent,
  GenAiOperationName,
  InteractionAuthMethod,
} from "@/types";
import { tagErrorReports } from "../error-report-context";
import {
  ATTR_ARCHESTRA_APP_ID,
  ATTR_ARCHESTRA_APP_NAME,
  ATTR_ARCHESTRA_AUTH_METHOD,
  ATTR_ARCHESTRA_EXTERNAL_AGENT_ID,
  ATTR_ARCHESTRA_PASSTHROUGH_VIRTUAL_KEY_ID,
  ATTR_ARCHESTRA_RUN_ID,
  ATTR_ARCHESTRA_TRIGGER_SOURCE,
  ATTR_ARCHESTRA_VIRTUAL_KEY_ID,
  ATTR_GENAI_OPERATION_NAME,
  ATTR_GENAI_PROMPT,
  ATTR_GENAI_PROVIDER_NAME,
  ATTR_GENAI_REQUEST_MODEL,
  ATTR_GENAI_REQUEST_STREAMING,
  ATTR_ROUTE_CATEGORY,
  ATTR_SERVER_ADDRESS,
  EVENT_GENAI_CONTENT_PROMPT,
  RouteCategory,
  type SpanTeamInfo,
  type SpanUserInfo,
  setAgentAttributes,
  setSessionId,
  setSpanError,
  setTeamAttributes,
  setUserAttributes,
  truncateContent,
} from "./attributes";
import { sessionContext } from "./session";

const { captureContent } = config.observability.otel;

/**
 * Starts an active LLM span with attributes following the OTEL GenAI Semantic Conventions.
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/
 *
 * Span name format: `{operationName} {model}` (e.g., "chat gpt-4o-mini").
 * The operationName is provided by each LLM adapter's `getSpanName()` method,
 * which returns a `GenAiOperationName` value.
 *
 * Lifecycle: The span is automatically ended in a finally block. The callback
 * should NOT call `span.end()`. On success, span status is set to OK. On error,
 * span status is set to ERROR with `error.type` attribute.
 *
 * @param params.operationName - The GenAI operation name (e.g., "chat", "generate_content")
 * @param params.provider - The LLM provider (openai, gemini, anthropic, etc.)
 * @param params.model - The LLM model being used
 * @param params.stream - Whether this is a streaming request
 * @param params.agent - The agent/profile object (optional)
 * @param params.sessionId - Conversation/session ID (optional)
 * @param params.runId - Run ID for tracking Agent Runtime runs (optional)
 * @param params.externalAgentId - External agent ID from X-Archestra-Agent-Id header (optional)
 * @param params.source - The interaction source for trace filtering (optional)
 * @param params.serverAddress - The server address (base URL) of the LLM provider (optional)
 * @param params.promptMessages - The prompt messages to capture as a span event (optional)
 * @param params.callback - The callback function to execute within the span context
 * @returns The result of the callback function
 */
export async function startActiveLlmSpan<T>(params: {
  operationName: GenAiOperationName;
  provider: SupportedProvider;
  model: string;
  stream: boolean;
  agent?: GatewayAgent;
  teams?: SpanTeamInfo[];
  userTeams?: SpanTeamInfo[];
  sessionId?: string | null;
  runId?: string;
  externalAgentId?: string;
  authMethod?: InteractionAuthMethod;
  virtualKeyId?: string;
  passthroughVirtualKeyId?: string;
  authenticatedApp?: { id: string; name: string; clientId: string };
  source?: InteractionSource;
  serverAddress?: string;
  promptMessages?: unknown;
  /** Materialize provider messages only when this span records content. */
  getPromptMessages?: () => unknown;
  /**
   * Suppress prompt/completion content capture for this span even when
   * ARCHESTRA_OTEL_CAPTURE_CONTENT is on (encrypted chat sessions). Metadata
   * attributes (model, usage, cost) are unaffected.
   */
  suppressContent?: boolean;
  parentContext?: Context;
  user?: SpanUserInfo | null;
  callback: (span: Span) => Promise<T>;
}): Promise<T> {
  const spanName = `${params.operationName} ${params.model}`;
  logger.debug(
    {
      spanName,
      provider: params.provider,
      model: params.model,
      stream: params.stream,
      agentId: params.agent?.id,
    },
    "[tracing] startActiveLlmSpan: creating span",
  );
  const tracer = trace.getTracer("archestra");
  tagErrorReports({
    llm_provider: params.provider,
    llm_model: params.model,
    source: params.source,
    session_id: params.sessionId,
  });

  const spanOptions = {
    kind: SpanKind.CLIENT,
    attributes: {
      [ATTR_ROUTE_CATEGORY]: RouteCategory.LLM_PROXY,
      [ATTR_GENAI_OPERATION_NAME]: params.operationName,
      [ATTR_GENAI_PROVIDER_NAME]: params.provider,
      [ATTR_GENAI_REQUEST_MODEL]: params.model,
      [ATTR_GENAI_REQUEST_STREAMING]: params.stream,
    },
  };

  const spanCallback = async (span: Span) => {
    if (span.isRecording()) {
      if (params.agent) {
        logger.debug(
          {
            agentId: params.agent.id,
            agentName: params.agent.name,
            labelCount: params.agent.labels?.length || 0,
          },
          "[tracing] startActiveLlmSpan: setting agent attributes",
        );
        setAgentAttributes(span, params.agent);
      }

      setTeamAttributes(span, params.teams, "agent");
      setTeamAttributes(span, params.userTeams, "user");
      setSessionId(span, params.sessionId);

      if (params.runId) {
        span.setAttribute(ATTR_ARCHESTRA_RUN_ID, params.runId);
      }
      if (params.externalAgentId) {
        span.setAttribute(
          ATTR_ARCHESTRA_EXTERNAL_AGENT_ID,
          params.externalAgentId,
        );
      }
      if (params.authMethod) {
        span.setAttribute(ATTR_ARCHESTRA_AUTH_METHOD, params.authMethod);
      }
      if (params.virtualKeyId) {
        span.setAttribute(ATTR_ARCHESTRA_VIRTUAL_KEY_ID, params.virtualKeyId);
      }
      if (params.passthroughVirtualKeyId) {
        span.setAttribute(
          ATTR_ARCHESTRA_PASSTHROUGH_VIRTUAL_KEY_ID,
          params.passthroughVirtualKeyId,
        );
      }
      if (params.authenticatedApp) {
        span.setAttribute(ATTR_ARCHESTRA_APP_ID, params.authenticatedApp.id);
        span.setAttribute(
          ATTR_ARCHESTRA_APP_NAME,
          params.authenticatedApp.name,
        );
      }
      if (params.source) {
        span.setAttribute(ATTR_ARCHESTRA_TRIGGER_SOURCE, params.source);
      }
      if (params.serverAddress) {
        span.setAttribute(ATTR_SERVER_ADDRESS, params.serverAddress);
      }

      setUserAttributes(span, params.user);

      if (captureContent && !params.suppressContent) {
        const messages = params.getPromptMessages
          ? params.getPromptMessages()
          : params.promptMessages;
        if (messages)
          span.addEvent(EVENT_GENAI_CONTENT_PROMPT, {
            [ATTR_GENAI_PROMPT]: truncateContent(messages),
          });
      }
    }

    logger.debug(
      { spanName },
      "[tracing] startActiveLlmSpan: executing callback",
    );

    try {
      const result = await params.callback(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      // Provider error messages can echo prompts, including for encrypted sessions.
      setSpanError({
        span,
        error,
        includeMessage: captureContent && !params.suppressContent,
      });
      throw error;
    } finally {
      span.end();
    }
  };

  // Build the context: start from parentContext (if provided) or current context,
  // then inject the session ID so it's available to the pino mixin for log correlation.
  let ctx = sessionContext(
    params.parentContext ?? context.active(),
    params.sessionId,
  );
  if (params.sessionId) {
    ctx = ctx.setValue(SESSION_ID_KEY, params.sessionId);
  }

  return context.with(ctx, () =>
    tracer.startActiveSpan(spanName, spanOptions, ctx, spanCallback),
  );
}
