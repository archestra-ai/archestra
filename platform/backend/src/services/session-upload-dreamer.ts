import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  minerParts,
  minerPrompt,
  parseMinerAnswer,
  pipelineVersion,
  readClaudeCodeSession,
  sessionPieces,
  systemPrompt,
} from "@archestra/dreamer-rs";
import { createDirectLLMModel } from "@/clients/llm-client";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import CodingSessionModel from "@/models/coding-session";
import { dreamerEvidence } from "@/models/dreamer-evidence";
import { dreamerGenerateText } from "@/services/dreamer-llm";
import {
  coreThresholds,
  resolveDreamerModel,
} from "@/services/dreamer-settings";
import type { DreamerProblem, DreamerTask } from "@/types/dreamer";
import type {
  CodingSessionMinerState,
  CodingSessionPieceState,
} from "@/types/session-upload";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";

/**
 * The Miner: the dreamer's review of an uploaded coding session, with the
 * Miner's model of the dreamer settings. A dreamer run calls it for each
 * session it takes, before it groups the records. The session is cut at its
 * compactions, and each piece is reviewed as a session of its own. It reviews
 * only the prompts that the last review did not, and publishes each piece's
 * record through the evidence boundary (`dreamerEvidence`), where the dreamer
 * job reads records. A piece the Miner finds private is retracted, with any
 * record it had; a tombstoned piece, or one with no valid day, is never sent
 * to the model. A piece that is no longer in the session (it was cut at other
 * compactions) loses its record. Prompts and answers are never logged.
 */
export async function mineSession(params: {
  codingSessionId: string;
  ask: MinerAsk;
  signal: AbortSignal;
}): Promise<void> {
  await review(params);
}

// === internal ===

/** One model call; the CLI allows 15 minutes for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
/** Calls for one part: an answer with no JSON is asked once more. */
const ATTEMPTS = 2;
/** The characters of the first prompt that name a session with no title. */
const TITLE_CHARS = 120;

const gunzipAsync = promisify(gunzip);

/** One call to the Miner's model: `resolveMiner` makes it. */
export type MinerAsk = (params: {
  prompt: string;
  signal: AbortSignal;
}) => Promise<string>;
type Ask = MinerAsk;

/** The core's `Session`, as far as this module reads it. */
type CoreSession = {
  id: string;
  title: string;
  end: string | null;
  prompts: number;
  events: Array<{ role: string; text: string }>;
};

/** The core's `Record`, as far as this module reads it. */
type CoreRecord = {
  tasks: Array<{ id: string; did: string; skill: string; steps: string }>;
  problems: Array<{
    id: string;
    what: string;
    quote: string;
    skill: string;
    needed: string;
  }>;
};

type Part = { done: number; upto: number };

async function review(params: {
  codingSessionId: string;
  ask: Ask;
  signal: AbortSignal;
}): Promise<void> {
  // The session's transcript: `<session id>.jsonl`.
  const row = await CodingSessionModel.findForMining(params.codingSessionId);
  if (!row) return;

  const file = await gunzipAsync(row.gzip);
  const pieces = JSON.parse(
    sessionPieces(readClaudeCodeSession(row.sessionId, file)),
  ) as CoreSession[];
  const state: CodingSessionMinerState = {
    minerVersion: pipelineVersion(),
    pieces: { ...row.minerState?.pieces },
  };
  const thresholds = JSON.stringify(await coreThresholds(row.organizationId));
  for (const piece of pieces) {
    const before = state.pieces[piece.id];
    // A piece the Miner found private is never reviewed again.
    if (before?.skipped) continue;
    // The record's day; checked before the model is paid for the piece.
    const day = dayOf(piece);
    if (day === null) continue;
    const pieceJson = JSON.stringify(piece);
    const reviewed = before?.reviewedPrompts ?? 0;
    const parts = (JSON.parse(minerParts(pieceJson, thresholds)) as Part[])
      .filter((part) => part.upto > reviewed)
      .map((part) => ({
        done: Math.max(part.done, reviewed),
        upto: part.upto,
      }));
    if (parts.length === 0) continue;
    const ref = {
      organizationId: row.organizationId,
      userId: row.userId,
      pieceKey: piece.id,
    };
    const read = await dreamerEvidence.read(ref);
    if (read.tombstoned) continue;

    const after = await reviewPiece({
      ask: params.ask,
      pieceJson,
      parts,
      before,
      signal: params.signal,
    });
    if (after.skipped) {
      await dreamerEvidence.retract({ ...ref, reason: "skipped" });
    } else if (after.record) {
      const done = after.record as Partial<CoreRecord>;
      const outcome = await dreamerEvidence.publish({
        piece: ref,
        version: read.version,
        record: {
          repo: row.repo,
          project: row.project,
          day,
          title: titleOf(piece),
          promptsReviewed: piece.prompts,
          minerVersion: pipelineVersion(),
          tasks: (done.tasks ?? []).map(toTask),
          problems: (done.problems ?? []).map(toProblem),
        },
      });
      // Retracted or changed meanwhile: the review is dropped, and a piece
      // still there is reviewed again next time.
      if (outcome === "tombstoned" || outcome === "stale") continue;
    }
    // Saved after each piece: a retry goes on from the next one.
    state.pieces[piece.id] = after;
    await CodingSessionModel.saveMinerState({
      id: row.id,
      minerState: state,
    });
  }

  const vanished = await dreamerEvidence.vanishedPieces({
    organizationId: row.organizationId,
    userId: row.userId,
    sessionId: row.sessionId,
    keep: pieces.map((piece) => piece.id),
  });
  if (vanished.length === 0) return;
  // The state first: a stop in between leaves a record the next review
  // finds again, never a state whose record is gone (which reads as deleted
  // by its person).
  for (const { pieceKey } of vanished) {
    if (!state.pieces[pieceKey]?.skipped) delete state.pieces[pieceKey];
  }
  await CodingSessionModel.saveMinerState({ id: row.id, minerState: state });
  await dreamerEvidence.supersede(vanished);
}

