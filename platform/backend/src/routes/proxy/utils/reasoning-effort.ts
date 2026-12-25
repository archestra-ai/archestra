import type { SupportedProviderDiscriminator } from "@archestra/shared/model-constants";
import { DEFAULT_REASONING_EFFORT } from "@archestra/shared/statistics";

/**
 * The reasoning effort a generation request asks for, as recorded on
 * `interactions.reasoning_effort` and reported by the Usage explorer.
 *
 * Read from the request as sent upstream, so model routing and policy
 * overrides are already applied. Providers name the setting differently and
 * accept different levels, so the value is kept as the provider spelled it
 * (lower-cased), not mapped onto one scale:
 * - OpenAI Chat Completions and compatible APIs: `reasoning_effort`
 * - OpenAI Responses, OpenRouter: `reasoning.effort`
 * - Anthropic: `output_config.effort`
 * - Gemini: `generationConfig.thinkingConfig.thinkingLevel`
 * - Bedrock: any of the above inside `additionalModelRequestFields`, or
 *   `reasoningConfig.maxReasoningEffort` (Nova)
 *
 * Returns {@link DEFAULT_REASONING_EFFORT} for a generation request that sets
 * none (the model's own default applies), and null for calls that are not
 * generation requests (embeddings, images, audio), where effort does not
 * apply. Never inferred from tokens.
 */
export function extractReasoningEffort(
  providerType: SupportedProviderDiscriminator,
  request: unknown,
): string | null {
  const endpoint = providerType.slice(providerType.indexOf(":") + 1);
  if (!GENERATION_ENDPOINTS.has(endpoint) || !isRecord(request)) return null;
  const effort =
    effortIn(request) ??
    (isRecord(request.additionalModelRequestFields)
      ? effortIn(request.additionalModelRequestFields)
      : undefined);
  return effort ?? DEFAULT_REASONING_EFFORT;
}

// ===== Internal =====

const MAX_EFFORT_LENGTH = 32;

/** The endpoints (after the provider in a discriminator) that generate text. */
const GENERATION_ENDPOINTS = new Set([
  "chatCompletions",
  "responses",
  "messages",
  "generateContent",
  "converse",
  "invoke",
  "chat",
]);

const EFFORT_PATHS: readonly (readonly string[])[] = [
  ["reasoning_effort"],
  ["reasoningEffort"],
  ["reasoning", "effort"],
  ["output_config", "effort"],
  ["generationConfig", "thinkingConfig", "thinkingLevel"],
  ["generation_config", "thinking_config", "thinking_level"],
  ["reasoningConfig", "maxReasoningEffort"],
];

function effortIn(body: Record<string, unknown>): string | undefined {
  for (const path of EFFORT_PATHS) {
    let value: unknown = body;
    for (const key of path) value = isRecord(value) ? value[key] : undefined;
    if (typeof value !== "string") continue;
    const effort = value.trim().toLowerCase();
    if (effort) return effort.slice(0, MAX_EFFORT_LENGTH);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
