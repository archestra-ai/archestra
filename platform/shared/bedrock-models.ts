import type { ReasoningEffortLevel } from "./model-constants";

/**
 * How the Unified Model API's Bedrock translation sends an OpenAI
 * `reasoning_effort` over Converse. Each Bedrock model family takes reasoning
 * in its own `additionalModelRequestFields` dialect, so the family is decided
 * from the model id, and only for dialects AWS documents for Converse:
 *
 * - `nova`: Nova 2 Lite's `reasoningConfig.maxReasoningEffort`.
 *   https://docs.aws.amazon.com/nova/latest/nova2-userguide/extended-thinking.html
 * - `claude-adaptive`: Claude 4.6 and later, `thinking: {type: "adaptive"}`
 *   with `output_config.effort`.
 *   https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html
 * - `claude-budget`: older Claude models, which take only a thinking token
 *   budget, `thinking: {type: "enabled", budget_tokens}`.
 *   https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-extended-thinking.html
 * - `reasoning-effort`: models whose native request is OpenAI-shaped
 *   (gpt-oss) or whose card names it (GLM 5.3/5.4) take
 *   `additionalModelRequestFields.reasoning_effort`.
 *   https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-openai.html
 *
 * Null for every other model, including models that reason but whose card
 * names no Converse field for it (DeepSeek, Qwen, Kimi, MiniMax, GPT-5/6,
 * Grok, …) and opaque application inference profile ARNs: the translation
 * refuses an effort for those rather than guess a field or drop it.
 */
export type BedrockOpenAiReasoningDialect =
  | { kind: "nova"; efforts: ReasoningEffortLevel[] }
  | { kind: "claude-adaptive"; efforts: ReasoningEffortLevel[] }
  | { kind: "claude-budget"; efforts: ReasoningEffortLevel[] }
  | { kind: "reasoning-effort"; efforts: ReasoningEffortLevel[] };

export function bedrockOpenAiReasoningDialect(
  modelId: string,
): BedrockOpenAiReasoningDialect | null {
  const id = stripBedrockRegionPrefix(modelId);
  if (NOVA_REASONING_MODEL_RE.test(id)) {
    return { kind: "nova", efforts: ["low", "medium", "high"] };
  }
  if (CLAUDE_ADAPTIVE_MODEL_RE.test(id)) {
    // xhigh starts at Opus 4.7; the 4.6 models take max but not xhigh.
    return {
      kind: "claude-adaptive",
      efforts: CLAUDE_4_6_MODEL_RE.test(id)
        ? ["low", "medium", "high", "max"]
        : ["low", "medium", "high", "xhigh", "max"],
    };
  }
  if (CLAUDE_BUDGET_MODEL_RE.test(id)) {
    return { kind: "claude-budget", efforts: ["low", "medium", "high"] };
  }
  if (GPT_OSS_MODEL_RE.test(id)) {
    return { kind: "reasoning-effort", efforts: ["low", "medium", "high"] };
  }
  const glm = GLM_REASONING_EFFORTS[id];
  if (glm) return { kind: "reasoning-effort", efforts: [...glm] };
  return null;
}

/**
 * The OpenAI `reasoning_effort` levels the Unified Model API's Bedrock
 * translation maps for a model: the levels of its
 * {@link bedrockOpenAiReasoningDialect}, or none for a model without one. The
 * translation refuses any other level rather than drop it. `none` (send no
 * reasoning setting) is accepted everywhere and so is not listed.
 */
export function bedrockOpenAiReasoningEfforts(
  modelId: string,
): ReasoningEffortLevel[] {
  return [...(bedrockOpenAiReasoningDialect(modelId)?.efforts ?? [])];
}

/** Verified Converse reasoning dialects. Unknown models must not inherit Nova's dialect. */
export function getBedrockReasoningFamily(
  modelId: string,
): "nova" | "claude-adaptive" | null {
  // Foundation-model IDs and regional/global inference-profile IDs use the
  // same suffix. Opaque application-profile ARNs need model resolution first.
  const id = stripBedrockRegionPrefix(modelId);
  if (NOVA_REASONING_MODEL_RE.test(id)) return "nova";
  // AWS's adaptive-thinking model list. Older Claude models require a token
  // budget, and GPT's Converse contract is not the SDK's prefix heuristic.
  if (CLAUDE_ADAPTIVE_MODEL_RE.test(id)) return "claude-adaptive";
  return null;
}

// ===== Internal =====

function stripBedrockRegionPrefix(modelId: string): string {
  return modelId.replace(/^(?:us|us-gov|eu|apac|jp|au|ca|in|global)\./, "");
}

const NOVA_REASONING_MODEL_RE = /^amazon\.nova-2-lite-v1(?::\d+)?$/;

const CLAUDE_ADAPTIVE_MODEL_RE =
  /^anthropic\.claude-(?:opus-4-[678]|sonnet-4-6|(?:opus|sonnet)-5(?:-5)?|haiku-5-5|(?:fable|mythos)-5(?:-[12])?)(?:-v\d+(?::\d+)?)?$/;

const CLAUDE_4_6_MODEL_RE = /^anthropic\.claude-(?:opus|sonnet)-4-6(?:-|$)/;

// AWS's extended-thinking model list, plus Opus 4.1, whose card lists
// reasoning. These reject `type: "adaptive"`.
const CLAUDE_BUDGET_MODEL_RE =
  /^anthropic\.claude-(?:3-7-sonnet|(?:opus|sonnet)-4|opus-4-1|(?:sonnet|haiku|opus)-4-5)(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/;

const GPT_OSS_MODEL_RE =
  /^openai\.gpt-oss-(?:safeguard-)?(?:20b|120b)(?:-\d+:\d+)?$/;

// GLM levels differ per model: 5.4's card lists low, high and max only.
const GLM_REASONING_EFFORTS: Record<string, readonly ReasoningEffortLevel[]> = {
  "zai.glm-5.3": ["low", "medium", "high", "xhigh", "max"],
  "zai.glm-5.4": ["low", "high", "max"],
};
