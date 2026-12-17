import { systemPrompt } from "@archestra/dreamer-rs";
import config from "@/config";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import logger from "@/logging";
import DreamerMinerBatchModel from "@/models/dreamer-miner-batch";
import { storeDreamerAttempt } from "@/services/dreamer-llm";
import { getDreamerSettings } from "@/services/dreamer-settings";
import {
  type Batch,
  type BatchResult,
  OpenRouterBatchClient,
} from "@/services/openrouter-batch";
import {
  applyMinerAnswers,
  type MinerRequest,
  minerRequests,
  resolveMinerModel,
} from "@/services/session-upload-dreamer";
import { uuidv7 } from "@/utils/uuid";

/**
 * The Miner through OpenRouter's Batch API: about half the price, answers
 * within a day. On when the dreamer settings ask for it and the Miner's model
 * is served by OpenRouter with a batch variant; otherwise the Miner calls the
 * model as it always does.
 *
 * The run keeps the stage in its state, so each step resumes from it: the
 * run's sessions as they were when it started, and each request by its
 * `custom_id` (its `interactions` row id) with the piece, the part and the
 * hashes its answer is checked against. The state holds no session text and
 * no record id, so a retraction drops an answer, not the stage.
 *
 * - A batch is noted in the state before it is sent. A send whose answer
 *   never came is looked for among the batches OpenRouter lists; one not
 *   found for sure is not sent again (it may be running, and paid for): its
 *   sessions count as failed for this run.
 * - The stage polls by handing its task back to the queue with a time
 *   (`TaskReschedule`), and a batch past its deadline counts as expired.
 * - A finished batch writes one `interactions` row per request, at the batch
 *   price, and its answers are applied as the Miner applies its own.
 *   Requests that failed are sent once more in a new batch; what fails again
 *   is left to the Miner's own calls, which run after the stage.
 * - A batch whose results are kept is deleted from OpenRouter (it would keep
 *   them 30 days); one that cannot be deleted yet is tried again next step.
 * - Every batch known to be sent is also noted outside the state
 *   (`dreamer_miner_batches`), so one of a run that fails, goes stale or is
 *   scrubbed (all drop the state) is still deleted:
 *   `deleteOrphanMinerBatches`.
 */
export async function startMinerBatch(params: {
  organizationId: string;
  sessions: string[];
}): Promise<MinerBatchState | null> {
  const { organizationId, sessions } = params;
  if (sessions.length === 0) return null;
  if (!(await getDreamerSettings(organizationId)).minerBatch) return null;
  const miner = await resolveMinerModel(organizationId);
  const client = clientOf(miner);
  if (miner.provider !== "openrouter" || !client) return null;
  let variant: Awaited<ReturnType<OpenRouterBatchClient["batchVariant"]>>;
  try {
    variant = await client.batchVariant(miner.modelName);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "[dreamer] The Miner's model list could not be read; the Miner calls the model directly",
    );
    return null;
  }
  if (!variant) return null;

  const batch: MinerBatch = {
    sessions,
    model: miner.modelName,
    names: variant.names,
    price: variant.price,
    generation: 0,
    requests: {},
    slots: [],
    failedClosed: [],
    deletes: [],
  };
  const planned: Array<{ customId: string; bytes: number }> = [];
  for (const codingSessionId of sessions) {
    for (const request of (await requestsOf(codingSessionId)) ?? []) {
      const customId = uuidv7();
      batch.requests[customId] = requestEntry(codingSessionId, request, 0);
      planned.push({ customId, bytes: request.prompt.length });
    }
  }
  if (planned.length === 0) return null;
  batch.slots = slotsOf(planned, 0);
  return { version: MINER_BATCH_VERSION, stage: "miner", minerBatch: batch };
}

/**
 * One step of the stage: delete what is kept, find batches sent with no
 * answer, read the running ones, send what is planned, and when a
 * generation is over, plan its resubmission. `done` with the sessions the
 * Miner's own calls must not review again (their batch may still run);
 * else the time of the next step.
 */
