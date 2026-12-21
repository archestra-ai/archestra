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

/**
 * What the run decided from the curator's state: a change for each routed
 * proposal, with its citations and its insights, then why each insight a
 * scope curated got no change.
 */
function curatorDecisions(state: CuratorStage): NocturneRunDecision[] {
  const progress = state.curator;
  if (!progress) return [];
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  const insightEntries = new Map(
    state.insights.map((insight) => [insight.id, insight.entries]),
  );
  const recordOf = recordsByPiece(state);
  const decisions: NocturneRunDecision[] = [];
  const proposed = new Set<string>();

  for (const { key, routed } of routedProposals(state)) {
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

  // Every insight a scope curated without an accepted proposal says why.
  const scopeOf = new Map(
    progress.scopes.flatMap((scope) =>
      scope.insights.map((id): [string, ScopeProgress] => [id, scope]),
    ),
  );
  for (const insight of state.insights) {
    const scope = scopeOf.get(insight.id);
    if (!scope || proposed.has(insight.id)) continue;
    const why = whyNoChange(scope, insight.id);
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

/**
 * The proposals the Curator's scopes routed, each published as one change,
 * keyed by its scope and the call that submitted it: the key its review
 * score is kept under.
 */
export function routedProposals(
  state: CuratorStage,
): Array<{ key: string; routed: Wire.Routed }> {
  return (state.curator?.scopes ?? []).flatMap((scope) =>
    scope.receipts.flatMap((receipt) =>
      receipt.tool === "submit_proposal" && receipt.routed
        ? [{ key: `${scope.key}:${receipt.callId}`, routed: receipt.routed }]
        : [],
    ),
  );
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
      admission: file.admission ?? null,
    })),
    grounding: routed.grounding,
    weight: routed.weight,
    budget_tokens: routed.budget_tokens,
    fit: routed.fit,
    admission: routed.admission ?? null,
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
