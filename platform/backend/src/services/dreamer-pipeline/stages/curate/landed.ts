import type * as Wire from "@archestra/dreamer-rs/wire";
import DreamerApplyModel from "@/models/dreamer-apply";
import { checkApplies } from "@/services/dreamer-apply-check";
import { deviceAppliedAtOf } from "@/services/dreamer-device-sink";
import {
  dreamerPullRequestSink,
  pullRequestMergedAtOf,
} from "@/services/dreamer-pull-request-sink";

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
}): Promise<Wire.CuratorMergedProposal[]> {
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
  const landed: Wire.CuratorMergedProposal[] = [];
  for (const row of rows) {
    const apply = checked.get(row.apply.id) ?? row.apply;
    const at =
      apply.sink === "pull_request"
        ? pullRequestMergedAtOf(apply.ref)
        : deviceAppliedAtOf(apply.ref);
    // One that landed at an unknown time cannot date anything.
    if (at === null) continue;
    landed.push({
      change: row.changeKind,
      path: row.body.to.path,
      merged_at: at,
      rationale_excerpt: excerpt(row.body.rationale),
    });
  }
  return landed
    .sort((a, b) => b.merged_at.localeCompare(a.merged_at))
    .slice(0, LANDED_MAX);
}

// === internal ===

/** Enough to date the guidance a scope already got, few enough for its brief. */
const LANDED_MAX = 40;

const EXCERPT_CHARS = 300;

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= EXCERPT_CHARS
    ? flat
    : `${flat.slice(0, EXCERPT_CHARS - 1)}…`;
}
