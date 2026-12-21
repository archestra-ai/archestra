import { z } from "zod";
import config from "@/config";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import logger from "@/logging";
import NocturneMinerBatchModel from "@/models/nocturne-miner-batch";
import type { NocturneCalls } from "@/models/nocturne-run";
import {
  NocturneLostClaim,
  type NocturneRunLease,
} from "@/models/nocturne-write";
import {
  type NocturneAttempt,
  storeNocturneAttempt,
} from "@/services/nocturne-llm";
import { getNocturneSettings } from "@/services/nocturne-settings";
import {
  type Batch,
  type BatchResult,
  BatchResultsIncompleteError,
  batchErrorStatus,
  OpenRouterBatchClient,
} from "@/services/openrouter-batch";
import {
  applyMinerAnswers,
  type MinerRequest,
  type MinerSessionOutcome,
  minerRequests,
} from "@/services/session-upload-nocturne";
import { uuidv7 } from "@/utils/uuid";
import { resolveModel } from "./nocturne-pipeline/run/calls";
import { pool } from "./nocturne-pipeline/run/pool";
import { MINER_CONCURRENCY } from "./nocturne-pipeline/stages/mine";
import { errorName } from "./nocturne-run-support";

/**
 * The Miner through OpenRouter's Batch API: about half the price, answers
 * within a day. On when the nocturne settings ask for it and the Miner's model
 * is served by OpenRouter with a batch variant; otherwise the Miner calls the
 * model as it always does.
 *
 * The run keeps the stage in its state, so each step resumes from it: the
 * run's sessions as they were when it started, the key and model the stage
 * started with, and each request by its `custom_id` (its `interactions` row
 * id) with the piece, the part and the hashes its answer is checked against.
 * The state holds no session text and no record id, so a retraction drops
 * an answer, not the stage.
 *
 * - Every batch is noted outside the state (`dreamer_miner_batches`) before
 *   it is sent, so one of a run that fails, goes stale or is scrubbed (all
 *   drop the state) is still found and deleted: `deleteOrphanMinerBatches`.
 * - Only the key that sent a batch reads or deletes it, and only while it
 *   reaches the same account: another account knows nothing of the batch.
 * - A send whose answer never came (or could not be read) is looked for
 *   among the batches OpenRouter lists. One not found for sure is not sent
 *   again (it may be running, and paid for): its sessions count as failed
 *   for this run. A listed batch is only taken as ours, to be deleted, once
 *   its results carry our `custom_id`s.
 * - The stage polls by handing its task back to the queue with a time
 *   (`TaskReschedule`), and a batch past its deadline counts as expired.
 * - A finished batch writes one `interactions` row per request, at the batch
 *   price, and its tokens are counted in the same write as the state that
 *   marks them counted. Its answers are then applied as the Miner applies
 *   its own. Requests that failed are sent once more in a new batch; what
 *   fails again is left to the Miner's own calls, which run after the stage.
 * - A batch whose results are kept is deleted from OpenRouter (it would keep
 *   them 30 days); one that cannot be deleted yet is tried again next step.
 */
export async function startMinerBatch(params: {
  organizationId: string;
  sessions: string[];
  /** The run's: planning a session may write its evidence. */
  lease: NocturneRunLease;
  /** The worker shuts down: planning makes no further triage call. */
  signal: AbortSignal;
}): Promise<MinerBatchState | null> {
  const { organizationId, sessions, lease, signal } = params;
  if (sessions.length === 0) return null;
  if (!(await getNocturneSettings(organizationId)).minerBatch) return null;
  const miner = await resolveModel(organizationId, "miner");
  // Only an OpenRouter API key sends batches; a ChatGPT subscription (or any
  // other key) leaves its sessions to the Miner's own calls.
  if (miner.provider !== "openrouter" || miner.route.kind !== "direct") {
    return null;
  }
  const client = await clientOfKey(miner.keyId);
  if (!client) return null;
  let variant: Awaited<ReturnType<OpenRouterBatchClient["batchVariant"]>>;
  try {
    variant = await client.batchVariant(miner.modelName);
  } catch (error) {
    logger.warn(
      errorFields(error),
      "[nocturne] The Miner's model list could not be read; the Miner calls the model directly",
    );
    return null;
  }
  if (!variant) return null;

  const batch: MinerBatch = {
    sessions,
    finished: {},
    llmApiKeyId: miner.keyId,
    account: client.account,
    model: miner.modelName,
    names: variant.names,
    maxTokens: miner.route.maxOutputTokens ?? null,
    price: variant.price,
    resubmitted: false,
    requests: {},
    slots: [],
    deletes: [],
  };
  // Sessions are planned a few at a time (each may wait on triage calls),
  // and noted in the run's order.
  const plans: Array<Awaited<ReturnType<typeof requestsOf>>> = [];
  await pool({
    items: sessions.map((codingSessionId, index) => ({
      codingSessionId,
      index,
    })),
    limit: PLAN_CONCURRENCY,
    signal,
    fn: async ({ codingSessionId, index }, itemSignal) => {
      plans[index] = await requestsOf(codingSessionId, lease, itemSignal);
    },
  });
  const planned: PlannedRequest[] = [];
  sessions.forEach((codingSessionId, index) => {
    const plan = plans[index];
    if (plan?.finished) batch.finished[codingSessionId] = plan.finished;
    planned.push(...noteRequests(batch, codingSessionId, plan?.requests ?? []));
  });
  // Sessions already reviewed in full are kept, so the Miner's own calls
  // do not read them again.
  if (planned.length === 0 && Object.keys(batch.finished).length === 0) {
    return null;
  }
  batch.slots = slotsOf(planned);
  return { version: MINER_BATCH_VERSION, stage: "miner", minerBatch: batch };
}

/**
 * One step of the stage: delete what is kept, find batches sent with no
 * answer, read the running ones, send what is planned, and when the first
 * batches are over, plan the resubmission of what failed. `done` with how
 * the stage settled sessions (the Miner's own calls do not review those
 * again: one whose batch may still run, or one reviewed in full); else the
 * time of the next step.
 */
