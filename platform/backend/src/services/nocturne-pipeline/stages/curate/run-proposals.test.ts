import db, { schema } from "@/database";
import NocturneRunModel from "@/models/nocturne-run";
import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { RunContext } from "../../run/context";
import type { CuratorProgress, ScopeProgress } from "./progress";
import { pinRunProposals } from "./run-proposals";

const APP = "github.com/acme/app";
const OTHER = "github.com/acme/other";

describe("pinRunProposals", () => {
  test("a person is told of the team's proposals where they worked and of their own, never of another person's or another run's", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const earlier = await runOf(organizationId);
    await propose(earlier, { team: APP, target: "EARLIER.md" });
    await db.update(schema.nocturneRunsTable).set({ status: "done" });
    const run = await runOf(organizationId);
    await propose(run, { team: APP, target: "AGENTS.md" });
    await propose(run, { personOf: "alice", target: "~/.claude/CLAUDE.md" });
    await propose(run, { personOf: "bob", target: "~/.claude/bob.md" });
    await propose(run, { team: OTHER, target: "OTHER.md" });
    const alice = personalScope("alice", [APP]);
    const bob = personalScope("bob", [OTHER]);
    const progress = {
      scopes: [alice, bob],
    } as Partial<CuratorProgress> as CuratorProgress;

    expect(await pinRunProposals(run, progress)).toBe(true);

    const told = (scope: ScopeProgress) =>
      scope.runProposals?.map(({ repo, target }) => [repo, target]);
    expect(told(alice)).toEqual([
      [APP, "AGENTS.md"],
      [APP, "~/.claude/CLAUDE.md"],
    ]);
    expect(told(bob)).toEqual([
      [APP, "~/.claude/bob.md"],
      [OTHER, "OTHER.md"],
    ]);
    // Pinned: a resumed run tells them the same.
    expect(await pinRunProposals(run, progress)).toBe(false);
  });
});

// === helpers ===

/** Only what pinning reads is filled in. */
function personalScope(owner: string, repos: string[]): ScopeProgress {
  return {
    key: `person:${owner}`,
    repo: null,
    owner,
    repos,
  } as Partial<ScopeProgress> as ScopeProgress;
}

let made = 0;

/** A proposal of the run: a repository's, or one person's out of `APP`. */
async function propose(
  run: RunContext,
  proposal: { target: string } & ({ team: string } | { personOf: string }),
): Promise<void> {
  const [scope, repo, people] =
    "team" in proposal
      ? (["team", proposal.team, ["alice", "bob"]] as const)
      : (["personal", null, [proposal.personOf]] as const);
  await db.insert(schema.nocturneProposalsTable).values({
    organizationId: run.organizationId,
    runId: run.runId,
    changeKind: "rule",
    scope,
    repo,
    target: proposal.target,
    body: nocturneProposalBody(),
    sessionsN: 3,
    sessionsM: 10,
    citations: people.map((userId) => ({
      pieceKey: `s-${userId}`,
      userId,
      canonicalRepo: repo ?? APP,
      day: "2026-12-01",
    })),
    createdAt: new Date(Date.UTC(2026, 11, 20) + made++),
  });
}

async function runOf(organizationId: string): Promise<RunContext> {
  const row = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(row.id);
  if (!claimed) throw new Error("the run was not claimed");
  return {
    runId: row.id,
    organizationId,
    now: "2026-12-20",
    lease: { id: row.id, claim: claimed.claim },
    checkpoint: () => Promise.reject(new Error("not saved here")),
    thresholds: () => Promise.reject(new Error("not read here")),
    lastDone: () => Promise.resolve(null),
  };
}