export async function advanceMinerBatch(params: {
  organizationId: string;
  runId: string;
  state: MinerBatchState;
  /** Save the state, or throw when the run is no longer the worker's. */
  save: () => Promise<void>;
  /** Count the tokens of an answer the batch gave. */
  addUsage: (usage: TokenUsage) => Promise<void>;
  /** The worker shuts down: the step stops before its next write. */
  signal: AbortSignal;
}): Promise<
  { done: true; failedClosed: string[] } | { done: false; at: Date }
> {
  const { state, save } = params;
  const batch = state.minerBatch;
  const miner = await resolveMinerModel(params.organizationId);
  const client = clientOf(miner);
  if (!client) {
    // The key lost its secret: nothing more can be sent or read.
    for (const slot of batch.slots) {
      if (slot.status === "intent" || slot.status === "submitted") {
        failClosed(batch, slot);
      }
      if (slot.status === "planned") settle(batch, slot, "rejected");
    }
    await save();
    return { done: true, failedClosed: batch.failedClosed };
  }
  const step = new Step({
    ...params,
    llmApiKeyId: miner.keyId,
    batch,
    client,
    system: systemPrompt(),
    maxTokens: miner.maxOutputTokens,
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
  if (batch.slots.every(isSettled) && batch.generation === 0) {
    await step.planResubmission();
    for (const slot of batch.slots) {
      if (slot.status === "planned") await step.submit(slot);
    }
  }
  await step.deleteKept();
  const waiting = batch.slots.filter(
    (slot) =>
      slot.status === "planned" ||
      slot.status === "intent" ||
      slot.status === "submitted",
  );
  if (waiting.length === 0 && batch.deletes.length === 0) {
    return { done: true, failedClosed: batch.failedClosed };
  }
  return { done: false, at: nextStepAt(waiting) };
}

export type MinerBatchState = {
  version: typeof MINER_BATCH_VERSION;
  /** The run's step, as the run shows it. */
  stage: "miner";
  minerBatch: MinerBatch;
};

export function isMinerBatchState(state: unknown): state is MinerBatchState {
  const s = state as Partial<MinerBatchState> | null;
  return (
    s?.version === MINER_BATCH_VERSION &&
    s.stage === "miner" &&
    typeof s.minerBatch === "object" &&
    s.minerBatch !== null
  );
}

// === internal ===

const MINER_BATCH_VERSION = 1;
/** Requests and prompt characters of one batch (the API takes up to 200 MB). */
const MAX_BATCH_REQUESTS = 5_000;
const MAX_BATCH_CHARS = 64 * 1024 * 1024;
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
/** Looks among the listed batches for one sent with no answer. */
const MAX_LOOKS = 3;
/** Reads of a finished batch whose results are not ready, before they count as missing. */
const MAX_SETTLING_READS = 5;
/** Deletes the run's own steps try before leaving a batch to `deleteOrphanMinerBatches`. */
const MAX_DELETE_TRIES = 10;
/**
 * How long an orphaned batch is tried before it is left to OpenRouter's
 * 30-day retention: past the longest a batch runs (`NO_DEADLINE_MS`).
 */
const ORPHAN_DELETE_FOR_MS = 7 * 24 * 60 * 60_000;

type TokenUsage = { inputTokens: number; outputTokens: number };

type MinerBatch = {
  /** The run's sessions, as they were when it started. */
  sessions: string[];
  /** The Miner's model, and the names a batch of it may report. */
  model: string;
  names: string[];
  /** USD per token of the model's batch variant, when the stage started. */
  price: { prompt: number; completion: number };
  /** 0: the first batches; 1: the one resubmission of what failed. */
  generation: 0 | 1;
  /** By `custom_id`, which is also the request's `interactions` row id. */
  requests: Record<string, BatchRequest>;
  slots: Slot[];
  /** Sessions with a batch that may be running though it is not found. */
  failedClosed: string[];
  /** Batches whose results are kept, still to delete. */
  deletes: Array<{ batchId: string; tries: number }>;
};

type BatchRequest = {
  codingSessionId: string;
  pieceKey: string;
  part: { from: number; to: number };
  inputHash: string;
  evidenceHash: string;
  generation: 0 | 1;
  outcome: "pending" | "applied" | "dropped" | "failed" | "unsent";
};

/** One batch: planned, then noted as sent, then sent, then settled. */
type Slot = { generation: 0 | 1; customIds: string[] } & (
  | { status: "planned" }
  | {
      status: "intent";
      at: string;
      /** Looks for it among the listed batches so far. */
      looks?: number;
    }
  | {
      status: "submitted";
      at: string;
      batchId: string;
      expiresAt: string | null;
      /** Found by the list, not by the answer to its send. */
      adopted?: true;
      /** Reads that found it finished but its results not ready. */
      settling?: number;
    }
  /** Its results are applied. */
  | { status: "collected"; batchId: string }
  /** Not sent (OpenRouter refused it): the Miner's own calls take it. */
  | { status: "rejected" }
  /** Sent with no answer and not found: never sent again. */
  | { status: "failed_closed" }
);

function isSettled(slot: Slot): boolean {
  return (
    slot.status === "collected" ||
    slot.status === "rejected" ||
    slot.status === "failed_closed"
  );
}

class Step {
  constructor(
    private readonly params: {
      organizationId: string;
      runId: string;
      llmApiKeyId: string;
      batch: MinerBatch;
      client: OpenRouterBatchClient;
      system: string;
      maxTokens: number | undefined;
      signal: AbortSignal;
      save: () => Promise<void>;
      addUsage: (usage: TokenUsage) => Promise<void>;
    },
  ) {}

  /** A batch known to be sent, noted before the state shows it. */
  private async note(batchId: string): Promise<void> {
    const { organizationId, runId, llmApiKeyId } = this.params;
    await DreamerMinerBatchModel.record({
      batchId,
      organizationId,
      runId,
      llmApiKeyId,
    });
  }

  /** Delete batches whose results are kept; one still running waits. */
  async deleteKept(): Promise<void> {
    const { batch, client, save } = this.params;
    if (batch.deletes.length === 0) return;
    const left: MinerBatch["deletes"] = [];
    for (const entry of batch.deletes) {
      if ((await deleteBatch(client, entry.batchId)) === "deleted") {
        await DreamerMinerBatchModel.forget(entry.batchId);
        continue;
      }
      if (entry.tries + 1 >= MAX_DELETE_TRIES) {
        // Left to `deleteOrphanMinerBatches`, which keeps trying.
        continue;
      }
      left.push({ ...entry, tries: entry.tries + 1 });
    }
    batch.deletes = left;
    await save();
  }

  /**
   * Note the batch, then send it. A batch OpenRouter refused goes to the
   * Miner's own calls; one whose send got no answer is looked for next step.
   */
  async submit(slot: Slot & { status: "planned" }): Promise<void> {
    const { batch, client, save, signal } = this.params;
    const requests = await this.bodiesOf(slot.customIds);
    signal.throwIfAborted();
    if (requests.length === 0) {
      settle(batch, slot, "rejected");
      await save();
      return;
    }
    const at = new Date().toISOString();
    replace(slot, {
      status: "intent",
      at,
      generation: slot.generation,
      customIds: requests.map(({ custom_id }) => custom_id),
    });
    await save();
    const created = await client.create({ model: batch.model, requests });
    switch (created.outcome) {
      case "created":
        await this.note(created.batch.id);
        replace(slot, {
          status: "submitted",
          at,
          generation: slot.generation,
          customIds: slot.customIds,
          batchId: created.batch.id,
          expiresAt: expiresAtOf(created.batch.expires_at),
        });
        break;
      case "rejected":
        logger.warn(
          { status: created.status, requests: requests.length },
          "[dreamer] OpenRouter refused a Miner batch; the Miner calls the model directly",
        );
        settle(batch, slot, "rejected");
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
   * is it (its results are checked by `custom_id` before they are applied).
   * None or several: it is not sent again.
   */
  async reconcile(slot: Slot & { status: "intent" }): Promise<void> {
    const { batch, client, save } = this.params;
    const at = new Date(slot.at);
    let listed: Awaited<ReturnType<OpenRouterBatchClient["listSince"]>>;
    try {
      listed = await client.listSince(new Date(at.getTime() - CREATED_SKEW_MS));
    } catch (error) {
      logger.warn(
        { error: messageOf(error) },
        "[dreamer] OpenRouter's batches could not be listed; trying again later",
      );
      return;
    }
    const adopted = new Set(
      batch.slots.flatMap((other) =>
        other.status === "submitted" || other.status === "collected"
          ? [other.batchId]
          : [],
      ),
    );
    const found = listed.filter(
      (candidate) =>
        !adopted.has(candidate.id) &&
        batch.names.includes(candidate.model) &&
        (candidate.endpoint ?? "/v1/chat/completions") ===
          "/v1/chat/completions" &&
        candidate.request_counts?.total === slot.customIds.length &&
        candidate.created_at * 1000 >= at.getTime() - CREATED_SKEW_MS,
    );
    if (found.length === 0 && (slot.looks ?? 0) + 1 < MAX_LOOKS) {
      // Not listed yet, maybe: looked for again next step.
      slot.looks = (slot.looks ?? 0) + 1;
    } else if (found.length === 1) {
      await this.note(found[0].id);
      replace(slot, {
        status: "submitted",
        at: slot.at,
        generation: slot.generation,
        customIds: slot.customIds,
        batchId: found[0].id,
        expiresAt: expiresAtOf(found[0].expires_at),
        adopted: true,
      });
    } else {
      logger.warn(
        { candidates: found.length, requests: slot.customIds.length },
        "[dreamer] A Miner batch sent with no answer was not found; its sessions are not reviewed in this run",
      );
      failClosed(batch, slot);
    }
    await save();
  }

  /** Read a sent batch; a finished one has its results applied. */
  async poll(slot: Slot & { status: "submitted" }): Promise<void> {
    const { batch, client, save, signal } = this.params;
    let results: BatchResult[] | "not_ready" | "gone";
    let usage: Batch["usage"] = null;
    try {
      const read = await client.get(slot.batchId);
      if (read === "gone") {
        results = [];
      } else if (TERMINAL.has(read.status)) {
        usage = read.usage;
        results = await client.results(slot.batchId);
        if (results === "gone") results = [];
        if (results === "not_ready") {
          // Finished, with results that do not come: after a few reads,
          // what it did not answer counts as failed.
          slot.settling = (slot.settling ?? 0) + 1;
          if (slot.settling >= MAX_SETTLING_READS) results = [];
        }
      } else {
        results = "not_ready";
      }
    } catch (error) {
      logger.warn(
        { batchId: slot.batchId, error: messageOf(error) },
        "[dreamer] A Miner batch could not be read; trying again later",
      );
      results = "not_ready";
    }
    signal.throwIfAborted();
    if (results === "not_ready") {
      if (!isPastDeadline(slot)) {
        await save();
        return;
      }
      // Long past its deadline: what it did not answer counts as failed.
      logger.warn(
        { batchId: slot.batchId },
        "[dreamer] A Miner batch is past its deadline; its requests count as failed",
      );
      results = [];
    }
    const ours = new Set(slot.customIds);
    if (
      results.some(({ custom_id }) => !ours.has(custom_id)) ||
      (slot.adopted && !results.some(({ custom_id }) => ours.has(custom_id)))
    ) {
      // A batch found by the list but not shown to be ours (it may be
      // someone else's, so it is left alone): ours is lost.
      logger.warn(
        { batchId: slot.batchId },
        "[dreamer] A batch taken for the Miner's is not; its sessions are not reviewed in this run",
      );
      if (slot.adopted) await DreamerMinerBatchModel.forget(slot.batchId);
      failClosed(batch, slot);
      await save();
      return;
    }
    await this.collect(slot.customIds, results, usage);
    batch.deletes.push({ batchId: slot.batchId, tries: 0 });
    replace(slot, {
      status: "collected",
      generation: slot.generation,
      customIds: slot.customIds,
      batchId: slot.batchId,
    });
    await save();
  }

  /**
   * Requests that failed (with no answer, or one with no JSON) and were
   * not sent again yet go in a new batch, once, each under a new id.
   */
  async planResubmission(): Promise<void> {
    const { batch, save } = this.params;
    batch.generation = 1;
    const failed = Object.values(batch.requests).filter(
      (request) => request.generation === 0 && request.outcome === "failed",
    );
    const wanted = new Map<string, Set<string>>();
    for (const { codingSessionId, pieceKey } of failed) {
      const pieces = wanted.get(codingSessionId) ?? new Set<string>();
      pieces.add(pieceKey);
      wanted.set(codingSessionId, pieces);
    }
    const planned: Array<{ customId: string; bytes: number }> = [];
    for (const [codingSessionId, pieces] of wanted) {
      for (const request of (await requestsOf(codingSessionId)) ?? []) {
        if (!pieces.has(request.pieceKey)) continue;
        const customId = uuidv7();
        batch.requests[customId] = requestEntry(codingSessionId, request, 1);
        planned.push({ customId, bytes: request.prompt.length });
      }
    }
    batch.slots.push(...slotsOf(planned, 1));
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
    const { batch, system, maxTokens } = this.params;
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
        ((await requestsOf(codingSessionId)) ?? []).map((request) => [
          request.pieceKey,
          request,
        ]),
      );
      for (const customId of ids) {
        const planned = batch.requests[customId];
        const request = now.get(planned.pieceKey);
        if (
          !request ||
          request.inputHash !== planned.inputHash ||
          request.evidenceHash !== planned.evidenceHash
        ) {
          planned.outcome = "unsent";
          continue;
        }
        bodies.push({
          custom_id: customId,
          body: {
            model: batch.model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: request.prompt },
            ],
            ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
          },
        });
      }
    }
    return bodies;
  }

  /**
   * One `interactions` row per request, then the answers applied per
   * session. A request with no answer, or one with no JSON, failed.
   */
  private async collect(
    customIds: string[],
    results: BatchResult[],
    batchUsage: Batch["usage"],
  ): Promise<void> {
    const { batch, addUsage } = this.params;
    const byId = new Map(results.map((result) => [result.custom_id, result]));
    const share = shareOf(
      batchUsage,
      customIds.map((id) => byId.get(id)),
    );
    const answers = new Map<
      string,
      Array<{ customId: string; text: string }>
    >();
    for (const customId of customIds) {
      const request = batch.requests[customId];
      const answer = answerOf(byId.get(customId));
      if (answer.ok) {
        const usage = answer.usage ?? share.usage;
        await storeDreamerAttempt(customId, rowParams(batch), {
          ok: true,
          usage,
          cost:
            answer.reportedCost ??
            (answer.usage
              ? usage.inputTokens * batch.price.prompt +
                usage.outputTokens * batch.price.completion
              : share.cost),
          finishReason: "stop",
        });
        await addUsage(usage);
        const list = answers.get(request.codingSessionId) ?? [];
        list.push({ customId, text: answer.text });
        answers.set(request.codingSessionId, list);
      } else {
        await storeDreamerAttempt(customId, rowParams(batch), {
          ok: false,
          failure: answer.failure,
        });
        request.outcome = "failed";
      }
    }
    for (const [codingSessionId, given] of answers) {
      let outcomes: Awaited<ReturnType<typeof applyMinerAnswers>>;
      try {
        outcomes = await applyMinerAnswers({
          codingSessionId,
          answers: given.map(({ customId, text }) => ({
            pieceKey: batch.requests[customId].pieceKey,
            inputHash: batch.requests[customId].inputHash,
            evidenceHash: batch.requests[customId].evidenceHash,
            text,
          })),
        });
      } catch (error) {
        // As the Miner's own calls skip a session that fails: they review
        // it after the stage, and count it.
        logger.warn(
          { codingSessionId, errorName: nameOf(error) },
          "[dreamer] The Miner's batch answers of a session could not be applied",
        );
        for (const { customId } of given) {
          batch.requests[customId].outcome = "unsent";
        }
        continue;
      }
      for (const { customId } of given) {
        const request = batch.requests[customId];
        const outcome = outcomes.get(request.pieceKey) ?? "dropped";
        request.outcome = outcome === "no_json" ? "failed" : outcome;
      }
    }
  }
}

