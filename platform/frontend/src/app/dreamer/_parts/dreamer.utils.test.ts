import { describe, expect, it } from "vitest";
import type { DreamerProposal, DreamerRun } from "./dreamer.query";
import {
  proposalDiff,
  pullRequestLabel,
  runStatusLabel,
  setupHandoffPrompt,
} from "./dreamer.utils";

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

describe("setupHandoffPrompt", () => {
  it("says where, why and what, and to stop when the change no longer fits", () => {
    const prompt = setupHandoffPrompt({
      appName: "Archestra",
      pageUrl: "https://archestra.example/dreamer/proposals/p1",
      proposal: proposal({
        changeKind: "setup",
        repo: "github.com/acme/api",
        target: ".gitignore",
        body: {
          lesson: "Sessions committed local settings.",
          to: { scope: "team", path: ".gitignore" },
          edits: [
            { old: "", new: ".claude/settings.local.json\n" },
            { old: "*.log", new: "*.log\n*.tmp" },
          ],
        },
      }),
    });

    expect(prompt).toBe(
      [
        "Archestra Dreamer proposes a setup change. Make it in .gitignore in the repository github.com/acme/api (work in a checkout of it).",
        "",
        "Why: Sessions committed local settings.",
        "",
        "Add:",
        "```",
        ".claude/settings.local.json",
        "```",
        "",
        "Replace:",
        "```",
        "*.log",
        "```",
        "with:",
        "```",
        "*.log\n*.tmp",
        "```",
        "",
        "Read the file first and fit the change into it as it is now: keep what is there, and in a settings file merge it into the JSON. If it is already there or no longer fits, tell me instead of changing anything. Then say what you changed.",
        "",
        "The proposal: https://archestra.example/dreamer/proposals/p1",
      ].join("\n"),
    );
  });
});

describe("runStatusLabel", () => {
  it("counts the pieces the Miner went through, then the calls of the run", () => {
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
    ).toBe("Grouper · 17 calls · 300 pieces");
  });

  it("keeps what a done run could not finish beside its counts", () => {
    const done = { status: "done", callsDone: 3, sessions: 2 } as const;
    expect(runStatusLabel(run(done))).toBe("Done · 3 calls · 2 pieces");
    expect(runStatusLabel(run({ ...done, error: "1 of 2 parts failed" }))).toBe(
      "Done · 3 calls · 2 pieces · 1 of 2 parts failed",
    );
  });
});

describe("pullRequestLabel", () => {
  it("names a GitHub pull request by its repo and number", () => {
    expect(
      pullRequestLabel("https://github.com/archestra-ai/archestra/pull/12"),
    ).toBe("archestra-ai/archestra#12");
    expect(
      pullRequestLabel("https://github.example.com/team/tools/pull/3/files"),
    ).toBe("team/tools#3");
  });

  it("keeps another link as it is", () => {
    expect(pullRequestLabel("https://example.com/change/5")).toBe(
      "https://example.com/change/5",
    );
  });
});

// === internal ===

function proposal(
  fields: Pick<DreamerProposal, "changeKind" | "target" | "body"> &
    Partial<Pick<DreamerProposal, "repo">>,
): DreamerProposal {
  return {
    id: "p-1",
    runId: "r-1",
    scope: "team",
    repo: null,
    supportPieces: 1,
    corpusPieces: 10,
    peopleCount: 1,
    lessonIds: [],
    label: null,
    sink: null,
    apply: null,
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