/** The Miner's review of one piece, part by part, from its last record. */
async function reviewPiece(params: {
  ask: Ask;
  pieceJson: string;
  parts: Part[];
  before: CodingSessionPieceState | undefined;
  signal: AbortSignal;
}): Promise<CodingSessionPieceState> {
  const reviewedPrompts = params.parts[params.parts.length - 1].upto;
  let record = params.before?.record
    ? JSON.stringify(params.before.record)
    : undefined;
  for (const part of params.parts) {
    const prompt = minerPrompt(params.pieceJson, JSON.stringify(part), record);
    const outcome = await answer({
      ask: params.ask,
      prompt,
      record,
      signal: params.signal,
    });
    if ("skip" in outcome) {
      return { reviewedPrompts, record: null, skipped: String(outcome.skip) };
    }
    record = JSON.stringify(outcome.record);
  }
  return {
    reviewedPrompts,
    record: JSON.parse(record ?? "{}"),
    skipped: null,
  };
}

/** The Miner's answer to one part; an answer with no JSON is asked once more. */
async function answer(params: {
  ask: Ask;
  prompt: string;
  record: string | undefined;
  signal: AbortSignal;
}): Promise<{ record: unknown } | { skip: unknown }> {
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const text = await params.ask({
      prompt: params.prompt,
      signal: params.signal,
    });
    try {
      return JSON.parse(parseMinerAnswer(text, params.record));
    } catch (error) {
      failure = error;
    }
  }
  throw new Error("The model's answer held no JSON object", {
    cause: failure,
  });
}

/** The day the piece ended, `YYYY-MM-DD`; null when it has none that is a date. */
function dayOf(piece: CoreSession): string | null {
  const day = (piece.end ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day)
    ? day
    : null;
}

function titleOf(session: CoreSession): string {
  if (session.title) return session.title;
  const first = session.events.find(({ role }) => role === "user");
  return [...(first?.text ?? "")].slice(0, TITLE_CHARS).join("");
}

function toTask(task: CoreRecord["tasks"][number]): DreamerTask {
  return {
    id: task.id,
    did: task.did,
    skill: task.skill || null,
    steps: task.steps,
  };
}

function toProblem(problem: CoreRecord["problems"][number]): DreamerProblem {
  return {
    id: problem.id,
    what: problem.what,
    quote: problem.quote || null,
    skill: problem.skill || null,
    needed: problem.needed || null,
  };
}

/**
 * A model call with the Miner's LLM key and model of the dreamer settings
 * (else the organization's defaults), as the dreamer job makes its own calls
 * (`resolveModel` in services/dreamer-job.ts). Throws `MinerModelError` when
 * there is none.
 */
export async function resolveMiner(organizationId: string): Promise<MinerAsk> {
  const chosen = await resolveDreamerModel(organizationId, "miner");
  if (!chosen) throw new MinerModelError(NO_MODEL);
  const { keyId, model } = chosen;
  const resolved = await resolveApiKeyFromChatApiKey(keyId);
  if (!resolved) throw new MinerModelError(NO_MODEL);
  const llm = createDirectLLMModel({
    provider: resolved.provider,
    apiKey: resolved.apiKey ?? undefined,
    modelName: model.modelId,
    baseUrl: resolved.baseUrl,
    chatApiKeyId: keyId,
    vertexAiSettings: resolved.vertexAiSettings,
  });
  const maxOutputTokens = defaultMaxOutputTokens(
    resolved.provider,
    await resolveModelOutputBudget({
      provider: resolved.provider,
      modelName: model.modelId,
      chatApiKeyId: keyId,
    }),
  );
  const system = systemPrompt();
  return ({ prompt, signal }) =>
    dreamerGenerateText({
      source: "dreamer:miner",
      provider: resolved.provider,
      model: llm,
      modelName: model.modelId,
      system,
      prompt,
      maxOutputTokens,
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
}

/** The Miner has no model to call: its message is for people. */
export class MinerModelError extends Error {}

const NO_MODEL =
  "The dreamer needs the organization's default LLM API key and default model to review uploaded sessions.";
