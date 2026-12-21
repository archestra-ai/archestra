import NocturneRunModel, {
  type NocturneRunDecision,
} from "@/models/nocturne-run";
import { nocturneCore } from "../core";
import type { RunContext } from "../run/context";
import {
  type CuratorStage,
  type DoneState,
  STATE_VERSION,
  seenKey,
} from "../run/state";
import { runFacts } from "./curate/evidence";

/** Store the output and mark the run done. */
export async function publish(params: {
  run: RunContext;
  state: CuratorStage;
  notice: string | null;
}): Promise<void> {
  const { run, state, notice } = params;
  const refsOf = (ids: string[]) =>
    [...new Set(ids)].flatMap((id) => {
      const ref = state.refs[id];
      return ref ? [{ recordId: ref.recordId, entryId: ref.entryId }] : [];
    });
  const seen = (await run.lastDone())?.seen ?? [];
  await NocturneRunModel.saveOutput({
    lease: run.lease,
    organizationId: run.organizationId,
    evidence: state.evidence,
    // An earlier insight gets only the entries this run added to it.
    insights: state.insights.map((insight) => ({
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
    })),
    decisions: nocturneCore.curatorDecisions({
      run: runFacts(state),
      scopes: state.curator?.scopes ?? [],
      scores: state.scores ?? {},
    }) as NocturneRunDecision[],
    notice,
    // An entry whose record changed or went before it was published was
    // not gone through: a later run reads it again.
    state: (standing) =>
      ({
        version: STATE_VERSION,
        stage: "done",
        seen: [
          ...new Set([
            ...seen,
            ...state.sampled.flatMap((id) => {
              const ref = state.refs[id];
              return standing.has(ref.recordId) ? [seenKey(ref)] : [];
            }),
          ]),
        ],
      }) satisfies DoneState,
  });
}