/**
 * Delete the organization's batches no run waits on any more: those of a
 * run that ended, failed, went stale or was scrubbed. A batch still running
 * is asked to stop and deleted by a later call. How many are left.
 */
export async function deleteOrphanMinerBatches(
  organizationId: string,
): Promise<number> {
  const orphans = (await DreamerMinerBatchModel.findAll(organizationId)).filter(
    (row) => !isAwaited(row),
  );
  if (orphans.length === 0) return 0;
  const clients = new Map<string, OpenRouterBatchClient | null>();
  let left = 0;
  for (const { batchId, llmApiKeyId, createdAt } of orphans) {
    if (!clients.has(llmApiKeyId)) {
      clients.set(llmApiKeyId, await clientOfKey(llmApiKeyId));
    }
    const client = clients.get(llmApiKeyId) ?? null;
    const outcome = client ? await deleteBatch(client, batchId) : "kept";
    if (outcome === "running" && client) {
      try {
        await client.cancel(batchId);
      } catch (error) {
        logger.warn(
          { batchId, error: messageOf(error) },
          "[dreamer] A Miner batch could not be cancelled",
        );
      }
    }
    if (
      outcome !== "deleted" &&
      Date.now() - createdAt.getTime() < ORPHAN_DELETE_FOR_MS
    ) {
      left += 1;
      continue;
    }
    if (outcome !== "deleted") {
      logger.warn(
        { batchId },
        "[dreamer] A Miner batch could not be deleted; OpenRouter removes it after 30 days",
      );
    }
    await DreamerMinerBatchModel.forget(batchId);
  }
  return left;
}

