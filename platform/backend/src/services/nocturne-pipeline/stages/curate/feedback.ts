import type * as Wire from "@archestra/nocturne-rs/wire";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import {
  type NocturneCuratorFeedback,
  nocturneFeedback,
} from "@/models/nocturne-feedback";
import { sortedKeys } from "../../../nocturne-curator-agent";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { InsightEvidence } from "./evidence";
import { standingLanded } from "./landed";
import {
  type RejectedFeedback,
  startOver,
  unique,
  type CuratorProgress,
} from "./progress";

/** The labels of the organization, fetched once per canonical repo. */
export class FeedbackCache {
  private readonly cache = new Map<string, Promise<NocturneCuratorFeedback>>();
  private personalHandoffs: Promise<Array<string | null>> | undefined;
  constructor(
    private readonly organizationId: string,
    /** Rejected edits kept per repo; the default when absent. */
    private readonly limit?: number,
  ) {}

  get(repo: string | null) {
    const key = repo ?? "";
    let found = this.cache.get(key);
    if (!found) {
      found = nocturneFeedback.forCuratorScope({
        organizationId: this.organizationId,
        canonicalRepo: repo,
        limit: this.limit,
      });
      this.cache.set(key, found);
    }
    return found;
  }

  /** The repos (or none) with a dismissed personal handoff. */
  personalHandoffRepos() {
    this.personalHandoffs ??= nocturneFeedback.personalHandoffDismissalRepos(
      this.organizationId,
    );
    return this.personalHandoffs;
  }
}

/**
 * The scope's dismissals for the sink and its rejected edits for the agent:
 * the organization's feedback on the scope's repository, or on the
 * repositories (or none) of a person's entries. A person's draft citing
 * several repositories has none, so a personal scope over several holds
 * back what was dismissed on none too. A person's own handoff dismissed on
 * any repository holds for every scope that can hand off to that person: its
 * issue is the person's, not the repository's.
 */
export async function scopeFeedback(params: {
  feedback: FeedbackCache;
  repo: string | null;
  owner: string | null;
  insights: InsightEvidence[];
}) {
  const { feedback, repo, owner, insights } = params;
  const sources = repo
    ? [repo]
    : unique(
        insights.flatMap((insight) =>
          insight.repo
            ? [insight.repo]
            : insight.entries.map((entry) => entry.canonical_repo ?? null),
        ),
      );

  const dismissals: Wire.DismissedIntent[] = [];
  const rejected: RejectedFeedback[] = [];
  const dismissedInsights: string[] = [];
  for (const sourceRepo of sources) {
    const found = await feedback.get(sourceRepo);
    const dismissed = dismissalsOn(found, sourceRepo, owner);
    dismissals.push(...dismissed.dismissals);
    dismissedInsights.push(...dismissed.insights);
    for (const item of found.rejected) {
      rejected.push({
        wire: {
          change: item.changeKind,
          target: item.target,
          feedback: item.feedback,
        },
        from: {
          repo: sourceRepo,
          targetType: item.targetType,
          targetId: item.targetId,
          recordIds: item.recordIds,
        },
      });
    }
  }
  if (!repo && sources.length > 1 && !sources.includes(null)) {
    const none = dismissalsOn(await feedback.get(null), null, owner);
    dismissals.push(...none.dismissals);
  }
  // A repository scope hands off to the one person its citations come from.
  const people = new Set(
    owner ? [owner] : insights.flatMap((insight) => insight.owners),
  );
  for (const sourceRepo of await feedback.personalHandoffRepos()) {
    if (sources.includes(sourceRepo)) continue;
    const found = await feedback.get(sourceRepo);
    dismissals.push(
      ...dismissalsOn(found, sourceRepo, null, [...people]).dismissals,
    );
  }
  return {
    dismissals,
    rejected,
    dismissedInsights: unique(dismissedInsights),
  };
}

/** The sink's dismissals of one repository's (or no repository's) feedback, and its dismissed insights. */
function dismissalsOn(
  found: NocturneCuratorFeedback,
  sourceRepo: string | null,
  /** A personal scope's person: of the dismissals on none, only theirs stand. */
  owner: string | null = null,
  handoffsOnly: string[] | null = null,
): { dismissals: Wire.DismissedIntent[]; insights: string[] } {
  const plan = nocturneCore.planFeedback({
    repo: sourceRepo,
    owner,
    handoffs_only: handoffsOnly,
    labels: found.dismissed.map((item) => ({
      insight: item.targetType === "insight",
      change: item.changeKind,
      target: item.target,
      additional: item.additionalTargets,
      owners: item.pieces.map((piece) => piece.userId),
      issue_key: item.intentKey,
      fingerprint: item.fingerprint,
    })),
  });
  return {
    insights: plan.insights.map((index) => found.dismissed[index].targetId),
    dismissals: plan.dismissals.map(({ row, kind, destination, handoff }) => {
      const item = found.dismissed[row];
      // Preserve persisted ordering for exact comparison on resume.
      return {
        canonical_repo: sourceRepo,
        kind,
        destination,
        handoff,
        pieces: item.pieces.map(nocturnePieceId),
        prompts: item.prompts,
      };
    }),
  };
}

/**
 * Recheck a restored plan's feedback before any scope asks the model again:
 * an unfinished scope whose rejected item, dismissal or landed proposal no
 * longer stands loses it with its turns and receipts and starts over.
 * Feedback given since is not added. Whether a scope changed.
 */
export async function revalidateScopes(
  run: RunContext,
  progress: CuratorProgress,
): Promise<boolean> {
  const feedback = new FeedbackCache(run.organizationId, Infinity);
  let changed = false;
  for (const scope of progress.scopes) {
    if (scope.outcome) continue;
    const kept: RejectedFeedback[] = [];
    for (const item of scope.rejected) {
      const { from } = item;
      const now = (await feedback.get(from.repo)).rejected.find(
        (r) => r.targetType === from.targetType && r.targetId === from.targetId,
      );
      const stands =
        now !== undefined &&
        now.feedback === item.wire.feedback &&
        from.recordIds.every((id) => now.recordIds.includes(id));
      if (stands) kept.push(item);
    }
    // A dismissal is derived from its label alone: it stands while its
    // repository's feedback still derives it. Compared with sorted keys: the
    // restored one went through jsonb, which keeps no key order.
    const same = (d: Wire.DismissedIntent) => JSON.stringify(sortedKeys(d));
    const standing = new Set<string>();
    const insightsNow = new Set<string>();
    const sources = unique(
      scope.context.dismissals.map((d) => d.canonical_repo),
    );
    for (const sourceRepo of sources) {
      const now = dismissalsOn(await feedback.get(sourceRepo), sourceRepo);
      for (const d of now.dismissals) standing.add(same(d));
      for (const id of now.insights) insightsNow.add(id);
    }
    const dismissals = scope.context.dismissals.filter((d) =>
      standing.has(same(d)),
    );
    const dismissedInsights = scope.input.dismissed_insight_keys.filter((id) =>
      insightsNow.has(id),
    );
    const landed = await standingLanded(run.organizationId, scope);
    if (
      kept.length === scope.rejected.length &&
      landed.length === scope.landed.length &&
      dismissals.length === scope.context.dismissals.length &&
      dismissedInsights.length === scope.input.dismissed_insight_keys.length
    ) {
      continue;
    }
    changed = true;
    scope.rejected = kept;
    scope.landed = landed;
    scope.context.dismissals = dismissals;
    scope.input.dismissed_insight_keys = dismissedInsights;
    startOver(scope);
  }
  return changed;
}
