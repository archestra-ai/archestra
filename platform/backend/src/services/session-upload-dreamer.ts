import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  minerPlan,
  minerPrompt,
  minerVersion,
  parseMinerAnswer,
  readClaudeCodeSession,
  sessionPieces,
} from "@archestra/dreamer-rs";
import type { SupportedProvider } from "@archestra/shared";
import { createDirectLLMModel } from "@/clients/llm-client";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import CodingSessionModel from "@/models/coding-session";
import {
  type DreamerPiece,
  type DreamerPieceRead,
  dreamerEvidence,
  dreamerPromptHash,
} from "@/models/dreamer-evidence";
import type { DreamerRunLease } from "@/models/dreamer-write";
import { type DreamerPrompt, dreamerChatTurn } from "@/services/dreamer-llm";
import {
  coreThresholds,
  resolveDreamerModel,
} from "@/services/dreamer-settings";
import type { VertexAiSettings } from "@/types";
import type {
  DreamerEntryIdFloor,
  DreamerProblem,
  DreamerPromptHash,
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
 * piece, one that holds a withdrawn prompt (the session was cut anew), or
 * one with no valid day, is never sent to the model; nor is any piece of a
 * session with a tombstone whose prompts are unknown.
 * A piece that fell below the Miner's thresholds loses the record the
 * Miner gave it, and one no longer in the session (it was cut at other
 * compactions) any record. Prompts and answers are never logged.
 *
 * Every write is the run's (`lease`): a worker that lost the run writes
 * nothing and gets `DreamerLostClaim`.
 *
 * `succeeded` when a piece of the session has a record after the review,
 * else `skipped`.
 */
export async function mineSession(params: {
  codingSessionId: string;
  ask: MinerAsk;
  signal: AbortSignal;
  lease: DreamerRunLease;
}): Promise<MinerSessionOutcome> {
  return review(params);
}

export type MinerSessionOutcome = "succeeded" | "skipped";

/** One call to the Miner's model: `resolveMiner` makes it. */
export type MinerAsk = (params: {
  prompt: DreamerPrompt;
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
  /** The position in the whole session of the piece's first prompt. */
  first_prompt: number;
};

/** The core's `Record`, as far as this module reads it. */
type CoreRecord = {
  tasks: Array<{
    id: string;
    did: string;
    skill: string;
    steps: string;
    prompts?: number[];
  }>;
  problems: Array<{
    id: string;
    what: string;
    quote: string;
    skill: string;
    needed: string;
    prompts?: number[];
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
  lease: DreamerRunLease;
}): Promise<MinerSessionOutcome> {
  const session = await loadSession(params.codingSessionId, params.lease);
  if (!session) return "skipped";
  for (const piece of session.pieces) {
    const pending = await planPiece(session, piece);
    if (!pending) continue;
    const outcome = await answer({
      ask: params.ask,
      pending,
      signal: params.signal,
    });
    await applyOutcome(session, pending, outcome);
  }
  return finishSession(session);
}

/**
 * The Miner's requests for the pieces of a session that need a model call,
 * as `mineSession` would ask them: a piece that needs none is dealt with as
 * it would be there (one that fell below the thresholds loses its record).
 * Each request carries the hashes `applyMinerAnswers` checks the piece
 * against when the answer comes back. A session that needs no call is
 * finished as `mineSession` finishes it, with its outcome.
 */
export async function minerRequests(
  codingSessionId: string,
  lease: DreamerRunLease,
): Promise<{
  requests: MinerRequest[];
  /** Set when no request is needed: the session's review is over. */
  finished: MinerSessionOutcome | null;
}> {
  const session = await loadSession(codingSessionId, lease);
  if (!session) return { requests: [], finished: "skipped" };
  const requests: MinerRequest[] = [];
  for (const piece of session.pieces) {
    const pending = await planPiece(session, piece);
    if (pending) requests.push(requestOf(pending));
  }
  return {
    requests,
    finished: requests.length === 0 ? await finishSession(session) : null,
  };
}

/** A model call the Miner needs for one piece. */
export type MinerRequest = {
  pieceKey: string;
  prompt: DreamerPrompt;
  /** The events the call reviews. */
  part: { from: number; to: number };
  /** Of the prompt, the record it goes on from and the id floor. */
  inputHash: string;
  /** Of the piece's evidence when the request was made. */
  evidenceHash: string;
};

/**
 * Apply answers the Miner's model gave to requests of `minerRequests`, as
 * `mineSession` applies its own. An answer whose piece changed since (its
 * request is not the one the piece needs now, or its evidence moved) is
 * dropped; so is one the evidence boundary refuses (retracted, changed).
 * `no_json` answers are not applied: their pieces still need a call.
 */
export async function applyMinerAnswers(params: {
  codingSessionId: string;
  answers: Array<{
    pieceKey: string;
    inputHash: string;
    evidenceHash: string;
    text: string;
  }>;
  lease: DreamerRunLease;
}): Promise<Map<string, "applied" | "dropped" | "no_json">> {
  const outcomes = new Map<string, "applied" | "dropped" | "no_json">();
  const session = await loadSession(params.codingSessionId, params.lease);
  for (const given of params.answers) {
    const piece = session?.pieces.find(({ id }) => id === given.pieceKey);
    const pending =
      session && piece ? await planPiece(session, piece) : undefined;
    if (!session || !pending) {
      outcomes.set(given.pieceKey, "dropped");
      continue;
    }
    const now = requestOf(pending);
    if (
      now.inputHash !== given.inputHash ||
      now.evidenceHash !== given.evidenceHash
    ) {
      outcomes.set(given.pieceKey, "dropped");
      continue;
    }
    let outcome: MinerOutcome;
    try {
      outcome = parseAnswer(pending, given.text);
    } catch {
      outcomes.set(given.pieceKey, "no_json");
      continue;
    }
    outcomes.set(
      given.pieceKey,
      (await applyOutcome(session, pending, outcome)) ? "applied" : "dropped",
    );
  }
  return outcomes;
}

/** A session as the Miner reviews it: its pieces and its miner state. */
type LoadedSession = {
  row: NonNullable<
    Awaited<ReturnType<typeof CodingSessionModel.findForMining>>
  >;
  pieces: CoreSession[];
  /** Of each piece's prompts, by piece id. */
  promptHashes: Map<string, DreamerPromptHash[]>;
  state: CodingSessionMinerState;
  version: string;
  thresholds: string;
  /** The run the review is for: every write of it is fenced by it. */
  lease: DreamerRunLease;
};

async function loadSession(
  codingSessionId: string,
  lease: DreamerRunLease,
): Promise<LoadedSession | null> {
  // The session's transcript: `<session id>.jsonl`.
  const row = await CodingSessionModel.findForMining(codingSessionId);
  if (!row) return null;
  const file = await gunzipAsync(row.gzip);
  const pieces = JSON.parse(
    sessionPieces(readClaudeCodeSession(row.sessionId, file)),
  ) as CoreSession[];
  const state: CodingSessionMinerState = {
    minerVersion: minerVersion(),
    pieces: { ...row.minerState?.pieces },
  };
  return {
    row,
    pieces,
    promptHashes: promptHashesOf(row.sessionId, pieces),
    state,
    version: state.minerVersion,
    thresholds: JSON.stringify(await coreThresholds(row.organizationId)),
    lease,
  };
}

/** A piece that needs a model call, with what its answer is applied with. */
type PendingReview = {
  piece: CoreSession;
  ref: DreamerPiece;
  promptHashes: DreamerPromptHash[];
  read: DreamerPieceRead;
  day: string;
  plan: Extract<CoreMinerPlan, { plan: "continue" | "fresh" }>;
  pieceJson: string;
  prompt: DreamerPrompt;
  prev: string | undefined;
  floor: string | undefined;
};

/**
 * What the piece needs: null when no model call (up to date, private,
 * tombstoned, with no valid day, or too short, whose Miner record then goes).
 */
async function planPiece(
  session: LoadedSession,
  piece: CoreSession,
): Promise<PendingReview | null> {
  const { row, state } = session;
  const before = state.pieces[piece.id];
  // A piece the Miner found private is never reviewed again.
  if (before?.skipped) return null;
  // The record's day; checked before the model is paid for the piece.
  const day = dayOf(piece);
  if (day === null) return null;
  const ref: DreamerPiece = {
    organizationId: row.organizationId,
    userId: row.userId,
    pieceKey: piece.id,
  };
  const promptHashes = session.promptHashes.get(piece.id) ?? [];
  const read = await dreamerEvidence.read({ piece: ref, promptHashes });
  if (read.tombstoned) return null;
  const pieceJson = JSON.stringify(piece);
  const plan = JSON.parse(
    minerPlan(
      pieceJson,
      session.thresholds,
      before?.checkpoint ? JSON.stringify(before.checkpoint) : undefined,
    ),
  ) as CoreMinerPlan;

  switch (plan.plan) {
    case "up_to_date":
      return null;
    case "too_short": {
      // Only a record the Miner wrote: one a person's CLI sent stays.
      if (!before?.record) return null;
      delete state.pieces[piece.id];
      await dreamerEvidence.supersede({
        pieces: [ref],
        minerState: { codingSessionId: row.id, state },
        lease: session.lease,
      });
      return null;
    }
    case "continue":
    case "fresh": {
      const prev =
        plan.plan === "continue" && before?.record
          ? JSON.stringify(before.record)
          : undefined;
      const idFloor =
        plan.plan === "fresh"
          ? idFloorOf(before?.record, read.idFloor)
          : undefined;
      return {
        piece,
        ref,
        promptHashes,
        read,
        day,
        plan,
        pieceJson,
        prompt: JSON.parse(
          minerPrompt(pieceJson, JSON.stringify(plan.part), prev),
        ) as DreamerPrompt,
        prev,
        floor: idFloor ? JSON.stringify(idFloor) : undefined,
      };
    }
  }
}

function requestOf(pending: PendingReview): MinerRequest {
  return {
    pieceKey: pending.piece.id,
    prompt: pending.prompt,
    part: pending.plan.part,
    inputHash: hashOf([
      pending.prompt.system,
      pending.prompt.user,
      pending.prev ?? "",
      pending.floor ?? "",
    ]),
    // The version names the record row: run states quote no record ids, or
    // a retraction would scrub them (`dreamerEvidence.retract`).
    evidenceHash: hashOf([pending.read.version]),
  };
}

function hashOf(fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

type MinerOutcome = { record: CoreRecord } | { skip: unknown };

/** The answer read by the core; throws when it holds no JSON object. */
function parseAnswer(pending: PendingReview, text: string): MinerOutcome {
  return JSON.parse(
    parseMinerAnswer(
      text,
      pending.pieceJson,
      JSON.stringify(pending.plan.part),
      pending.prev,
      pending.floor,
    ),
  );
}

/**
 * Publish (or, for a private piece, retract) the piece's answer, with the
 * session's miner state in the same transaction, while the piece is as the
 * request read it and the worker holds the run. False when the evidence
 * boundary refused it (retracted or changed meanwhile): the review is
 * dropped, and a piece still there is reviewed again next time.
 */
async function applyOutcome(
  session: LoadedSession,
  pending: PendingReview,
  outcome: MinerOutcome,
): Promise<boolean> {
  const { row, state, lease } = session;
  const { piece, ref } = pending;
  // Saved after each piece: a retry goes on from the next one.
  const after = (
    next: CodingSessionMinerState["pieces"][string],
  ): CodingSessionMinerState => ({
    ...state,
    pieces: { ...state.pieces, [piece.id]: next },
  });
  if ("skip" in outcome) {
    const next = {
      checkpoint: null,
      record: null,
      skipped: String(outcome.skip),
    };
    const retracted = await dreamerEvidence.retract({
      ...ref,
      reason: "skipped",
      promptHashes: pending.promptHashes,
      version: pending.read.version,
      lease,
      minerState: { codingSessionId: row.id, state: after(next) },
    });
    if (retracted === "stale") return false;
    state.pieces[piece.id] = next;
  } else {
    const next = {
      checkpoint: pending.plan.checkpoint,
      record: outcome.record,
      skipped: null,
    };
    const published = await dreamerEvidence.publish({
      piece: ref,
      version: pending.read.version,
      lease,
      minerState: { codingSessionId: row.id, state: after(next) },
      record: {
        repo: row.repo,
        project: row.project,
        day: pending.day,
        title: titleOf(piece),
        promptsReviewed: piece.prompts,
        minerVersion: session.version,
        tasks: outcome.record.tasks.map((task) => ({
          ...toTask(task),
          ...promptsOf(pending, task),
        })),
        problems: outcome.record.problems.map((problem) => ({
          ...toProblem(problem),
          ...promptsOf(pending, problem),
        })),
        friction: frictionOf(piece),
        promptHashes: pending.promptHashes,
      },
    });
    if (published === "tombstoned" || published === "stale") return false;
    state.pieces[piece.id] = next;
  }
  return true;
}

/**
 * Records of pieces no longer in the session go; `succeeded` when a piece
 * has a record, else `skipped`.
 */
async function finishSession(
  session: LoadedSession,
): Promise<MinerSessionOutcome> {
  const { row, pieces, state } = session;
  const vanished = await dreamerEvidence.vanishedPieces({
    organizationId: row.organizationId,
    userId: row.userId,
    sessionId: row.sessionId,
    keep: pieces.map((piece) => piece.id),
  });
  if (vanished.length > 0) {
    // With the state, in one transaction: a state whose record is gone
    // reads as deleted by its person.
    for (const { pieceKey } of vanished) {
      if (!state.pieces[pieceKey]?.skipped) delete state.pieces[pieceKey];
    }
    await dreamerEvidence.supersede({
      pieces: vanished,
      minerState: { codingSessionId: row.id, state },
      lease: session.lease,
    });
  }
  const mined = pieces.some((piece) => state.pieces[piece.id]?.record);
  return mined ? "succeeded" : "skipped";
}

/** The Miner's answer to one part; an answer with no JSON is asked once more. */
async function answer(params: {
  ask: MinerAsk;
  pending: PendingReview;
  signal: AbortSignal;
}): Promise<MinerOutcome> {
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { text } = await params.ask({
      prompt: params.pending.prompt,
      signal: params.signal,
    });
    try {
      return parseAnswer(params.pending, text);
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

/**
 * The prompts of each piece, by their place in the whole session: the same
 * prompt hashes alike in whichever piece it is cut into, and a prompt typed
 * again hashes apart. A place is the piece's `first_prompt` plus the
 * prompt's index in the piece, as the core labels the Miner's prompts and
 * `promptsOf` reads them back.
 */
function promptHashesOf(
  sessionId: string,
  pieces: CoreSession[],
): Map<string, DreamerPromptHash[]> {
  return new Map(
    pieces.map((piece) => [
      piece.id,
      piece.events
        .filter(({ role }) => role === "user")
        .map(({ text }, k) =>
          dreamerPromptHash({
            sessionId,
            position: piece.first_prompt + k,
            text,
          }),
        ),
    ]),
  );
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

/**
 * The hashes of the prompts an entry comes from, by their positions in the
 * session (the core checked each is one of the piece's).
 */
function promptsOf(
  pending: PendingReview,
  entry: { prompts?: number[] },
): { promptHashes?: DreamerPromptHash[] } {
  const promptHashes = (entry.prompts ?? []).flatMap(
    (position) =>
      pending.promptHashes[position - pending.piece.first_prompt] ?? [],
  );
  return promptHashes.length > 0 ? { promptHashes } : {};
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
 * The Miner's LLM key and model of the dreamer settings (else the
 * organization's defaults), with its output budget. Throws
 * `MinerModelError` when there is none.
 */
export async function resolveMinerModel(organizationId: string): Promise<{
  keyId: string;
  provider: SupportedProvider;
  apiKey: string | undefined;
  baseUrl: string | null;
  vertexAiSettings: VertexAiSettings | null;
  modelName: string;
  maxOutputTokens: number | undefined;
}> {
  const chosen = await resolveDreamerModel(organizationId, "miner");
  if (!chosen) throw new MinerModelError(NO_MODEL);
  const { keyId, model } = chosen;
  const resolved = await resolveApiKeyFromChatApiKey(keyId);
  if (!resolved) throw new MinerModelError(NO_MODEL);
  return {
    keyId,
    provider: resolved.provider,
    apiKey: resolved.apiKey ?? undefined,
    baseUrl: resolved.baseUrl,
    vertexAiSettings: resolved.vertexAiSettings,
    modelName: model.modelId,
    maxOutputTokens: defaultMaxOutputTokens(
      resolved.provider,
      await resolveModelOutputBudget({
        provider: resolved.provider,
        modelName: model.modelId,
        chatApiKeyId: keyId,
      }),
    ),
  };
}

/**
 * A model call with the Miner's model (`resolveMinerModel`), as the dreamer
 * job makes its own calls (`resolveModel` in services/dreamer-job.ts).
 */
export async function resolveMiner(organizationId: string): Promise<MinerAsk> {
  const miner = await resolveMinerModel(organizationId);
  const llm = createDirectLLMModel({
    provider: miner.provider,
    apiKey: miner.apiKey,
    modelName: miner.modelName,
    baseUrl: miner.baseUrl,
    chatApiKeyId: miner.keyId,
    vertexAiSettings: miner.vertexAiSettings,
  });
  return async ({ prompt, signal }) => {
    const turn = await dreamerChatTurn({
      source: "dreamer:miner",
      provider: miner.provider,
      model: llm,
      modelName: miner.modelName,
      baseUrl: miner.baseUrl,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      promptCache: "system",
      maxOutputTokens: miner.maxOutputTokens,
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
