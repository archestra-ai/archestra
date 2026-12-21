import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type {
  NocturneProblem,
  NocturneTask,
  NocturneTriage,
} from "@archestra/shared/nocturne";
import CodingSessionModel from "@/models/coding-session";
import {
  type NocturnePiece,
  type NocturnePieceRead,
  nocturneEvidence,
  nocturnePromptHash,
} from "@/models/nocturne-evidence";
import type { NocturneRunLease } from "@/models/nocturne-write";
import { coreThresholds } from "@/services/nocturne-settings";
import type {
  NocturneEntryIdFloor,
  NocturnePromptHash,
} from "@/types/nocturne";
import type { CodingSessionMinerState } from "@/types/session-upload";
import {
  type NocturneDecisions,
  NocturneDecisionsUnavailable,
  nocturneDecisions,
} from "./nocturne-decisions";
import { nocturneCore, type EncodedPiece } from "./nocturne-pipeline/core";
import type { Ask } from "./nocturne-pipeline/run/calls";
import { triagePiece } from "./nocturne-triage";

/**
 * The Miner: the nocturne's review of an uploaded coding session, with the
 * Miner's model of the nocturne settings. A nocturne run calls it for each
 * session it takes, before it groups the records. The session is cut at its
 * compactions, and each piece is reviewed as a session of its own, from the
 * checkpoint of its last review (`minerPlan`): a piece that did not change
 * costs no call, one that grew is reviewed from where the last review
 * stopped, and one whose start changed, or that an older Miner reviewed, is
 * reviewed again from scratch, under ids its old record never gave. Each
 * piece's record is published through the evidence boundary
 * (`nocturneEvidence`), where the nocturne job reads records. A piece the
 * Miner finds private is retracted, with any record it had; a tombstoned
 * piece, one that holds a withdrawn prompt (the session was cut anew), or
 * one with no valid day, is never sent to the model; nor is any piece of a
 * session with a tombstone whose prompts are unknown.
 * A piece that fell below the Miner's thresholds loses the record the
 * Miner gave it, and one no longer in the session (it was cut at other
 * compactions) any record. Prompts and answers are never logged.
 *
 * With a decision model in the nocturne settings, each review is triaged
 * first (`triagePiece`), once per text: a piece likely private is skipped as
 * the Miner skips one, and one with neither friction nor a repeatable chore
 * gets an empty record, still part of the corpus, with no Miner call.
 *
 * Every write is the run's (`lease`): a worker that lost the run writes
 * nothing and gets `NocturneLostClaim`.
 *
 * `succeeded` when a piece of the session has a record after the review,
 * else `skipped`.
 */
export async function mineSession(params: {
  codingSessionId: string;
  ask: Ask;
  signal: AbortSignal;
  lease: NocturneRunLease;
}): Promise<MinerSessionOutcome> {
  return withLoadedSession(
    params.codingSessionId,
    params.lease,
    params.signal,
    async (session) => {
      if (!session) return "skipped";
      while (session.pieces.length > 0) {
        const piece = session.pieces.shift();
        if (!piece) break;
        const pending = await planPiece(session, piece, params.signal);
        if (!pending) continue;
        const outcome = await answer({
          ask: params.ask,
          pending,
          signal: params.signal,
        });
        await applyOutcome(session, pending, outcome);
      }
      return finishSession(session);
    },
  );
}

export type MinerSessionOutcome = "succeeded" | "skipped";

// === internal ===

/** Calls for one part: an answer with no JSON is asked once more. */
const ATTEMPTS = 2;
/** The characters of the first prompt that name a session with no title. */
const TITLE_CHARS = 120;
/**
 * Transcripts decompressed and parsed at once. Keeping this small bounds
 * transient RSS (raw gzip + gunzipped JSONL + NAPI parse) while 20 Miner
 * workers await LLM calls concurrently.
 */
const LOAD_CONCURRENCY = 2;
/**
 * Maximum uncompressed transcript size materialized by the Miner. Caps
 * single-session amplification well below the 2 GiB worker pod limit.
 */
