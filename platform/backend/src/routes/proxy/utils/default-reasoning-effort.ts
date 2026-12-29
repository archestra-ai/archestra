import type {
  ReasoningEffortLevel,
  SupportedProviderDiscriminator,
} from "@archestra/shared/model-constants";
import { bedrockConverseReasoning } from "../adapters/bedrock-openai-translator";
import { openaiEffortToGeminiThinkingConfig } from "../adapters/gemini-openai-translator";

/**
 * A model's default reasoning effort, written into a generation request whose
 * caller chose no reasoning of their own.
 *
 * `clientRequest` is the body as the client sent it, before any translation:
 * a reasoning setting there wins, whatever it is (`none` included), so the
 * default only fills a gap. `request` is the body about to go upstream, in the
 * route's own wire format, and the default is written in that format:
 *
 * - Chat Completions: `reasoning_effort` (OpenRouter: `reasoning.effort`)
 * - Responses: `reasoning.effort`
 * - Anthropic Messages: `output_config.effort`
 * - Gemini: `generationConfig.thinkingConfig`, mapped as the Unified Model
 *   API's Gemini translation maps `reasoning_effort`
 * - Bedrock Converse: the model family's `additionalModelRequestFields`, by the
 *   rules of the Unified Model API's Bedrock translation
 * - Ollama's native `/api/chat`: `think`, off for `none` and on otherwise
 *
 * The request is returned unchanged when the model does not take the level
 * (`acceptedEfforts`, from `ModelModel.defaultReasoningEffortLevels`), when the
 * wire carries no reasoning setting, or when the rest of the request rules the
 * level out (a Bedrock Claude budget with a `temperature`, say): a default
 * never turns a request the provider would accept into one it refuses.
 */
export function withDefaultReasoningEffort<T>(params: {
  interactionType: SupportedProviderDiscriminator;
  clientRequest: unknown;
  request: T;
  modelId: string;
  effort: ReasoningEffortLevel | undefined;
  acceptedEfforts: readonly ReasoningEffortLevel[];
}): T {
  const { interactionType, request, modelId, effort } = params;
  if (
    effort === undefined ||
    !params.acceptedEfforts.includes(effort) ||
    !isRecord(request) ||
    choosesReasoning(params.clientRequest)
  ) {
    return request;
  }
  return (writeEffort({ interactionType, body: request, modelId, effort }) ??
    request) as T;
}

// ===== Internal =====

/** Chat Completions surfaces that have no reasoning setting to write. */
const NO_REASONING_CHAT_PROVIDERS = new Set([
  "archestra",
  "microsoft-365-copilot",
]);

function writeEffort(params: {
  interactionType: SupportedProviderDiscriminator;
  body: Record<string, unknown>;
  modelId: string;
  effort: ReasoningEffortLevel;
}): Record<string, unknown> | undefined {
  const { interactionType, body, modelId, effort } = params;
  const separator = interactionType.indexOf(":");
  const provider = interactionType.slice(0, separator);
  const endpoint = interactionType.slice(separator + 1);

  if (endpoint === "chatCompletions") {
    if (NO_REASONING_CHAT_PROVIDERS.has(provider)) return undefined;
    return provider === "openrouter"
      ? { ...body, reasoning: { ...asRecord(body.reasoning), effort } }
      : { ...body, reasoning_effort: effort };
  }
  if (endpoint === "responses") {
    return { ...body, reasoning: { ...asRecord(body.reasoning), effort } };
  }
  switch (interactionType) {
    case "anthropic:messages":
      return {
        ...body,
        output_config: { ...asRecord(body.output_config), effort },
      };
    case "gemini:generateContent":
      return withGeminiThinking({ body, modelId, effort });
    case "bedrock:converse":
      return withBedrockReasoning({ body, modelId, effort });
    case "ollama-native:chat":
      return { ...body, think: effort !== "none" };
    default:
      return undefined;
  }
}

