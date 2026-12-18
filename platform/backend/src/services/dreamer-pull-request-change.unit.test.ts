import type { DreamerProposalBody } from "@archestra/shared/dreamer";
import { describe, expect, test } from "vitest";
import { dreamerProposalBody } from "@/test/dreamer-proposal-body";
import { dreamerCore } from "./dreamer-pipeline/core";
import {
  acceptsPullRequest,
  applyEdits,
  hostRepoOf,
  pullRequestText,
  referencePath,
} from "./dreamer-pull-request-change";
import { DreamerSinkError, type DreamerSinkProposal } from "./dreamer-sink";

describe("acceptsPullRequest", () => {
  test("takes a shared rule, skill edit, new skill or setup change with edits to a file of one repo", () => {
    for (const changeKind of [
      "rule",
      "skill_edit",
      "new_skill",
      "setup",
    ] as const) {
      expect(acceptsPullRequest(proposal({ changeKind }))).toBe(true);
    }
  });

  test("leaves personal ones, and ones with no repo, no file or no edits", () => {
    expect(acceptsPullRequest(proposal({ scope: "personal" }))).toBe(false);
    expect(acceptsPullRequest(proposal({ repo: null }))).toBe(false);
    expect(acceptsPullRequest(proposal({ repo: "archestra" }))).toBe(false);
    expect(
      acceptsPullRequest(proposal({ target: "~/.claude/CLAUDE.md" })),
    ).toBe(false);
    expect(acceptsPullRequest(proposal({ body: { edits: [] } }))).toBe(false);
  });
});

test("hostRepoOf gives owner/repo on the credential's host, or explains", () => {
  expect(
    hostRepoOf({
      repo: "github.com/archestra-ai/archestra",
      hostname: "github.com",
    }),
  ).toBe("archestra-ai/archestra");
  // The Curator stores the canonical form: a raw remote names no repo.
  expect(() =>
    hostRepoOf({ repo: "git@github.com:Acme/App.git", hostname: "github.com" }),
  ).toThrow("The proposal is for no repo, not a repo on github.com.");
  expect(() =>
    hostRepoOf({ repo: "gitlab.com/acme/app", hostname: "github.com" }),
  ).toThrow(
    "The proposal is for gitlab.com/acme/app, not a repo on github.com.",
  );
  expect(() =>
    hostRepoOf({ repo: "github.com/acme/group/app", hostname: "github.com" }),
  ).toThrow(DreamerSinkError);
});

test("a repo path is relative to the repo's root and nothing else", () => {
  const repoPathOf = (raw: string) => dreamerCore.sinkPath(raw, false);
  expect(repoPathOf("./AGENTS.md")).toBe("AGENTS.md");
  expect(repoPathOf(" .agents/skills/x/SKILL.md ")).toBe(
    ".agents/skills/x/SKILL.md",
  );
  for (const bad of [
    "",
    "/etc/passwd",
    "~/code/archestra/AGENTS.md",
    "a/../b",
    "a//b",
    "C:/repo/AGENTS.md",
    "a\\b",
  ]) {
    expect(repoPathOf(bad)).toBeNull();
  }
});

test("applyEdits replaces each old text, appends, and adds the new text of the others at the end", () => {
  const file = "# Skill\n\nRun the tests.\n\nCost: $1";
  const result = applyEdits(file, [
    { old: "Run the tests.", new: "Run the focused tests first." },
    { old: "Not in the file", new: "A step that goes somewhere." },
    { old: "Cost: $1", new: "Cost: $$2" },
    { old: "", new: "Appended.\n" },
  ]);
  expect(result.text).toBe(
    "# Skill\n\nRun the focused tests first.\n\nCost: $$2\nA step that goes somewhere.\nAppended.\n",
  );
  expect(result.atEnd).toEqual([2]);
  expect(applyEdits("", [{ old: "", new: "# New\n" }]).text).toBe("# New\n");
  expect(() => applyEdits("x", [])).toThrow(DreamerSinkError);
});

