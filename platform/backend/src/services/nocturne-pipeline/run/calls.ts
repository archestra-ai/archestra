import type * as Wire from "@archestra/nocturne-rs/wire";
import {
  type NocturneModel,
  type NocturneModelParams,
  type NocturneSource,
  nocturneChatTurn,
  nocturneModel,
} from "../../nocturne-llm";
import { NocturneRunError } from "../../nocturne-run-support";
import { resolveNocturneModel } from "../../nocturne-settings";

/** Model calls of a one-shot stage (the Miner's, the Grouper's) in flight at once. */
export const STAGE_CALL_CONCURRENCY = 20;

/** One one-shot model call: the stage's instructions, then the call's data. */
export type Ask = (params: {
  prompt: Wire.Prompt;
  signal: AbortSignal;
}) => Promise<{ text: string; finishReason?: string }>;

/**
 * The step's LLM key and model of the nocturne settings (the Grouper's falls
 * back to the run's), else the organization's defaults.
 */
export async function resolveModel(
  organizationId: string,
  step: "miner" | "grouper" | "run",
): Promise<NocturneModel & { keyId: string }> {
  const chosen = await resolveNocturneModel(organizationId, step);
  if (!chosen) throw new NocturneRunError(NO_MODEL);
  const model = await nocturneModel({
    keyId: chosen.keyId,
    modelName: chosen.model.modelId,
  }).catch((error) => {
    throw new NocturneRunError(
      error instanceof Error ? error.message : NO_MODEL,
    );
  });
  if (!model) throw new NocturneRunError(NO_MODEL);
  return { ...model, keyId: chosen.keyId };
}

/** Calls of a one-shot stage: its instructions are cached as the system prompt. */
export function askOf(
  model: NocturneModel,
  source: NocturneSource,
  run: NocturneModelParams["run"],
): Ask {
  // No temperature: the prototype ran `claude -p` with the model's default.
  return async ({ prompt, signal }) => {
    const turn = await nocturneChatTurn({
      ...model,
      source,
      run,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      cache: "system",
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return { text: turn.content, finishReason: turn.finishReason };
  };
}

// === internal ===

/** One call; the prototype allowed 900 s for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
const NO_MODEL =
  "Nocturne needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";