export async function advanceMinerBatch(params: {
  organizationId: string;
  /** The run's: every write of the step is fenced by it. */
  lease: NocturneRunLease;
  state: MinerBatchState;
  /**
   * Save the state, with the answers it newly counts, or throw when the run
   * is no longer the worker's.
   */
  save: (counted?: NocturneCalls) => Promise<void>;
  /** The step changed nothing: show the run still moves, or throw as `save`. */
  heartbeat: () => Promise<void>;
  /** The worker shuts down: the step stops before its next write. */
  signal: AbortSignal;
}): Promise<
  | {
      done: true;
      settled: Record<string, MinerSessionOutcome | "failed">;
      /** Why sessions went unreviewed, for the run to show; null when none did. */
      notice: string | null;
    }
  | { done: false; at: Date }
> {
  const { state } = params;
  const batch = state.minerBatch;
  let saved = false;
  const save = async (counted?: NocturneCalls) => {
    saved = true;
    await params.save(counted);
  };
  // The key that sent the batches is gone, reaches another account now,
  // or has failed too long: nothing more can be sent or read. The rows
  // stay, for `deleteOrphanMinerBatches` to delete the batches later.
  const giveUp = async (why: GiveUpReason) => {
    // Kept in the state, so a step resumed after this save still ends the
    // stage with the notice, even with a key that works again.
    batch.givenUp = why;
    for (const slot of batch.slots) {
      switch (slot.status) {
        case "intent":
        case "submitted":
          failClosed(slot);
          break;
        case "planned":
          replace(slot, settled(slot, "rejected"));
          break;
      }
    }
    batch.deletes = [];
    await save();
    const done = doneOf(
      batch,
      `the API key that sent its batches ${why === "gone" ? "was removed or now reaches another account" : "was refused for over two hours"}`,
    );
    logger.warn(
      {
        organizationId: params.organizationId,
        runId: params.lease.id,
        why,
        failed: done.failed,
      },
      "[nocturne] The Miner's batches were given up: their key cannot read them",
    );
    return done.result;
  };
  if (batch.givenUp) return giveUp(batch.givenUp);
  const key = await keyOf(batch);
  if (key === "gone") return giveUp("gone");
  // Only a key that fails now, after the limit, ends the batches: a worker
  // that was away that long still finds a key that works.
  if (key === "unknown") {
    const noted = noteKey(batch, "failing");
    if (keyFailedTooLong(batch)) return giveUp("failing");
    if (noted) await save();
    else await params.heartbeat();
    return { done: false, at: new Date(Date.now() + MIN_POLL_MS) };
  }
  const step = new Step({
    ...params,
    save,
    batch,
    client: key,
  });

  for (const slot of batch.slots) {
    switch (slot.status) {
      case "intent":
        await step.reconcile(slot);
        break;
      case "submitted":
        await step.poll(slot);
        break;
    }
  }
  for (const slot of batch.slots) {
    if (slot.status === "planned") await step.submit(slot);
  }
  // `some`, not `every`: a predicate would narrow the slots planned next away.
  if (!batch.slots.some((slot) => !isSettled(slot)) && !batch.resubmitted) {
    await step.planResubmission();
    for (const slot of batch.slots) {
      if (slot.status === "planned") await step.submit(slot);
    }
  }
  await step.deleteKept();
  const changed = noteKey(batch, step.keyRefused ? "failing" : "works");
  if (step.keyRefused && keyFailedTooLong(batch)) return giveUp("failing");
  if (changed) await save();
  if (!saved) await params.heartbeat();
  const waiting = batch.slots.filter((slot) => !isSettled(slot));
  if (waiting.length === 0 && batch.deletes.length === 0) {
    return doneOf(
      batch,
      "their batches were sent with no answer or could not be read",
    ).result;
  }
  return { done: false, at: nextStepAt(waiting) };
}

/** A run saved by any other version of the batch stage fails rather than resumes. */
const MINER_BATCH_VERSION = 3;

export type MinerBatchState = z.infer<typeof MinerBatchStateSchema>;

export const MinerBatchStateSchema = z.object({
  version: z.literal(MINER_BATCH_VERSION),
  stage: z.literal("miner"),
  minerBatch: z.custom<MinerBatch>(
    (batch) => typeof batch === "object" && batch !== null,
  ),
});

/**
 * Delete the organization's batches no run waits on any more: those of a
 * run that ended, failed, went stale or was scrubbed. A batch only noted
 * (its send got no answer) is looked for among the listed ones, and deleted
 * once its results show it is ours. A batch of ours still running is asked
 * to stop and deleted by a later call. How many are left.
 */
export async function deleteOrphanMinerBatches(
  organizationId: string,
): Promise<number> {
  const rows = await NocturneMinerBatchModel.findAll(organizationId);
  const orphans = rows.filter((row) => !isAwaited(row));
  if (orphans.length === 0) return 0;
  const owned = new Set(rows.flatMap(({ batchId }) => batchId ?? []));
  // Intents of one model and time list the same candidates: each one's
  // results are read once per sweep and account.
  const read = new Map<string, ReturnType<OpenRouterBatchClient["results"]>>();
  let left = 0;
  for (const row of orphans) {
    let client: OpenRouterBatchClient | null = null;
    try {
      client = await clientOfKey(row.llmApiKeyId);
    } catch (error) {
      logger.warn(
        { errorName: errorName(error) },
        "[nocturne] The key of a Miner batch could not be read to delete it",
      );
    }
    // Another account's answers say nothing of this batch: a changed
    // secret is trusted only once it reads the batch.
    if (
      client &&
      client.account !== row.account &&
      !(row.batchId && (await reaches(client, row.batchId)) === "yes")
    ) {
      client = null;
    }
    const outcome: SweepOutcome = !client
      ? "kept"
      : row.batchId
        ? await deleteOwned(client, row.batchId)
        : await settleIntent({ client, row, taken: owned, read });
    if (outcome === "deleted" || outcome === "never_sent") {
      await NocturneMinerBatchModel.forget(row.id);
      continue;
    }
    if (Date.now() - row.createdAt.getTime() < ORPHAN_DELETE_FOR_MS) {
      left += 1;
      continue;
    }
    logger.warn(
      { batchId: row.batchId },
      "[nocturne] A Miner batch could not be deleted; OpenRouter removes it after 30 days",
    );
    await NocturneMinerBatchModel.forget(row.id);
  }
  return left;
}

