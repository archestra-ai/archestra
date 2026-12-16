import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  minerPlan,
  minerPrompt,
  minerVersion,
  parseMinerAnswer,
  readClaudeCodeSession,
  sessionPieces,
  systemPrompt,
} from "@archestra/dreamer-rs";
import { createDirectLLMModel } from "@/clients/llm-client";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import CodingSessionModel from "@/models/coding-session";
import { type DreamerPiece, dreamerEvidence } from "@/models/dreamer-evidence";
import { dreamerChatTurn } from "@/services/dreamer-llm";
import {
  coreThresholds,
  resolveDreamerModel,
} from "@/services/dreamer-settings";
import type {
  DreamerEntryIdFloor,
  DreamerProblem,
  DreamerTask,
} from "@/types/dreamer";
import type {
  CodingSessionMinerCheckpoint,
  CodingSessionMinerState,
} from "@/types/session-upload";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";

/**
 * The Miner: the dreamer's review of an uploaded coding session, with the
 * Miner's model of the dreamer settings. A dreamer run calls it for each
 * session it takes, before it groups the records. The session is cut at its
 * compactions, and each piece is reviewed as a session of its own, from the
 * checkpoint of its last review (`minerPlan`): a piece that did not change
 * costs no call, one that grew is reviewed from where the last review
 * stopped, and one whose start changed, or that an older Miner reviewed, is
 * reviewed again from scratch, under ids its old record never gave. Each
 * piece's record is published through the evidence boundary
 * (`dreamerEvidence`), where the dreamer job reads records. A piece the
 * Miner finds private is retracted, with any record it had; a tombstoned
 * piece, or one with no valid day, is never sent to the model. A piece that
 * fell below the Miner's thresholds loses the record the Miner gave it, and
 * one no longer in the session (it was cut at other compactions) any record. Prompts and answers are
 * never logged.
 *
 * `succeeded` when a piece of the session has a record after the review,
 * else `skipped`.
 */
export async function mineSession(params: {
  codingSessionId: string;
  ask: MinerAsk;
  signal: AbortSignal;
}): Promise<MinerSessionOutcome> {
  return review(params);
}

export type MinerSessionOutcome = "succeeded" | "skipped";

/** One call to the Miner's model: `resolveMiner` makes it. */
export type MinerAsk = (params: {
  prompt: string;
  signal: AbortSignal;
}) => Promise<MinerAnswer>;

export type MinerAnswer = {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
};

// === internal ===

/** One model call; the CLI allows 15 minutes for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
/** Calls for one part: an answer with no JSON is asked once more. */
const ATTEMPTS = 2;
/** The characters of the first prompt that name a session with no title. */
const TITLE_CHARS = 120;

const gunzipAsync = promisify(gunzip);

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
  next_ids?: CoreNextIds;
};

type CoreNextIds = { task: number; problem: number };

type CorePart = { from: number; to: number };

/** `dreamer_core::MinerPlan`. */
type CoreMinerPlan =
  | { plan: "up_to_date" }
  | { plan: "too_short" }
  | {
      plan: "continue" | "fresh";
      part: CorePart;
      checkpoint: CodingSessionMinerCheckpoint;
    };

