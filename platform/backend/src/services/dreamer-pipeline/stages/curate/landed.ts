import DreamerApplyModel from "@/models/dreamer-apply";
import { checkApplies } from "@/services/dreamer-apply-check";
import { deviceAppliedAtOf } from "@/services/dreamer-device-sink";
import {
  dreamerPullRequestSink,
  pullRequestMergedAtOf,
} from "@/services/dreamer-pull-request-sink";
import type { LandedProposal } from "./progress";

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
  const { owner, repo } = params.scope;
  const scope = owner ? { owner } : repo ? { repo } : null;
  if (!scope) return [];
  const rows = await DreamerApplyModel.findDoneOfScope({
    organizationId: params.organizationId,
    scope,
  });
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
      recordIds: row.recordIds,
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

// === internal ===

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
