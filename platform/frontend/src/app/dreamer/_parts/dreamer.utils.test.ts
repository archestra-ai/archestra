import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  DreamerDecisionScore,
  DreamerProposalBody,
  DreamerProposalFit,
} from "@archestra/shared/dreamer";
import { describe, expect, it } from "vitest";
import type { DreamerProposal, DreamerRun } from "./dreamer.query";
import {
  listProposals,
  ownerQuery,
  parseOwnerFilter,
  parseRunFilter,
  proposalDiff,
  proposalStatusLabel,
  proposalTitle,
  pullRequestLabel,
  runQuery,
  runStatusLabel,
  serializeOwnerFilter,
  budgetLabel,
  changeLabel,
  serializeRunFilter,
  sizeLabel,
  withTokenBudget,
} from "./dreamer.utils";

describe("proposalDiff", () => {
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

  it("shows a deletion as removed lines, then each other file of a setup", () => {
    const diff = proposalDiff(
      proposal({
        changeKind: "setup",
        body: body({
          edits: [{ old: "Stale line\n", new: "" }],
          additional_files: [
            {
              path: "docs/setup.md",
              destination:
                "repo:github.com/archestra-ai/archestra:docs/setup.md",
              edits: [{ old: "", new: "Run make setup." }],
              fit: FIT,
            },
          ],
        }),
      }),
    );

    expect(diff).toEqual([
      { path: "AGENTS.md", lines: [{ kind: "remove", text: "Stale line" }] },
      {
        path: "docs/setup.md",
        lines: [{ kind: "add", text: "Run make setup." }],
      },
    ]);
  });

  it("shows no diff for a handoff", () => {
    expect(proposalDiff(handoffProposal())).toEqual([]);
  });
});

describe("proposalStatusLabel", () => {
  const at = {
    error: null,
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
  };
  const bad = {
    label: "bad",
    feedback: "Too broad.",
    userId: null,
    userName: null,
    updatedAt: "2026-12-16T00:00:00Z",
  } as const;
  const onComputer = (state: "running" | "done" | "failed" | "undoing") =>
    ({
      ...at,
      sink: "archestra_cli",
      state,
      url: null,
      pullRequestState: null,
    }) as const;
  const pullRequest = (pullRequestState: "open" | "merged" | "closed") =>
    ({
      ...at,
      sink: "pull_request",
      state: "done",
      url: "https://github.com/acme/tools/pull/7",
      pullRequestState,
    }) as const;

  it.each([
    ["untouched", null, null, "New"],
    ["waiting for the computer", onComputer("running"), null, "New"],
    ["failed", onComputer("failed"), null, "New"],
    ["on the computer", onComputer("done"), null, "Applied"],
    ["being undone", onComputer("undoing"), null, "Applied"],
    ["its pull request open", pullRequest("open"), null, "PR opened"],
    ["its pull request merged", pullRequest("merged"), null, "Applied"],
    ["its pull request closed", pullRequest("closed"), null, "PR opened"],
    ["labeled bad", null, bad, "Dismissed"],
    ["failed, then labeled bad", onComputer("failed"), bad, "Dismissed"],
    ["applied, then labeled bad", onComputer("done"), bad, "Applied"],
  ] as const)("%s", (_name, apply, label, expected) => {
    expect(proposalStatusLabel({ apply, label })).toBe(expected);
  });
});

