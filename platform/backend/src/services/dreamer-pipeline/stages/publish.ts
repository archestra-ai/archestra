import type * as Wire from "@archestra/dreamer-rs/wire";
import type {
  DreamerInsightQuote,
  DreamerProposalBody,
  DreamerSkipReason,
} from "@archestra/shared/dreamer";
import type { DreamerPieceId } from "@/models/dreamer-evidence";
import DreamerRunModel, { type DreamerRunDecision } from "@/models/dreamer-run";
import type { RunContext } from "../run/context";
import {
  type CuratorStage,
  type DoneState,
  STATE_VERSION,
  seenKey,
} from "../run/state";
import { promptsByPiece } from "./curate/evidence";
import {
  destinationName,
  pieceOf,
  type ScopeProgress,
} from "./curate/progress";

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
  await DreamerRunModel.saveOutput({
    lease: run.lease,
    organizationId: run.organizationId,
    evidence: state.evidence,
    // An earlier insight gets only the entries this run added to it.
    insights: state.insights.map((insight) => {
      return {
        id: insight.id,
        existing: insight.existing,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes: quotesOf(state, insight.quotes),
        revised: insight.revised,
        entries: refsOf(insight.existing ? insight.added : insight.entries),
      };
    }),
    decisions: curatorDecisions(state),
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

// === internal ===

/** The quotes as the run stores them: by their record entries. */
function quotesOf(
  state: CuratorStage,
  quotes: Wire.InsightQuote[],
): DreamerInsightQuote[] {
  return quotes.flatMap((quote) => {
    const ref = state.refs[quote.entry];
    return ref
      ? [{ recordId: ref.recordId, entryId: ref.entryId, text: quote.text }]
      : [];
  });
}

/**
 * What the run decided from the curator's state: a change for each routed
 * proposal, with its citations and its insights, then why each insight a
 * scope curated got no change.
 */
function curatorDecisions(state: CuratorStage): DreamerRunDecision[] {
  const progress = state.curator;
  if (!progress) return [];
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  const insightEntries = new Map(
    state.insights.map((insight) => [insight.id, insight.entries]),
  );
  const recordOf = recordsByPiece(state);
  const decisions: DreamerRunDecision[] = [];
  const proposed = new Set<string>();

  for (const scope of progress.scopes) {
    for (const receipt of scope.receipts) {
      if (receipt.tool !== "submit_proposal" || !receipt.routed) continue;
      const routed = receipt.routed;
      // The sink accepted only insights of the scope, each with its own cited pieces.
      const insights = routed.insight_ids.filter((id) =>
        insightEntries.has(id),
      );
      const cited = new Set(routed.citations.map((c) => c.piece_key));
      const candidates = insights.flatMap((id) => insightEntries.get(id) ?? []);
      const citedEntries = [...new Set(candidates)].flatMap((id) => {
        const entry = byId.get(id);
        return entry && state.refs[id] && cited.has(pieceOf(entry))
          ? [entry]
          : [];
      });
      const promptsOf = promptsByPiece(citedEntries);
      for (const id of insights) proposed.add(id);
      decisions.push({
        kind: "change",
        changeKind: routed.change,
        scope: routed.audience,
        repo: routed.canonical_repo,
        target: routed.destination.path,
        body: bodyOf(routed),
        sessionsN: routed.support.supporting,
        sessionsM: routed.support.eligible,
        fingerprint: routed.fingerprint,
        intentKey: routed.intent_key,
        citations: routed.citations.flatMap((c) => {
          // The sink keys pieces as the host gave them.
          const piece = c.piece_key as DreamerPieceId;
          const record = recordOf.get(piece);
          return record
            ? [
                {
                  pieceKey: record.pieceKey,
                  userId: c.owner,
                  canonicalRepo: c.canonical_repo,
                  day: c.day,
                  contentHash: c.content_hash,
                  intentPrompts: promptsOf.get(piece) ?? null,
                  recordId: record.recordId,
                },
              ]
            : [];
        }),
        insightIds: insights,
      });
    }
  }

  // Every insight a scope curated without an accepted proposal says why.
  for (const insight of state.insights) {
    const plan = progress.insights[insight.id];
    if (!plan || proposed.has(insight.id)) continue;
    const scope = progress.scopes.find((s) => s.key === plan.scope);
    const why = scope && whyNoChange(scope, insight.id);
    if (!why) continue;
    decisions.push({
      kind: "no_change",
      insightId: insight.id,
      reason: why.detail,
      category: why.category,
    });
  }
  return decisions;
}

/** Why an insight of the scope got no change, or nothing when it got one. */
function whyNoChange(
  scope: ScopeProgress,
  insightId: string,
): { category: DreamerSkipReason | null; detail: string } | undefined {
  switch (scope.outcome?.kind) {
    case undefined:
      return undefined;
    case "abstained":
      return {
        category: null,
        detail: `The repository could not be read (${scope.outcome.reason.replaceAll("_", " ")}), so no change was proposed`,
      };
    case "failed":
      return {
        category: null,
        detail: `The curator stopped before proposing a change (${scope.outcome.reason.replaceAll("_", " ")})`,
      };
    case "done": {
      const skipped = scope.outcome.skipped.find(
        (s) => s.insight_id === insightId,
      );
      return skipped
        ? { category: skipped.category, detail: skipped.detail }
        : { category: null, detail: "The curator proposed no change for it" };
    }
  }
}

/** The body the proposals UI reads: `lesson`, `to.path`, and the change by its kind. */
function bodyOf(routed: Wire.Routed): DreamerProposalBody {
  const added = routed.edits.map((edit) =>
    "append" in edit ? edit.append.text : edit.replace.with,
  );
  return {
    lesson: routed.rationale,
    to: {
      scope: routed.audience,
      path: routed.destination.path,
      destination: destinationName(routed.destination),
    },
    edits: routed.edits.map((edit) =>
      "append" in edit
        ? { old: "", new: edit.append.text }
        : { old: edit.replace.anchor, new: edit.replace.with },
    ),
    text: added.join("\n"),
    new_skill:
      routed.change === "new_skill"
        ? {
            name: routed.skill ?? null,
            text: added.join("\n"),
            references: routed.references,
          }
        : null,
    grounding: routed.grounding,
    weight: routed.weight,
    budget: routed.budget,
    fit: routed.fit,
  };
}

/** The record of each cited piece, from the run's entries. */
function recordsByPiece(
  state: CuratorStage,
): Map<DreamerPieceId, { recordId: string; pieceKey: string }> {
  const found = new Map<
    DreamerPieceId,
    { recordId: string; pieceKey: string }
  >();
  for (const entry of state.entries) {
    const ref = state.refs[entry.id];
    const piece = pieceOf(entry);
    if (ref && !found.has(piece))
      found.set(piece, { recordId: ref.recordId, pieceKey: entry.session });
  }
  return found;
}
