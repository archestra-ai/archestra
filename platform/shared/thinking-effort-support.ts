import { getBedrockReasoningFamily } from "./bedrock-models";
import { supportsGeminiThinkingEffort } from "./gemini-models";
import {
  anthropicSupportsThinkingEffort,
  type SupportedProvider,
} from "./model-constants";
import { supportsOpenAiThinkingEffort } from "./openai-models";
import { THINKING_EFFORTS, type ThinkingEffort } from "./thinking-effort";

/**
 * Whether a chosen reasoning depth reaches the provider for this model, and so
 * whether the composer should offer the control at all.
 *
 * Both halves matter. The provider decides which vocabulary the request speaks;
 * the model decides whether it takes a depth at all. `openai` in particular is
 * a protocol, not a vendor — the same credential serves Fireworks, DeepSeek and
 * Cerebras catalogs — so the model id has to be checked even once the provider
 * matches.
 *
 * Self-hosted providers and OpenRouter are the exception to "the id decides":
 * neither has a catalog a rule can be written against. They are answered from
 * `supportsReasoningEffort` on the row instead, which carries what the serving
 * backend, the provider's own catalog or the registry said — see
 * {@link modelSupportsThinkingEffort}.
 *
 * Lives apart from `thinking-effort.ts` so that file stays provider-neutral and
 * the per-provider catalog modules can keep importing the vocabulary from it.
 */
export function supportsThinkingEffort(
  provider: string,
  modelId: string,
): boolean {
  switch (provider) {
    case "gemini":
      return supportsGeminiThinkingEffort(modelId);
    case "openai":
      return supportsOpenAiThinkingEffort(modelId);
    case "bedrock":
      return getBedrockReasoningFamily(modelId) !== null;
    case "anthropic":
      return anthropicSupportsThinkingEffort(modelId);
    default:
      // Azure and GitHub Copilot are answered from the model's level list
      // instead (see {@link modelSupportsThinkingEffort}): the id alone cannot
      // decide them. Every other provider has no reasoning dialect wired
      // through the chat route yet.
      return false;
  }
}

/**
 * The composer's verdict for one model row: the id-based rules above, plus the
 * providers that carry the answer on the row.
 *
 * `supportsReasoningEffort` is tri-state and only `true` opens the control. A
 * null means no source claimed the model reasons, and the false there is worth
 * more than the control: on a self-hosted server an unwanted depth is not a
 * cosmetic extra field — Ollama rejects `think` outright on a model that cannot
 * think, so a wrong `true` would turn every send into an error while a wrong
 * null only leaves the composer as it is today.
 *
 * `ollama-native` is excluded on purpose even when the row says the model
 * thinks. Its wire field is a boolean, so Low, Medium and High would all send
 * `think: true` — three options that produce one behavior. Thinking is turned
 * on and off per model on the Models page for that provider instead.
 */
export function modelSupportsThinkingEffort(model: {
  provider: string;
  modelId: string;
  supportsReasoningEffort?: boolean | null;
  supportedReasoningEfforts?: readonly string[] | null;
}): boolean {
  const { provider, modelId, supportsReasoningEffort } = model;
  if (isLevelListAnsweredThinkingEffortProvider(provider)) {
    return (
      closestAcceptedThinkingEffort(
        "medium",
        model.supportedReasoningEfforts,
      ) !== null
    );
  }
  if (isRowAnsweredThinkingEffortProvider(provider)) {
    return supportsReasoningEffort === true;
  }
  return supportsThinkingEffort(provider, modelId);
}

/**
 * Self-hosted providers whose depth the chat route sends as OpenAI's
 * `reasoning_effort` on `/v1/chat/completions` — vLLM turns it into the chat
 * template's thinking switch, Ollama into its `think` field.
 *
 * Listed explicitly rather than derived from the keyless-provider set they
 * currently match, so a future self-hosted provider does not silently inherit
 * a wire field its server has never seen.
 *
 * Distinct from {@link isRowAnsweredThinkingEffortProvider}: this one decides
 * the wire field, that one decides who may be asked. OpenRouter is in the
 * second set but not this one — it takes its own `reasoning` object instead.
 */