/**
 * A batch the state of a live run still reads or deletes itself. While the
 * run has a batch noted but not shown as sent (a step stopped between the
 * two), each of its batches may be that one.
 */
function isAwaited(row: {
  batchId: string;
  runStatus: string | null;
  runState: unknown;
}): boolean {
  if (row.runStatus !== "queued" && row.runStatus !== "running") return false;
  if (!isMinerBatchState(row.runState)) return false;
  const { slots, deletes } = row.runState.minerBatch;
  return (
    slots.some(
      (slot) =>
        slot.status === "intent" ||
        (slot.status === "submitted" && slot.batchId === row.batchId),
    ) || deletes.some(({ batchId }) => batchId === row.batchId)
  );
}

async function deleteBatch(
  client: OpenRouterBatchClient,
  batchId: string,
): Promise<"deleted" | "running" | "kept"> {
  try {
    return (await client.delete(batchId)) === "deleted" ? "deleted" : "running";
  } catch (error) {
    logger.warn(
      { batchId, error: messageOf(error) },
      "[dreamer] A Miner batch could not be deleted; trying again later",
    );
    return "kept";
  }
}

/** The session's requests; null, with a warning, when it cannot be read. */
async function requestsOf(
  codingSessionId: string,
): Promise<MinerRequest[] | null> {
  try {
    return await minerRequests(codingSessionId);
  } catch (error) {
    // The Miner's own calls go through it after the stage, and count it.
    logger.warn(
      { codingSessionId, errorName: nameOf(error) },
      "[dreamer] A session could not be planned for the Miner's batch",
    );
    return null;
  }
}

