import type { NocturneProposalBody } from "@archestra/shared/nocturne";
import { describe, expect, test } from "vitest";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { nocturneCore } from "./nocturne-pipeline/core";
import {
  acceptsPullRequest,
  applyEdits,
  changedFiles,
  type NocturneBaseFile,
  hostRepoOf,
  pullRequestText,
  referencePath,
  utf8TextOf,
} from "./nocturne-pull-request-change";
import { NocturneSinkError, type NocturneSinkProposal } from "./nocturne-sink";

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

  test("never takes a handoff, which edits no file", () => {
    expect(acceptsPullRequest(proposal({ changeKind: "handoff" }))).toBe(false);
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
  ).toThrow(NocturneSinkError);
});

test("a repo path is relative to the repo's root and nothing else", () => {
  const repoPathOf = (raw: string) => nocturneCore.sinkPath(raw, false);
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
  const result = applyEdits({
    path: "SKILL.md",
    file,
    fit: null,
    edits: [
      { old: "Run the tests.", new: "Run the focused tests first." },
      { old: "Not in the file", new: "A step that goes somewhere." },
      { old: "Cost: $1", new: "Cost: $$2" },
      { old: "", new: "Appended.\n" },
    ],
  });
  expect(result.text).toBe(
    "# Skill\n\nRun the focused tests first.\n\nCost: $$2\nA step that goes somewhere.\nAppended.\n",
  );
  expect(result.atEnd).toEqual([2]);
  expect(
    applyEdits({
      path: "a.md",
      file: "",
      edits: [{ old: "", new: "# New\n" }],
      fit: null,
    }).text,
  ).toBe("# New\n");
  expect(() =>
    applyEdits({ path: "a.md", file: "x", edits: [], fit: null }),
  ).toThrow(NocturneSinkError);
});

test("applyEdits keeps the lines a person marked, also on a pure append", () => {
  const start = "<!-- nocturne:protected:start -->";
  const end = "<!-- nocturne:protected:end -->";
  const file = `# Rules\n${start}\nNever push to main.\n${end}\n`;
  const admission = {
    policy: 1,
    budget_tokens: 100,
    context_cap_tokens: 2000,
    // A file the sink had no text of: its blocks are read from the file itself.
    base: { state: "unread" as const },
  };
  const apply = (edits: { old: string; new: string }[], admitted = true) =>
    applyEdits({
      path: "AGENTS.md",
      file,
      edits,
      fit: null,
      admission: admitted ? admission : null,
    });
  expect(apply([{ old: "", new: "Run the tests.\n" }]).text).toBe(
    `${file}Run the tests.\n`,
  );
  // An edit inside the block, an append that adds a block of its own, and a
  // proposal from before blocks were checked are all refused.
  for (const edits of [
    [{ old: "Never push to main.", new: "Push." }],
    [{ old: "", new: `${start}\nMine.\n${end}\n` }],
  ]) {
    expect(() => apply(edits)).toThrow(NocturneSinkError);
  }
  expect(() => apply([{ old: "", new: "Run the tests.\n" }], false)).toThrow(
    NocturneSinkError,
  );
});

test("applyEdits lands every edit on the file as it was, not on what another edit wrote", () => {
  const edits = [
    { old: "Alpha one", new: "Alpha Beta" },
    { old: "Beta", new: "Gamma" },
  ];
  expect(
    applyEdits({
      path: "a.md",
      file: "Alpha one\nBeta two\n",
      edits,
      fit: null,
    }),
  ).toEqual({
    text: "Alpha Beta\nGamma two\n",
    atEnd: [],
  });
  expect(() =>
    applyEdits({
      path: "a.md",
      file: "Alpha one\n",
      fit: null,
      edits: [
        { old: "Alpha", new: "A" },
        { old: "one", new: "1" },
      ],
    }),
  ).toThrow(NocturneSinkError);
});

