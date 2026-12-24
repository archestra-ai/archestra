import { z } from "zod";
import {
  type SupportedProvider,
  SupportedProvidersSchema,
} from "./model-constants";

// =============================================================================
// Archestra-Normalized Internal Error Codes
// =============================================================================

/**
 * Archestra-normalized error codes emitted by an adapter's
 * `extractInternalCode` classifier. The value flows through
 * `ApiError.internalCode` → the `internal_code` field on the error response
 * body → the chat-error mapper, which uses it as a uniform cross-provider
 * signal.
 *
 * Adapters classify a category like "context too long" from the provider's
 * structured `error.code` and emit a normalized code, which keeps the mapper a
 * simple lookup and lets each provider's idiosyncrasies stay local to its
 * adapter.
 */
export const ArchestraInternalErrorCode = {
  ContextLengthExceeded: "context_length_exceeded",
  /**
   * The provider rejected the request because the key's remaining usage balance
   * is too low — out of credit or over a usage/spend limit (e.g. Anthropic 402
   * `billing_error`, or a 400 usage-limit message). Retrying won't help until
   * the balance is topped up or the limit resets.
   */
  ProviderInsufficientBalance: "provider_insufficient_balance",
  /**
   * The upstream provider finished a completion without producing any content
   * or tool calls (e.g. OpenRouter occasionally streams an empty turn). A
   * transient provider-side condition: the proxy returns it as a retryable 503
   * and the chat mapper surfaces it as the retryable EmptyResponse card.
   */
  UpstreamEmptyResponse: "upstream_empty_response",
  /**
   * An upstream provider began a response but stopped making progress until
   * Archestra's inactivity deadline elapsed. Transient and safe to retry.
   */
  UpstreamTimeout: "upstream_timeout",
  /**
   * The upstream provider declared a transient overload (HTTP 503/529).
   */
  ProviderOverloaded: "provider_overloaded",
  /**
   * The provider rejected the request because its token count — the prompt plus
   * the reserved output budget — exceeds the credential's *entire* per-minute
   * token allowance (e.g. Groq's 413 `api_payload_too_large_error` naming a
   * tokens-per-minute limit). Distinct from an ordinary rate limit: the request
   * is bigger than the whole bucket, so waiting for the window to refill never
   * admits it and the same request fails identically in a brand-new chat.
   */
  RequestExceedsRateLimit: "request_exceeds_rate_limit",
  /**
   * A per-user credential is required and unusable: either none is linked, or
   * the linked subscription sign-in is no longer valid upstream (an expired or
   * revoked ChatGPT/Codex refresh token). NOT retryable — the user must
   * (re)connect their account. Mirrors ChatErrorCode.ProviderAuthRequired so
   * the chat UI renders the connect card instead of a generic key error.
   */
  ProviderAuthRequired: "provider_auth_required",
} as const;

export type ArchestraInternalErrorCode =
  (typeof ArchestraInternalErrorCode)[keyof typeof ArchestraInternalErrorCode];

// =============================================================================
// Provider-Specific Error Types (from official documentation)
// =============================================================================

/**
 * OpenAI API error types (from response body `error.type` field)
 * @see https://platform.openai.com/docs/guides/error-codes
 */
export const OpenAIErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  INVALID_API_KEY: "invalid_api_key",
  /** The account has no credit left or reached its spend limit, not a permission. */
  INSUFFICIENT_QUOTA: "insufficient_quota",
  NOT_FOUND: "not_found_error",
  CONFLICT: "conflict_error",
  UNPROCESSABLE_ENTITY: "unprocessable_entity_error",
  RATE_LIMIT: "rate_limit_exceeded",
  SERVER_ERROR: "server_error",
  SERVICE_UNAVAILABLE: "service_unavailable",
  API_VALIDATION_ERROR: "api_validation_error",
  // Additional codes that appear in error.code field
  INVALID_API_KEY_CODE: "invalid_api_key",
  MODEL_NOT_FOUND: "model_not_found",
  CONTEXT_LENGTH_EXCEEDED: "context_length_exceeded",
} as const;