/**
 * An equal share of the batch's tokens and cost, for each answer whose
 * result does not give its own.
 */
function shareOf(
  usage: Batch["usage"],
  results: Array<BatchResult | undefined>,
): { usage: TokenUsage; cost: number | undefined } {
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

function clientOf(miner: {
  provider: string;
  apiKey: string | undefined;
  baseUrl: string | null;
}): OpenRouterBatchClient | null {
  if (miner.provider !== "openrouter" || !miner.apiKey) return null;
  return new OpenRouterBatchClient({
    baseUrl: miner.baseUrl ?? config.llm.openrouter.baseUrl,
    apiKey: miner.apiKey,
  });
}

/** The client of the key that sent a batch: only its account can delete it. */
async function clientOfKey(
  llmApiKeyId: string,
): Promise<OpenRouterBatchClient | null> {
  try {
    const resolved = await resolveApiKeyFromChatApiKey(llmApiKeyId);
    return resolved
      ? clientOf({ ...resolved, apiKey: resolved.apiKey ?? undefined })
      : null;
  } catch (error) {
    logger.warn(
      { errorName: nameOf(error) },
      "[dreamer] The key of a Miner batch could not be read to delete it",
    );
    return null;
  }
}

function requestEntry(
  codingSessionId: string,
  request: MinerRequest,
  generation: 0 | 1,
): BatchRequest {
  return {
    codingSessionId,
    pieceKey: request.pieceKey,
    part: request.part,
    inputHash: request.inputHash,
    evidenceHash: request.evidenceHash,
    generation,
    outcome: "pending",
  };
}

/** The requests in batches under the API's limits, in their order. */
function slotsOf(
  planned: Array<{ customId: string; bytes: number }>,
  generation: 0 | 1,
): Slot[] {
  const slots: Slot[] = [];
  let current: string[] = [];
  let chars = 0;
  for (const { customId, bytes } of planned) {
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_REQUESTS || chars + bytes > MAX_BATCH_CHARS)
    ) {
      slots.push({ status: "planned", generation, customIds: current });
      current = [];
      chars = 0;
    }
    current.push(customId);
    chars += bytes;
  }
  if (current.length > 0) {
    slots.push({ status: "planned", generation, customIds: current });
  }
  return slots;
}

