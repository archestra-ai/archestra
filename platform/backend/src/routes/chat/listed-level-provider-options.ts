/**
 * The reasoning-depth `providerOptions` for chat turns on Azure AI Foundry and
 * GitHub Copilot — the providers whose accepted levels come from a per-model
 * list rather than a rule over the model id (see
 * `isLevelListAnsweredThinkingEffortProvider`).
 *
 * The depth is sent as the closest level the model accepts, so a model that
 * takes only some of `low | medium | high` still gets the nearest depth instead
 * of a 400 (Copilot answers an unlisted level with `invalid_reasoning_effort`).
 *
 * Fragments, not whole objects: the caller spreads them into whatever its
 * `openai` / `openaiCompatible` keys already hold.
 */
import {
  closestAcceptedThinkingEffort,
  isLevelListAnsweredThinkingEffortProvider,
  type ThinkingEffort,
  type ThinkingEffortSetting,
} from "@archestra/shared";

type ListedLevelProviderOptions = {
  openai: { reasoningEffort: ThinkingEffort; forceReasoning?: true };
  openaiCompatible?: { reasoningEffort: ThinkingEffort };
};

/**
 * Returns undefined when nothing should be sent: no chosen depth, another
 * provider, or a model with no known `low | medium | high` level.
 */
export function buildListedLevelProviderOptions(params: {
  provider: string;
  thinkingEffort: ThinkingEffortSetting;
  supportedReasoningEfforts: readonly string[] | null | undefined;
  /** Whether this model's turns go over the Responses API. */
  usesResponsesApi: boolean;
}): ListedLevelProviderOptions | undefined {
  const { provider, thinkingEffort, supportedReasoningEfforts } = params;
  if (
    thinkingEffort === null ||
    !isLevelListAnsweredThinkingEffortProvider(provider)
  ) {
    return undefined;
  }

  const reasoningEffort = closestAcceptedThinkingEffort(
    thinkingEffort,
    supportedReasoningEfforts,
  );
  if (reasoningEffort === null) {
    return undefined;
  }

  // The SDK's Responses model sends `reasoning.effort` only for ids its
  // OpenAI-name heuristic calls reasoning models (o1/o3/o4-mini/gpt-5*); for
  // anything else it drops the effort with a warning. An Azure deployment is
  // named whatever the operator chose (`team-gpt`), and gpt-6 is not in the
  // heuristic, so the level list — which only lists levels for reasoning
  // models — is what vouches for forcing it. Chat Completions sends
  // `reasoning_effort` whatever the id, and forcing there would also switch
  // the system prompt to the `developer` role, which Copilot's Claude and
  // Gemini models do not take.
  const openai = params.usesResponsesApi
    ? { reasoningEffort, forceReasoning: true as const }
    : { reasoningEffort };

  // Azure's Chat Completions deployments (DeepSeek, gpt-oss, …) are built by
  // @ai-sdk/openai-compatible, which reads the fixed `openaiCompatible`
  // namespace. Copilot's chat models are built by @ai-sdk/openai and read
  // `openai` only.
  return provider === "azure"
    ? { openai, openaiCompatible: { reasoningEffort } }
    : { openai };
}