describe("listProposals", () => {
  const bad = { label: "bad" } as DreamerProposal["label"];
  const listed = (
    items: Array<{
      id: string;
      changeKind?: DreamerProposal["changeKind"];
      label?: DreamerProposal["label"];
      weight: number;
      reviewScore?: number;
      supportPieces?: number;
    }>,
    kind?: DreamerProposal["changeKind"],
  ) =>
    listProposals(
      items.map((item) => ({
        id: item.id,
        changeKind: item.changeKind ?? "rule",
        label: item.label ?? null,
        apply: null,
        supportPieces: item.supportPieces ?? 1,
        body: body({
          weight: item.weight,
          ...(item.reviewScore === undefined
            ? {}
            : { decision_score: score(item.reviewScore) }),
        }),
      })),
      kind,
    ).map((item) => item.id);

  it("puts the decided ones last, each part heaviest first", () => {
    expect(
      listed([
        { id: "dismissed", label: bad, weight: 9 },
        { id: "light", weight: 0.2 },
        { id: "heavy", changeKind: "setup", weight: 3 },
        { id: "mid", weight: 1 },
      ]),
    ).toEqual(["heavy", "mid", "light", "dismissed"]);
  });

  it("keeps only the proposals of the kind picked", () => {
    expect(
      listed(
        [
          { id: "dismissed", label: bad, weight: 9 },
          { id: "heavy", changeKind: "setup", weight: 3 },
          { id: "mid", weight: 1 },
        ],
        "rule",
      ),
    ).toEqual(["mid", "dismissed"]);
  });

  // The same cases the backend's shared order and the local app's are checked on.
  it.each(REVIEW_ORDER.cases)("$name", ({ items, expected }) => {
    expect(
      listed(
        items.map((item) => ({
          id: item.id,
          weight: item.weight,
          reviewScore: item.review_score,
          supportPieces: item.support_pieces,
        })),
      ),
    ).toEqual(expected);
  });
});

describe("withTokenBudget", () => {
  it("keeps a body counted in tokens as it is", () => {
    const counted = proposal({
      changeKind: "setup",
      body: body({
        additional_files: [
          { path: "docs/setup.md", destination: "d", edits: [], fit: FIT },
        ],
      }),
    });
    expect(withTokenBudget(counted)).toEqual(counted);
  });

  it("reads a body the local app stored in lines as having no budget and no fit", () => {
    const lineFit = {
      changed_lines: 3,
      positive_net: 2,
      net_lines: 2,
      allowed_growth: 10,
      base_lines: 40,
      context_cap: 200,
    };
    const { budget_tokens: _, ...current } = body({});
    const stored = {
      ...current,
      budget: 12,
      fit: lineFit,
      additional_files: [
        { path: "docs/setup.md", destination: "d", edits: [], fit: lineFit },
      ],
    } as unknown as DreamerProposalBody;

    const { body: read } = withTokenBudget(
      proposal({ changeKind: "setup", body: stored }),
    );

    expect(read.budget_tokens).toBeNull();
    expect(read.fit).toBeNull();
    expect(read.additional_files.map((file) => file.fit)).toEqual([null]);
    expect(read.weight).toBe(1);
  });

  it("reads a fit not in tokens as unknown even beside a token budget", () => {
    const stored = body({
      fit: { changed_lines: 3 } as unknown as DreamerProposalFit,
    });
    const { body: read } = withTokenBudget(
      proposal({ changeKind: "rule", body: stored }),
    );
    expect(read.budget_tokens).toBe(250);
    expect(read.fit).toBeNull();
  });
});

describe("sizeLabel", () => {
  it("shows the file's tokens against its context cap, or unbounded", () => {
    expect(
      sizeLabel({ ...FIT, base_tokens: 120, context_cap_tokens: 2000 }),
    ).toBe("120 / 2000");
    expect(sizeLabel({ ...FIT, context_cap_tokens: null })).toBe("unbounded");
  });
});

