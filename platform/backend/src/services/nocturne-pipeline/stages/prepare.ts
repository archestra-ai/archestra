import type * as Wire from "@archestra/nocturne-rs/wire";
import { type RawEmbedder, rawEmbedder } from "@/knowledge-base/embedder";
import { EmbeddingModelNotConfigured } from "@/knowledge-base/errors";
import logger from "@/logging";
import { evidenceVersionOf } from "@/models/nocturne-evidence";
import NocturneInsightModel from "@/models/nocturne-insight";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneRunModel from "@/models/nocturne-run";
import { NocturneRunError, errorCode } from "../../nocturne-run-support";
import { nocturneCore, type ItemVector } from "../core";
import type { RunContext } from "../run/context";
import {
  type EntryRef,
  type GrouperStage,
  type LaneProgress,
  linkKey,
  STATE_VERSION,
  type StoredInsight,
  seenKey,
  type RunEntry,
} from "../run/state";

/**
 * The Grouper's start: the entries of the run's records, split into those
 * earlier runs went through and the unseen ones, the active insights with
 * the records of their entries, and the core's lane plan, each lane with
 * its own state.
 */
export async function prepare(params: {
  run: RunContext;
  codingSessionIds: string[];
}): Promise<GrouperStage> {
  const { run } = params;
  const { organizationId } = run;
  const stored = await NocturneInsightModel.findForJob(organizationId);
  const sampled = await NocturneRecordModel.findForJob(organizationId, {
    codingSessionIds: params.codingSessionIds,
  });
  const table = new EntryTable(new Set(sampled.map(({ id }) => id)));
  table.add(sampled);

  // The lanes are planned from where and when each insight's records are,
  // before any record but the sampled ones is read: the records of an
  // insight the window archives are never read in full. One with no
  // record left is not grouped into: it goes with the run's publication.
  const located = await locate(organizationId, stored);
  const grouped = new Set(
    stored.flatMap((insight) => insight.entries.map(linkKey)),
  );
  const seen = new Set((await run.lastDone())?.seen ?? []);
  // The run's entries in no insight, split once: those no run went through
  // yet, and those an earlier one did. A lane shows only its own of each.
  const ungrouped = table.entries.filter(
    (entry) =>
      table.fromSample.has(entry.id) &&
      !grouped.has(linkKey(table.refs[entry.id])),
  );
  const isUnseen = (entry: RunEntry) =>
    !seen.has(seenKey(table.refs[entry.id]));
  const unseen = ungrouped.filter(isUnseen);
  const earlier = ungrouped.filter((entry) => !isUnseen(entry));

  const plan = await planLanes({
    run,
    unseen,
    earlier,
    located,
    refs: table.refs,
  });
  const archived = new Set(plan.archived);
  const active = located
    .map(({ insight }) => insight)
    .filter((insight) => !archived.has(insight.id));
  const members = recordIdsOf(active).filter((id) => !table.sampledIds.has(id));
  const hydrated =
    members.length === 0
      ? []
      : await NocturneRecordModel.findForJob(organizationId, {
          codingSessionIds: [],
          recordIds: members,
        });
  table.add(hydrated);
  const records = [...sampled, ...hydrated];
  const insights = storedInsights(active, table);

  return {
    version: STATE_VERSION,
    stage: "grouper",
    evidence: Object.fromEntries(
      records.map((record) => [record.id, evidenceVersionOf(record)]),
    ),
    refs: table.refs,
    entries: table.entries,
    sampled: [...table.fromSample],
    insights,
    plan,
    lanes: laneStates({
      plan,
      insights,
      table,
      thresholds: await run.thresholds(),
    }),
  };
}

// === internal ===

type RunRecord = Awaited<
  ReturnType<typeof NocturneRecordModel.findForJob>
>[number];
type StoredRunInsight = Awaited<
  ReturnType<typeof NocturneInsightModel.findForJob>
>[number];

/** The core's entries of the records the run read, each with the record entry it is. */
class EntryTable {
  readonly refs: Record<string, EntryRef> = {};
  readonly entries: RunEntry[] = [];
  /** The entries of the records of the run's sessions. */
  readonly fromSample = new Set<string>();
  private readonly byRef = new Map<string, string>();

  constructor(readonly sampledIds: ReadonlySet<string>) {}

