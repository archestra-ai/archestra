import DreamerApplyModel from "@/models/dreamer-apply";
import { dreamerPieceId } from "@/models/dreamer-evidence";
import { checkApplies } from "@/services/dreamer-apply-check";
import { deviceAppliedAtOf } from "@/services/dreamer-device-sink";
import {
  dreamerPullRequestSink,
  pullRequestMergedAtOf,
} from "@/services/dreamer-pull-request-sink";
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
  const rows = await doneOfScope(params);
  const checked = new Map(
    (
      await checkApplies(
        rows.map((row) => row.apply),
        [dreamerPullRequestSink],
      )
    ).map((apply) => [apply.id, apply]),
  );
  const landed: LandedProposal[] = [];
  for (const row of rows) {
    const apply = checked.get(row.apply.id) ?? row.apply;
    const at =
      apply.sink === "pull_request"
        ? pullRequestMergedAtOf(apply.ref)
        : deviceAppliedAtOf(apply.ref);
    // One that landed at an unknown time cannot date anything.
    if (at === null) continue;
    landed.push({
      wire: {
        change: row.changeKind,
        path: row.body.to.path,
        merged_at: at,
        rationale_excerpt: excerpt(row.body.rationale),
      },
      proposalId: row.apply.proposalId,
      recordIds: row.recordIds,
      pieces: row.pieces.map(dreamerPieceId),
    });
  }
  return (
    landed
      // Hosts keep their own offsets: compare instants, not strings.
      .sort(
        (a, b) => Date.parse(b.wire.merged_at) - Date.parse(a.wire.merged_at),
      )
      .slice(0, LANDED_MAX)
  );
}

/**
 * The scope's pinned landed proposals that still stand: each still done
 * there and citing every piece it did when pinned. A resumed scope that lost
 * one may no longer quote it.
 */
export async function standingLanded(
  organizationId: string,
  scope: ScopeProgress,
): Promise<LandedProposal[]> {
  if (scope.landed.length === 0) return scope.landed;
  const now = new Map(
    (await doneOfScope({ organizationId, scope })).map((row) => [
      row.apply.proposalId,
      new Set(row.pieces.map(dreamerPieceId)),
    ]),
  );
  return scope.landed.filter((item) => {
    const pieces = now.get(item.proposalId);
    return pieces !== undefined && item.pieces.every((p) => pieces.has(p));
  });
}

// === internal ===

async function doneOfScope(params: {
  organizationId: string;
  scope: { repo: string | null; owner: string | null };
}) {
  const { owner, repo } = params.scope;
  const scope = owner ? { owner } : repo ? { repo } : null;
  if (!scope) return [];
  return DreamerApplyModel.findDoneOfScope({
    organizationId: params.organizationId,
    scope,
  });
}

/** Enough to date the guidance a scope already got, few enough for its brief. */
const LANDED_MAX = 40;

const EXCERPT_CHARS = 300;

function excerpt(text: string): string {
  // By code point, so a cut never splits a surrogate pair.
  const flat = [...text.replace(/\s+/g, " ").trim()];
  return flat.length <= EXCERPT_CHARS
    ? flat.join("")
    : `${flat.slice(0, EXCERPT_CHARS - 1).join("")}…`;
}