// === internal ===

/**
 * Sessions planned at once when a batch starts, as many as the Miner's own
 * calls review: each may wait on its pieces' triage calls.
 */
const PLAN_CONCURRENCY = MINER_CONCURRENCY;
/** Requests and prompt characters of one batch (the API takes up to 200 MB). */
const MAX_BATCH_REQUESTS = 5_000;
const MAX_BATCH_CHARS = 64 * 1024 * 1024;
/** Answers counted per state save, and their rows written at once. */
const COUNT_CHUNK = 500;
const ROW_WRITES = 16;
/**
 * Polls start a minute apart and stretch to ten: well inside the hour after
 * which a run that did not move counts as stopped.
 */
const MIN_POLL_MS = 60_000;
const MAX_POLL_MS = 10 * 60_000;
/** Past its deadline by this much, a batch counts as expired. */
const EXPIRY_GRACE_MS = 60 * 60_000;
/** A batch with no deadline (`expires_at` null) gets the longest a provider takes. */
const NO_DEADLINE_MS = 96 * 60 * 60_000;
/** How far before its send a found batch may say it was created (clock skew). */
const CREATED_SKEW_MS = 5 * 60_000;
/**
 * Looks among the listed batches for one sent with no answer (a list that
 * fails counts), and how long they may take, before it counts as lost.
 */
const MAX_LOOKS = 3;
const LOOK_FOR_MS = 60 * 60_000;
/**
 * Past this since its send, a noted batch no list shows was never stored:
 * the send's own timeout (5 minutes) and then some.
 */
const NEVER_SENT_AFTER_MS = 30 * 60_000;
/** Reads past its deadline that fail, before a sent batch's sessions fail closed. */
const MAX_FAILED_READS = 5;
/** Deletes the run's own steps try before leaving a batch to `deleteOrphanMinerBatches`. */
const MAX_DELETE_TRIES = 10;
/**
 * How long an orphaned batch is tried before it is left to OpenRouter's
 * 30-day retention: past the longest a batch runs (`NO_DEADLINE_MS`).
 */
const ORPHAN_DELETE_FOR_MS = 7 * 24 * 60 * 60_000;
/**
 * How long the key may fail, step after step, before the stage stops
 * waiting on it and its sessions fail closed. A Vault or OpenRouter outage
 * usually ends well within it; a key still refused after two hours was
 * revoked or replaced, and the run must not hold the organization's next
 * one until the batch's own deadline (a day or more).
 */
const KEY_FAILING_FOR_MS = 2 * 60 * 60_000;

type GiveUpReason = "gone" | "failing";

type MinerBatch = {
  /** The run's sessions, as they were when it started. */
  sessions: string[];
  /** Sessions the planning reviewed in full: they needed no model call. */
  finished: Record<string, MinerSessionOutcome>;
  /** The key the stage sends with, and the account it reached then. */
  llmApiKeyId: string;
  account: string;
  /** The Miner's model, and the names a batch of it may report. */
  model: string;
  names: string[];
  maxTokens: number | null;
  /** USD per token of the model's batch variant, when the stage started. */
  price: { prompt: number; completion: number };
  /** What failed in the first batches was planned to be sent once more. */
  resubmitted: boolean;
  /** By `custom_id`, which is also the request's `interactions` row id. */
  requests: Record<string, BatchRequest>;
  slots: Slot[];
  /**
   * Since when the key fails, step after step: its secret could not be
   * read, its changed secret could not be checked, or OpenRouter refused it
   * (401/403). Absent while it works.
   */
  keyFailingSince?: string;
  /** Why the stage gave its batches up; absent while it goes on. */
  givenUp?: GiveUpReason;
  /** Batches whose results are kept, still to delete. */
  deletes: Array<{ slotId: string; batchId: string; tries: number }>;
};

type BatchRequest = {
  codingSessionId: string;
  pieceKey: string;
  part: { from: number; to: number };
  inputHash: string;
  evidenceHash: string;
  /**
   * `pending`: no result counted yet (its row and tokens are not written).
   * `failed`: counted with no usable answer, so it may be sent once more.
   */
  outcome: "pending" | "answered" | "failed";
};

/**
 * One batch: planned, then noted and maybe sent, then sent, then settled.
 * `id` is its `dreamer_miner_batches` row.
 */
type Slot = { id: string; customIds: string[] } & (
  | { status: "planned" }
  | {
      status: "intent";
      at: string;
      /** Looks for it among the listed batches so far. */
      looks: number;
    }
  | {
      status: "submitted";
      at: string;
      batchId: string;
      expiresAt: string | null;
      /**
       * Found by the list, not by the answer to its send: not ours (its row
       * holds no id) until its results carry our `custom_id`s.
       */
      adopted: boolean;
      /** Reads past its deadline that failed; absent before any did. */
      failedReads?: number;
    }
  /** Its results are applied. */
  | { status: "collected" }
  /** Not sent (OpenRouter refused it): the Miner's own calls take it. */
  | { status: "rejected" }
  /** Sent with no answer and not found: never sent again. */
  | { status: "failed_closed" }
);

type SettledSlot = Slot & {
  status: "collected" | "rejected" | "failed_closed";
};

function isSettled(slot: Slot): slot is SettledSlot {
  return (
    slot.status === "collected" ||
    slot.status === "rejected" ||
    slot.status === "failed_closed"
  );
}

type SweepOutcome = "deleted" | "never_sent" | "running" | "kept";

class Step {
  /** OpenRouter refused the key (401/403) in this step. */
  keyRefused = false;
  /**
   * The organization's owned batches, read once per step: only `submit`,
   * which runs after every `reconcile`, changes them.
   */
  private owned: ReturnType<typeof NocturneMinerBatchModel.findOwned> | null =
    null;

  constructor(
    private readonly params: {
      organizationId: string;
      lease: NocturneRunLease;
      batch: MinerBatch;
      client: OpenRouterBatchClient;
      signal: AbortSignal;
      save: (counted?: NocturneCalls) => Promise<void>;
    },
  ) {}

