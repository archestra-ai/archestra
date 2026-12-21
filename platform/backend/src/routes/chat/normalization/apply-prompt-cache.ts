import type { ModelMessage } from "ai";

// Anthropic-direct and Bedrock expose 1-hour cache TTL support on different
// model sets. Keep the match provider-specific so unsupported/newer Bedrock
// models fall back to the 5-minute default instead of sending an invalid ttl.
//
// Anthropic-direct: 1h TTL is broadly available across the 4.5+ generation.
const CLAUDE_45_AND_NEWER_ONE_HOUR_CACHE_MODEL =
  /claude-(?:sonnet|haiku|opus|fable)-(?:4-[5-9]|[5-9])(?!\d)/;
// Bedrock: per AWS docs only the 4.5 generation supports the 1h TTL; 4.6
// supports 5m only and *rejects* the whole request when sent ttl:"1h". Pinned
// to 4.5 so newer/unknown ids degrade safely to 5m. Widen this when AWS
// documents 1h support for a newer Bedrock model (e.g. 4.7+).
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
const CLAUDE_45_ONE_HOUR_CACHE_MODEL = /claude-(?:sonnet|haiku|opus)-4-5(?!\d)/;

// Bedrock supports explicit cache points for Claude, Nova Micro/Lite/Pro v1,
// and Nova 2. Unknown families remain unmarked because unsupported cache points
// can reject the request instead of simply disabling caching.
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
const BEDROCK_PROMPT_CACHE_MODEL = /claude|nova-(?:micro|lite|pro)-v1:|nova-2-/;

// OpenRouter honors explicit `cache_control` breakpoints only on Anthropic
// models; the other families it serves cache automatically.
// https://openrouter.ai/docs/guides/best-practices/prompt-caching
const OPENROUTER_PROMPT_CACHE_MODEL = /^anthropic\//;

// Per-provider cache-breakpoint marker, written into a message's
// `providerOptions`. Anthropic and Amazon Bedrock both require explicit
// breakpoints and both cap at 4 per request; only the providerOptions key and
// value shape differ:
//   - Anthropic: `{ anthropic: { cacheControl: { type: "ephemeral" } } }`
//   - Bedrock:   `{ bedrock:   { cachePoint:   { type: "default"   } } }`
//   - OpenRouter: `{ openaiCompatible: { cache_control: { type: "ephemeral" } } }`,
//     which @ai-sdk/openai-compatible spreads onto the wire message or part.
const CACHE_BREAKPOINTS = {
  anthropic: {
    key: "anthropic",
    field: "cacheControl",
    type: "ephemeral",
    oneHourCacheModel: CLAUDE_45_AND_NEWER_ONE_HOUR_CACHE_MODEL,
  },
  bedrock: {
    key: "bedrock",
    field: "cachePoint",
    type: "default",
    oneHourCacheModel: CLAUDE_45_ONE_HOUR_CACHE_MODEL,
    promptCacheModel: BEDROCK_PROMPT_CACHE_MODEL,
  },
  // 5-minute only: OpenRouter may serve a Claude model from Bedrock, which
  // rejects the 1h TTL on some models.
  openrouter: {
    key: "openaiCompatible",
    field: "cache_control",
    type: "ephemeral",
    oneHourCacheModel: null,
    promptCacheModel: OPENROUTER_PROMPT_CACHE_MODEL,
  },
} as const;

type CacheBreakpointConfig =
  (typeof CACHE_BREAKPOINTS)[keyof typeof CACHE_BREAKPOINTS] & {
    /**
     * Models that accept cache breakpoints at all. Absent means every model the
     * provider serves does (Anthropic-direct), so only Bedrock — which fronts
     * families that reject them outright — needs it.
     */
    promptCacheModel?: RegExp;
  };

// Matches bare ids ("claude-sonnet-4-5") and provider-specific ids
// ("us.anthropic.claude-opus-4-5-..."). Claude Sonnet/Opus 4
// ("claude-sonnet-4-20250514") and Claude 3.x are intentionally excluded by
// both provider-specific regexes.
// `(?!\d)` stops the minor-version digit from matching the leading digit of a
// dated id like "claude-sonnet-4-20250514" (Sonnet 4, not 4.5).
function supportsOneHourCache(
  config: CacheBreakpointConfig,
  model: string,
): boolean {
  return config.oneHourCacheModel?.test(model) ?? false;
}