  add(records: RunRecord[]): void {
    for (const record of records) {
      const made = nocturneCore.recordEntries(
        {
          tasks: record.tasks.map((task) => ({
            id: task.id,
            did: task.did,
            skill: task.skill ?? "",
            steps: task.steps,
          })),
          problems: record.problems.map((problem) => ({
            id: problem.id,
            what: problem.what,
            quote: problem.quote ?? "",
            skill: problem.skill ?? "",
            needed: problem.needed ?? "",
          })),
        },
        {
          session: record.sessionId,
          day: record.day,
          repo: record.repo,
          person: record.userId,
        },
      );
      // The core lists the tasks, then the problems.
      const local = [...record.tasks, ...record.problems];
      made.forEach((entry, k) => {
        // `<first 8 characters of the session>:<id>`; two sessions that
        // start alike get a number.
        let id = entry.id;
        for (let n = 2; id in this.refs; n++) {
          id = `${entry.id.split(":")[0]}~${n}:${local[k].id}`;
        }
        const ref = {
          recordId: record.id,
          entryId: local[k].id,
          contentHash: local[k].contentHash,
        };
        this.refs[id] = ref;
        this.byRef.set(linkKey(ref), id);
        const promptHashes = local[k].promptHashes ?? [];
        this.entries.push({
          ...entry,
          id,
          ...(promptHashes.length > 0 ? { prompt_hashes: promptHashes } : {}),
        });
        if (this.sampledIds.has(record.id)) this.fromSample.add(id);
      });
    }
  }

  idOf(ref: { recordId: string; entryId: string }): string | undefined {
    return this.byRef.get(linkKey(ref));
  }
}

/**
 * The stored insights with a record left, each with where and when its
 * records are: its one canonical repository, or none, and its newest day.
 */
async function locate(organizationId: string, stored: StoredRunInsight[]) {
  const places = new Map(
    (
      await NocturneRecordModel.findPlaces(organizationId, recordIdsOf(stored))
    ).map((place) => [place.id, place]),
  );
  return stored.flatMap((insight) => {
    const of = insight.entries.flatMap((ref) => places.get(ref.recordId) ?? []);
    const newest = of
      .map((place) => place.day)
      .sort()
      .at(-1);
    if (newest === undefined) return [];
    const repos = new Set(of.map((place) => place.canonicalRepo));
    return [
      {
        insight,
        canonical_repo: repos.size === 1 ? [...repos][0] : null,
        newest_day: newest,
      },
    ];
  });
}

function recordIdsOf(insights: StoredRunInsight[]): string[] {
  return [
    ...new Set(
      insights.flatMap((insight) =>
        insight.entries.map(({ recordId }) => recordId),
      ),
    ),
  ];
}

/** The active insights by the run's entry ids. */
function storedInsights(
  active: StoredRunInsight[],
  table: EntryTable,
): Record<string, StoredInsight> {
  const byId = new Map(table.entries.map((entry) => [entry.id, entry]));
  const insights: Record<string, StoredInsight> = {};
  for (const insight of active) {
    insights[insight.id] = {
      what: insight.what,
      kind: insight.kind,
      description: insight.description,
      // A quote of an entry the run did not read is left out.
      quotes: insight.quotes.flatMap((quote) => {
        const id = table.idOf(quote);
        const entry = id === undefined ? undefined : byId.get(id);
        return entry
          ? [{ entry: entry.id, piece: entry.session, text: quote.text }]
          : [];
      }),
      entries: insight.entries.flatMap((ref) => table.idOf(ref) ?? []),
    };
  }
  return insights;
}

/**
 * Each lane's core state: its insights with the entries they hold, and its
 * own earlier and unseen entries.
 */
function laneStates(params: {
  plan: Wire.LanePlan;
  insights: Record<string, StoredInsight>;
  table: EntryTable;
  thresholds: Wire.Thresholds;
}): Record<string, LaneProgress> {
  const { insights, table, thresholds } = params;
  const byId = new Map(table.entries.map((entry) => [entry.id, entry]));
  const entriesOf = (ids: string[]) => ids.flatMap((id) => byId.get(id) ?? []);
  const lanes: Record<string, LaneProgress> = {};
  for (const lane of params.plan.lanes) {
    const shown = [...lane.insights, ...lane.secondary_insights];
    lanes[lane.id] = {
      state: nocturneCore.grouperStart({
        lane: lane.id,
        insights: lane.insights.map((id) => ({ id, ...insights[id] })),
        secondary_insights: lane.secondary_insights.map((id) => ({
          id,
          ...insights[id],
        })),
        members: entriesOf([
          ...new Set(shown.flatMap((id) => insights[id].entries)),
        ]),
        earlier: entriesOf(lane.earlier),
        unseen: entriesOf(lane.unseen),
        thresholds,
      }),
    };
  }
  return lanes;
}