const THINKING_EFFORT_SELF_HOSTED_PROVIDERS = new Set<SupportedProvider>([
  "ollama",
  "vllm",
]);

export function isThinkingEffortSelfHostedProvider(provider: string): boolean {
  return THINKING_EFFORT_SELF_HOSTED_PROVIDERS.has(
    provider as SupportedProvider,
  );
}

/**
 * Providers whose reasoning support no id-based rule can decide, so the model
 * row answers instead.
 *
 * Self-hosted servers qualify because an operator names a model whatever they
 * like (`--served-model-name`, an Ollama tag, a fine-tune). OpenRouter
 * qualifies for the opposite reason: it resells hundreds of models from every
 * vendor under `vendor/model` ids that turn over constantly, so the vendor
 * catalogs the other branches consult say nothing about what it serves today.
 * Its `/models` response reports `reasoning` in `supported_parameters` per
 * model, which is what lands on the row — a first-party answer that stays
 * current without shipping a new rule for every model it adds.
 */
const ROW_ANSWERED_THINKING_EFFORT_PROVIDERS = new Set<SupportedProvider>([
  ...THINKING_EFFORT_SELF_HOSTED_PROVIDERS,
  "openrouter",
]);

function isRowAnsweredThinkingEffortProvider(provider: string): boolean {
  return ROW_ANSWERED_THINKING_EFFORT_PROVIDERS.has(
    provider as SupportedProvider,
  );
}

/**
 * Providers that open the control only on the levels the model is known to
 * accept — the `supportedReasoningEfforts` the backend resolves per model —
 * and whose chat turns send the closest of those levels.
 *
 * - `azure`: a deployment is named whatever the operator chose, so the id says
 *   nothing. The level list comes from the deployment's backing model (an
 *   OpenAI reasoning model takes `low | medium | high`). Foundry's other
 *   families each take their own subset — DeepSeek-V4.1-Flash rejects
 *   `medium` — so a flag that only says "this model reasons" is not enough.
 * - `github-copilot`: Copilot's catalog publishes `supports.reasoning_effort`
 *   per model and answers any level it does not list with
 *   `400 invalid_reasoning_effort`.
 */
const LEVEL_LIST_ANSWERED_THINKING_EFFORT_PROVIDERS =
  new Set<SupportedProvider>(["azure", "github-copilot"]);

export function isLevelListAnsweredThinkingEffortProvider(
  provider: string,
): boolean {
  return LEVEL_LIST_ANSWERED_THINKING_EFFORT_PROVIDERS.has(
    provider as SupportedProvider,
  );
}

/**
 * The level to send for a chosen depth, given the levels the model accepts:
 * the chosen one when accepted, otherwise the nearest accepted one (the
 * shallower on a tie, since it costs less). Null when the model accepts none
 * of `low | medium | high`, or its levels are unknown.
 *
 * Nearest rather than nothing because the composer offers all three depths on
 * every model it opens for; dropping an unaccepted pick would silently fall
 * back to the model's default, which may be further from what was asked.
 */
export function closestAcceptedThinkingEffort(
  requested: ThinkingEffort,
  accepted: readonly string[] | null | undefined,
): ThinkingEffort | null {
  if (!accepted) return null;
  const candidates = THINKING_EFFORTS.filter((level) =>
    accepted.includes(level),
  );
  if (candidates.length === 0) return null;
  const rank = (level: ThinkingEffort) => THINKING_EFFORTS.indexOf(level);
  return candidates.reduce((best, level) =>
    Math.abs(rank(level) - rank(requested)) <
    Math.abs(rank(best) - rank(requested))
      ? level
      : best,
  );
}