// Anthropic and Bedrock both reject a request with more than 4 cache
// breakpoints. The AI SDK Anthropic provider drops the extra markers with only
// a warning, newest message first, so an over-budget rolling marker would
// silently disappear. Breakpoints already present on the messages count
// against this budget, so the markers added here must fit in the remaining
// budget.
const MAX_CACHE_BREAKPOINTS = 4;

/**
 * Whether a Bedrock model accepts explicit Converse `cachePoint` blocks. Shared
 * by every path that marks Bedrock cache points so they agree on the model set.
 */
export function supportsBedrockCachePoint(model: string): boolean {
  return BEDROCK_PROMPT_CACHE_MODEL.test(model);
}

/**
 * Adds provider cache breakpoints so the chat request's stable prefix is
 * prompt-cached across turns. Explicit breakpoints make the intended cache
 * boundary available to the provider, including models that also support
 * automatic caching.
 *
 * A breakpoint caches everything rendered before it — the prefix is
 * `tools → system → messages` — so placing the markers on messages also caches
 * the system prompt and tools. Up to three breakpoints are added, in priority
 * order when the budget runs short:
 *   - last message: a rolling breakpoint that extends the cached prefix to the
 *     most recent turn (each turn writes the new tail; the next turn reads it);
 *   - previous user turn (the last user message before the last assistant
 *     message): the previous request's rolling breakpoint. That turn's tool
 *     loop ran on raw tool results that replay strips, so its step entries
 *     never match again; this keeps the turn-start entry reachable however
 *     many blocks the tool loop added (providers look back only ~20 blocks);
 *   - first message: the stable prefix (tools + system + first turn) that never
 *     changes, so it stays a cache hit on every later turn.
 *
 * On providers that move a breakpoint each tool-loop step, one slot of the
 * budget stays free for that step marker.
 *
 * Messages that already carry a breakpoint for this provider are left
 * alone — their prefix is already cacheable and re-marking would waste budget.
 *
 * On models that support it the breakpoints use a 1-hour TTL; all of them
 * share the same TTL so there is no ordering constraint between them.
 *
 * No-op for providers other than Anthropic, Bedrock and OpenRouter (Anthropic
 * models only): OpenAI, Gemini, DeepSeek, etc. cache prefixes automatically
 * and reject or ignore explicit markers.
 */
export function applyPromptCacheBreakpoints(
  params: PromptCacheParams,
): ModelMessage[] {
  return markBreakpoints({ ...params, step: false });
}

type PromptCacheParams = {
  provider: string;
  /** Resolved model id; used to decide cache TTL. Absent → 5-minute default. */
  model?: string;
  messages: ModelMessage[];
  /**
   * For the `anthropic` provider, false means an Anthropic-compatible
   * third-party endpoint that rejects `cache_control` markers — skip
   * breakpoints entirely. Defaults to true (genuine Anthropic). Ignored for
   * other providers (Bedrock keys off its own provider entry).
   */
  anthropicNativeEndpoint?: boolean;
  /**
   * False keeps every marker at the 5-minute TTL: for requests that follow one
   * another within minutes, where each read refreshes the entry for free and a
   * 1-hour write (2x input, not 1.25x) buys nothing. Defaults to true.
   */
  oneHourTtl?: boolean;
};

/**
 * Whether a tool loop on this provider moves a breakpoint each step. Narrower
 * than {@link applyPromptCacheBreakpoints}, which also marks Bedrock; the
 * model filter still applies per step.
 */
export function usesStepPromptCache(params: {
  provider: string;
  anthropicNativeEndpoint: boolean;
}): boolean {
  switch (params.provider) {
    case "anthropic":
      return params.anthropicNativeEndpoint;
    case "openrouter":
      return true;
    default:
      return false;
  }
}

