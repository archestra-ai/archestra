import { describe, expect, it } from "vitest";
import type { DreamerProposal, DreamerRun } from "./dreamer.query";
import { proposalDiff, runStatusLabel } from "./dreamer.utils";

describe("proposalDiff", () => {
  it("shows a skill edit as its old parts removed and new parts added", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "skill_edit",
        target: "deploy",
        body: {
          to: { scope: "team", path: "repo/.claude/skills/deploy/SKILL.md" },
          edits: [{ old: "Run the tests.", new: "Run the tests.\nRun lint." }],
        },
      }),
    );

    expect(diff).toEqual({
      path: "repo/.claude/skills/deploy/SKILL.md",
      lines: [
        { kind: "remove", text: "Run the tests." },
        { kind: "add", text: "Run the tests." },
        { kind: "add", text: "Run lint." },
      ],
    });
  });

  it("shows a rule as added lines under the target when it has no path", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "setup",
        target: "setup",
        body: { to: { scope: "personal", path: "" }, text: "Add a hook\n" },
      }),
    );

    expect(diff).toEqual({
      path: "setup",
      lines: [{ kind: "add", text: "Add a hook" }],
    });
  });
});

describe("runStatusLabel", () => {
  it("counts the sessions the Miner went through, then the calls of the run", () => {
    expect(
      runStatusLabel(
        run({ stage: "miner", sessions: 300, sessionsMined: 120 }),
      ),
    ).toBe("Miner 120/300");
    expect(
      runStatusLabel(
        run({
          stage: "grouper",
          sessions: 300,
          sessionsMined: 300,
          callsDone: 17,
        }),
      ),
    ).toBe("Grouper · 17 calls · 300 sessions");
  });

  it("keeps what a done run could not finish beside its counts", () => {
    const done = { status: "done", callsDone: 3, sessions: 2 } as const;
    expect(runStatusLabel(run(done))).toBe("Done · 3 calls · 2 sessions");
    expect(runStatusLabel(run({ ...done, error: "1 of 2 parts failed" }))).toBe(
      "Done · 3 calls · 2 sessions · 1 of 2 parts failed",
    );
  });
});

// === internal ===

function proposal(
  fields: Pick<DreamerProposal, "changeKind" | "target" | "body">,
): DreamerProposal {
  return {
    id: "p-1",
    runId: "r-1",
    scope: "team",
    repo: null,
    sessionsN: 1,
    sessionsM: 10,
    peopleCount: 1,
    lessonIds: [],
    label: null,
    ...fields,
  };
}

function run(overrides: Partial<DreamerRun>): DreamerRun {
  return {
    id: "run-1",
    seq: 2,
    status: "running",
    pipelineVersion: "abc",
    error: null,
    startedByUserId: null,
    startedByName: null,
    startedAt: "2026-12-16T00:00:00Z",
    finishedAt: null,
    sessionsLimit: 300,
    sessions: null,
    sessionsMined: 0,
    stage: null,
    callsDone: 0,
    ...overrides,
  };
}