describe("budgetLabel and changeLabel", () => {
  it("show tokens, and a dash where a proposal made before tokens has none", () => {
    expect(budgetLabel(576)).toBe("576 tokens");
    expect(budgetLabel(null)).toBe("—");
    expect(
      changeLabel({ ...FIT, changed_tokens: 12, net_tokens: 4 }, 576),
    ).toBe("12/576 · +4 tok");
    expect(
      changeLabel({ ...FIT, changed_tokens: 0, net_tokens: -9 }, 576),
    ).toBe("0/576 · -9 tok");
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

  it("names a handoff by its brief's title", () => {
    expect(proposalTitle(handoffProposal())).toBe("Fix the flaky login test");
  });
});

describe("runStatusLabel", () => {
  it.each([
    [{ stage: "miner", sessions: 300, sessionsMined: 120 }, "Miner 120/300"],
    [
      { stage: "grouper", sessions: 300, sessionsMined: 300, callsDone: 17 },
      "Grouper · 17 calls · 300 pieces",
    ],
    [
      { status: "done", callsDone: 3, sessions: 2 },
      "Done · 3 calls · 2 pieces",
    ],
    [
      { status: "done", callsDone: 9, sessions: 2, costUsd: 0.009 },
      "Done · 9 calls · 2 pieces · $0.0090",
    ],
    [
      { stage: "miner", sessions: 5, sessionsMined: 2, costUsd: 0.4567 },
      "Miner 2/5 · $0.46",
    ],
    [
      {
        status: "done",
        callsDone: 3,
        sessions: 2,
        error: "1 of 2 parts failed",
      },
      "Done · 3 calls · 2 pieces · 1 of 2 parts failed",
    ],
  ] as const)("%j reads %s", (fields, label) => {
    expect(runStatusLabel(run(fields))).toBe(label);
  });
});

describe("pullRequestLabel", () => {
  it.each([
    [
      "https://github.com/archestra-ai/archestra/pull/12",
      "archestra-ai/archestra#12",
    ],
    ["https://github.example.com/team/tools/pull/3/files", "team/tools#3"],
    ["https://example.com/change/5", "https://example.com/change/5"],
  ])("%s reads %s", (url, label) => {
    expect(pullRequestLabel(url)).toBe(label);
  });
});

describe("owner filter", () => {
  it.each([
    [null, { kind: "all" }, null],
    ["all", { kind: "all" }, null],
    ["mine", { kind: "mine" }, "mine"],
    ["shared", { kind: "team" }, "shared"],
    ["u-1", { kind: "person", userId: "u-1" }, "u-1"],
  ] as const)(
    "%s from the URL is %j, written back as %s",
    (raw, filter, url) => {
      expect(parseOwnerFilter(raw)).toEqual(filter);
      expect(serializeOwnerFilter(filter)).toBe(url);
    },
  );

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

  it.each([
    [{ kind: "review" }, "proposals", null],
    [{ kind: "run", id: "run-new" }, "proposals", "run-new"],
    [{ kind: "run", id: "run-new" }, "insights", null],
    [{ kind: "run", id: "run-old" }, "insights", "run-old"],
  ] as const)("%j on %s is written as %s", (filter, tab, url) => {
    expect(serializeRunFilter(filter, tab, RUN_IDS)).toBe(url);
  });
});

// === internal ===

const FIT: DreamerProposalFit = {
  changed_tokens: 1,
  net_tokens: 1,
  allowed_growth_tokens: 60,
  base_tokens: 400,
  context_cap_tokens: 2000,
};

function handoffProposal(): DreamerProposal {
  return {
    ...proposal({
      changeKind: "handoff",
      body: body({
        to: {
          scope: "team",
          path: null,
          destination: "repo:github.com/archestra-ai/archestra",
        },
        fit: null,
        handoff: {
          title: "Fix the flaky login test",
          owner: "coding_agent",
          problem: "It fails one run in five.\nOnly on CI.",
          recommended_action: "Wait for the session cookie.",
          done_condition: "The login test passes ten runs in a row.",
        },
      }),
    }),
    target: "github.com/archestra-ai/archestra",
  };
}

const REVIEW_ORDER: {
  cases: Array<{
    name: string;
    items: Array<{
      id: string;
      weight: number;
      review_score?: number;
      support_pieces: number;
    }>;
    expected: string[];
  }>;
} = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../../../../archestra-rs/dreamer-local/tests/fixtures/decisions/review-order.json",
    ),
    "utf8",
  ),
);

function score(reviewScore: number): DreamerDecisionScore {
  return {
    provider: "jev",
    model: "jev-1.16.0",
    spec_version: "dreamer-score/1",
    review_score: reviewScore,
    actionable_quality: 0.5,
    distribution: [0, 0.25, 0.5, 0.25, 0],
    flags: {
      generic_platitude: 0,
      umbrella_or_bundled: 0,
      short_lived_or_trivial: 0,
      rewrites_unrelated_user_text: 0,
    },
    cost: { latencyMs: 10, inputTokens: 100, outputTokens: 0, costUsd: null },
  };
}

/** A body as the curator writes it, with `fields` over it. */
function body(fields: Partial<DreamerProposalBody>): DreamerProposalBody {
  return {
    rationale: "People asked before every push.",
    to: teamTo("AGENTS.md"),
    edits: [],
    grounding: [],
    weight: 1,
    budget_tokens: 250,
    fit: FIT,
    additional_files: [],
    handoff: null,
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
    target: fields.body.to.path ?? "personal",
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
