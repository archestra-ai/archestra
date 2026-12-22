import type * as Wire from "@archestra/nocturne-rs/wire";
import NocturneProposalModel from "@/models/nocturne-proposal";
import type { RunContext } from "../../run/context";
import { excerpt } from "./landed";
import type { CuratorProgress, ScopeProgress } from "./progress";

/**
 * Pin what each person's own scope is told the run already proposed, once
 * its repository scopes are published: the stored proposals that reach the
 * person, also those a run that started over kept. Whether it pinned any.
 */
export async function pinRunProposals(
  run: RunContext,
  progress: CuratorProgress,
): Promise<boolean> {
  const unpinned = progress.scopes.filter(
    (scope) => scope.owner !== null && scope.runProposals === undefined,
  );
  if (unpinned.length === 0) return false;
  const stored = await NocturneProposalModel.findStoredByRun(run.runId);
  for (const scope of unpinned) {
    scope.runProposals = stored.flatMap((proposal) => {
      const repo = repoOf(proposal);
      if (repo === null || !reaches(proposal, scope)) return [];
      return [
        {
          repo,
          change: proposal.changeKind,
          target: proposal.body.handoff?.title ?? proposal.target,
          rationale_excerpt: excerpt(proposal.body.rationale),
        } satisfies Wire.CuratorRunProposal,
      ];
    });
  }
  return true;
}

// === internal ===

type StoredProposal = Awaited<
  ReturnType<typeof NocturneProposalModel.findStoredByRun>
>[number];

/** The proposal's repository: a personal one names it only in its citations. */
function repoOf({ repo, citations }: StoredProposal): string | null {
  return repo ?? citations?.find((c) => c.canonicalRepo)?.canonicalRepo ?? null;
}

/**
 * A team's proposal reaches whoever worked in its repository; a personal one
 * only the one person it comes from, as nobody else may read it.
 */
function reaches(proposal: StoredProposal, scope: ScopeProgress): boolean {
  switch (proposal.scope) {
    case "team":
      return proposal.repo !== null && scope.repos.includes(proposal.repo);
    case "personal": {
      const people = new Set(proposal.citations?.map(({ userId }) => userId));
      return (
        people.size === 1 && scope.owner !== null && people.has(scope.owner)
      );
    }
  }
}
