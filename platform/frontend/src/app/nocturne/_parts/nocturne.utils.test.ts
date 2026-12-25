import type {
  NocturneProposalBody,
  NocturneProposalFit,
} from "@archestra/shared/nocturne";
import { describe, expect, it } from "vitest";
import type { NocturneProposal, NocturneRun } from "./nocturne.query";
import {
  insightsWithOutcome,
  listProposals,
  ownerQuery,
  parseOutcomeFilter,
  parseOwnerFilter,
  parseRunFilter,
  proposalDiff,
  proposalStatusLabel,
  proposalTitle,
  pullRequestLabel,
  runQuery,
  runStatusLabel,
  scopeLabel,
  serializeOwnerFilter,
  budgetLabel,
  changeLabel,
  handoffPrompt,
  discoveryProgress,
  serializeRunFilter,
  sizeLabel,
  withTokenBudget,
} from "./nocturne.utils";

describe("handoffPrompt", () => {
  it("carries the policy rules, their traces and where the policy is kept", () => {
    const { handoff } = handoffProposal().body;
    if (!handoff) throw new Error("a handoff has a brief");
    const policy = {
      rules: "[[policy.tool]]",
      risk: "mcp/mail/send {}",
      allowed: "mcp/mail/read {}",
      repository: "acme/policy",
    };
    const prompt = handoffPrompt({ ...handoff, policy });
    for (const part of Object.values(policy)) expect(prompt).toContain(part);
    expect(handoffPrompt(handoff)).not.toContain("policy");
  });
});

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
  const bad = { label: "bad" } as NocturneProposal["label"];
  const listed = (
    items: Array<{
      id: string;
      changeKind?: NocturneProposal["changeKind"];
      label?: NocturneProposal["label"];
    }>,
    kind?: NocturneProposal["changeKind"],
  ) =>
    listProposals(
      items.map((item) => ({
        id: item.id,
        changeKind: item.changeKind ?? "rule",
        label: item.label ?? null,
        apply: null,
      })),
      kind,
    ).map((item) => item.id);

  it("keeps the server's order, the decided ones last", () => {
    expect(
      listed([
        { id: "first" },
        { id: "dismissed", label: bad },
        { id: "second", changeKind: "setup" },
        { id: "third" },
      ]),
    ).toEqual(["first", "second", "third", "dismissed"]);
  });

  it("keeps only the proposals of the kind picked", () => {
    expect(
      listed(
        [
          { id: "dismissed", label: bad },
          { id: "setup", changeKind: "setup" },
          { id: "rule" },
        ],
        "rule",
      ),
    ).toEqual(["rule", "dismissed"]);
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

  it("keeps the fit of a body that has no limit", () => {
    const free = proposal({
      changeKind: "setup",
      body: body({
        budget_tokens: null,
        fit: { ...FIT, allowed_growth_tokens: null },
      }),
    });
    expect(withTokenBudget(free)).toEqual(free);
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
    } as unknown as NocturneProposalBody;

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
      fit: { changed_lines: 3 } as unknown as NocturneProposalFit,
    });
    const { body: read } = withTokenBudget(
      proposal({ changeKind: "rule", body: stored }),
    );
    expect(read.budget_tokens).toBe(250);
    expect(read.fit).toBeNull();
  });
});

describe("sizeLabel", () => {
  it("shows the file's tokens, and what it could gain when that is limited", () => {
    expect(sizeLabel({ ...FIT, base_tokens: 120 })).toBe("120 · up to +60 tok");
    expect(
      sizeLabel({ ...FIT, base_tokens: 120, allowed_growth_tokens: null }),
    ).toBe("120 tokens");
    expect(sizeLabel({ ...FIT, base_tokens: null })).toBe("not known");
  });
});