/**
 * The core's lane plan. The first pass needs no vectors; only when a
 * repository's pool does not fit one Grouper call are its items embedded,
 * by the compact texts the core gives, and planned once more. Without an
 * embedding model, or for items the model gave no vector, the final pass
 * splits them by id instead of by meaning: the run goes on either way.
 */
async function planLanes(params: {
  run: RunContext;
  unseen: RunEntry[];
  earlier: RunEntry[];
  located: Awaited<ReturnType<typeof locate>>;
  refs: Record<string, EntryRef>;
}): Promise<Wire.LanePlan> {
  const { run, unseen, earlier, located, refs } = params;
  const plan = (embeddings: "pending" | ItemVector[]) => {
    try {
      return nocturneCore.lanesPlan(
        {
          unseen,
          earlier,
          insights: located.map(({ insight, canonical_repo, newest_day }) => ({
            id: insight.id,
            canonical_repo,
            newest_day,
            kind: insight.kind,
            what: insight.what,
            description: insight.description,
            entries: insight.entries.length,
          })),
          now: run.now,
        },
        embeddings,
      );
    } catch (error) {
      throw errorCode(error) === LANE_TOO_LARGE
        ? new NocturneLaneTooLargeError(LANE_TOO_LARGE_MESSAGE)
        : error;
    }
  };
  const first = plan("pending");
  if ("plan" in first) return first.plan;
  // An insight's text is the run's own summary, which a retraction leaves
  // in place; an entry's is its record's.
  const recordOf = (id: Wire.PoolId) =>
    "insight" in id
      ? null
      : refs["unseen" in id ? id.unseen : id.earlier].recordId;
  const final = plan(await embed(run, first.embeddings_required, recordOf));
  if ("plan" in final) return final.plan;
  throw new Error("The final lane plan asked for embeddings again");
}

/**
 * The vectors of the items to embed, but those the model gave none; none
 * at all when the organization has no embedding model. Each is kept as
 * float32, as the plan reads it: a resumed run replans from none of them.
 *
 * The embedding model is resolved once for the pass. Each batch is admitted
 * on its own, right before it is sent: a worker that lost the run sends no
 * more (`NocturneLostClaim`), and an entry whose record (`recordOf`) was taken
 * back meanwhile is left out, so a withdrawal during one batch reaches the
 * next. A batch is what one wave of provider requests carries, so no request
 * goes out after a withdrawal it could have seen.
 */
async function embed(
  run: RunContext,
  requests: Wire.EmbeddingRequest[],
  recordOf: (id: Wire.PoolId) => string | null,
): Promise<ItemVector[]> {
  let embedder: RawEmbedder;
  try {
    embedder = await rawEmbedder(run.organizationId, {
      source: "dreamer:embed",
    });
  } catch (error) {
    if (!(error instanceof EmbeddingModelNotConfigured)) throw error;
    logger.info(
      { runId: run.runId, items: requests.length },
      "[Nocturne] No embedding model: the Grouper's lanes split by id",
    );
    return [];
  }
  const vectors: ItemVector[] = [];
  for (let at = 0; at < requests.length; at += embedder.batchSize) {
    const batch = requests.slice(at, at + embedder.batchSize);
    const standing = await NocturneRunModel.admitRecords(
      run.lease,
      batch.flatMap(({ id }) => recordOf(id) ?? []),
    );
    const admitted = batch.filter(({ id }) => {
      const record = recordOf(id);
      return record === null || standing.has(record);
    });
    if (admitted.length === 0) continue;
    const answered = await embedder.embed(admitted.map(({ text }) => text));
    admitted.forEach(({ id }, k) => {
      const vector = answered[k];
      if (vector) vectors.push({ id, vector: Float32Array.from(vector) });
    });
  }
  return vectors;
}

const LANE_TOO_LARGE = "ARCHESTRA_NOCTURNE_LANE_TOO_LARGE";
/**
 * What a run says when an item does not fit one Grouper call on its own.
 * @internal exported for tests
 */
export const LANE_TOO_LARGE_MESSAGE =
  "Nocturne could not group this run: one insight or session entry is too long to fit in a single grouping request.";

/** An insight or an entry does not fit one Grouper call on its own. */
class NocturneLaneTooLargeError extends NocturneRunError {
  override name = "NocturneLaneTooLargeError";
}