/**
 * Anthropic API error types (from response body `error.type` field)
 * @see https://docs.anthropic.com/en/api/errors
 */
export const AnthropicErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  PERMISSION: "permission_error",
  NOT_FOUND: "not_found_error",
  REQUEST_TOO_LARGE: "request_too_large",
  RATE_LIMIT: "rate_limit_error",
  API_ERROR: "api_error",
  OVERLOADED: "overloaded_error",
  BILLING: "billing_error",
} as const;

/**
 * Gemini/Vertex AI gRPC status codes (from response body `error.status` field)
 * @see https://ai.google.dev/gemini-api/docs/troubleshooting
 * @see https://cloud.google.com/apis/design/errors
 */
export const GeminiErrorCodes = {
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  NOT_FOUND: "NOT_FOUND",
  RESOURCE_EXHAUSTED: "RESOURCE_EXHAUSTED",
  INTERNAL: "INTERNAL",
  UNAVAILABLE: "UNAVAILABLE",
  // Additional codes for specific scenarios
  FAILED_PRECONDITION: "FAILED_PRECONDITION",
  OUT_OF_RANGE: "OUT_OF_RANGE",
  DEADLINE_EXCEEDED: "DEADLINE_EXCEEDED",
} as const;

/**
 * vLLM API error types
 * vLLM uses OpenAI-compatible error format, so types are similar to OpenAI.
 * @see https://docs.vllm.ai/en/latest/features/openai_api.html
 */
export const VllmErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  INVALID_API_KEY: "invalid_api_key",
  NOT_FOUND: "not_found_error",
  SERVER_ERROR: "server_error",
  SERVICE_UNAVAILABLE: "service_unavailable",
  // vLLM-specific error codes
  MODEL_NOT_LOADED: "model_not_loaded",
  CONTEXT_LENGTH_EXCEEDED: "context_length_exceeded",
} as const;

/**
 * AWS Bedrock Converse API exception types (from response body `__type` field)
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
 */
export const BedrockErrorTypes = {
  ACCESS_DENIED: "AccessDeniedException",
  INTERNAL_SERVER: "InternalServerException",
  MODEL_ERROR: "ModelErrorException",
  MODEL_NOT_READY: "ModelNotReadyException",
  MODEL_TIMEOUT: "ModelTimeoutException",
  RESOURCE_NOT_FOUND: "ResourceNotFoundException",
  SERVICE_UNAVAILABLE: "ServiceUnavailableException",
  THROTTLING: "ThrottlingException",
  VALIDATION: "ValidationException",
} as const;

/**
 * Ollama API error types
 * Ollama uses OpenAI-compatible error format, so types are similar to OpenAI.
 * @see https://github.com/ollama/ollama/blob/main/docs/openai.md
 */
export const OllamaErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  INVALID_API_KEY: "invalid_api_key",
  NOT_FOUND: "not_found_error",
  SERVER_ERROR: "server_error",
  SERVICE_UNAVAILABLE: "service_unavailable",
  // Ollama-specific error codes
  MODEL_NOT_FOUND: "model_not_found",
  CONTEXT_LENGTH_EXCEEDED: "context_length_exceeded",
} as const;

/**
 * Gemini/Vertex AI ErrorInfo reason codes (from `error.details[].reason` field)
 * These provide more specific error reasons extracted from google.rpc.ErrorInfo.
 *
 * @see https://cloud.google.com/apis/design/errors#error_info
 * @see https://googleapis.dev/nodejs/spanner/latest/google.rpc.ErrorInfo.html
 */
