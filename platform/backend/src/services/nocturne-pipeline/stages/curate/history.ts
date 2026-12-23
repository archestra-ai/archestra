import type * as Wire from "@archestra/nocturne-rs/wire";
import NocturneApplyModel from "@/models/nocturne-apply";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import NocturneProposalModel, {
  type NocturneDecidedProposal,
} from "@/models/nocturne-proposal";
import { pullRequestStateOf } from "@/services/nocturne-pull-request-sink";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { DecidedProposal, ScopeProgress } from "./progress";

/**
 * Pin the earlier proposals of the scope that people rated or applied: its
 * agent reads what was decided on each. Only which ones and what was said is
 * pinned: a proposal's own text never changes, and the state is written on
 * every receipt.
 */
export async function pinHistory(
  run: RunContext,
  scope: ScopeProgress,
): Promise<void> {
  const stored = (
    await NocturneProposalModel.findDecided(run.organizationId)
  ).filter((proposal) => proposal.runId !== run.runId);
  const decisions = new Map(
    stored.flatMap((proposal) => {
      const { rating } = proposal;
      const fate = fateOf(proposal);
      // One only being applied yet is not decided.
      return rating || fate ? [[proposal.id, { rating, fate }] as const] : [];
    }),
  );
  const { told } = render(
    scope,
    stored.flatMap((proposal) => {
      const decision = decisions.get(proposal.id);
      return decision ? [storedDecision(proposal, decision)] : [];
    }),
  );
  const basis = await basisOf(run.organizationId, told);
  scope.history = told.flatMap((proposalId) => {
    const decision = decisions.get(proposalId);
    const rests = basis.get(proposalId);
    return decision && rests ? [{ proposalId, ...decision, ...rests }] : [];
  });
}

/** The scope's pinned decisions as its agent's files. */
export async function historyFiles(
  run: RunContext,
  scope: ScopeProgress,
): Promise<Wire.History> {
  const pinned = new Map(
    (scope.history ?? []).map((item) => [item.proposalId, item]),
  );
  const stored = await NocturneProposalModel.findDecided(run.organizationId, [
    ...pinned.keys(),
  ]);
  return render(
    scope,
    stored.flatMap((proposal) => {
      const item = pinned.get(proposal.id);
      return item ? [storedDecision(proposal, item)] : [];
    }),
  );
}

/**
 * The pinned decisions whose proposals still cite every piece they did; with
 * `ratings`, only those whose rating stands as it was given too.
 */
export async function standingHistory(
  organizationId: string,
  scope: ScopeProgress,
  { ratings }: { ratings: boolean },
): Promise<DecidedProposal[]> {
  const pinned = scope.history ?? [];
  const ids = pinned.map((item) => item.proposalId);
  const now = await NocturneProposalModel.findPieces(organizationId, ids);
  const rated = ratings
    ? new Map(
        (await NocturneProposalModel.findDecided(organizationId, ids)).map(
          (proposal) => [proposal.id, proposal.rating],
        ),
      )
    : null;
  return pinned.filter(({ proposalId, pieces, rating }) => {
    const standing = new Set(now.get(proposalId)?.map(nocturnePieceId));
    if (!pieces.length || !pieces.every((piece) => standing.has(piece))) {
      return false;
    }
    if (!rated || !rating) return true;
    const said = rated.get(proposalId);
    return said?.label === rating.label && said.feedback === rating.feedback;
  });
}

// === internal ===

type Decision = Pick<DecidedProposal, "rating" | "fate">;

function render(
  scope: ScopeProgress,
  stored: Wire.StoredDecision[],
): Wire.History {
  return nocturneCore.history({ repo: scope.repo, owner: scope.owner, stored });
}

function storedDecision(
  { id, createdAt, insightIds, change }: NocturneDecidedProposal,
  { rating, fate }: Decision,
): Wire.StoredDecision {
  return {
    id,
    day: createdAt.toISOString().slice(0, 10),
    change,
    insights: insightIds,
    rating,
    fate,
  };
}

/** Where its apply is; null when none is done. */
function fateOf({ apply }: NocturneDecidedProposal): Wire.Fate | null {
  if (apply?.state !== "done") return null;
  if (apply.sink === "archestra_cli") return "applied";
  switch (pullRequestStateOf(apply.ref)) {
    case "merged":
      return "pull_request_merged";
    case "closed":
      return "pull_request_closed";
    case "open":
      return "pull_request_open";
    case null:
      return null;
  }
}

async function basisOf(
  organizationId: string,
  proposalIds: string[],
): Promise<Map<string, Pick<DecidedProposal, "recordIds" | "pieces">>> {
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
