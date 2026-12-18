import type * as Wire from "@archestra/dreamer-rs/wire";
import { embedBatchRaw } from "@/knowledge-base/embedder";
import { EmbeddingModelNotConfigured } from "@/knowledge-base/errors";
import { evidenceVersionOf } from "@/models/dreamer-evidence";
import DreamerInsightModel from "@/models/dreamer-insight";
import DreamerRecordModel from "@/models/dreamer-record";
import DreamerRunModel from "@/models/dreamer-run";
import { DreamerRunError } from "../../dreamer-run-support";
import { dreamerCore } from "../core";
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
  const stored = await DreamerInsightModel.findForJob(organizationId);
  const sampled = await DreamerRecordModel.findForJob(organizationId, {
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
  const unseen = table.entries.filter(
    (entry) =>
      table.fromSample.has(entry.id) &&
      !grouped.has(linkKey(table.refs[entry.id])) &&
      !seen.has(seenKey(table.refs[entry.id])),
  );

  const plan = await planLanes({ run, unseen, located });
  const archived = new Set(plan.archived);
  const active = located
    .map(({ insight }) => insight)
    .filter((insight) => !archived.has(insight.id));
  const members = [
    ...new Set(
      active.flatMap((insight) =>
        insight.entries.map(({ recordId }) => recordId),
      ),
    ),
  ].filter((id) => !table.sampledIds.has(id));
  const hydrated =
    members.length === 0
      ? []
      : await DreamerRecordModel.findForJob(organizationId, {
          codingSessionIds: [],
          recordIds: members,
        });
  table.add(hydrated);
  const records = [...sampled, ...hydrated];
  const insights = storedInsights(active, table);

  return {
    version: STATE_VERSION,
    stage: "grouper",
    now: run.now,
    evidence: Object.fromEntries(
      records.map((record) => [record.id, evidenceVersionOf(record)]),
    ),
    refs: table.refs,
    entries: table.entries,
    sampled: [...table.fromSample],
    totalSessions: sampled.length,
    people: [...new Set(sampled.map((record) => record.userId))],
    insights,
    plan,
    lanes: laneStates({
      plan,
      insights,
      table,
      grouped,
      thresholds: await run.thresholds(),
    }),
  };
}

// === internal ===

type RunRecord = Awaited<
  ReturnType<typeof DreamerRecordModel.findForJob>
>[number];
type StoredRunInsight = Awaited<
  ReturnType<typeof DreamerInsightModel.findForJob>
>[number];

/** The core's entries of the records the run read, each with the record entry it is. */
class EntryTable {
  /** The core's entry ids, each with the record entry it is. */
  readonly refs: Record<string, EntryRef> = {};
  readonly entries: RunEntry[] = [];
  /** The entries of the records of the run's sessions. */
  readonly fromSample = new Set<string>();
  /** A record entry's id in the run, by its link key. */
  private readonly byRef = new Map<string, string>();

  constructor(readonly sampledIds: ReadonlySet<string>) {}

  add(records: RunRecord[]): void {
    for (const record of records) {
      const made = dreamerCore.recordEntries(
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
          contentHash: local[k].contentHash ?? "",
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

  /** The run's id of a record entry, when the run read it. */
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
      await DreamerRecordModel.findPlaces(organizationId, [
        ...new Set(
          stored.flatMap((insight) =>
            insight.entries.map(({ recordId }) => recordId),
          ),
        ),
      ])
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

/** Each lane's core state, from the lane's insights, its calls and what it saw before. */
function laneStates(params: {
  plan: Wire.LanePlan;
  insights: Record<string, StoredInsight>;
  table: EntryTable;
  grouped: ReadonlySet<string>;
  thresholds: Wire.Thresholds;
}): Record<string, LaneProgress> {
  const { insights, table, grouped, thresholds } = params;
  const byId = new Map(table.entries.map((entry) => [entry.id, entry]));
  const lanes: Record<string, LaneProgress> = {};
  for (const lane of params.plan.lanes) {
    const repoOf = (entry: RunEntry) => entry.canonical_repo ?? null;
    const laneRepo = typeof lane.repo === "object" ? lane.repo.repo : null;
    const queued = new Set(lane.calls.flat());
    const own = new Set(lane.insights.flatMap((id) => insights[id].entries));
    const earlier = table.entries.filter(
      (entry) =>
        !queued.has(entry.id) &&
        (own.has(entry.id) ||
          (!grouped.has(linkKey(table.refs[entry.id])) &&
            table.fromSample.has(entry.id) &&
            repoOf(entry) === laneRepo)),
    );
    lanes[lane.id] = {
      state: dreamerCore.grouperStart({
        lane: lane.id,
        insights: lane.insights.map((id) => ({ id, ...insights[id] })),
        earlier,
        calls: lane.calls.map((call) =>
          call.flatMap((id) => byId.get(id) ?? []),
        ),
        thresholds,
      }),
    };
  }
  return lanes;
}

/**
 * Characters per token of the Grouper's listing of an insight, and the
 * characters of its line beside `what`: `- G<k> (<n> entries, <m> sessions): `.
 */
const CHARS_PER_TOKEN = 4;
const LISTING_CHARS = 40;
const NO_EMBEDDINGS =
  "Dreamer has too many insights to group without embeddings. Choose an embedding model in the knowledge base settings and start the run again.";

/**
 * The Grouper needs embeddings (a repository's insights exceed the prompt
 * budget), and the organization has no embedding model, or the insights
 * would not embed. Its message says what to set.
 */
class DreamerEmbeddingsRequiredError extends DreamerRunError {
  override name = "DreamerEmbeddingsRequiredError";
}

/**
 * The core's lane plan. Insights are planned without vectors first; only
 * when a repository's insights exceed the prompt budget are they embedded,
 * and planned again. Without an embedding model that fails the run.
 */
async function planLanes(params: {
  run: RunContext;
  unseen: RunEntry[];
  located: Awaited<ReturnType<typeof locate>>;
}): Promise<Wire.LanePlan> {
  const { run, unseen, located } = params;
  const insights = located.map(({ insight }) => insight);
  const plan = (vectors: Map<string, number[] | null>) =>
    dreamerCore.lanesPlan({
      entries: unseen.map((entry) => ({
        key: entry.id,
        day: entry.day,
        canonical_repo: entry.canonical_repo ?? null,
      })),
      insights: located.map(({ insight, canonical_repo, newest_day }) => ({
        id: insight.id,
        canonical_repo,
        newest_day,
        // The Grouper's listing shows the description under `what`.
        tokens: Math.ceil(
          (insight.what.length + insight.description.length + LISTING_CHARS) /
            CHARS_PER_TOKEN,
        ),
        vector: vectors.get(insight.id) ?? null,
      })),
      now: run.now,
    });
  const first = plan(new Map());
  if ("plan" in first) return first.plan;
  // Only the insights of a repository over the budget are embedded.
  const needed = new Set(first.embeddings_required);
  const embedded = insights.filter((insight) => needed.has(insight.id));
  let vectors: Array<number[] | null>;
  await DreamerRunModel.admit(run.lease);
  try {
    vectors = await embedBatchRaw(
      run.organizationId,
      embedded.map((insight) => insight.what),
      { source: "dreamer:embed" },
    );
  } catch (error) {
    if (error instanceof EmbeddingModelNotConfigured) {
      throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
    }
    throw error;
  }
  const second = plan(
    new Map(embedded.map((insight, k) => [insight.id, vectors[k] ?? null])),
  );
  if ("plan" in second) return second.plan;
  throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
}