const MAX_MINING_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
/**
 * Aggregate uncompressed transcript bytes held across active Miner workers.
 * Normal sessions (~1–10 MiB) run at full `MINER_CONCURRENCY`, while giant
 * sessions automatically throttle instead of OOM-killing a 2 GiB worker pod.
 */
const MINER_MEMORY_BUDGET_BYTES = 512 * 1024 * 1024;

const gunzipAsync = promisify(gunzip);
const loadSemaphore = createByteBudget(LOAD_CONCURRENCY);
const memoryBudget = createByteBudget(MINER_MEMORY_BUDGET_BYTES);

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
  lease: NocturneRunLease,
  /** The worker shuts down: no further triage call is made or applied. */
  signal: AbortSignal,
): Promise<{
  requests: MinerRequest[];
  /** Set when no request is needed: the session's review is over. */
  finished: MinerSessionOutcome | null;
}> {
  return withLoadedSession(codingSessionId, lease, signal, async (session) => {
    if (!session) return { requests: [], finished: "skipped" };
    const requests: MinerRequest[] = [];
    while (session.pieces.length > 0) {
      const piece = session.pieces.shift();
      if (!piece) break;
      const pending = await planPiece(session, piece, signal);
      if (pending) requests.push(requestOf(pending));
    }
    return {
      requests,
      finished: requests.length === 0 ? await finishSession(session) : null,
    };
  });
}

/** A model call the Miner needs for one piece. */
export type MinerRequest = {
  pieceKey: string;
  prompt: Wire.Prompt;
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
  lease: NocturneRunLease;
  signal: AbortSignal;
}): Promise<Map<string, "applied" | "dropped" | "no_json">> {
  return withLoadedSession(
    params.codingSessionId,
    params.lease,
    params.signal,
    async (session) => {
      const outcomes = new Map<string, "applied" | "dropped" | "no_json">();
      for (const given of params.answers) {
        const piece = session?.pieces.find(({ id }) => id === given.pieceKey);
        const pending =
          session && piece
            ? await planPiece(session, piece, params.signal)
            : undefined;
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
        let outcome: Wire.MinerOutcome;
        try {
          outcome = parseAnswer(pending, given.text);
        } catch {
          outcomes.set(given.pieceKey, "no_json");
          continue;
        }
        outcomes.set(
          given.pieceKey,
          (await applyOutcome(session, pending, outcome))
            ? "applied"
            : "dropped",
        );
      }
      return outcomes;
    },
  );
}

type MiningRow = NonNullable<
  Awaited<ReturnType<typeof CodingSessionModel.findForMining>>
>;

/** A session as the Miner reviews it: its pieces and its miner state. */
type LoadedSession = {
  /** Metadata only: `gzip` is dropped right after decompression to bound RSS. */
  row: Omit<MiningRow, "gzip">;
  pieces: Wire.Session[];
  /** All piece ids in the session, kept after `pieces` is drained. */
  pieceIds: string[];
  /** Of each piece's prompts, by piece id. */
  promptHashes: Map<string, NocturnePromptHash[]>;
  state: CodingSessionMinerState;
  version: string;
  thresholds: Wire.Thresholds;
  /** The run the review is for: every write of it is fenced by it. */
  lease: NocturneRunLease;
  decisions: Exclude<NocturneDecisions, { kind: "unavailable" }>;
};

