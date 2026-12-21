import type * as Wire from "@archestra/nocturne-rs/wire";
import type {
  NocturneDecisionScore,
  NocturneProposalBody,
  NocturneSkipReason,
} from "@archestra/shared/nocturne";
import type { NocturnePieceId } from "@/models/nocturne-evidence";
import NocturneRunModel, {
  type NocturneRunDecision,
} from "@/models/nocturne-run";
import { type RunContext, recordsOf } from "../run/context";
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
      decisions: scopeDecisions(state, scope),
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
  const seen = (await run.lastDone())?.seen ?? [];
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

/** A proposal a scope routed, by the key its review score is kept under. */
export type RoutedProposal = { key: string; routed: Wire.Routed };

/**
 * The proposals the scopes routed, each published as one change, keyed by
 * its scope and the call that submitted it.
 */
export function routedProposals(
  scopes: Pick<ScopeProgress, "key" | "receipts">[],
): RoutedProposal[] {
  return scopes.flatMap((scope) =>
    scope.receipts.flatMap((receipt) =>
      receipt.tool === "submit_proposal" && receipt.routed
        ? [{ key: `${scope.key}:${receipt.callId}`, routed: receipt.routed }]
        : [],
    ),
  );
}

/** What a proposal names as its target: its file, or a handoff's repo or `personal`. */
function targetOf(destination: Wire.Destination): string {
  switch (destination.kind) {
    case "repo":
    case "personal":
      return destination.path;
    case "repo_scope":
      return destination.repo;
    case "personal_scope":
      return "personal";
  }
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

/**
 * What the scope decided: a change for each routed proposal, with its
 * citations and its insights, then why each insight it curated got no
 * change.
 */
function scopeDecisions(
  state: CuratorStage,
  scope: ScopeProgress,
): NocturneRunDecision[] {
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  const insightEntries = new Map(
    state.insights.map((insight) => [insight.id, insight.entries]),
  );
  const recordOf = recordsByPiece(state);
  const decisions: NocturneRunDecision[] = [];
  const proposed = new Set<string>();

  for (const { key, routed } of routedProposals([scope])) {
    // The sink accepted only insights of the scope, each with its own cited pieces.
    const insights = routed.insight_ids.filter((id) => insightEntries.has(id));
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
      target: targetOf(routed.destination),
      body: bodyOf(routed, state.scores?.[key]),
      sessionsN: routed.support.supporting,
      sessionsM: routed.support.eligible,
      fingerprint: routed.fingerprint,
      intentKey: routed.intent_key,
      citations: routed.citations.flatMap((c) => {
        // The sink keys pieces as the host gave them.
        const piece = c.piece_key as NocturnePieceId;
        const record = recordOf.get(piece);
        return record
          ? [
              {
                pieceKey: record.pieceKey,
                userId: c.owner,
                canonicalRepo: c.canonical_repo,
                day: c.day,
                intentPrompts: promptsOf.get(piece) ?? null,
                recordId: record.recordId,
              },
            ]
          : [];
      }),
      insightIds: insights,
    });
  }

  // Every insight it curated without an accepted proposal says why.
  for (const insightId of scope.insights) {
    if (proposed.has(insightId)) continue;
    const why = whyNoChange(scope, insightId);
    if (!why) continue;
    decisions.push({
      kind: "no_change",
      insightId,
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
): { category: NocturneSkipReason | null; detail: string } | undefined {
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

function bodyOf(
  routed: Wire.Routed,
  score: NocturneDecisionScore | undefined,
): NocturneProposalBody {
  return {
    rationale: routed.rationale,
    to: {
      scope: routed.audience,
      path: pathOf(routed.destination),
      destination: destinationName(routed.destination),
    },
    edits: routed.edits.map(bodyEdit),
    additional_files: routed.additional_files.map((file) => ({
      path: targetOf(file.destination),
      destination: destinationName(file.destination),
      edits: file.edits.map(bodyEdit),
      fit: file.fit,
    })),
    grounding: routed.grounding,
    weight: routed.weight,
    budget_tokens: routed.budget_tokens,
    fit: routed.fit,
    handoff: routed.handoff,
    new_skill:
      routed.change === "new_skill"
        ? { name: routed.skill, references: routed.references }
        : null,
    ...(score ? { decision_score: score } : {}),
  };
}

function bodyEdit(edit: Wire.Edit): NocturneProposalBody["edits"][number] {
  return "append" in edit
    ? { old: "", new: edit.append.text }
    : { old: edit.replace.anchor, new: edit.replace.with };
}

/** The file a destination is; null for a handoff's scope. */
function pathOf(destination: Wire.Destination): string | null {
  switch (destination.kind) {
    case "repo":
    case "personal":
      return destination.path;
    case "repo_scope":
    case "personal_scope":
      return null;
  }
}

/** The record of each cited piece, from the run's entries. */
function recordsByPiece(state: CuratorStage) {
  const found = new Map<
    NocturnePieceId,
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