test("applyEdits lands every edit on the file as it was, not on what another edit wrote", () => {
  const edits = [
    { old: "Alpha one", new: "Alpha Beta" },
    { old: "Beta", new: "Gamma" },
  ];
  expect(applyEdits("Alpha one\nBeta two\n", edits)).toEqual({
    text: "Alpha Beta\nGamma two\n",
    atEnd: [],
  });
  expect(() =>
    applyEdits("Alpha one\n", [
      { old: "Alpha", new: "A" },
      { old: "one", new: "1" },
    ]),
  ).toThrow(DreamerSinkError);
});

test("referencePath puts a reference beside the new skill's SKILL.md", () => {
  expect(referencePath(".agents/skills/x/SKILL.md", "ci.md")).toBe(
    ".agents/skills/x/references/ci.md",
  );
  expect(() => referencePath(".agents/skills/x/SKILL.md", "../ci.md")).toThrow(
    DreamerSinkError,
  );
});

test("pullRequestText has the change, why, counts and link, and names edits to move", () => {
  const text = pullRequestText({
    proposal: proposal({
      changeKind: "skill_edit",
      target: ".agents/skills/ci-debug/SKILL.md",
    }),
    path: ".agents/skills/ci-debug/SKILL.md",
    atEnd: [2, 3],
    proposalUrl: "https://archestra.example/dreamer/proposals/p1",
  });
  expect(text.title).toBe("chore: update the ci-debug skill");
  expect(text.body).toBe(
    [
      "**Change.** Edits the skill in `.agents/skills/ci-debug/SKILL.md`.",
      "**Why.** People asked before every push.",
      "Seen in 2 of the 5 pieces the run looked at, by 2 people.",
      "**To move by hand.** Edits 2 and 3: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.",
      "[The proposal in Dreamer](https://archestra.example/dreamer/proposals/p1)",
    ].join("\n\n"),
  );

  const rule = pullRequestText({
    proposal: proposal(),
    path: "AGENTS.md",
    proposalUrl: "https://archestra.example/dreamer/proposals/p1",
  });
  expect(rule.title).toBe("chore: add a rule to AGENTS.md");
  expect(rule.body).toContain(
    "**Change.** Adds this rule to `AGENTS.md`:\n\n> - Ask before pushing.",
  );

  const skill = pullRequestText({
    proposal: proposal({
      changeKind: "new_skill",
      body: {
        new_skill: {
          name: "release-notes",
          references: [{ file: "a.md", text: "" }],
        },
      },
    }),
    path: ".agents/skills/release-notes/SKILL.md",
    proposalUrl: "https://archestra.example/dreamer/proposals/p1",
  });
  expect(skill.title).toBe("chore: add the release-notes skill");
  expect(skill.body).toContain(
    "Adds the `release-notes` skill in `.agents/skills/release-notes`, with 1 reference file.",
  );
  const setup = pullRequestText({
    proposal: proposal({ changeKind: "setup" }),
    path: ".gitignore",
    proposalUrl: "https://archestra.example/dreamer/proposals/p1",
  });
  expect(setup.title).toBe("chore: update .gitignore");
  expect(setup.body).toContain(
    "**Change.** Changes the setup in `.gitignore`.",
  );
});

function proposal(
  overrides: Partial<Omit<DreamerSinkProposal, "body">> & {
    body?: Partial<DreamerProposalBody>;
  } = {},
): DreamerSinkProposal {
  const { body, ...rest } = overrides;
  return {
    id: "p1",
    changeKind: "rule",
    scope: "team",
    repo: "github.com/archestra-ai/archestra",
    target: "AGENTS.md",
    supportPieces: 2,
    corpusPieces: 5,
    peopleCount: 2,
    ...rest,
    body: dreamerProposalBody({
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
      ...body,
    }),
  };
}
