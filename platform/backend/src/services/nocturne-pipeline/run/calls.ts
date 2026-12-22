import type * as Wire from "@archestra/nocturne-rs/wire";
import logger from "@/logging";
import {
  type NocturneModel,
  NocturneModelFailed,
  type NocturneModelParams,
  type NocturneSource,
  nocturneChatTurn,
  nocturneModel,
} from "../../nocturne-llm";
import { NocturneRunError, errorCode } from "../../nocturne-run-support";
import { resolveNocturneModel } from "../../nocturne-settings";
import type { RunContext } from "./context";

/**
 * Ask the call and apply the answer. An answer with no JSON object is asked
 * once more; a second one fails the run.
 */
export async function answer<T>(params: {
  run: RunContext;
  ask: Ask;
  call: Wire.Call;
  signal: AbortSignal;
  apply: (answer: string) => T;
}): Promise<T> {
  const { run, ask, call, signal, apply } = params;
  let firstRetryReason: "length" | "no_json" | null = null;
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    const turn = await ask({ prompt: call.prompt, signal }).catch((error) => {
      if (signal.aborted || !(error instanceof NocturneModelFailed))
        throw error;
      throw new NocturneRunError(
        `The model call ${call.id} failed: ${error.message}`,
      );
    });
    logger.debug(
      {
        runId: run.runId,
        callId: call.id,
        promptChars: call.prompt.system.length + call.prompt.user.length,
        answerChars: turn.text.length,
        finishReason: turn.finishReason,
        ms: Date.now() - started,
      },
      "Nocturne model call",
    );
    if (turn.finishReason === "length") {
      if (attempt === 1) {
        firstRetryReason = "length";
        logger.info(
          { runId: run.runId, callId: call.id },
          "Nocturne: the answer hit the output token limit; asking again",
        );
        continue;
      }
      throw new NocturneRunError(
        firstRetryReason === "length"
          ? `The model answered ${call.id} twice hitting the output token limit`
          : `The model answer to ${call.id} failed twice (first with no JSON object, then hitting the output token limit)`,
      );
    }
    try {
      return apply(turn.text);
    } catch (error) {
      const code = errorCode(error);
      if (code === NO_JSON && attempt === 1) {
        firstRetryReason = "no_json";
        logger.info(
          { runId: run.runId, callId: call.id },
          "Nocturne: the answer held no JSON object; asking again",
        );
        continue;
      }
      throw new NocturneRunError(
        code === NO_JSON
          ? firstRetryReason === "no_json"
            ? `The model answered ${call.id} twice with no JSON object`
            : `The model answer to ${call.id} failed twice (first hitting the output token limit, then with no JSON object)`
          : `The nocturne core could not apply the answer to ${call.id} (${code ?? "unknown error"})`,
      );
    }
  }
}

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
const NO_JSON = "ARCHESTRA_NOCTURNE_NO_JSON";
const NO_MODEL =
  "Nocturne needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";
