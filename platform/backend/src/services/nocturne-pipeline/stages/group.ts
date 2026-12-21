import type * as Wire from "@archestra/nocturne-rs/wire";
import { rawEmbedder } from "@/knowledge-base/embedder";
import { EmbeddingModelNotConfigured } from "@/knowledge-base/errors";
import logger from "@/logging";
import { evidenceVersionOf } from "@/models/nocturne-evidence";
import NocturneInsightModel from "@/models/nocturne-insight";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneRunModel from "@/models/nocturne-run";
import { NocturneModelFailed } from "../../nocturne-llm";
import { NocturneRunError, serialized } from "../../nocturne-run-support";
import { nocturneCore } from "../core";
import { askOf, resolveModel } from "../run/calls";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";
import type { CuratorStage, GrouperStage } from "../run/state";

/**
 * The Grouper's stage, as the core's run machine (`nocturne_core::run`) steps
 * it: from the records of the run's sessions (`sessions`), or from the state
 * a run saved, to the insights the Curator starts from. The job reads the
 * records, embeds, asks the model (up to GROUPER_CONCURRENCY calls at a time)
 * and saves the run where the machine says to; what to group, ask again or
 * fail on is the machine's.
 */
export async function group(params: {
  run: RunContext;
  from:
    | { sessions: string[]; notice?: string | null }
    | { state: GrouperStage };
  signal: AbortSignal;
}): Promise<CuratorStage> {
  const { run, from } = params;
  const session = {
    run_id: run.runId,
    now: run.now,
    thresholds: await run.thresholds(),
  };
  let held: { run: string | null; memo?: string } =
    "state" in from ? { run: JSON.stringify(from.state) } : { run: null };
  const step = (event: Wire.RunEvent, vectors?: Float32Array) => {
    const { commands, ...next } = nocturneCore.runAdvance(event, held, vectors);
    held = next;
    return commands;
  };
  const save = serialized(() => run.checkpoint(JSON.parse(held.run ?? "null")));
  /** Carries the commands out in order; the calls to ask are left to the caller. */
  const carry = async (commands: Wire.RunCommand[]): Promise<Asked[]> => {
    const asks: Asked[] = [];
    for (const command of commands) {
      if (command === "checkpoint") await save();
      else if ("fail" in command) {
        throw new NocturneRunError(command.fail.message);
      } else if ("ask" in command) asks.push(command.ask);
      else if ("load" in command) {
        const records = await readRecords(run, {
          recordIds: command.load.records,
        });
        asks.push(...(await carry(step({ loaded: { records } }))));
      } else {
        const { items, values } = await embed(run, command.embed.items);
        asks.push(...(await carry(step({ embedded: { items } }, values))));
      }
    }
    return asks;
  };
  let model: ReturnType<typeof grouperModel> | undefined;
  const answer = async ({ call, again }: Asked, signal: AbortSignal) => {
    if (again) {
      logger.info(
        { runId: run.runId, callId: call.id, again },
        "Nocturne: the answer was cut or held no JSON object; asking again",
      );
    }
    model ??= grouperModel(run);
    const ask = await model;
    const started = Date.now();
    try {
      const turn = await ask({ prompt: call.prompt, signal });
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
      return step({
        answered: {
          call: call.id,
          text: turn.text,
          finish_reason: turn.finishReason,
        },
      });
    } catch (error) {
      if (signal.aborted || !(error instanceof NocturneModelFailed))
        throw error;
      return step({ ask_failed: { call: call.id, message: error.message } });
    }
  };

  let wave = await carry(
    step(
      "state" in from
        ? { resume: { session } }
        : {
            start: {
              session,
              ...(await readStart(run, from.sessions)),
              notices: from.notice ? [from.notice] : [],
            },
          },
    ),
  );
  while (wave.length > 0) {
    const next: Asked[] = [];
    await pool({
      items: wave,
      limit: GROUPER_CONCURRENCY,
      signal: params.signal,
      fn: async (first, signal) => {
        // A call asked once more keeps its place; what its answer starts waits its turn.
        for (let asked: Asked | undefined = first; asked;) {
          const id: string = asked.call.id;
          const asks = await carry(await answer(asked, signal));
          asked = asks.find((ask) => ask.call.id === id);
          next.push(...asks.filter((ask) => ask.call.id !== id));
        }
      },
    });
    wave = next;
  }
  const state: GrouperStage | CuratorStage = JSON.parse(held.run ?? "null");
  if (state?.stage !== "curator") {
    throw new Error("The Grouper's stage ended before the Curator's");
  }
  return state;
}