/**
 * Moves the rolling breakpoint to the newest message of one tool-loop step, so
 * the step reads the earlier tool calls and results from the cache instead of
 * paying the full input price for them again.
 *
 * Call it from a `prepareStep` hook on the messages that the step sends. The
 * SDK applies a `prepareStep` override to that step only, so the number of
 * markers does not increase: each request carries the markers of its initial
 * messages plus one on its own last message.
 *
 * Only the last message can get a marker. An earlier message can come before
 * a retained 1-hour marker (for example, a system note that a context-trim
 * retry prepends), and providers reject a 5-minute marker before a 1-hour one.
 *
 * The marker always uses the 5-minute TTL. The next step usually starts
 * within seconds, and a 5-minute write costs 1.25x the input price where a
 * 1-hour write costs 2x. When the next step starts more than 5 minutes later
 * (a slow tool or a delegated run), the entry expires first, so that step
 * writes the tool history again at 1.25x, which costs more than no marker.
 */
export function applyStepPromptCacheBreakpoint(
  params: PromptCacheParams,
): ModelMessage[] {
  const { messages } = params;
  const lastIndex = messages.length - 1;
  const marked = markBreakpoints({ ...params, step: true });
  if (lastIndex < 0 || marked[lastIndex] === messages[lastIndex]) {
    return messages;
  }
  return messages.map((message, index) =>
    index === lastIndex ? marked[lastIndex] : message,
  );
}

// === Internal helpers ===

/**
 * `step` marks one tool-loop step: 5m TTL and the full budget. Otherwise one
 * slot stays free for the step markers of providers that move one per step.
 */
function markBreakpoints(
  params: PromptCacheParams & { step: boolean },
): ModelMessage[] {
  const {
    provider,
    model,
    messages,
    anthropicNativeEndpoint = true,
    oneHourTtl = true,
    step,
  } = params;
  if (provider === "anthropic" && !anthropicNativeEndpoint) {
    return messages;
  }
  const config = (CACHE_BREAKPOINTS as Record<string, CacheBreakpointConfig>)[
    provider
  ];
  if (!config || messages.length === 0) {
    return messages;
  }

  // Fails closed on an unknown/absent model: a breakpoint the model cannot take
  // fails the whole request, while skipping one only forfeits a cache hit.
  if (config.promptCacheModel && !config.promptCacheModel.test(model ?? "")) {
    return messages;
  }

  const existingBreakpoints = messages.reduce(
    (total, message) => total + breakpointCount(message, config),
    0,
  );
  const reservedForSteps =
    !step && usesStepPromptCache({ provider, anthropicNativeEndpoint }) ? 1 : 0;
  let budget = MAX_CACHE_BREAKPOINTS - reservedForSteps - existingBreakpoints;
  if (budget <= 0) {
    return messages;
  }

  // Only opt into the 1h TTL when this request has no other breakpoints. A
  // pre-existing marker may use the 5m default, and Anthropic/Bedrock reject a
  // longer TTL placed after a shorter one. Staying uniformly 5m when any marker
  // pre-exists keeps ordering valid.
  const useOneHour =
    !step &&
    oneHourTtl &&
    !!model &&
    supportsOneHourCache(config, model) &&
    existingBreakpoints === 0;
  const markerValue = useOneHour
    ? { type: config.type, ttl: "1h" }
    : { type: config.type };

  const lastIndex = messages.length - 1;
  const candidates = [
    ...new Set([lastIndex, previousUserTurnIndex(messages), 0]),
  ].filter((index) => index >= 0);

  const markedMessages = new Map<number, ModelMessage>();
  for (const index of candidates) {
    if (budget <= 0) break;
    // Already cacheable via its own marker — don't spend budget re-marking it.
    if (breakpointCount(messages[index], config) > 0) continue;
    // Bedrock turns a message-level cachePoint into a standalone content block
    // appended after the message's parts. When that message carries a document,
    // Bedrock rejects the trailing cachePoint with
    // `messages.N.content.M.type: Field required` (Anthropic-on-Bedrock can't
    // place a standalone cachePoint after a document). Skip the breakpoint for
    // such messages; the breakpoint budget is spent on other candidates.
    if (config.key === "bedrock" && hasDocumentPart(messages[index])) continue;
    const marked = withCacheBreakpoint(messages[index], config, markerValue);
    if (!marked) continue;
    markedMessages.set(index, marked);
    budget--;
  }

  if (markedMessages.size === 0) {
    return messages;
  }

  return messages.map((message, index) => markedMessages.get(index) ?? message);
}