export const GeminiErrorReasons = {
  // Authentication/Authorization reasons
  API_KEY_INVALID: "API_KEY_INVALID",
  API_KEY_NOT_FOUND: "API_KEY_NOT_FOUND",
  API_KEY_EXPIRED: "API_KEY_EXPIRED",
  ACCESS_TOKEN_EXPIRED: "ACCESS_TOKEN_EXPIRED",
  ACCESS_TOKEN_INVALID: "ACCESS_TOKEN_INVALID",
  SERVICE_ACCOUNT_INVALID: "SERVICE_ACCOUNT_INVALID",

  // Quota/Rate limit reasons
  RATE_LIMIT_EXCEEDED: "RATE_LIMIT_EXCEEDED",
  RESOURCE_EXHAUSTED: "RESOURCE_EXHAUSTED",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",

  // Resource reasons
  MODEL_NOT_FOUND: "MODEL_NOT_FOUND",
  RESOURCE_NOT_FOUND: "RESOURCE_NOT_FOUND",

  // Content/Safety reasons
  SAFETY_BLOCKED: "SAFETY_BLOCKED",
  RECITATION_BLOCKED: "RECITATION_BLOCKED",
  CONTENT_FILTERED: "CONTENT_FILTERED",

  // Request reasons
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  CONTEXT_LENGTH_EXCEEDED: "CONTEXT_LENGTH_EXCEEDED",
} as const;

/**
 * DeepSeek API error types
 * DeepSeek uses OpenAI-compatible error format.
 * @see https://api-docs.deepseek.com/
 */
export const DeepSeekErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  INVALID_API_KEY: "invalid_api_key",
  NOT_FOUND: "not_found_error",
  RATE_LIMIT: "rate_limit_exceeded",
  SERVER_ERROR: "server_error",
  SERVICE_UNAVAILABLE: "service_unavailable",
  MODEL_NOT_FOUND: "model_not_found",
  CONTEXT_LENGTH_EXCEEDED: "context_length_exceeded",
} as const;

/**
 * Zhipuai API error codes (from response body `error.code` field)
 * Zhipuai uses numeric string codes for errors
 * @see https://docs.z.ai/api-reference/api-code#errors
 */
export const ZhipuaiErrorTypes = {
  // Basic errors
  INTERNAL_ERROR: "500",

  // Authentication errors (1000-1004)
  AUTHENTICATION_FAILED: "1000",
  INVALID_AUTH_TOKEN: "1002",
  AUTH_TOKEN_EXPIRED: "1003",

  // Account errors (1110-1121)
  ACCOUNT_LOCKED: "1112",
  INSUFFICIENT_BALANCE: "1113",

  // API call errors (1200-1234)
  INVALID_API_PARAMETERS: "1210",
  MODEL_NOT_FOUND: "1211",
  INVALID_PARAMETER: "1214",
  NO_PERMISSION: "1220",
  API_OFFLINE: "1221",
  NETWORK_ERROR: "1234",
  CONTEXT_LENGTH_EXCEEDED: "1261", // "Prompt exceeds max length"

  // Policy block errors (1300-1309)
  CONTENT_FILTERED: "1301", // Unsafe or sensitive content detected
  HIGH_CONCURRENCY: "1302",
  HIGH_FREQUENCY: "1303",
  RATE_LIMIT: "1305",
} as const;

/**
 * MiniMax API error types
 * MiniMax uses OpenAI-compatible error format, so types are similar to OpenAI.
 * @see https://www.minimax.io/platform/document/api-reference
 */
export const MinimaxErrorTypes = {
  INVALID_REQUEST: "invalid_request_error",
  AUTHENTICATION: "authentication_error",
  INVALID_API_KEY: "invalid_api_key",
  INSUFFICIENT_BALANCE: "insufficient_balance_error", // MiniMax error 1008
  NOT_FOUND: "not_found_error",
  RATE_LIMIT: "rate_limit_exceeded",
  SERVER_ERROR: "server_error",
  SERVICE_UNAVAILABLE: "service_unavailable",
  // Additional codes that appear in error.code field
  MODEL_NOT_FOUND: "model_not_found",
  CONTEXT_LENGTH_EXCEEDED: "context_length_exceeded",
} as const;

/**
 * Groq API error codes (from the response body `error.code` field).
 * Groq is OpenAI-compatible, so most codes match {@link OpenAIErrorTypes};
 * these are the ones it adds.
 * @see https://console.groq.com/docs/errors
 */
