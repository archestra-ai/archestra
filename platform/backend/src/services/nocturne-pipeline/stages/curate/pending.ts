import NocturneApplyModel from "@/models/nocturne-apply";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import NocturneProposalModel from "@/models/nocturne-proposal";
import { supersededAmong } from "@/services/nocturne-superseded";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";
import { baseOf, type ScopeCheckout } from "./checkout";
import { runFacts } from "./evidence";
import type {
  CuratorProgress,
  PendingProposal,
  ScopeProgress,
} from "./progress";

type StoredProposal = Awaited<
  ReturnType<typeof NocturneProposalModel.findStoredByIds>
>[number];

/**
 * Pin the earlier runs' open proposals the scope's agent is told of, and
 * leave out of the scope the insights whose open proposals still stand as
 * they were made: there is nothing new to say about those. Those a run
 * withdrew are pinned with its reason, so they are not proposed again unawares.
 */
export async function pinPending(params: {
  run: RunContext;
  state: CuratorStage;
  progress: CuratorProgress;
  scope: ScopeProgress;
  repo: ScopeCheckout | null;
}): Promise<void> {
  const { run, state, scope } = params;
  const insightsOf = await unansweredProposals(run, new Set(scope.insights));
  const stored = await NocturneProposalModel.findStoredByIds([
    ...insightsOf.keys(),
  ]);
  const { kept, told } = nocturneCore.settlePending({
    run: runFacts(state),
    repo: scope.repo,
    owner: scope.owner,
    insights: scope.insights,
    stored: await Promise.all(
      stored.map(async ({ id, withdrawn, ...change }) => ({
        id,
        change,
        insights: insightsOf.get(id) ?? [],
        current: await currentHash(params, change),
        hidden_because: withdrawn?.reason ?? null,
      })),
    ),
  });
  const basis = await basisOf(
    run.organizationId,
    told.map((wire) => wire.proposal_id),
  );
  scope.pending = told.flatMap((wire) => {
    const rests = basis.get(wire.proposal_id);
    return rests ? [{ wire, ...rests }] : [];
  });
  const settled = new Set(kept);
  scope.insights = scope.insights.filter((id) => !settled.has(id));
  scope.input.insights = scope.input.insights.filter(
    ({ insight_id }) => !settled.has(insight_id),
  );
  for (const id of kept) delete scope.context.insights[id];
}

/**
 * The scope's pinned open proposals that still cite every piece they did: a
 * scope that lost one may no longer quote it.
 */
export async function standingPending(
  organizationId: string,
  scope: ScopeProgress,
): Promise<PendingProposal[]> {
  const pinned = scope.pending ?? [];
  const now = await basisOf(
    organizationId,
    pinned.map(({ wire }) => wire.proposal_id),
  );
  return pinned.filter(({ wire, pieces }) => {
    const standing = new Set(now.get(wire.proposal_id)?.pieces);
    return pieces.length > 0 && pieces.every((piece) => standing.has(piece));
  });
}

// === internal ===

/**
 * The insights of each earlier run's proposal of `insights` that nobody
 * decided on and no later one replaced, by its id: still up for review, or
 * withdrawn.
 */
async function unansweredProposals(
  run: RunContext,
  insights: ReadonlySet<string>,
): Promise<Map<string, string[]>> {
  const rows = await NocturneProposalModel.findIdentities(run.organizationId);
  const superseded = supersededAmong(
    rows.map((row) => ({ ...row.identity, withdrawn: false })),
  );
  return new Map(
    rows.flatMap(({ id, runId, identity }, index) =>
      runId !== run.runId &&
      !identity.settled &&
      identity.insightIds.some((insight) => insights.has(insight)) &&
      !superseded(index)
        ? [[id, identity.insightIds]]
        : [],
    ),
  );
}

/** The hash of the proposal's file as the scope reads it, null when it has none. */
async function currentHash(
  params: { progress: CuratorProgress; repo: ScopeCheckout | null },
  change: Omit<StoredProposal, "id" | "withdrawn">,
): Promise<string | null> {
  if (change.changeKind === "handoff") return null;
  if (change.scope === "personal") {
    const frozen = change.citations
      .flatMap(({ userId }) => params.progress.setups[userId]?.frozen ?? [])
      .find(
        ({ destination }) =>
          destination.kind === "personal" && destination.path === change.target,
      );
    return frozen?.hash ?? null;
  }
  const path = nocturneCore.sinkPath(change.target, false);
  if (!params.repo || !path) return null;
  const { text } = await baseOf(params.repo.root, path);
  return text === null ? null : nocturneCore.frozenTargetHash(text);
}

/** What each proposal rests on, by its id. */
async function basisOf(
  organizationId: string,
  proposalIds: string[],
): Promise<Map<string, Pick<PendingProposal, "recordIds" | "pieces">>> {
  const rows = await NocturneApplyModel.findLandedBasis({
    organizationId,
    proposalIds,
  });
  return new Map(
    rows.map(({ proposalId, recordIds, pieces }) => [
      proposalId,
      { recordIds, pieces: pieces.map(nocturnePieceId) },
    ]),
  );
}