  /** Delete batches whose results are kept; one still running waits. */
  async deleteKept(): Promise<void> {
    const { batch, client, save } = this.params;
    if (batch.deletes.length === 0) return;
    const left: MinerBatch["deletes"] = [];
    for (const entry of batch.deletes) {
      if ((await deleteOwned(client, entry.batchId)) === "deleted") {
        await NocturneMinerBatchModel.forget(entry.slotId);
        continue;
      }
      // Past its last try, left to `deleteOrphanMinerBatches`, which keeps trying.
      if (entry.tries + 1 < MAX_DELETE_TRIES) {
        left.push({ ...entry, tries: entry.tries + 1 });
      }
    }
    batch.deletes = left;
    await save();
  }

  /**
   * Note the batch, then send it. A batch OpenRouter refused goes to the
   * Miner's own calls; one whose send got no readable answer is looked for
   * next step.
   */
  async submit(slot: Slot & { status: "planned" }): Promise<void> {
    const { organizationId, lease, batch, client, save, signal } = this.params;
    const requests = await this.bodiesOf(slot.customIds);
    signal.throwIfAborted();
    if (requests.length === 0) {
      replace(slot, settled(slot, "rejected"));
      await save();
      return;
    }
    const at = new Date();
    const customIds = requests.map(({ custom_id }) => custom_id);
    // The row before anything is sent: a run that drops its state while
    // the send's outcome is unknown still leaves the batch to look for.
    await NocturneMinerBatchModel.intend({
      id: slot.id,
      organizationId,
      runId: lease.id,
      llmApiKeyId: batch.llmApiKeyId,
      account: batch.account,
      models: batch.names,
      customIds,
      sentAt: at,
    });
    replace(slot, {
      id: slot.id,
      status: "intent",
      at: at.toISOString(),
      looks: 0,
      customIds,
    });
    await save();
    const created = await client.create({ model: batch.model, requests });
    switch (created.outcome) {
      case "created":
        await NocturneMinerBatchModel.own({
          id: slot.id,
          batchId: created.batch.id,
        });
        replace(slot, {
          id: slot.id,
          status: "submitted",
          at: at.toISOString(),
          customIds,
          batchId: created.batch.id,
          expiresAt: expiresAtOf(created.batch.expires_at),
          adopted: false,
        });
        break;
      case "rejected":
        logger.warn(
          { status: created.status, requests: requests.length },
          "[nocturne] OpenRouter refused a Miner batch; the Miner calls the model directly",
        );
        await NocturneMinerBatchModel.forget(slot.id);
        replace(slot, settled(slot, "rejected"));
        break;
      case "unknown":
        // Looked for among the listed batches at the next step.
        break;
    }
    await save();
  }

  /**
   * A batch noted but with no answer to its send: the one batch OpenRouter
   * lists of the model, with as many requests, created since it was noted,
   * may be it (its results show whether it is before anything is applied or
   * deleted). None after a few looks, or several: it is not sent again,
   * and its row is left to `deleteOrphanMinerBatches`.
   */
  async reconcile(slot: Slot & { status: "intent" }): Promise<void> {
    const { organizationId, batch, client, save } = this.params;
    this.owned ??= NocturneMinerBatchModel.findOwned(organizationId);
    const owned = await this.owned;
    const mine = owned.find(({ id }) => id === slot.id);
    if (mine) {
      // Its send was answered, and the step stopped before saving that.
      replace(slot, {
        id: slot.id,
        status: "submitted",
        at: slot.at,
        customIds: slot.customIds,
        batchId: mine.batchId,
        expiresAt: null,
        adopted: false,
      });
      await save();
      return;
    }
    let found: Batch[] | null = null;
    let looked = true;
    try {
      const listed = await client.listSince(
        new Date(new Date(slot.at).getTime() - CREATED_SKEW_MS),
      );
      const taken = new Set(owned.map(({ batchId }) => batchId));
      for (const other of batch.slots) {
        if (other.status === "submitted") taken.add(other.batchId);
      }
      // Only a whole list shows a candidate is the one: a part counts as a
      // look that failed.
      if (listed.coverage === "complete") {
        const candidates = candidatesOf(listed.batches, {
          models: batch.names,
          requests: slot.customIds.length,
          sentAt: new Date(slot.at),
          taken,
        });
        // A listing without the size matches any batch of the model sent
        // since: only finished results, every one ours, show it is this one.
        const [only] = candidates;
        const unproven =
          candidates.length === 1 &&
          only.request_counts?.total === undefined &&
          !(await this.provenOurs(only, slot.customIds));
        found = unproven ? [] : candidates;
      }
    } catch (error) {
      logger.warn(
        errorFields(error),
        "[nocturne] OpenRouter's batches could not be listed; trying again later",
      );
      // A candidate's result pages that break off say nothing of the list:
      // only `LOOK_FOR_MS` bounds them.
      looked = !(error instanceof BatchResultsIncompleteError);
    }
    if (looked) slot.looks += 1;
    if (found?.length === 1) {
      replace(slot, {
        id: slot.id,
        status: "submitted",
        at: slot.at,
        customIds: slot.customIds,
        batchId: found[0].id,
        expiresAt: expiresAtOf(found[0].expires_at),
        adopted: true,
      });
    } else if (
      (found !== null && found.length > 1) ||
      slot.looks >= MAX_LOOKS ||
      Date.now() - new Date(slot.at).getTime() > LOOK_FOR_MS
    ) {
      logger.warn(
        { candidates: found?.length ?? null, requests: slot.customIds.length },
        "[nocturne] A Miner batch sent with no answer was not found; its sessions are not reviewed in this run",
      );
      failClosed(slot);
    }
    await save();
  }

  /** Whether `candidate` has finished with results that are all ours. */
  private async provenOurs(
    candidate: Batch,
    customIds: string[],
  ): Promise<boolean> {
    if (!TERMINAL.has(candidate.status)) return false;
    const results = await this.params.client.results(candidate.id);
    return Array.isArray(results) && ownershipOf(results, customIds) === "ours";
  }

