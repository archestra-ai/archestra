import { randomUUID } from "node:crypto";
import type * as Wire from "@archestra/nocturne-rs/wire";
import { serialized } from "../../nocturne-run-support";
import { nocturneCore } from "../core";
import {
  answer,
  askOf,
  resolveModel,
  STAGE_CALL_CONCURRENCY,
} from "../run/calls";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";
import type { CuratorStage, GrouperStage, RunInsight } from "../run/state";

/**
 * The Grouper's lanes, up to STAGE_CALL_CONCURRENCY at a time, each one call;
 * then their reconciliation and (when multiple lanes ran) post-lane
 * consolidation, which the Curator starts from.
 */
export async function group(params: {
  run: RunContext;
  state: GrouperStage;
  signal: AbortSignal;
}): Promise<CuratorStage> {
  const { run, state } = params;
  const ask = askOf(
    await resolveModel(run.organizationId, "grouper"),
    "dreamer:run",
    { ...run.lease, stage: "grouper" },
  );
  const save = serialized(() => run.checkpoint(state));
  await pool({
    items: Object.keys(state.lanes).sort(),
    limit: STAGE_CALL_CONCURRENCY,
    signal: params.signal,
    fn: async (laneId, signal) => {
      for (;;) {
        const lane = state.lanes[laneId];
        if ("output" in lane) return;
        const call = nocturneCore.grouperNextCall(lane.state);
        state.lanes[laneId] = call
          ? {
              state: await answer({
                run,
                ask,
                call,
                signal,
                apply: (text) =>
                  nocturneCore.grouperApply(lane.state, call.id, text),
              }),
            }
          : { output: nocturneCore.grouperFinish(lane.state) };
        await save();
      }
    },
  });

  const grouped = nocturneCore.lanesReconcile(
    state.plan,
    Object.values(state.lanes).flatMap((lane) =>
      "output" in lane ? [lane.output] : [],
    ),
    await run.thresholds(),
  );

  // Every active insight goes to the Curator (preparation kept no archived
  // one): as the lanes left it, or as it was when no lane changed it.
  const insights = new Map<string, RunInsight>();
  for (const [id, insight] of Object.entries(state.insights)) {
    insights.set(id, {
      id,
      existing: true,
      ...insight,
      added: [],
      revised: false,
    });
  }
  for (const { key, ...insight } of grouped) {
    const existing = key.kind === "existing";
    const id = existing ? key.id : randomUUID();
    insights.set(id, { ...insight, id, existing });
  }

  // Independent lanes cannot see each other's new insights; consolidate
  // duplicates within each canonical_repo bucket before handing off to Curator.
  if (Object.keys(state.lanes).length > 1) {
    await consolidateInsights({
      run,
      state,
      insights,
      ask,
      signal: params.signal,
    });
  }

  const { stage, insights: _stored, plan, lanes, ...base } = state;
  const next: CuratorStage = {
    ...base,
    stage: "curator",
    insights: [...insights.values()],
  };
  await run.checkpoint(next);
  return next;
}

// === internal ===

const QUOTES_MAX = 3;

async function consolidateInsights(params: {
  run: RunContext;
  state: GrouperStage;
  insights: Map<string, RunInsight>;
  ask: ReturnType<typeof askOf>;
  signal: AbortSignal;
}): Promise<void> {
  const { run, state, insights, ask, signal } = params;
  const lanesPerRepo = new Map<string, number>();
  for (const lane of state.plan.lanes) {
    const key = lane.repo === "cross_repo" ? "" : lane.repo.repo;
    lanesPerRepo.set(key, (lanesPerRepo.get(key) ?? 0) + 1);
  }
  const entryRepo = new Map(
    state.entries.map((entry) => [entry.id, entry.canonical_repo ?? null]),
  );
  const buckets = new Map<string, Wire.ConsolidateInsight[]>();
  for (const insight of insights.values()) {
    const repos = new Set(
      insight.entries.map((id) => entryRepo.get(id) ?? null),
    );
    const repo = repos.size === 1 ? [...repos][0] : null;
    const key = repo ?? "";
    // Only consolidate repositories (or cross-repo pool) that actually split across >1 lane.
    if ((lanesPerRepo.get(key) ?? 0) <= 1) continue;
    const list = buckets.get(key) ?? [];
    list.push({
      id: insight.id,
      existing: insight.existing,
      kind: insight.kind,
      ...(repo !== null ? { canonical_repo: repo } : {}),
      what: insight.what,
      description: insight.description,
      entries_count: insight.entries.length,
    });
    buckets.set(key, list);
  }

  const tasks: {
    key: string;
    items: Wire.ConsolidateInsight[];
    call: Wire.Call;
  }[] = [];
  for (const key of [...buckets.keys()].sort()) {
    const items = (buckets.get(key) ?? []).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const call = nocturneCore.grouperConsolidateCall(items);
    if (call) {
      tasks.push({
        key,
        items,
        call: { ...call, id: `grouper:consolidate:${key || "none"}` },
      });
    }
  }

  const results = new Map<string, Wire.ConsolidateMerge[]>();
  await pool({
    items: tasks,
    limit: STAGE_CALL_CONCURRENCY,
    signal,
    fn: async (task, taskSignal) => {
      const merges = await answer({
        run,
        ask,
        call: task.call,
        signal: taskSignal,
        apply: (text) => nocturneCore.grouperConsolidateApply(task.items, text),
      });
      results.set(task.key, merges);
    },
  });

  for (const task of tasks) {
    for (const merge of results.get(task.key) ?? []) {
      const keep = insights.get(merge.keep);
      const drop = insights.get(merge.drop);
      if (!keep || !drop || drop.existing) continue;
      for (const id of drop.entries) {
        if (!keep.entries.includes(id)) keep.entries.push(id);
      }
      for (const id of drop.added) {
        if (!keep.added.includes(id)) keep.added.push(id);
      }
      const seenQuotes = new Set(keep.quotes.map((q) => q.entry));
      let quotesChanged = false;
      for (const quote of drop.quotes) {
        if (keep.quotes.length >= QUOTES_MAX) break;
        if (!seenQuotes.has(quote.entry)) {
          keep.quotes.push(quote);
          seenQuotes.add(quote.entry);
          quotesChanged = true;
        }
      }
      if (merge.description && merge.description !== keep.description) {
        keep.description = merge.description;
        keep.revised = true;
      } else if (quotesChanged) {
        keep.revised = true;
      }
      insights.delete(merge.drop);
    }
  }
}