test("referencePath puts a reference beside the new skill's SKILL.md", () => {
  expect(referencePath(".agents/skills/x/SKILL.md", "ci.md")).toBe(
    ".agents/skills/x/references/ci.md",
  );
  expect(() => referencePath(".agents/skills/x/SKILL.md", "../ci.md")).toThrow(
    NocturneSinkError,
  );
  // A reference named like a rule file or a skill, whatever its case, would load as one.
  for (const name of ["AGENTS.md", "claude.md", "Gemini.md", "skill.MD"]) {
    expect(() => referencePath(".agents/skills/x/SKILL.md", name)).toThrow(
      NocturneSinkError,
    );
  }
});

test("pullRequestText has the change, why, counts and link, and names edits to move", () => {
  const text = pullRequestText({
    proposal: proposal({
      changeKind: "skill_edit",
      target: ".agents/skills/ci-debug/SKILL.md",
    }),
    files: [{ path: ".agents/skills/ci-debug/SKILL.md", atEnd: [2, 3] }],
    proposalUrl: "https://archestra.example/nocturne/proposals/p1",
  });
  expect(text.title).toBe("chore: update the ci-debug skill");
  expect(text.body).toBe(
    [
      "**Change.** Edits the skill in `.agents/skills/ci-debug/SKILL.md`.",
      "**Why.** People asked before every push.",
      "Seen in 2 of the 5 pieces the run looked at, by 2 people.",
      "**To move by hand.** Edits 2 and 3 of `.agents/skills/ci-debug/SKILL.md`: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.",
      "[The proposal in Nocturne](https://archestra.example/nocturne/proposals/p1)",
    ].join("\n\n"),
  );

  const rule = pullRequestText({
    proposal: proposal(),
    files: [{ path: "AGENTS.md", atEnd: [] }],
    proposalUrl: "https://archestra.example/nocturne/proposals/p1",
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
    files: [
      { path: ".agents/skills/release-notes/SKILL.md", atEnd: [] },
      { path: ".agents/skills/release-notes/references/a.md", atEnd: [] },
    ],
    proposalUrl: "https://archestra.example/nocturne/proposals/p1",
  });
  expect(skill.title).toBe("chore: add the release-notes skill");
  expect(skill.body).toContain(
    "Adds the `release-notes` skill in `.agents/skills/release-notes`, with 1 reference file.",
  );
  const setup = pullRequestText({
    proposal: proposal({ changeKind: "setup" }),
    files: [
      { path: ".gitignore", atEnd: [] },
      { path: ".claude/settings.json", atEnd: [1] },
      { path: ".claude/hooks/check.sh", atEnd: [] },
    ],
    proposalUrl: "https://archestra.example/nocturne/proposals/p1",
  });
  expect(setup.title).toBe("chore: update .gitignore and 2 other files");
  expect(setup.body.split("\n\n")).toEqual([
    "**Change.** Changes the setup in `.gitignore`, `.claude/settings.json` and `.claude/hooks/check.sh`.",
    "**Why.** People asked before every push.",
    "Seen in 2 of the 5 pieces the run looked at, by 2 people.",
    "**To move by hand.** Edit 1 of `.claude/settings.json`: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.",
    "[The proposal in Nocturne](https://archestra.example/nocturne/proposals/p1)",
  ]);

  expect(() =>
    pullRequestText({
      proposal: proposal({ changeKind: "handoff" }),
      files: [{ path: "AGENTS.md", atEnd: [] }],
      proposalUrl: "https://archestra.example/nocturne/proposals/p1",
    }),
  ).toThrow(NocturneSinkError);
});

test("utf8TextOf reads UTF-8 text and refuses other bytes rather than rewrite them", () => {
  expect(utf8TextOf(Buffer.from("\uFEFFcafé\n"))).toBe("\uFEFFcafé\n");
  expect(utf8TextOf(Buffer.from([0x68, 0xff]))).toBeNull();
  expect(utf8TextOf(Buffer.from("a\0b"))).toBeNull();
});