// Counts cache breakpoints a message already contributes for this provider: one
// per content part that carries the marker, plus the message-level marker. May
// slightly over-count (a message-level marker only takes effect on the last
// part when that part has none), which is the safe direction — over-counting
// makes us add fewer breakpoints, never more than the cap allows.
function breakpointCount(
  message: ModelMessage,
  config: CacheBreakpointConfig,
): number {
  let count = hasCacheBreakpoint(message.providerOptions, config) ? 1 : 0;
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      // Not every content part type declares `providerOptions`; read it
      // structurally rather than narrowing the wide part union.
      const partProviderOptions = (part as { providerOptions?: unknown })
        .providerOptions;
      if (hasCacheBreakpoint(partProviderOptions, config)) {
        count++;
      }
    }
  }
  return count;
}

// The last user message before the last assistant message, or -1.
function previousUserTurnIndex(messages: ModelMessage[]): number {
  const lastAssistant = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  return messages
    .slice(0, Math.max(lastAssistant, 0))
    .findLastIndex((message) => message.role === "user");
}

// True when a message carries a document file part — a non-image `file` part.
// Images are excluded: Bedrock accepts a trailing cachePoint after an image
// block, but not after a document.
function hasDocumentPart(message: ModelMessage): boolean {
  if (!Array.isArray(message.content)) {
    return false;
  }
  return message.content.some((part) => {
    const filePart = part as { type?: string; mediaType?: unknown };
    return (
      filePart.type === "file" &&
      typeof filePart.mediaType === "string" &&
      !filePart.mediaType.startsWith("image/")
    );
  });
}

function hasCacheBreakpoint(
  providerOptions: unknown,
  config: CacheBreakpointConfig,
): boolean {
  const providerEntry = (
    providerOptions as Record<string, Record<string, unknown>> | undefined
  )?.[config.key];
  return Boolean(providerEntry?.[config.field]);
}

/** Null when the message has no place where the provider carries a marker. */
function withCacheBreakpoint(
  message: ModelMessage,
  config: CacheBreakpointConfig,
  markerValue: { type: string; ttl?: string },
): ModelMessage | null {
  return config.key === "openaiCompatible"
    ? withOpenAICompatibleCacheBreakpoint(message, config, markerValue)
    : withMarker(message, config, markerValue);
}

// @ai-sdk/openai-compatible reads system and assistant markers from the
// message, but user and tool markers only from content parts (a single-text
// user message is flattened to a string that carries its part's marker).
function withOpenAICompatibleCacheBreakpoint(
  message: ModelMessage,
  config: CacheBreakpointConfig,
  markerValue: { type: string; ttl?: string },
): ModelMessage | null {
  switch (message.role) {
    case "system":
      return withMarker(message, config, markerValue);
    case "assistant": {
      // Text is the only assistant content the marker can attach to.
      const hasText =
        typeof message.content === "string"
          ? message.content.length > 0
          : message.content.some(
              (part) => part.type === "text" && part.text.length > 0,
            );
      return hasText ? withMarker(message, config, markerValue) : null;
    }
    case "user": {
      const parts =
        typeof message.content === "string"
          ? [{ type: "text" as const, text: message.content }]
          : message.content;
      const index = parts.findLastIndex((part) => part.type === "text");
      if (index < 0) return null;
      return {
        ...message,
        content: parts.map((part, i) =>
          i === index ? withMarker(part, config, markerValue) : part,
        ),
      };
    }
    case "tool": {
      const index = message.content.findLastIndex(
        (part) => part.type === "tool-result",
      );
      if (index < 0) return null;
      return {
        ...message,
        content: message.content.map((part, i) =>
          i === index && part.type === "tool-result"
            ? withMarker(part, config, markerValue)
            : part,
        ),
      };
    }
  }
}

function withMarker<T extends { providerOptions?: unknown }>(
  target: T,
  config: CacheBreakpointConfig,
  markerValue: { type: string; ttl?: string },
): T {
  const providerOptions = (target.providerOptions ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const providerEntry = providerOptions[config.key] ?? {};
  return {
    ...target,
    providerOptions: {
      ...providerOptions,
      [config.key]: { ...providerEntry, [config.field]: markerValue },
    },
  };
}