export const GroqErrorCodes = {
  /**
   * Token-bucket rejection, carried with `error.type: "tokens"`. Groq charges a
   * request's prompt *plus* its `max_tokens` reservation against the bucket, so
   * a large reservation alone can exhaust the allowance on a short
   * conversation.
   *
   * The HTTP status is what separates the two cases, since both bodies are
   * identical otherwise:
   * - **429** — the bucket is momentarily empty. Transient and retryable.
   * - **413** — this single request is bigger than the whole bucket ("Request
   *   too large … Limit 6000, Requested 6719"). Waiting never admits it.
   */
  RATE_LIMIT_EXCEEDED: "rate_limit_exceeded",
} as const;

/** HTTP status Groq pairs with {@link GroqErrorCodes.RATE_LIMIT_EXCEEDED} when a
 * single request exceeds the entire token bucket. */
export const GROQ_REQUEST_EXCEEDS_BUCKET_STATUS = 413;

// =============================================================================
// Normalized Chat Error Codes
// =============================================================================

/**
 * Normalized error codes for chat errors across all LLM providers.
 * These provide a consistent set of error categories regardless of the underlying provider.
 */
export enum ChatErrorCode {
  /** Rate/quota exceeded - retryable after delay */
  RateLimit = "rate_limit",
  /**
   * An Archestra-configured cost/usage limit blocked the request. Distinct from
   * RateLimit: this is Archestra enforcing a budget, not the provider throttling
   * traffic, so it is NOT retryable — retrying re-hits the same cap. Pairs with
   * the `usageLimitExceeded`/`usageLimitEntityType` fields below.
   */
  UsageLimitExceeded = "usage_limit_exceeded",
  /** Invalid or missing API key */
  Authentication = "authentication",
  /** API key lacks permissions for the requested resource */
  PermissionDenied = "permission_denied",
  /** Malformed or invalid request */
  InvalidRequest = "invalid_request",
  /**
   * The provider key's remaining usage balance is too low (out of credit or over
   * a usage/spend limit). NOT retryable — retrying re-hits the same wall until
   * the balance is topped up or the limit resets.
   */
  ProviderInsufficientBalance = "provider_insufficient_balance",
  /** Model or resource not found */
  NotFound = "not_found",
  /** Input exceeds the model's context window */
  ContextTooLong = "context_too_long",
  /** Request payload (e.g. a large inline attachment) exceeds the provider's size limit */
  RequestTooLarge = "request_too_large",
  /**
   * A single request's token count exceeds the provider plan's per-minute token
   * allowance, so the provider rejects it before generating anything. NOT
   * retryable: the bucket never refills to more than its own size, and starting
   * a new chat does not help — the reserved output budget is charged against
   * the same allowance regardless of how short the conversation is.
   */
  RequestExceedsRateLimit = "request_exceeds_rate_limit",
  /** Content blocked by safety filters */
  ContentFiltered = "content_filtered",
  /** Provider server error - retryable */
  ServerError = "server_error",
  /** Network/connection issues - retryable */
  NetworkError = "network_error",
  /** Provider finished cleanly but produced no content - retryable */
  EmptyResponse = "empty_response",
  /**
   * The model started a tool call but never completed it, so the turn produced
   * no reply and executed nothing - retryable. Distinct from EmptyResponse: the
   * model did begin output, it just abandoned it mid tool-call.
   */
  IncompleteToolCall = "incomplete_tool_call",
  /**
   * A tool call was truncated because the model hit its output-token limit while
   * writing it (finishReason "length") — the tool input was too large to finish
   * in one turn. Deterministic in the payload size, so NOT retryable: retrying
   * re-truncates. Distinct from IncompleteToolCall (a transient mid-stream drop).
   */
  ToolCallOutputTruncated = "tool_call_output_truncated",
  /**
   * The model stream went silent mid-turn (no parsed chunk within the idle
   * deadline — SSE comments and keep-alives do not count), so the turn was
   * ended. Retryable: a stalled upstream is a transient condition.
   */
  UpstreamStalled = "upstream_stalled",
  /**
   * The model stopped before completing a reply. Usually a non-fatal notice
   * alongside partial content; also used when the output limit leaves no reply.
   */
  IncompleteResponse = "incomplete_response",
  /**
   * The provider needs a per-user credential the acting user hasn't linked yet
   * (e.g. GitHub Copilot). Carries an `authAction` so the UI can prompt the user
   * to link their account rather than showing a generic key error.
   */
  ProviderAuthRequired = "provider_auth_required",
  /**
   * The request declared tools but the model can't take them (e.g. Microsoft
   * 365 Copilot). NOT retryable — the same agent/model pairing re-hits the
   * same rejection until the tools or the model change.
   */
  ToolsUnsupported = "tools_unsupported",
  /**
   * The run was cancelled through its caller's AbortSignal — a user stop, a
   * muted chatops thread, or a superseding follow-up message. Not a provider
   * failure, and NOT retryable: the caller asked for the run to end.
   */
  Aborted = "aborted",
  /** Catch-all for unrecognized errors */
  Unknown = "unknown",
}