async function withLoadedSession<T>(
  codingSessionId: string,
  lease: NocturneRunLease,
  signal: AbortSignal,
  fn: (session: LoadedSession | null) => Promise<T>,
): Promise<T> {
  // Lock order is strictly loadSemaphore -> memoryBudget -> release loadSemaphore
  // -> fn(session) -> release memoryBudget, so workers awaiting LLM calls never
  // block new loads unless aggregate active transcript bytes reach the budget.
  let chargedBytes = 0;
  try {
    const loaded = await loadSemaphore.run(1, signal, async () => {
      signal.throwIfAborted();
      const raw = await CodingSessionModel.findForMining(codingSessionId);
      signal.throwIfAborted();
      if (!raw) return null;
      const { gzip, ...row } = raw;
      const file = await gunzipAsync(gzip, {
        maxOutputLength: MAX_MINING_TRANSCRIPT_BYTES,
      });
      signal.throwIfAborted();
      const bytes = Math.min(
        Math.max(file.byteLength, 1),
        MINER_MEMORY_BUDGET_BYTES,
      );
      await memoryBudget.acquire(bytes, signal);
      chargedBytes = bytes;
      signal.throwIfAborted();
      const pieces = nocturneCore.readSession(row.sessionId, file);
      return { row, pieces };
    });
    if (!loaded) return await fn(null);
    const { row, pieces } = loaded;
    const state: CodingSessionMinerState = {
      minerVersion: nocturneCore.minerVersion(),
      pieces: { ...row.minerState?.pieces },
    };
    const [thresholds, decisions] = await Promise.all([
      coreThresholds(row.organizationId),
      nocturneDecisions(row.organizationId),
    ]);
    // Not reviewed as if decisions were off: a piece mined below the ordinary
    // thresholds would read as too short and lose its record. The session
    // fails, keeping its records, and is reviewed again by a later run.
    if (decisions.kind === "unavailable") {
      throw new NocturneDecisionsUnavailable();
    }
    return await fn({
      row,
      pieces,
      pieceIds: pieces.map((piece) => piece.id),
      promptHashes: promptHashesOf(row.sessionId, pieces),
      state,
      version: state.minerVersion,
      thresholds,
      lease,
      decisions,
    });
  } finally {
    if (chargedBytes > 0) memoryBudget.release(chargedBytes);
  }
}

/** Scalar metadata extracted from `Wire.Session` so `events` need not stay pinned during LLM calls. */
type PieceMeta = {
  id: string;
  title: string;
  prompts: number;
  friction: number;
  firstPrompt: number;
};

/** A piece that needs a model call, with what its answer is applied with. */
type PendingReview = {
  piece: PieceMeta;
  encoded: EncodedPiece;
  ref: NocturnePiece;
  promptHashes: NocturnePromptHash[];
  read: NocturnePieceRead;
  day: string;
  plan: Extract<Wire.MinerPlan, { plan: "continue" | "fresh" }>;
  prompt: Wire.Prompt;
  prev: Wire.Record | null;
  floor: Wire.NextIds | null;
  /** Published on the piece's record with the Miner's answer. */
  triage: NocturneTriage | null;
};

/**
 * What the piece needs: null when no Miner call (up to date, private,
 * tombstoned, with no valid day, or too short, whose Miner record then goes;
 * or triaged as private or low signal, which is applied here).
 */
async function planPiece(
  session: LoadedSession,
  piece: Wire.Session,
  signal: AbortSignal,
): Promise<PendingReview | null> {
  const { row, state } = session;
  const before = state.pieces[piece.id];
  // A piece the Miner found private is never reviewed again.
  if (before?.skipped) return null;
  // The record's day; checked before the model is paid for the piece.
  const day = dayOf(piece);
  if (day === null) return null;
  const ref: NocturnePiece = {
    organizationId: row.organizationId,
    userId: row.userId,
    pieceKey: piece.id,
  };
  const promptHashes = session.promptHashes.get(piece.id) ?? [];
  const read = await nocturneEvidence.read({ piece: ref, promptHashes });
  if (read.tombstoned) return null;
  const encoded = nocturneCore.encodePiece(piece);
  const plan = nocturneCore.minerPlan(
    encoded,
    session.thresholds,
    before?.checkpoint ?? null,
    session.decisions.kind === "enabled" ? "active" : "off",
  );

  switch (plan.plan) {
    case "up_to_date":
      return null;
    case "too_short": {
      // Only a record the Miner wrote: one a person's CLI sent stays.
      if (!before?.record) return null;
      delete state.pieces[piece.id];
      await nocturneEvidence.supersede({
        pieces: [ref],
        minerState: { codingSessionId: row.id, state },
        lease: session.lease,
      });
      return null;
    }
    case "continue":
    case "fresh": {
      const prev = plan.plan === "continue" ? (before?.record ?? null) : null;
      const pending: PendingReview = {
        piece: {
          id: piece.id,
          title: titleOf(piece),
          prompts: piece.prompts,
          friction: frictionOf(piece),
          firstPrompt: piece.first_prompt ?? 0,
        },
        encoded,
        ref,
        promptHashes,
        read,
        day,
        plan,
        prompt: nocturneCore.minerPrompt(encoded, plan.part, prev),
        prev,
        floor:
          plan.plan === "fresh"
            ? idFloorOf(before?.record ?? null, read.idFloor)
            : null,
        triage: null,
      };
      return triaged(session, pending, signal);
    }
  }
}

