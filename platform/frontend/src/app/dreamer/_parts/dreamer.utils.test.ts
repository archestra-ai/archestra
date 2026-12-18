import type { DreamerProposalBody } from "@archestra/shared/dreamer";
import { describe, expect, it } from "vitest";
import type { DreamerProposal, DreamerRun } from "./dreamer.query";
import {
  ownerQuery,
  parseOwnerFilter,
  parseRunFilter,
  proposalDiff,
  proposalTitle,
  pullRequestLabel,
  runQuery,
  runStatusLabel,
  serializeOwnerFilter,
  serializeRunFilter,
} from "./dreamer.utils";

describe("proposalDiff", () => {
  it("shows a rule as the lines it appends", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "rule",
        body: body({
          to: teamTo("AGENTS.md"),
          edits: [{ old: "", new: "- Ask before pushing.\n" }],
        }),
      }),
    );

    expect(diff).toEqual([
      {
        path: "AGENTS.md",
        lines: [{ kind: "add", text: "- Ask before pushing." }],
      },
    ]);
  });

  it("shows a setup change as the lines it replaces and the lines it adds", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "setup",
        body: body({
          to: teamTo(".gitignore"),
          edits: [{ old: "dist/\n", new: "dist/\n.turbo/\n" }],
        }),
      }),
    );

    expect(diff).toEqual([
      {
        path: ".gitignore",
        lines: [
          { kind: "remove", text: "dist/" },
          { kind: "add", text: "dist/" },
          { kind: "add", text: ".turbo/" },
        ],
      },
    ]);
  });

  it("shows a skill edit's edits in order", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "skill_edit",
        body: body({
          to: teamTo(".agents/skills/deploy/SKILL.md"),
          edits: [
            { old: "Run the tests.", new: "Run the tests.\nRun lint." },
            { old: "", new: "Tag the release." },
          ],
        }),
      }),
    );

    expect(diff).toEqual([
      {
        path: ".agents/skills/deploy/SKILL.md",
        lines: [
          { kind: "remove", text: "Run the tests." },
          { kind: "add", text: "Run the tests." },
          { kind: "add", text: "Run lint." },
          { kind: "add", text: "Tag the release." },
        ],
      },
    ]);
  });

  it("shows a new skill as its whole file added, and each reference file beside it", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "new_skill",
        body: body({
          to: teamTo(".agents/skills/release/SKILL.md"),
          edits: [{ old: "", new: "---\nname: release\n---\n# Release\n" }],
          new_skill: {
            name: "release",
            references: [{ file: "steps.md", text: "- a step\n" }],
          },
        }),
      }),
    );

    expect(diff).toEqual([
      {
        path: ".agents/skills/release/SKILL.md",
        lines: [
          { kind: "add", text: "---" },
          { kind: "add", text: "name: release" },
          { kind: "add", text: "---" },
          { kind: "add", text: "# Release" },
        ],
      },
      {
        path: ".agents/skills/release/references/steps.md",
        lines: [{ kind: "add", text: "- a step" }],
      },
    ]);
  });
});

describe("proposalTitle", () => {
  it("names a proposal by its rationale, or by its target without one", () => {
    expect(
      proposalTitle(
        proposal({
          changeKind: "rule",
          body: body({ rationale: "Ask first." }),
        }),
      ),
    ).toBe("Ask first.");
    expect(
      proposalTitle(
        proposal({ changeKind: "rule", body: body({ rationale: "" }) }),
      ),
    ).toBe("AGENTS.md");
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

describe("owner filter", () => {
  it("reads all, mine, the team and one person from the URL", () => {
    expect(parseOwnerFilter(null)).toEqual({ kind: "all" });
    expect(parseOwnerFilter("all")).toEqual({ kind: "all" });
    expect(parseOwnerFilter("mine")).toEqual({ kind: "mine" });
    expect(parseOwnerFilter("shared")).toEqual({ kind: "team" });
    expect(parseOwnerFilter("u-1")).toEqual({ kind: "person", userId: "u-1" });
  });

  it("writes back what it read, leaving all out", () => {
    for (const raw of ["mine", "shared", "u-1"]) {
      expect(serializeOwnerFilter(parseOwnerFilter(raw))).toBe(raw);
    }
    expect(serializeOwnerFilter({ kind: "all" })).toBeNull();
  });

  it("asks the records tab for all records when the team is picked", () => {
    expect(ownerQuery({ kind: "team" }, "records")).toBeUndefined();
    expect(ownerQuery({ kind: "team" }, "items")).toBe("shared");
    expect(ownerQuery({ kind: "all" }, "items")).toBeUndefined();
  });
});

describe("run filter", () => {
  const RUN_IDS = ["run-new", "run-old"];

  it("reads a run of the list, and the tab's default otherwise", () => {
    expect(parseRunFilter("run-old", "proposals", RUN_IDS)).toEqual({
      kind: "run",
      id: "run-old",
    });
    for (const raw of [null, "run-gone", "review"]) {
      expect(parseRunFilter(raw, "proposals", RUN_IDS)).toEqual({
        kind: "review",
      });
      expect(parseRunFilter(raw, "insights", RUN_IDS)).toEqual({
        kind: "run",
        id: "run-new",
      });
    }
  });

  it("asks for no run on insights before the first run", () => {
    const run = parseRunFilter(null, "insights", []);
    expect(runQuery(run)).toBeUndefined();
    expect(serializeRunFilter(run, "insights", [])).toBeNull();
  });

  it("leaves the tab's default out of the URL", () => {
    expect(serializeRunFilter({ kind: "review" }, "proposals", RUN_IDS)).toBe(
      null,
    );
    expect(
      serializeRunFilter({ kind: "run", id: "run-new" }, "proposals", RUN_IDS),
    ).toBe("run-new");
    expect(
      serializeRunFilter({ kind: "run", id: "run-new" }, "insights", RUN_IDS),
    ).toBeNull();
    expect(
      serializeRunFilter({ kind: "run", id: "run-old" }, "insights", RUN_IDS),
    ).toBe("run-old");
  });
});

// === internal ===

/** A body as the curator writes it, with `fields` over it. */
function body(fields: Partial<DreamerProposalBody>): DreamerProposalBody {
  return {
    rationale: "People asked before every push.",
    to: teamTo("AGENTS.md"),
    edits: [],
    grounding: [],
    weight: 1,
    budget: 20,
    fit: { changed_lines: 1, positive_net: 1 },
    new_skill: null,
    ...fields,
  };
}

function teamTo(path: string): DreamerProposalBody["to"] {
  return {
    scope: "team",
    path,
    destination: `repo:github.com/archestra-ai/archestra:${path}`,
  };
}

function proposal(
  fields: Pick<DreamerProposal, "changeKind" | "body">,
): DreamerProposal {
  return {
    id: "p-1",
    runId: "r-1",
    scope: "team",
    repo: "github.com/archestra-ai/archestra",
    target: fields.body.to.path,
    supportPieces: 1,
    corpusPieces: 10,
    peopleCount: 1,
    fromViewer: false,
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