// === internal ===

const GROUPER_CONCURRENCY = 12;

type Asked = Extract<Wire.RunCommand, { ask: unknown }>["ask"];

async function grouperModel(run: RunContext) {
  return askOf(
    await resolveModel(run.organizationId, "grouper"),
    "dreamer:run",
    { ...run.lease, stage: "grouper" },
  );
}

/**
 * What the run starts from: every insight with where and when its records
 * are, the records of the run's sessions, and what the last finished run
 * went through. The records of an insight the window archives are never
 * read in full: the machine asks for those it needs.
 */
async function readStart(run: RunContext, sessions: string[]) {
  const { organizationId } = run;
  const stored = await NocturneInsightModel.findForJob(organizationId);
  const sampled = await readRecords(run, { codingSessionIds: sessions });
  const places = await NocturneRecordModel.findPlaces(organizationId, [
    ...new Set(
      stored.flatMap((insight) =>
        insight.entries.map(({ recordId }) => recordId),
      ),
    ),
  ]);
  const seen = (await run.lastDone())?.seen ?? [];
  return { stored, sampled, places, seen };
}

async function readRecords(
  run: RunContext,
  ids: { codingSessionIds?: string[]; recordIds?: string[] },
): Promise<Wire.RecordRow[]> {
  const records = await NocturneRecordModel.findForJob(run.organizationId, {
    codingSessionIds: [],
    ...ids,
  });
  return records.map((record) => ({
    ...record,
    version: evidenceVersionOf(record),
  }));
}

/**
 * The vectors of the items to embed, but those the model gave none; none
 * at all when the organization has no embedding model (the lanes then split
 * by id instead of by meaning). Each is kept as float32, packed end to end.
 *
 * The embedding model is resolved once for the pass. Each batch is admitted
 * on its own, right before it is sent: a worker that lost the run sends no
 * more (`NocturneLostClaim`), and an entry whose record was taken back
 * meanwhile is left out, so a withdrawal during one batch reaches the next.
 * A batch is what one wave of provider requests carries, so no request goes
 * out after a withdrawal it could have seen.
 */
async function embed(
  run: RunContext,
  requests: Wire.EmbedItem[],
): Promise<{ items: Wire.EmbeddedItem[]; values: Float32Array }> {
  const vectors: Float32Array[] = [];
  const items: Wire.EmbeddedItem[] = [];
  const embedder = await rawEmbedder(run.organizationId, {
    source: "dreamer:embed",
  }).catch((error) => {
    if (!(error instanceof EmbeddingModelNotConfigured)) throw error;
    logger.info(
      { runId: run.runId, items: requests.length },
      "[Nocturne] No embedding model: the Grouper's lanes split by id",
    );
    return null;
  });
  const size = embedder?.batchSize ?? requests.length + 1;
  for (let at = 0; embedder && at < requests.length; at += size) {
    const batch = requests.slice(at, at + size);
    const standing = await NocturneRunModel.admitRecords(
      run.lease,
      batch.flatMap(({ record }) => record ?? []),
    );
    const admitted = batch.filter(
      ({ record }) => record === null || standing.has(record),
    );
    if (admitted.length === 0) continue;
    const answered = await embedder.embed(admitted.map(({ text }) => text));
    admitted.forEach(({ id }, k) => {
      const vector = answered[k];
      if (!vector) return;
      vectors.push(Float32Array.from(vector));
      items.push({ id, len: vector.length });
    });
  }
  const values = new Float32Array(items.reduce((sum, { len }) => sum + len, 0));
  let offset = 0;
  for (const vector of vectors) {
    values.set(vector, offset);
    offset += vector.length;
  }
  return { items, values };
}