describe("changedFiles", () => {
  const repo: Record<string, NocturneBaseFile> = {
    ".claude/settings.json": { text: "{}\n", mode: "100644" },
    "scripts/check.sh": { text: "exit 0\n", mode: "100755" },
  };
  const readBase = async (path: string) => repo[path] ?? null;
  const setup = (additional: Array<{ path: string; old: string }>) =>
    proposal({
      changeKind: "setup",
      target: ".claude/settings.json",
      body: {
        edits: [{ old: "{}", new: '{ "a": 1 }' }],
        additional_files: additional.map(({ path, old }) => ({
          path,
          destination: `repo:github.com/archestra-ai/archestra:${path}`,
          edits: [{ old, new: "exit 1" }],
          fit: nocturneProposalBody().fit ?? never(),
        })),
      },
    });

  test("edits a setup change's target and other files, each keeping its mode and its own edits to move", async () => {
    expect(
      await changedFiles({
        proposal: setup([{ path: "./scripts/check.sh", old: "exit 2" }]),
        readBase,
        branch: "main",
      }),
    ).toEqual([
      {
        path: ".claude/settings.json",
        text: '{ "a": 1 }\n',
        mode: "100644",
        atEnd: [],
      },
      {
        path: "scripts/check.sh",
        text: "exit 0\nexit 1\n",
        mode: "100755",
        atEnd: [1],
      },
    ]);
  });

  test("fails a file whose stale edit would grow it past what its fit allowed", async () => {
    const stale = setup([{ path: "scripts/check.sh", old: "exit 2" }]);
    const withAllowed = (allowed_growth_tokens: number) => ({
      ...stale,
      body: {
        ...stale.body,
        additional_files: stale.body.additional_files.map((file) => ({
          ...file,
          fit: { ...(file.fit ?? never()), allowed_growth_tokens },
        })),
      },
    });
    // "exit 1\n" at the end of the live file grows it by two tokens.
    await expect(
      changedFiles({ proposal: withAllowed(1), readBase, branch: "main" }),
    ).rejects.toThrow(NocturneSinkError);
    expect(
      await changedFiles({
        proposal: withAllowed(2),
        readBase,
        branch: "main",
      }),
    ).toHaveLength(2);
  });

  test("refuses a file twice, a file not on the branch, and other files outside a setup change", async () => {
    for (const refused of [
      setup([{ path: "./.claude/settings.json", old: "{}" }]),
      setup([{ path: "scripts/missing.sh", old: "exit 0" }]),
      setup([{ path: "../outside.sh", old: "exit 0" }]),
      {
        ...setup([{ path: "scripts/check.sh", old: "exit 0" }]),
        changeKind: "rule" as const,
      },
      proposal({ changeKind: "handoff" }),
    ]) {
      await expect(
        changedFiles({ proposal: refused, readBase, branch: "main" }),
      ).rejects.toThrow(NocturneSinkError);
    }
  });

  test("refuses a new skill whose reference files collide with each other or the branch", async () => {
    const newSkill = (references: string[]) =>
      proposal({
        changeKind: "new_skill",
        target: "skills/x/SKILL.md",
        body: {
          edits: [{ old: "", new: "# X\n" }],
          new_skill: {
            name: "x",
            references: references.map((file) => ({ file, text: "" })),
          },
        },
      });
    const withReference = async (path: string) =>
      path === "skills/x/references/b.md"
        ? { text: "", mode: "100644" as const }
        : null;
    expect(
      (
        await changedFiles({
          proposal: newSkill(["a.md"]),
          readBase: withReference,
          branch: "main",
        })
      ).map((file) => [file.path, file.mode]),
    ).toEqual([
      ["skills/x/SKILL.md", "100644"],
      ["skills/x/references/a.md", "100644"],
    ]);
    for (const references of [["a.md", "a.md "], ["b.md"]]) {
      await expect(
        changedFiles({
          proposal: newSkill(references),
          readBase: withReference,
          branch: "main",
        }),
      ).rejects.toThrow(NocturneSinkError);
    }
  });
});

function never(): never {
  throw new Error("unreachable");
}

function proposal(
  overrides: Partial<Omit<NocturneSinkProposal, "body">> & {
    body?: Partial<NocturneProposalBody>;
  } = {},
): NocturneSinkProposal {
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
    body: nocturneProposalBody({
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
      ...body,
    }),
  };
}
