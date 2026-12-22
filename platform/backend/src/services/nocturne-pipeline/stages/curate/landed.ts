import NocturneApplyModel, {
  type NocturneApplyRow,
} from "@/models/nocturne-apply";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import { checkApplies } from "@/services/nocturne-apply-check";
import { deviceAppliedAtOf } from "@/services/nocturne-device-sink";
import {
  nocturnePullRequestSink,
  pullRequestMergedAtOf,
} from "@/services/nocturne-pull-request-sink";
import type { LandedProposal, ScopeProgress } from "./progress";

/**
 * The scope's own earlier proposals that landed, newest first: for a
 * repository, team proposals whose pull request merged (checked on the host
 * first, so one merged since it was last shown counts); for a person, their
 * own personal changes their computer applied and that are not undone. The
 * agent reads when guidance landed against when its failures happened.
 */
export async function landedProposals(params: {
  organizationId: string;
  scope: { repo: string | null; owner: string | null };
}): Promise<LandedProposal[]> {
  const done = await doneOfScope(params);
  // A pull request not known to have merged is checked on its host: the
  // newest few, as many as the brief can show.
  const unmerged = done
    .filter(
      (apply) => apply.sink === "pull_request" && landedAt(apply) === null,
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, LANDED_MAX);
  const checked = new Map(
    (await checkApplies(unmerged, [nocturnePullRequestSink])).map((apply) => [
      apply.id,
      apply,
    ]),
  );
  const newest = done
    .flatMap((row) => {
      const apply = checked.get(row.id) ?? row;
      const at = landedAt(apply);
      // One that landed at an unknown time cannot date anything.
      return at === null ? [] : [{ proposalId: apply.proposalId, at }];
    })
    // Hosts keep their own offsets: compare instants, not strings.
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, LANDED_MAX);
  const basis = new Map(
    (
      await NocturneApplyModel.findLandedBasis({
        organizationId: params.organizationId,
        proposalIds: newest.map((row) => row.proposalId),
      })
    ).map((row) => [row.proposalId, row]),
  );
  return newest.flatMap(({ proposalId, at }) => {
    const row = basis.get(proposalId);
    if (!row) return [];
    return [
      {
        wire: {
          change: row.changeKind,
          path: row.body.to.path,
          merged_at: at,
          rationale_excerpt: excerpt(row.body.rationale),
        },
        proposalId,
        recordIds: row.recordIds,
        pieces: row.pieces.map(nocturnePieceId),
      },
    ];
  });
}

/**
 * The scope's pinned landed proposals that still stand: each still done
 * there and citing every piece it did when pinned. A scope that lost one may
 * no longer quote it. Only the pinned proposals are read.
 */
export async function standingLanded(
  organizationId: string,
  scope: ScopeProgress,
): Promise<LandedProposal[]> {
  if (scope.landed.length === 0) return scope.landed;
  const done = await doneOfScope({
    organizationId,
    scope,
    proposalIds: scope.landed.map((item) => item.proposalId),
  });
  const now = new Map(
    (
      await NocturneApplyModel.findLandedBasis({
        organizationId,
        proposalIds: done.map((apply) => apply.proposalId),
      })
    ).map((row) => [row.proposalId, new Set(row.pieces.map(nocturnePieceId))]),
  );
  return scope.landed.filter((item) => {
    const pieces = now.get(item.proposalId);
    return pieces !== undefined && item.pieces.every((p) => pieces.has(p));
  });
}

/** A rationale as a brief quotes it: one line, cut short. */
export function excerpt(text: string): string {
  // By code point, so a cut never splits a surrogate pair.
  const flat = [...text.replace(/\s+/g, " ").trim()];
  return flat.length <= EXCERPT_CHARS
    ? flat.join("")
    : `${flat.slice(0, EXCERPT_CHARS - 1).join("")}…`;
}

// === internal ===

const EXCERPT_CHARS = 300;

async function doneOfScope(params: {
  organizationId: string;
  scope: { repo: string | null; owner: string | null };
  proposalIds?: string[];
}) {
  const { owner, repo } = params.scope;
  const scope = owner ? { owner } : repo ? { repo } : null;
  if (!scope) return [];
  return NocturneApplyModel.findDoneOfScope({
    organizationId: params.organizationId,
    scope,
    proposalIds: params.proposalIds,
  });
}

/** When the apply landed, or null when that is not known (yet). */
function landedAt(apply: NocturneApplyRow): string | null {
  return apply.sink === "pull_request"
    ? pullRequestMergedAtOf(apply.ref)
    : deviceAppliedAtOf(apply.ref);
}

/** Enough to date the guidance a scope already got, few enough for its brief. */
const LANDED_MAX = 40;