/**
 * The review after its triage: null when the triage settled it (skipped as
 * private, or an empty record), else the review with its triage, which is
 * kept in the miner state until the Miner's record carries it.
 */
async function triaged(
  session: LoadedSession,
  pending: PendingReview,
  signal: AbortSignal,
): Promise<PendingReview | null> {
  if (session.decisions.kind === "disabled") return pending;
  const { piece, prev } = pending;
  const before = session.state.pieces[piece.id];
  const result = await triagePiece({
    client: session.decisions.client,
    // What the Miner reads of the part, without the record it goes on from.
    rendered: prev
      ? nocturneCore.minerPrompt(pending.encoded, pending.plan.part, null).user
      : pending.prompt.user,
    renderVersion: session.version,
    kept: before?.triage,
    // An empty record would erase what the stored record holds, whatever
    // the checkpoint says (a new Miner version forgets it).
    mayLeaveEmpty: !pending.read.hasFindings,
    lease: session.lease,
    signal,
  });
  // A stopping worker applies no verdict.
  signal.throwIfAborted();
  switch (result.verdict) {
    case "private":
      await applyOutcome(session, pending, { skip: "private" });
      return null;
    case "low_signal":
      await applyOutcome(
        session,
        { ...pending, triage: result.triage },
        {
          record: {
            tasks: [],
            problems: [],
            next_ids: pending.floor ??
              prev?.next_ids ?? { task: 0, problem: 0 },
          },
        },
      );
      return null;
    case "mine": {
      if (result.asked) {
        session.state.pieces[piece.id] = {
          checkpoint: before?.checkpoint ?? null,
          record: before?.record ?? null,
          skipped: null,
          triage: result.triage,
        };
        await nocturneEvidence.saveMinerState({
          piece: pending.ref,
          minerState: { codingSessionId: session.row.id, state: session.state },
          lease: session.lease,
        });
      }
      return { ...pending, triage: result.triage };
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
      pending.prev ? JSON.stringify(pending.prev) : "",
      pending.floor ? JSON.stringify(pending.floor) : "",
    ]),
    // The version names the record row: run states quote no record ids, or
    // a retraction would scrub them (`nocturneEvidence.retract`).
    evidenceHash: hashOf([pending.read.version]),
  };
}