/** Change a slot in place: the state holds it. */
function replace(slot: Slot, next: Slot): void {
  for (const key of Object.keys(slot))
    delete (slot as Record<string, unknown>)[key];
  Object.assign(slot, next);
}

function settle(batch: MinerBatch, slot: Slot, status: "rejected"): void {
  for (const customId of slot.customIds) {
    const request = batch.requests[customId];
    if (request.outcome === "pending") request.outcome = "unsent";
  }
  replace(slot, {
    status,
    generation: slot.generation,
    customIds: slot.customIds,
  });
}

function failClosed(batch: MinerBatch, slot: Slot): void {
  const sessions = new Set(batch.failedClosed);
  for (const customId of slot.customIds) {
    sessions.add(batch.requests[customId].codingSessionId);
  }
  batch.failedClosed = [...sessions];
  replace(slot, {
    status: "failed_closed",
    generation: slot.generation,
    customIds: slot.customIds,
  });
}

function rowParams(batch: MinerBatch) {
  return {
    source: "dreamer:miner" as const,
    provider: "openrouter" as const,
    modelName: batch.model,
  };
}

/** A result's answer, or why it has none; never its error text. */
function answerOf(result: BatchResult | undefined):
  | {
      ok: true;
      text: string;
      /** Undefined when the result does not say: the batch's is shared. */
      usage: TokenUsage | undefined;
      reportedCost: number | undefined;
    }
  | { ok: false; failure: string } {
  if (!result) {
    return { ok: false, failure: "The batch ended without an answer." };
  }
  const status = result.response?.status_code;
  if (status !== 200) {
    return {
      ok: false,
      failure:
        status === undefined
          ? `The batch request failed (${result.error?.type ?? "error"}).`
          : `The model provider answered with HTTP ${status}.`,
    };
  }
  const body = (result.response?.body ?? {}) as CompletionBody;
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== "string") {
    return { ok: false, failure: "The batch answer held no text." };
  }
  return {
    ok: true,
    text,
    usage: body.usage
      ? {
          inputTokens: body.usage.prompt_tokens ?? 0,
          outputTokens: body.usage.completion_tokens ?? 0,
        }
      : undefined,
    reportedCost:
      typeof body.usage?.cost === "number" ? body.usage.cost : undefined,
  };
}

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

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