  /** Read a sent batch; a finished one has its results applied. */
  async poll(slot: Slot & { status: "submitted" }): Promise<void> {
    const { batch, client, save, signal } = this.params;
    let results: BatchResult[] | "not_ready" | "gone";
    let usage: Batch["usage"] = null;
    let finished = false;
    try {
      // The client reaches the account that sent the batch (checked by
      // `advanceMinerBatch`): `gone` means OpenRouter no longer has it.
      const read = await client.get(slot.batchId);
      if (read === "gone") {
        results = [];
      } else if (TERMINAL.has(read.status)) {
        finished = true;
        usage = read.usage;
        results = await client.results(slot.batchId);
        if (results === "gone") results = [];
      } else {
        results = "not_ready";
      }
    } catch (error) {
      logger.warn(
        { batchId: slot.batchId, ...errorFields(error) },
        "[nocturne] A Miner batch could not be read; trying again later",
      );
      const status = batchErrorStatus(error);
      // A refused key is left to the bounded key-failure path whatever the
      // deadline: taking the batch as expired would discard paid results
      // and send them again.
      if (status === 401 || status === 403) {
        this.keyRefused = true;
        return;
      }
      return this.unread(slot);
    }
    signal.throwIfAborted();
    // Finished, with results that do not come (a page answers 409 or 503):
    // they may be paid answers, never taken as none. As a read that failed.
    if (results === "not_ready" && finished) return this.unread(slot);
    if (results === "not_ready") {
      if (!isPastDeadline(slot)) return;
      // Long past its deadline: what it did not answer counts as failed.
      logger.warn(
        { batchId: slot.batchId },
        "[nocturne] A Miner batch is past its deadline; its requests count as failed",
      );
      results = [];
    }
    const ownership = ownershipOf(results, slot.customIds);
    if (ownership === "foreign" || (slot.adopted && ownership !== "ours")) {
      // A batch not shown to be ours (it may be someone else's, so it is
      // left alone): ours is lost. Its row stays for the sweep, which may
      // still find it.
      logger.warn(
        { batchId: slot.batchId },
        "[nocturne] A batch taken for the Miner's is not; its sessions are not reviewed in this run",
      );
      failClosed(slot);
      await save();
      return;
    }
    if (slot.adopted) {
      await NocturneMinerBatchModel.own({ id: slot.id, batchId: slot.batchId });
      // Shown ours: a save while collecting must not leave it unproven.
      slot.adopted = false;
    }
    await this.collect(slot, results, usage);
    batch.deletes.push({ slotId: slot.id, batchId: slot.batchId, tries: 0 });
    replace(slot, settled(slot, "collected"));
    await save();
  }

  /**
   * A sent batch whose results could not be read: past the deadline, a few
   * such reads end the wait, with the batch left unread (it may hold paid
   * answers) and its sessions failed closed, not taken as answered with
   * nothing.
   */
  private async unread(slot: Slot & { status: "submitted" }): Promise<void> {
    if (!isPastDeadline(slot)) return;
    slot.failedReads = (slot.failedReads ?? 0) + 1;
    if (slot.failedReads >= MAX_FAILED_READS) {
      logger.warn(
        { batchId: slot.batchId },
        "[nocturne] A Miner batch past its deadline could not be read; its sessions are not reviewed in this run",
      );
      failClosed(slot);
    }
    await this.params.save();
  }

  /**
   * Requests that failed (with no answer, or one with no JSON) go in a new
   * batch, once, each under a new id.
   */
  async planResubmission(): Promise<void> {
    const { organizationId, batch, save } = this.params;
    batch.resubmitted = true;
    // Batches turned off since the stage started: what failed goes to the
    // Miner's own calls.
    if (!(await getNocturneSettings(organizationId)).minerBatch) {
      await save();
      return;
    }
    const wanted = new Map<string, Set<string>>();
    for (const request of Object.values(batch.requests)) {
      if (request.outcome !== "failed") continue;
      const pieces = wanted.get(request.codingSessionId) ?? new Set<string>();
      pieces.add(request.pieceKey);
      wanted.set(request.codingSessionId, pieces);
    }
    const planned: PlannedRequest[] = [];
    for (const [codingSessionId, pieces] of wanted) {
      const plan = await requestsOf(
        codingSessionId,
        this.params.lease,
        this.params.signal,
      );
      const requests = (plan?.requests ?? []).filter((request) =>
        pieces.has(request.pieceKey),
      );
      planned.push(...noteRequests(batch, codingSessionId, requests));
    }
    batch.slots.push(...slotsOf(planned));
    await save();
  }

  /**
   * The request bodies of `customIds`, from the sessions as they are now:
   * a piece whose request changed since it was planned is left out (the
   * Miner's own calls review it).
   */
  private async bodiesOf(
    customIds: string[],
  ): Promise<Array<{ custom_id: string; body: unknown }>> {
    const { batch } = this.params;
    const bySession = new Map<string, string[]>();
    for (const customId of customIds) {
      const { codingSessionId } = batch.requests[customId];
      bySession.set(codingSessionId, [
        ...(bySession.get(codingSessionId) ?? []),
        customId,
      ]);
    }
    const bodies: Array<{ custom_id: string; body: unknown }> = [];
    for (const [codingSessionId, ids] of bySession) {
      const now = new Map(
        (
          (
            await requestsOf(
              codingSessionId,
              this.params.lease,
              this.params.signal,
            )
          )?.requests ?? []
        ).map((request) => [request.pieceKey, request]),
      );
      for (const customId of ids) {
        const planned = batch.requests[customId];
        const request = now.get(planned.pieceKey);
        if (
          !request ||
          request.inputHash !== planned.inputHash ||
          request.evidenceHash !== planned.evidenceHash
        ) {
          continue;
        }
        bodies.push({
          custom_id: customId,
          body: {
            model: batch.model,
            messages: [
              { role: "system", content: request.prompt.system },
              { role: "user", content: request.prompt.user },
            ],
            ...(batch.maxTokens === null
              ? {}
              : { max_tokens: batch.maxTokens }),
          },
        });
      }
    }
    return bodies;
  }

