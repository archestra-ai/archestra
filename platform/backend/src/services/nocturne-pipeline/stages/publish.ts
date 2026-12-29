import NocturneRunModel, {
  type NocturneRunDecision,
} from "@/models/nocturne-run";
import { nocturneCore } from "../core";
import { type RunContext, recordsOf } from "../run/context";
import { type CuratorStage, type DoneState, STATE_VERSION } from "../run/state";
import { runFacts } from "./curate/evidence";
import type { ScopeProgress } from "./curate/progress";

/**
 * Store what the Grouper made of the run's evidence, before the Curator
 * reads it: people see the insights while it works. Storing them again, as a
 * resumed run does, changes nothing.
 */
export async function publishInsights(params: {
  run: RunContext;
  state: CuratorStage;
}): Promise<void> {
  const { run, state } = params;
  await NocturneRunModel.saveInsights({
    lease: run.lease,
    evidence: state.evidence,
    insights: outputInsights(state),
  });
}

/**
 * Store what an ended scope decided, and the state that says so, in one
 * transaction: a resumed run neither loses the scope's proposals nor stores
 * them twice. One write of the state at a time: the caller queues it.
 */
export async function publishScope(params: {
  run: RunContext;
  state: CuratorStage;
  scope: ScopeProgress;
}): Promise<void> {
  const { run, state, scope } = params;
  scope.published = true;
  try {
    await NocturneRunModel.saveScopeOutput({
      ...run.lease,
      state,
      records: recordsOf(state),
      evidence: state.evidence,
      decisions: nocturneCore.curatorDecisions({
        run: runFacts(state),
        scope: { ...scope, pending: scope.pending?.map((item) => item.wire) },
        scores: state.scores ?? {},
      }) as NocturneRunDecision[],
    });
  } catch (error) {
    scope.published = false;
    throw error;
  }
}

/** Mark the run done: its scopes, if it had any, are all published. */
export async function publish(params: {
  run: RunContext;
  state: CuratorStage;
  notice: string | null;
}): Promise<void> {
  const { run, state, notice } = params;
  const prior = (await run.lastDone())?.seen ?? [];
  const { sampled, refs } = state;
  await NocturneRunModel.saveOutput({
    lease: run.lease,
    organizationId: run.organizationId,
    evidence: state.evidence,
    insights: outputInsights(state),
    decisions: [],
    notice,
    // An entry whose record changed or went before it was published was
    // not gone through: a later run reads it again.
    state: (standing) =>
      ({
        version: STATE_VERSION,
        stage: "done",
        seen: nocturneCore.runSeen({
          prior,
          own: sampled
            .map((id) => refs[id])
            .filter(({ recordId }) => standing.has(recordId)),
        }),
      }) satisfies DoneState,
  });
}

// === internal ===

/** The run's insights as they are stored; an earlier one gets only the entries this run added to it. */
function outputInsights(state: CuratorStage) {
  const refsOf = (ids: string[]) =>
    [...new Set(ids)].flatMap((id) => {
      const ref = state.refs[id];
      return ref ? [{ recordId: ref.recordId, entryId: ref.entryId }] : [];
    });
  return state.insights.map((insight) => ({
    id: insight.id,
    existing: insight.existing,
    what: insight.what,
    kind: insight.kind,
    description: insight.description,
    quotes: insight.quotes.flatMap((quote) => {
      const ref = state.refs[quote.entry];
      return ref
        ? [{ recordId: ref.recordId, entryId: ref.entryId, text: quote.text }]
        : [];
    }),
    revised: insight.revised,
    entries: refsOf(insight.existing ? insight.added : insight.entries),
  }));
}