function hashOf(fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** The answer read by the core; throws when it holds no JSON object. */
function parseAnswer(pending: PendingReview, text: string): Wire.MinerOutcome {
  return nocturneCore.parseMinerAnswer(
    text,
    pending.encoded,
    pending.plan.part,
    pending.prev,
    pending.floor,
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
  outcome: Wire.MinerOutcome,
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
      skipped: outcome.skip,
    };
    const retracted = await nocturneEvidence.retract({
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
    const published = await nocturneEvidence.publish({
      piece: ref,
      version: pending.read.version,
      lease,
      minerState: { codingSessionId: row.id, state: after(next) },
      record: {
        repo: row.repo,
        project: row.project,
        day: pending.day,
        title: piece.title,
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
        friction: piece.friction,
        promptHashes: pending.promptHashes,
        triage: pending.triage,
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
  const { row, pieceIds, state } = session;
  const vanished = await nocturneEvidence.vanishedPieces({
    organizationId: row.organizationId,
    userId: row.userId,
    sessionId: row.sessionId,
    keep: pieceIds,
  });
  if (vanished.length > 0) {
    // With the state, in one transaction: a state whose record is gone
    // reads as deleted by its person.
    for (const { pieceKey } of vanished) {
      if (!state.pieces[pieceKey]?.skipped) delete state.pieces[pieceKey];
    }
    await nocturneEvidence.supersede({
      pieces: vanished,
      minerState: { codingSessionId: row.id, state },
      lease: session.lease,
    });
  }
  const mined = pieceIds.some((pieceId) => state.pieces[pieceId]?.record);
  return mined ? "succeeded" : "skipped";
}

/** The Miner's answer to one part; an answer with no JSON is asked once more. */
async function answer(params: {
  ask: Ask;
  pending: PendingReview;
  signal: AbortSignal;
}): Promise<Wire.MinerOutcome> {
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
 * stored record's floor.
 */
function idFloorOf(
  record: Wire.Record | null,
  stored: NocturneEntryIdFloor | null,
): Wire.NextIds {
  const next = record?.next_ids;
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
  pieces: Wire.Session[],
): Map<string, NocturnePromptHash[]> {
  return new Map(
    pieces.map((piece) => [
      piece.id,
      piece.events
        .filter(({ role }) => role === "user")
        .map(({ text }, k) =>
          nocturnePromptHash({
            sessionId,
            position: (piece.first_prompt ?? 0) + k,
            text,
          }),
        ),
    ]),
  );
}

/** `tool_errors + 2 * interruptions` of the piece (`nocturne_core::PieceFriction`). */
function frictionOf(piece: Wire.Session): number {
  let friction = 0;
  for (const { role } of piece.events) {
    if (role === "error") friction += 1;
    else if (role === "interrupted") friction += 2;
  }
  return friction;
}

/** The day the piece ended, `YYYY-MM-DD`; null when it has none that is a date. */
function dayOf(piece: Wire.Session): string | null {
  const day = (piece.end ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day)
    ? day
    : null;
}

function titleOf(session: Wire.Session): string {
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
): { promptHashes?: NocturnePromptHash[] } {
  const promptHashes = (entry.prompts ?? []).flatMap(
    (position) =>
      pending.promptHashes[position - pending.piece.firstPrompt] ?? [],
  );
  return promptHashes.length > 0 ? { promptHashes } : {};
}

function createByteBudget(capacity: number) {
  let used = 0;
  const queue: Array<{
    cost: number;
    grant: () => void;
  }> = [];

  const drain = () => {
    while (queue.length > 0 && used + queue[0].cost <= capacity) {
      const next = queue.shift();
      if (!next) break;
      used += next.cost;
      next.grant();
    }
  };

  const acquire = (cost: number, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if (queue.length === 0 && used + cost <= capacity) {
      used += cost;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = queue.indexOf(entry);
        if (index !== -1) {
          queue.splice(index, 1);
          drain();
        }
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      const entry = {
        cost,
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(entry);
    });
  };

  const release = (cost: number) => {
    used = Math.max(0, used - cost);
    drain();
  };

  return {
    acquire,
    release,
    async run<T>(
      cost: number,
      signal: AbortSignal,
      fn: () => Promise<T>,
    ): Promise<T> {
      await acquire(cost, signal);
      try {
        return await fn();
      } finally {
        release(cost);
      }
    },
  };
}

function toTask(task: Wire.Task): NocturneTask {
  return {
    id: task.id,
    did: task.did,
    skill: task.skill || null,
    steps: task.steps,
  };
}

function toProblem(problem: Wire.Problem): NocturneProblem {
  return {
    id: problem.id,
    what: problem.what,
    quote: problem.quote || null,
    skill: problem.skill || null,
    needed: problem.needed || null,
  };
}
