import { randomUUID } from "node:crypto";
import type * as Wire from "@archestra/nocturne-rs/wire";
import { serialized } from "../../nocturne-run-support";
import { nocturneCore, runItem } from "../core";
import { answer, askOf, resolveModel } from "../run/calls";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";
import type { CuratorStage, GrouperStage } from "../run/state";

/**
 * The Grouper's lanes, up to GROUPER_CONCURRENCY at a time, each one call;
 * then their reconciliation and (when multiple lanes ran) post-lane
 * consolidation, which the Curator starts from.
 */
export async function groupLanes(params: {
  work: Wire.Work;
  run: RunContext;
  state: GrouperStage;
  signal: AbortSignal;
}) {
  const { run, state, work } = params;
  const completed: string[] = [];
  const ask = askOf(
    await resolveModel(run.organizationId, "grouper"),
    "dreamer:run",
    { ...run.lease, stage: "grouper" },
  );
  const save = serialized(() => run.checkpoint(state));
  await pool({
    items: work.ids,
    limit: work.limit,
    signal: params.signal,
    fn: async (laneId, signal) => {
      for (;;) {
        const lane = state.lanes[laneId];
        if ("output" in lane) {
          completed.push(laneId);
          return;
        }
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

  const active = nocturneCore.afterLanes(
    Object.entries(state.insights).map(([id, i]) => ({ id, ...i })),
    grouped,
    grouped.flatMap(({ key }) => (key.kind === "new" ? [randomUUID()] : [])),
  );
  const tasks = nocturneCore.planConsolidation({
    lane_repos: state.plan.lanes.map(({ repo }) => repo),
    entry_repos: Object.fromEntries(
      state.entries.map((e) => [e.id, e.canonical_repo ?? null]),
    ),
    insights: active,
  });
  return {
    completed,
    active,
    tasks,
    ask,
    replies: new Map<string, Wire.ConsolidateMerge[]>(),
  };
}

type Grouped = Awaited<ReturnType<typeof groupLanes>>;

export async function consolidateLanes(params: {
  run: RunContext;
  grouped: Grouped;
  work: Wire.Work;
  signal: AbortSignal;
}): Promise<string[]> {
  const {
    run,
    grouped: { ask, tasks, replies },
    work,
  } = params;
  const byId = new Map(tasks.map((task) => [task.call.id, task]));
  await pool({
    items: work.ids.map((id) => runItem(byId, id)),
    limit: work.limit,
    signal: params.signal,
    fn: async ({ call, items }, signal) => {
      replies.set(
        call.id,
        await answer({
          run,
          ask,
          call,
          signal,
          apply: (text) => nocturneCore.grouperConsolidateApply(items, text),
        }),
      );
    },
  });
  return [...replies.keys()];
}

export async function saveInsights(
  run: RunContext,
  state: GrouperStage,
  grouped: Grouped,
): Promise<CuratorStage> {
  const { active, tasks, replies } = grouped;
  const merges = tasks.flatMap(({ call }) => replies.get(call.id) ?? []);

  const { stage, insights: _stored, plan, lanes, ...base } = state;
  const next: CuratorStage = {
    ...base,
    stage: "curator",
    insights: merges.length
      ? nocturneCore.finishConsolidation(active, merges)
      : active,
  };
  await run.checkpoint(next);
  return next;
}