describe("budgetLabel and changeLabel", () => {
  it("show tokens, and a dash where a proposal made before tokens has none", () => {
    expect(budgetLabel(576, FIT)).toBe("576 tokens");
    expect(budgetLabel(null, null)).toBe("—");
    expect(
      changeLabel({ ...FIT, changed_tokens: 12, net_tokens: 4 }, 576),
    ).toBe("12/576 · +4 tok");
    expect(
      changeLabel({ ...FIT, changed_tokens: 0, net_tokens: -9 }, 576),
    ).toBe("0/576 · -9 tok");
  });

  it("show no limit for files no agent loads", () => {
    const free = { ...FIT, changed_tokens: 12, allowed_growth_tokens: null };
    expect(budgetLabel(null, free)).toBe("no limit");
    expect(changeLabel(free, null)).toBe("12 · +1 tok");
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

describe("discoveryProgress", () => {
  it("fills by sessions read, then only moves forward through the later steps", () => {
    const mined = (sessionsMined: number) =>
      discoveryProgress(
        run({ status: "running", stage: "miner", sessions: 4, sessionsMined }),
        0,
      );
    expect(mined(2)).toBe(35);
    const steps = [
      mined(4),
      discoveryProgress(run({ status: "running", stage: "grouper" }), 0),
      discoveryProgress(run({ status: "running", stage: "grouper" }), 3_600),
      discoveryProgress(run({ status: "running", stage: "curator" }), 0),
      discoveryProgress(run({ status: "running", stage: "curator" }), 36_000),
      discoveryProgress(run({ status: "done", stage: "curator" }), 0),
    ];
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i]).toBeGreaterThanOrEqual(steps[i - 1]);
    }
    // A step that does not say how far it is never fills before it ends.
    expect(steps[4]).toBeLessThan(100);
    expect(steps[5]).toBe(100);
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

const FIT: NocturneProposalFit = {
  changed_tokens: 1,
  net_tokens: 1,
  allowed_growth_tokens: 60,
  base_tokens: 400,
};

function handoffProposal(): NocturneProposal {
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

/** A body as the curator writes it, with `fields` over it. */
function body(fields: Partial<NocturneProposalBody>): NocturneProposalBody {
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

function teamTo(path: string): NocturneProposalBody["to"] {
  return {
    scope: "team",
    path,
    destination: `repo:github.com/archestra-ai/archestra:${path}`,
  };
}

function proposal(
  fields: Pick<NocturneProposal, "changeKind" | "body">,
): NocturneProposal {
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

function run(overrides: Partial<NocturneRun>): NocturneRun {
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

describe("the insight outcome filter", () => {
  const insights = [
    { id: "a", proposalCount: 1, skipReason: null },
    { id: "b", proposalCount: 0, skipReason: "not_actionable" as const },
    { id: "c", proposalCount: 0, skipReason: "no_matching_sink" as const },
    { id: "d", proposalCount: 0, skipReason: null },
  ];
  const ids = (raw: string | null) =>
    insightsWithOutcome(insights, parseOutcomeFilter(raw)).map((i) => i.id);

  it("keeps the insights with a proposal, or those skipped for one reason", () => {
    expect(ids("proposed")).toEqual(["a"]);
    expect(ids("no_matching_sink")).toEqual(["c"]);
  });

  it("keeps them all for no outcome or one it does not know", () => {
    expect(ids(null)).toEqual(["a", "b", "c", "d"]);
    expect(ids("bogus")).toEqual(["a", "b", "c", "d"]);
  });
});

describe("scopeLabel", () => {
  const team = {
    scope: "team" as const,
    repo: "github.com/archestra-ai/archestra",
  };
  it("names a team item by its repository in the local app", () => {
    expect(scopeLabel(team, true)).toBe("archestra");
    expect(scopeLabel({ scope: "team", repo: null }, true)).toBe("Repository");
    expect(scopeLabel({ scope: "personal", repo: null }, true)).toBe(
      "Personal",
    );
  });
  it("keeps Team on the team server", () => {
    expect(scopeLabel(team, false)).toBe("Team");
  });
});