  /**
   * Count the results, then apply the answers per session. Counting goes in
   * chunks: the chunk's `interactions` rows (one per request, keyed by its
   * id), then one save of the state marking them counted together with
   * their tokens. A step stopped anywhere counts each answer once when it
   * resumes; applying an answer again changes nothing.
   */
  private async collect(
    slot: Slot & { status: "submitted" },
    results: BatchResult[],
    batchUsage: Batch["usage"],
  ): Promise<void> {
    const { batch, save } = this.params;
    const row = {
      source: "dreamer:miner",
      provider: "openrouter",
      modelName: batch.model,
    } as const;
    const byId = new Map(results.map((result) => [result.custom_id, result]));
    const share = shareOf(
      batchUsage,
      slot.customIds.map((id) => byId.get(id)),
    );
    const charged = (billed: Billed) => ({
      usage: billed.usage ?? share.usage,
      cost:
        billed.reportedCost ??
        (billed.usage
          ? billed.usage.inputTokens * batch.price.prompt +
            billed.usage.outputTokens * batch.price.completion
          : share.cost),
    });
    for (let at = 0; at < slot.customIds.length; at += COUNT_CHUNK) {
      const uncounted = slot.customIds
        .slice(at, at + COUNT_CHUNK)
        .filter((customId) => batch.requests[customId].outcome === "pending");
      if (uncounted.length === 0) continue;
      const counted: NocturneCalls = {
        calls: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
      await pool({
        items: uncounted,
        limit: ROW_WRITES,
        signal: this.params.signal,
        fn: async (customId) => {
          const answer = answerOf(byId.get(customId));
          const stored: NocturneAttempt = answer.ok
            ? { ok: true, ...charged(answer.billed), finishReason: "stop" }
            : {
                ok: false,
                failure: answer.failure,
                ...(answer.billed ? { billed: charged(answer.billed) } : {}),
              };
          await storeNocturneAttempt(customId, row, stored);
          const billed = stored.ok ? stored : stored.billed;
          if (!billed) return;
          counted.calls += 1;
          counted.usage.inputTokens += billed.usage.inputTokens;
          counted.usage.outputTokens += billed.usage.outputTokens;
        },
      });
      for (const customId of uncounted) {
        batch.requests[customId].outcome = answerOf(byId.get(customId)).ok
          ? "answered"
          : "failed";
      }
      await save(counted);
    }

    const answers = new Map<
      string,
      Array<{ customId: string; text: string }>
    >();
    for (const customId of slot.customIds) {
      const request = batch.requests[customId];
      const answer = answerOf(byId.get(customId));
      if (request.outcome !== "answered" || !answer.ok) continue;
      const list = answers.get(request.codingSessionId) ?? [];
      list.push({ customId, text: answer.text });
      answers.set(request.codingSessionId, list);
    }
    for (const [codingSessionId, given] of answers) {
      this.params.signal.throwIfAborted();
      let outcomes: Awaited<ReturnType<typeof applyMinerAnswers>>;
      try {
        outcomes = await applyMinerAnswers({
          codingSessionId,
          lease: this.params.lease,
          signal: this.params.signal,
          answers: given.map(({ customId, text }) => ({
            pieceKey: batch.requests[customId].pieceKey,
            inputHash: batch.requests[customId].inputHash,
            evidenceHash: batch.requests[customId].evidenceHash,
            text,
          })),
        });
      } catch (error) {
        if (this.params.signal.aborted || error instanceof NocturneLostClaim) {
          throw error;
        }
        // As the Miner's own calls skip a session that fails: they review
        // it after the stage, and count it.
        logger.warn(
          { codingSessionId, errorName: errorName(error) },
          "[nocturne] The Miner's batch answers of a session could not be applied",
        );
        continue;
      }
      for (const { customId } of given) {
        const request = batch.requests[customId];
        if (outcomes.get(request.pieceKey) === "no_json") {
          request.outcome = "failed";
        }
      }
    }
  }
}

/**
 * A batch the state of a live run still sends, reads or deletes itself. Its
 * row is written before the state shows the send, so a planned slot counts.
 */
function isAwaited(row: {
  id: string;
  runStatus: string | null;
  runState: unknown;
}): boolean {
  if (row.runStatus !== "queued" && row.runStatus !== "running") return false;
  const state = MinerBatchStateSchema.safeParse(row.runState);
  if (!state.success) return false;
  const { slots, deletes } = state.data.minerBatch;
  return (
    slots.some(
      (slot) =>
        slot.id === row.id &&
        (slot.status === "planned" ||
          slot.status === "intent" ||
          slot.status === "submitted"),
    ) || deletes.some(({ slotId }) => slotId === row.id)
  );
}

/**
 * A noted batch whose id is not known: the listed batches that may be it
 * are read once finished, and the one whose results carry its `custom_id`s
 * is deleted. One that may be it and still runs is waited for, never
 * cancelled: it may be someone else's.
 */
async function settleIntent(params: {
  client: OpenRouterBatchClient;
  row: {
    id: string;
    models: string[];
    customIds: string[];
    sentAt: Date;
  };
  taken: Set<string>;
  /** Results already read in this sweep, by account and batch. */
  read: Map<string, ReturnType<OpenRouterBatchClient["results"]>>;
}): Promise<SweepOutcome> {
  const { client, row, taken, read } = params;
  try {
    const listed = await client.listSince(
      new Date(row.sentAt.getTime() - CREATED_SKEW_MS),
    );
    const found = candidatesOf(listed.batches, {
      models: row.models,
      requests: row.customIds.length,
      sentAt: row.sentAt,
      taken,
    });
    let waiting = false;
    for (const candidate of found) {
      if (!TERMINAL.has(candidate.status)) {
        waiting = true;
        continue;
      }
      const at = `${client.account}:${candidate.id}`;
      const reading = read.get(at) ?? client.results(candidate.id);
      read.set(at, reading);
      const results = await reading;
      if (
        Array.isArray(results) &&
        ownershipOf(results, row.customIds) === "ours"
      ) {
        await NocturneMinerBatchModel.own({
          id: row.id,
          batchId: candidate.id,
        });
        return deleteOwned(client, candidate.id);
      }
      if (results === "not_ready") waiting = true;
    }
    // Absent from a truncated list, it may still exist.
    if (
      !waiting &&
      listed.coverage === "complete" &&
      Date.now() - row.sentAt.getTime() > NEVER_SENT_AFTER_MS
    ) {
      return "never_sent";
    }
  } catch (error) {
    logger.warn(
      errorFields(error),
      "[nocturne] A Miner batch sent with no answer could not be looked for",
    );
  }
  return "kept";
}

/** Delete a batch of ours; one still running is asked to stop. */
async function deleteOwned(
  client: OpenRouterBatchClient,
  batchId: string,
): Promise<SweepOutcome> {
  let outcome: SweepOutcome;
  try {
    outcome =
      (await client.delete(batchId)) === "deleted" ? "deleted" : "running";
  } catch (error) {
    logger.warn(
      { batchId, ...errorFields(error) },
      "[nocturne] A Miner batch could not be deleted; trying again later",
    );
    return "kept";
  }
  if (outcome === "running") {
    try {
      await client.cancel(batchId);
    } catch (error) {
      logger.warn(
        { batchId, ...errorFields(error) },
        "[nocturne] A Miner batch could not be cancelled",
      );
    }
  }
  return outcome;
}

/**
 * The client of the key that sent the batches, while it reaches their
 * account; `gone` when the key is gone or reaches another account,
 * `unknown` when that cannot be told now.
 */
async function keyOf(
  batch: MinerBatch,
): Promise<OpenRouterBatchClient | "gone" | "unknown"> {
  let client: OpenRouterBatchClient | null;
  try {
    client = await clientOfKey(batch.llmApiKeyId);
  } catch (error) {
    // A Vault outage: the run waits rather than fail and have the sweep
    // delete batches it paid for.
    logger.warn(
      errorFields(error),
      "[nocturne] The key of the Miner's batches could not be read; trying again later",
    );
    return "unknown";
  }
  if (!client) return "gone";
  if (client.account === batch.account) return client;
  // The key's secret changed. A batch of ours it can read shows it is
  // still the same account; no such batch, and it counts as another one.
  const probe =
    batch.slots.find(
      (slot): slot is Slot & { status: "submitted" } =>
        slot.status === "submitted" && !slot.adopted,
    ) ?? batch.deletes[0];
  switch (probe ? await reaches(client, probe.batchId) : "no") {
    case "yes":
      batch.account = client.account;
      return client;
    case "no":
      return "gone";
    case "unknown":
      return "unknown";
  }
}

function keyFailedTooLong(batch: MinerBatch): boolean {
  return (
    batch.keyFailingSince !== undefined &&
    Date.now() - Date.parse(batch.keyFailingSince) > KEY_FAILING_FOR_MS
  );
}

/** Note whether the key works; true when that changed (to save). */
function noteKey(batch: MinerBatch, key: "works" | "failing"): boolean {
  if ((key === "failing") === (batch.keyFailingSince !== undefined)) {
    return false;
  }
  if (key === "failing") batch.keyFailingSince = new Date().toISOString();
  else delete batch.keyFailingSince;
  return true;
}

/** Whether the client's account has the batch; `unknown` when it cannot tell. */
async function reaches(
  client: OpenRouterBatchClient,
  batchId: string,
): Promise<"yes" | "no" | "unknown"> {
  try {
    return (await client.get(batchId)) === "gone" ? "no" : "yes";
  } catch (error) {
    logger.warn(
      { batchId, ...errorFields(error) },
      "[nocturne] A Miner batch could not be read to check its key",
    );
    return "unknown";
  }
}

/** Listed batches that may be the one noted: model, size, time. */
function candidatesOf(
  listed: Batch[],
  noted: {
    models: string[];
    requests: number;
    sentAt: Date;
    /** Batches known to be another slot's. */
    taken: Set<string>;
  },
): Batch[] {
  return listed.filter(
    (candidate) =>
      !noted.taken.has(candidate.id) &&
      noted.models.includes(candidate.model) &&
      (candidate.endpoint ?? "/v1/chat/completions") ===
        "/v1/chat/completions" &&
      // A list that leaves the size out still matches on the rest.
      (candidate.request_counts?.total ?? noted.requests) === noted.requests &&
      candidate.created_at * 1000 >= noted.sentAt.getTime() - CREATED_SKEW_MS,
  );
}

/**
 * Whose results these are: `ours` when there are some and every one
 * carries one of our `custom_id`s, `foreign` when any does not, `unknown`
 * when there are none.
 */
function ownershipOf(
  results: BatchResult[],
  customIds: string[],
): "ours" | "foreign" | "unknown" {
  if (results.length === 0) return "unknown";
  const ours = new Set(customIds);
  return results.every(({ custom_id }) => ours.has(custom_id))
    ? "ours"
    : "foreign";
}

/** The session's requests; null, with a warning, when it cannot be read. */
async function requestsOf(
  codingSessionId: string,
  lease: NocturneRunLease,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof minerRequests>> | null> {
  try {
    return await minerRequests(codingSessionId, lease, signal);
  } catch (error) {
    if (signal.aborted || error instanceof NocturneLostClaim) throw error;
    // The Miner's own calls go through it after the stage, and count it.
    logger.warn(
      { codingSessionId, errorName: errorName(error) },
      "[nocturne] A session could not be planned for the Miner's batch",
    );
    return null;
  }
}

/** How the stage settled sessions: a batch that may still run wins. */
function settledOf(
  batch: MinerBatch,
): Record<string, MinerSessionOutcome | "failed"> {
  const settled: Record<string, MinerSessionOutcome | "failed"> = {
    ...batch.finished,
  };
  for (const slot of batch.slots) {
    if (slot.status !== "failed_closed") continue;
    for (const customId of slot.customIds) {
      settled[batch.requests[customId].codingSessionId] = "failed";
    }
  }
  return settled;
}

/** The stage's end: how it settled sessions, and `why` some failed, if any did. */
function doneOf(batch: MinerBatch, why: string) {
  const settled = settledOf(batch);
  const failed = Object.values(settled).filter((o) => o === "failed").length;
  const notice =
    failed === 0
      ? null
      : `The Miner could not finish ${failed} sessions: ${why}`;
  return { failed, result: { done: true as const, settled, notice } };
}

/**
 * An equal share of the batch's tokens and cost, for each answer whose
 * result does not give its own.
 */
function shareOf(
  usage: Batch["usage"],
  results: Array<BatchResult | undefined>,
): { usage: NocturneCalls["usage"]; cost: number | undefined } {
  const answered = results.filter(
    (result) => result?.response?.status_code === 200,
  ).length;
  if (!usage || answered === 0) {
    return { usage: { inputTokens: 0, outputTokens: 0 }, cost: undefined };
  }
  return {
    usage: {
      inputTokens: Math.round((usage.prompt_tokens ?? 0) / answered),
      outputTokens: Math.round((usage.completion_tokens ?? 0) / answered),
    },
    cost: typeof usage.cost === "number" ? usage.cost / answered : undefined,
  };
}

/**
 * The client of the key that sent a batch: only its account has it. Null
 * when the key is gone or has no secret; throws when it cannot be read.
 */
async function clientOfKey(
  llmApiKeyId: string,
): Promise<OpenRouterBatchClient | null> {
  const resolved = await resolveApiKeyFromChatApiKey(llmApiKeyId);
  if (resolved?.provider !== "openrouter" || !resolved.apiKey) return null;
  return new OpenRouterBatchClient({
    baseUrl: resolved.baseUrl ?? config.llm.openrouter.baseUrl,
    apiKey: resolved.apiKey,
  });
}

type PlannedRequest = { customId: string; bytes: number };

/**
 * Note the session's requests in the batch, each under a new `custom_id`,
 * with the prompt characters each adds to its batch.
 */
function noteRequests(
  batch: MinerBatch,
  codingSessionId: string,
  requests: MinerRequest[],
): PlannedRequest[] {
  return requests.map((request) => {
    const customId = uuidv7();
    batch.requests[customId] = {
      codingSessionId,
      pieceKey: request.pieceKey,
      part: request.part,
      inputHash: request.inputHash,
      evidenceHash: request.evidenceHash,
      outcome: "pending",
    };
    const bytes = request.prompt.system.length + request.prompt.user.length;
    return { customId, bytes };
  });
}

/** The requests in batches under the API's limits, in their order. */
function slotsOf(planned: PlannedRequest[]): Slot[] {
  const slots: Slot[] = [];
  let current: string[] = [];
  let chars = 0;
  const close = () => {
    slots.push({ id: uuidv7(), status: "planned", customIds: current });
    current = [];
    chars = 0;
  };
  for (const { customId, bytes } of planned) {
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_REQUESTS || chars + bytes > MAX_BATCH_CHARS)
    ) {
      close();
    }
    current.push(customId);
    chars += bytes;
  }
  if (current.length > 0) close();
  return slots;
}