/** Curated guidance for an empty turn that exhausted its output budget. */
export const OUTPUT_LIMIT_REACHED_MESSAGE =
  "The model reached its output limit before producing a reply. Try a smaller task, lower the reasoning effort, or ask an administrator to increase the output-token limit.";

/**
 * User-friendly error messages for each error code
 */
export const ChatErrorMessages: Record<ChatErrorCode, string> = {
  [ChatErrorCode.RateLimit]:
    "Too many requests. Please wait a moment and try again.",
  [ChatErrorCode.UsageLimitExceeded]:
    // white-label-ok: shipped default text; branded by brandBuiltInText where it is seeded
    "Archestra blocked this request because a configured usage limit has been reached. Contact your administrator to raise the limit or wait for it to reset.",
  [ChatErrorCode.Authentication]:
    "Invalid API key. Please check your Chat Settings.",
  [ChatErrorCode.PermissionDenied]:
    "Your API key doesn't have permission for this model.",
  [ChatErrorCode.InvalidRequest]:
    "There was an issue with your request. Please try again.",
  // Provider-neutral: this code is emitted for any provider whose key runs out
  // of balance or trips a usage/spend limit. Provider-specific phrasing (e.g. the
  // Anthropic connection-page copy) is surfaced by the adapter's
  // `extractErrorMessage`, not baked into this cross-provider table.
  [ChatErrorCode.ProviderInsufficientBalance]:
    "Your API key's remaining usage balance is too low. Please contact your administrator or try again later.",
  [ChatErrorCode.NotFound]:
    "The selected model is not available. Please choose a different model.",
  [ChatErrorCode.ContextTooLong]:
    "Your conversation is too long. Please start a new chat or remove some messages.",
  [ChatErrorCode.RequestTooLarge]:
    "This request is too large for the selected model. Compress or split large attachments — or remove some — and try again.",
  // Deliberately does NOT suggest starting a new chat: the reserved output
  // budget is charged against the per-minute allowance on its own, so an empty
  // conversation hits the same wall.
  [ChatErrorCode.RequestExceedsRateLimit]:
    "This request needs more tokens per minute than your provider plan allows, so waiting won't help. Lower the output-token limit, shorten the conversation, or upgrade your provider tier.",
  [ChatErrorCode.ContentFiltered]:
    "Your message was blocked by content filters. Please rephrase your request.",
  [ChatErrorCode.ServerError]: "The AI provider is experiencing issues.",
  [ChatErrorCode.NetworkError]:
    "Connection error. Please check your network and try again.",
  [ChatErrorCode.EmptyResponse]:
    "The model ended its turn without a reply. Rephrasing your message may help.",
  [ChatErrorCode.IncompleteToolCall]:
    "The model started a tool call but didn't finish it, so the turn ended without a reply. Retrying may help.",
  [ChatErrorCode.ToolCallOutputTruncated]:
    "The model ran out of output space while writing a tool call, so it couldn't finish — the tool input was too large for one turn. Break the change into smaller steps and try again.",
  [ChatErrorCode.UpstreamStalled]:
    "The model stopped sending its reply and timed out. Retrying may help.",
  [ChatErrorCode.IncompleteResponse]:
    "The model stopped before completing a reply.",
  [ChatErrorCode.ProviderAuthRequired]:
    "Connect your account to use this model.",
  [ChatErrorCode.ToolsUnsupported]:
    "This model doesn't support tools, but the request included some. Remove the agent's tools or switch to a model that supports tool calling.",
  [ChatErrorCode.Aborted]: "The request was cancelled.",
  [ChatErrorCode.Unknown]: "An unexpected error occurred. Please try again.",
};

