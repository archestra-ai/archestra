import { randomUUID } from "node:crypto";
import { serialized } from "../../dreamer-run-support";
import { dreamerCore } from "../core";
import { answer, askOf, resolveModel } from "../run/calls";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";
import type { CuratorStage, GrouperStage, RunInsight } from "../run/state";

/**
 * The Grouper's lanes, up to GROUPER_CONCURRENCY at a time, each one call
 * after the other; then their reconciliation, which the Curator starts from.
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
  );
  const save = serialized(() => run.checkpoint(state));
  await pool({
    items: Object.keys(state.lanes).sort(),
    limit: GROUPER_CONCURRENCY,
    signal: params.signal,
    fn: async (laneId, signal) => {
      for (;;) {
        const lane = state.lanes[laneId];
        if ("output" in lane) return;
        const call = dreamerCore.grouperNextCall(lane.state);
        if (!call) {
          state.lanes[laneId] = {
            output: dreamerCore.grouperFinish(lane.state),
          };
        } else {
          const answered = await answer({
            run,
            stage: "grouper",
            ask,
            call,
            signal,
            apply: (text) =>
              dreamerCore.grouperApply(lane.state, call.id, text),
          });
          state.lanes[laneId] = { state: answered };
        }
        await save();
      }
    },
  });

  const grouped = dreamerCore.lanesReconcile(
    state.plan,
    Object.values(state.lanes).flatMap((lane) =>
      "output" in lane ? [lane.output] : [],
    ),
    await run.thresholds(),
  );

  // Every active insight goes to the Curator: as the lanes left it, or as
  // it was when no lane changed it. Archived ones stay as they are.
  const archived = new Set(state.plan.archived);
  const insights = new Map<string, RunInsight>();
  for (const [id, insight] of Object.entries(state.insights)) {
    if (archived.has(id)) continue;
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

/** Lanes of the Grouper that call the model at once. */
const GROUPER_CONCURRENCY = 4;