/** Change a slot in place: the state holds it. */
function replace(slot: Slot, next: Slot): void {
  for (const key of Object.keys(slot))
    delete (slot as Record<string, unknown>)[key];
  Object.assign(slot, next);
}

function settled(slot: Slot, status: SettledSlot["status"]): SettledSlot {
  return { id: slot.id, status, customIds: slot.customIds };
}

/** A batch that may run though it cannot be read: its sessions fail (`settledOf`). */
function failClosed(slot: Slot): void {
  replace(slot, settled(slot, "failed_closed"));
}

/**
 * A result's answer, or why it has none; never its error text. Every
 * request answered with HTTP 200 was billed, text or not.
 */
function answerOf(
  result: BatchResult | undefined,
):
  | { ok: true; text: string; billed: Billed }
  | { ok: false; failure: string; billed: Billed | null } {
  if (!result) {
    return {
      ok: false,
      failure: "The batch ended without an answer.",
      billed: null,
    };
  }
  const status = result.response?.status_code;
  if (status !== 200) {
    return {
      ok: false,
      failure:
        status === undefined
          ? `The batch request failed (${result.error?.type ?? "error"}).`
          : `The model provider answered with HTTP ${status}.`,
      billed: null,
    };
  }
  const body = (result.response?.body ?? {}) as CompletionBody;
  const billed: Billed = {
    usage: body.usage
      ? {
          inputTokens: body.usage.prompt_tokens ?? 0,
          outputTokens: body.usage.completion_tokens ?? 0,
        }
      : undefined,
    reportedCost:
      typeof body.usage?.cost === "number" ? body.usage.cost : undefined,
  };
  const text = body.choices?.[0]?.message?.content;
  return typeof text === "string"
    ? { ok: true, text, billed }
    : { ok: false, failure: "The batch answer held no text.", billed };
}