/**
 * Error codes that indicate the operation can be retried
 */
export const RetryableErrorCodes: Set<ChatErrorCode> = new Set([
  ChatErrorCode.RateLimit,
  ChatErrorCode.ServerError,
  ChatErrorCode.NetworkError,
  ChatErrorCode.EmptyResponse,
  ChatErrorCode.IncompleteToolCall,
  ChatErrorCode.UpstreamStalled,
]);

/**
 * Structured error response returned by the chat API for error conditions.
 * Provides both user-friendly messaging and technical details for debugging.
 */
export interface ChatErrorResponse {
  /** Normalized error code */
  code: ChatErrorCode;
  /** User-friendly error message */
  message: string;
  /** Whether the operation can be retried */
  isRetryable: boolean;
  /** Session ID for correlating the error with backend logs and traces */
  sessionId?: string;
  /** OpenTelemetry trace ID for correlating with backend logs */
  traceId?: string;
  /** OpenTelemetry span ID for correlating with backend logs */
  spanId?: string;
  /** True when the request was blocked by a configured usage-limit budget */
  usageLimitExceeded?: boolean;
  /** The usage-limit entity that blocked the request, when known */
  usageLimitEntityType?: string;
  /**
   * Present with code `ProviderAuthRequired`: tells the UI which per-user
   * provider the acting user must link, so it can render a "Connect <provider>"
   * prompt (and, where supported, open the link flow) instead of a key error.
   */
  authAction?: {
    provider: SupportedProvider;
    providerLabel: string;
  };
  /**
   * Present when the failure came from a delegated agent's own model call, not
   * the conversation's agent. The error card's agent and model describe the
   * conversation, so without this a subagent's provider error reads as if the
   * conversation's model had failed. Holds the innermost subagent in a chain.
   */
  subagent?: {
    name: string;
    /** The model the subagent called, when known. */
    model?: string;
  };
  /** Original error details for debugging (provider-specific) */
  originalError?: {
    /** Provider name (anthropic, openai, gemini) */
    provider?: SupportedProvider;
    /** HTTP status code if applicable */
    status?: number;
    /** Original error message from provider */
    message?: string;
    /** Error type from provider */
    type?: string;
    /** Full error object for detailed debugging */
    raw?: unknown;
  };
}

export const ChatErrorResponseSchema: z.ZodType<ChatErrorResponse> = z.object({
  code: z.nativeEnum(ChatErrorCode),
  message: z.string(),
  isRetryable: z.boolean(),
  sessionId: z.string().optional(),
  traceId: z.string().optional(),
  spanId: z.string().optional(),
  usageLimitExceeded: z.boolean().optional(),
  usageLimitEntityType: z.string().optional(),
  authAction: z
    .object({
      provider: SupportedProvidersSchema,
      providerLabel: z.string(),
    })
    .optional(),
  subagent: z
    .object({
      name: z.string(),
      model: z.string().optional(),
    })
    .optional(),
  originalError: z
    .object({
      provider: SupportedProvidersSchema.optional(),
      status: z.number().optional(),
      message: z.string().optional(),
      type: z.string().optional(),
      raw: z.unknown().optional(),
    })
    .optional(),
});

/**
 * Type guard to check if an object is a ChatErrorResponse
 */
export function isChatErrorResponse(obj: unknown): obj is ChatErrorResponse {
  if (typeof obj !== "object" || obj === null) {
    return false;
  }
  const response = obj as ChatErrorResponse;
  return (
    typeof response.code === "string" &&
    Object.values(ChatErrorCode).includes(response.code as ChatErrorCode) &&
    typeof response.message === "string" &&
    typeof response.isRetryable === "boolean"
  );
}
