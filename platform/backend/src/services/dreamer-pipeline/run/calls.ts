import type * as Wire from "@archestra/dreamer-rs/wire";
import type { DreamerRunStage } from "@archestra/shared/dreamer";
import logger from "@/logging";
import DreamerRunModel from "@/models/dreamer-run";
import {
  type DreamerModel,
  type DreamerSource,
  dreamerChatTurn,
  dreamerModel,
} from "../../dreamer-llm";
import { DreamerRunError, errorCode } from "../../dreamer-run-support";
import { resolveDreamerModel } from "../../dreamer-settings";
import type { RunContext } from "./context";

/**
 * Ask the call and apply the answer, counting every answer the provider was
 * paid for. An answer with no JSON object is asked once more; a second one
 * fails the run.
 */
export async function answer<T>(params: {
  run: RunContext;
  stage: DreamerRunStage;
  ask: Ask;
  call: Wire.Call;
  signal: AbortSignal;
  apply: (answer: string) => T;
}): Promise<T> {
  const { run, stage, ask, call, signal, apply } = params;
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    let turn: Awaited<ReturnType<Ask>>;
    // A worker that lost the run pays for no more calls.
    await DreamerRunModel.admit(run.lease);
    try {
      turn = await ask({ prompt: call.prompt, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new DreamerRunError(
        `The model call ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await DreamerRunModel.addCall({ ...run.lease, stage, usage: turn.usage });
    logger.debug(
      {
        runId: run.runId,
        callId: call.id,
        promptChars: call.prompt.system.length + call.prompt.user.length,
        answerChars: turn.text.length,
        ms: Date.now() - started,
      },
      "Dreamer model call",
    );
    try {
      return apply(turn.text);
    } catch (error) {
      const code = errorCode(error);
      if (code === NO_JSON && attempt === 1) {
        logger.info(
          { runId: run.runId, callId: call.id },
          "Dreamer: the answer held no JSON object; asking again",
        );
        continue;
      }
      throw new DreamerRunError(
        code === NO_JSON
          ? `The model answered ${call.id} twice with no JSON object`
          : `The dreamer core could not apply the answer to ${call.id} (${code ?? "unknown error"})`,
      );
    }
  }
}

/** One one-shot model call: the stage's instructions, then the call's data. */
export type Ask = (params: {
  prompt: Wire.Prompt;
  signal: AbortSignal;
}) => Promise<{ text: string; usage: Wire.WireUsage }>;

/**
 * The step's LLM key and model of the dreamer settings (the Grouper's falls
 * back to the run's), else the organization's defaults.
 */
export async function resolveModel(
  organizationId: string,
  step: "miner" | "grouper" | "run",
): Promise<DreamerModel & { keyId: string }> {
  const chosen = await resolveDreamerModel(organizationId, step);
  if (!chosen) throw new DreamerRunError(NO_MODEL);
  let model: DreamerModel | null;
  try {
    model = await dreamerModel({
      keyId: chosen.keyId,
      modelName: chosen.model.modelId,
    });
  } catch (error) {
    throw new DreamerRunError(
      error instanceof Error ? error.message : NO_MODEL,
    );
  }
  if (!model) throw new DreamerRunError(NO_MODEL);
  return { ...model, keyId: chosen.keyId };
}

/** Calls of a one-shot stage: its instructions are cached as the system prompt. */
export function askOf(model: DreamerModel, source: DreamerSource): Ask {
  // No temperature: the prototype ran `claude -p` with the model's default.
  return async ({ prompt, signal }) => {
    const turn = await dreamerChatTurn({
      ...model,
      source,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      cache: "system",
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return { text: turn.content, usage: turn.usage };
  };
}

// === internal ===

/** One call; the prototype allowed 900 s for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
const NO_JSON = "ARCHESTRA_DREAMER_NO_JSON";
const NO_MODEL =
  "Dreamer needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";