async function review(params: {
  codingSessionId: string;
  ask: MinerAsk;
  signal: AbortSignal;
}): Promise<MinerSessionOutcome> {
  // The session's transcript: `<session id>.jsonl`.
  const row = await CodingSessionModel.findForMining(params.codingSessionId);
  if (!row) return "skipped";

  const file = await gunzipAsync(row.gzip);
  const pieces = JSON.parse(
    sessionPieces(readClaudeCodeSession(row.sessionId, file)),
  ) as CoreSession[];
  const version = minerVersion();
  const state: CodingSessionMinerState = {
    minerVersion: version,
    pieces: { ...row.minerState?.pieces },
  };
  const save = () =>
    CodingSessionModel.saveMinerState({ id: row.id, minerState: state });
  const thresholds = JSON.stringify(await coreThresholds(row.organizationId));
  for (const piece of pieces) {
    const before = state.pieces[piece.id];
    // A piece the Miner found private is never reviewed again.
    if (before?.skipped) continue;
    // The record's day; checked before the model is paid for the piece.
    const day = dayOf(piece);
    if (day === null) continue;
    const ref: DreamerPiece = {
      organizationId: row.organizationId,
      userId: row.userId,
      pieceKey: piece.id,
    };
    const read = await dreamerEvidence.read(ref);
    if (read.tombstoned) continue;
    const pieceJson = JSON.stringify(piece);
    const plan = JSON.parse(
      minerPlan(
        pieceJson,
        thresholds,
        before?.checkpoint ? JSON.stringify(before.checkpoint) : undefined,
      ),
    ) as CoreMinerPlan;

    switch (plan.plan) {
      case "up_to_date":
        continue;
      case "too_short": {
        // Only a record the Miner wrote: one a person's CLI sent stays.
        if (!before?.record) continue;
        // The state first: a stop in between leaves a record the next
        // review supersedes again.
        delete state.pieces[piece.id];
        await save();
        await dreamerEvidence.supersede([ref]);
        continue;
      }
      case "continue":
      case "fresh": {
        const prev =
          plan.plan === "continue" && before?.record
            ? JSON.stringify(before.record)
            : undefined;
        const outcome = await answer({
          ask: params.ask,
          prompt: minerPrompt(pieceJson, JSON.stringify(plan.part), prev),
          prev,
          idFloor:
            plan.plan === "fresh"
              ? idFloorOf(before?.record, read.idFloor)
              : undefined,
          signal: params.signal,
        });
        if ("skip" in outcome) {
          await dreamerEvidence.retract({ ...ref, reason: "skipped" });
          state.pieces[piece.id] = {
            checkpoint: null,
            record: null,
            skipped: String(outcome.skip),
          };
        } else {
          const published = await dreamerEvidence.publish({
            piece: ref,
            version: read.version,
            record: {
              repo: row.repo,
              project: row.project,
              day,
              title: titleOf(piece),
              promptsReviewed: piece.prompts,
              minerVersion: version,
              tasks: outcome.record.tasks.map(toTask),
              problems: outcome.record.problems.map(toProblem),
              friction: frictionOf(piece),
            },
          });
          // Retracted or changed meanwhile: the review is dropped, and a
          // piece still there is reviewed again next time.
          if (published === "tombstoned" || published === "stale") continue;
          state.pieces[piece.id] = {
            checkpoint: plan.checkpoint,
            record: outcome.record,
            skipped: null,
          };
        }
        // Saved after each piece: a retry goes on from the next one.
        await save();
      }
    }
  }

  const vanished = await dreamerEvidence.vanishedPieces({
    organizationId: row.organizationId,
    userId: row.userId,
    sessionId: row.sessionId,
    keep: pieces.map((piece) => piece.id),
  });
  if (vanished.length > 0) {
    // The state first: a stop in between leaves a record the next review
    // finds again, never a state whose record is gone (which reads as
    // deleted by its person).
    for (const { pieceKey } of vanished) {
      if (!state.pieces[pieceKey]?.skipped) delete state.pieces[pieceKey];
    }
    await save();
    await dreamerEvidence.supersede(vanished);
  }
  const mined = pieces.some((piece) => state.pieces[piece.id]?.record);
  return mined ? "succeeded" : "skipped";
}

/**
 * The Miner's answer to one part; an answer with no JSON is asked once
 * more. `prev` is the record the part goes on from; `idFloor` the numbers a
 * fresh review's new ids start from.
 */
async function answer(params: {
  ask: MinerAsk;
  prompt: string;
  prev: string | undefined;
  idFloor: CoreNextIds | undefined;
  signal: AbortSignal;
}): Promise<{ record: CoreRecord } | { skip: unknown }> {
  const floor = params.idFloor ? JSON.stringify(params.idFloor) : undefined;
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { text } = await params.ask({
      prompt: params.prompt,
      signal: params.signal,
    });
    try {
      return JSON.parse(parseMinerAnswer(text, params.prev, floor));
    } catch (error) {
      failure = error;
    }
  }
  throw new Error("The model's answer held no JSON object", {
    cause: failure,
  });
}

/**
 * Past every id the piece's last record gave: its own next ids, and the
 * stored record's floor (which also counts ids links still name).
 */
function idFloorOf(
  record: unknown,
  stored: DreamerEntryIdFloor | null,
): CoreNextIds {
  const next = (record as Partial<CoreRecord> | null)?.next_ids;
  return {
    task: Math.max(next?.task ?? 0, stored?.t ?? 0),
    problem: Math.max(next?.problem ?? 0, stored?.p ?? 0),
  };
}

/** `tool_errors + 2 * interruptions` of the piece (`dreamer_core::PieceFriction`). */
function frictionOf(piece: CoreSession): number {
  let friction = 0;
  for (const { role } of piece.events) {
    if (role === "error") friction += 1;
    else if (role === "interrupted") friction += 2;
  }
  return friction;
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
  return async ({ prompt, signal }) => {
    const turn = await dreamerChatTurn({
      source: "dreamer:miner",
      provider: resolved.provider,
      model: llm,
      modelName: model.modelId,
      system,
      messages: [{ role: "user", content: prompt }],
      maxOutputTokens,
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return { text: turn.content, usage: turn.usage };
  };
}

/** The Miner has no model to call: its message is for people. */
export class MinerModelError extends Error {}

const NO_MODEL =
  "The dreamer needs the organization's default LLM API key and default model to review uploaded sessions.";
