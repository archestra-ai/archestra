import NocturneProposalModel from "@/models/nocturne-proposal";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorProgress } from "./progress";

/**
 * Pin what each person's own scope is told the run already proposed, once
 * its repository scopes are published: the stored proposals that reach the
 * person, also those a run that started over kept. Whether it pinned any.
 */
export async function pinRunProposals(
  run: RunContext,
  progress: CuratorProgress,
): Promise<boolean> {
  const unpinned = progress.scopes.flatMap((scope) =>
    scope.owner !== null && scope.runProposals === undefined
      ? [{ scope, owner: scope.owner }]
      : [],
  );
  if (unpinned.length === 0) return false;
  const stored = await NocturneProposalModel.findStoredByRun(run.runId);
  for (const { scope, owner } of unpinned) {
    scope.runProposals = nocturneCore.runProposals({
      stored,
      owner,
      repos: scope.repos,
    });
  }
  return true;
}