function withGeminiThinking(params: {
  body: Record<string, unknown>;
  modelId: string;
  effort: ReasoningEffortLevel;
}): Record<string, unknown> | undefined {
  const { body, modelId, effort } = params;
  let level: Record<string, unknown> | undefined;
  try {
    level = openaiEffortToGeminiThinkingConfig(modelId, effort);
  } catch {
    return undefined;
  }
  if (!level) return undefined;
  const generationConfig = asRecord(body.generationConfig);
  const thinkingConfig = { ...asRecord(generationConfig.thinkingConfig) };
  // A client may ask for thought summaries without a level (Archestra's chat
  // does on the models that think by default). Summaries of no thinking are an
  // error, so they go when the default turns thinking off or to its minimum.
  if (level.thinkingBudget === 0 || level.thinkingLevel === "minimal") {
    delete thinkingConfig.includeThoughts;
  }
  return {
    ...body,
    generationConfig: {
      ...generationConfig,
      thinkingConfig: { ...thinkingConfig, ...level },
    },
  };
}

function withBedrockReasoning(params: {
  body: Record<string, unknown>;
  modelId: string;
  effort: ReasoningEffortLevel;
}): Record<string, unknown> | undefined {
  const { body, modelId, effort } = params;
  const inferenceConfig = asRecord(body.inferenceConfig);
  const toolChoice = asRecord(asRecord(body.toolConfig).toolChoice);
  const reasoning = bedrockConverseReasoning({
    modelId,
    effort,
    temperatureSet: inferenceConfig.temperature != null,
    topPSet: inferenceConfig.topP != null,
    outputCap:
      typeof inferenceConfig.maxTokens === "number"
        ? inferenceConfig.maxTokens
        : undefined,
    forcesToolUse: "any" in toolChoice || "tool" in toolChoice,
    continuesToolUseTurn: continuesConverseToolUseTurn(body.messages),
  });
  if (!reasoning || "refusal" in reasoning) return undefined;
  return {
    ...body,
    additionalModelRequestFields: {
      ...asRecord(body.additionalModelRequestFields),
      ...reasoning.fields,
    },
    ...(reasoning.maxTokens !== undefined
      ? {
          inferenceConfig: {
            ...inferenceConfig,
            maxTokens: reasoning.maxTokens,
          },
        }
      : {}),
  };
}

/** Converse returns tool results in a user message. */
function continuesConverseToolUseTurn(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  const last = asRecord(messages.at(-1));
  return (
    last.role === "user" &&
    Array.isArray(last.content) &&
    last.content.some((block) => isRecord(block) && "toolResult" in block)
  );
}

/**
 * Whether a client body sets reasoning in any provider's dialect. Fields that
 * only shape how reasoning is shown (`reasoning.summary`, Gemini's
 * `includeThoughts`, Anthropic's adaptive `thinking` with a `display`) leave
 * the depth to the default.
 */
function choosesReasoning(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (body.reasoning_effort != null || body.reasoningEffort != null) {
    return true;
  }
  const reasoning = asRecord(body.reasoning);
  if (
    reasoning.effort != null ||
    reasoning.max_tokens != null ||
    reasoning.enabled != null
  ) {
    return true;
  }
  if (asRecord(body.output_config).effort != null) return true;
  const thinking = asRecord(body.thinking);
  if (Object.keys(thinking).length > 0 && thinking.type !== "adaptive") {
    return true;
  }
  if ("think" in body || isRecord(body.reasoningConfig)) return true;
  const generationConfig = asRecord(
    body.generationConfig ?? body.generation_config,
  );
  const thinkingConfig = asRecord(
    generationConfig.thinkingConfig ?? generationConfig.thinking_config,
  );
  if (
    ["thinkingLevel", "thinkingBudget", "thinking_level", "thinking_budget"]
      .map((key) => thinkingConfig[key])
      .some((value) => value != null)
  ) {
    return true;
  }
  return choosesReasoning(body.additionalModelRequestFields);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
