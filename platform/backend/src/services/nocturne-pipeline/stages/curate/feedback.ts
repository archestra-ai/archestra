import { nocturneFeedback } from "@/models/nocturne-feedback";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import { standingHistory } from "./history";
import { standingLanded } from "./landed";
import { standingPending } from "./pending";
import { type CuratorProgress, startOver } from "./progress";

/**
 * Recheck a restored plan's feedback before any scope asks the model again:
 * an unfinished scope whose rejected item, dismissal, or landed, open or decided
 * proposal no longer stands loses it with its turns and receipts and starts over.
 * Feedback given since is not added. Whether a scope changed.
 */
export async function revalidateScopes(
  run: RunContext,
  progress: CuratorProgress,
): Promise<boolean> {
  const labels = await nocturneFeedback.badLabels(run.organizationId);
  let changed = false;
  for (const scope of progress.scopes) {
    if (scope.outcome) continue;
    const { context, input } = scope;
    const dismissals = context.dismissals ?? [];
    const now = nocturneCore.standingFeedback(labels, {
      dismissals,
      rejected: scope.rejected,
      dismissed_insight_keys: input.dismissed_insight_keys,
    });
    const landed = await standingLanded(run.organizationId, scope);
    const pending = await standingPending(run.organizationId, scope);
    const history = await standingHistory(run.organizationId, scope, {
      ratings: true,
    });
    if (
      now.rejected.length === scope.rejected.length &&
      landed.length === scope.landed.length &&
      pending.length === (scope.pending?.length ?? 0) &&
      history.length === (scope.history?.length ?? 0) &&
      now.dismissals.length === dismissals.length &&
      now.dismissed_insight_keys.length === input.dismissed_insight_keys.length
    ) {
      continue;
    }
    changed = true;
    scope.rejected = now.rejected;
    scope.landed = landed;
    if (scope.pending) scope.pending = pending;
    if (scope.history) scope.history = history;
    context.dismissals = now.dismissals;
    input.dismissed_insight_keys = now.dismissed_insight_keys;
    startOver(scope);
  }
  return changed;
}