/** What a result says it billed. */
type Billed = {
  /** Undefined when the result does not say: the batch's is shared. */
  usage: NocturneCalls["usage"] | undefined;
  reportedCost: number | undefined;
};

type CompletionBody = {
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: unknown;
  };
};

const TERMINAL = new Set(["completed", "failed", "expired", "cancelled"]);

function expiresAtOf(expiresAt: number | null | undefined): string | null {
  return typeof expiresAt === "number"
    ? new Date(expiresAt * 1000).toISOString()
    : null;
}

function isPastDeadline(slot: Slot & { status: "submitted" }): boolean {
  const deadline = slot.expiresAt
    ? new Date(slot.expiresAt).getTime()
    : new Date(slot.at).getTime() + NO_DEADLINE_MS;
  return Date.now() > deadline + EXPIRY_GRACE_MS;
}

/** A tenth of the oldest wait so far, between one and ten minutes. */
function nextStepAt(waiting: Slot[]): Date {
  const since = waiting.flatMap((slot) =>
    slot.status === "submitted" || slot.status === "intent"
      ? [new Date(slot.at).getTime()]
      : [],
  );
  const age = since.length > 0 ? Date.now() - Math.min(...since) : 0;
  const delay = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, age / 10));
  return new Date(Date.now() + delay);
}

/** What a log may say of an error: never its message, which may quote a body. */
function errorFields(error: unknown): {
  errorName: string | undefined;
  status: number | null;
} {
  return { errorName: errorName(error), status: batchErrorStatus(error) };
}
