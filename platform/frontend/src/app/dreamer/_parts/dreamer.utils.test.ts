import { describe, expect, it } from "vitest";
import type { DreamerProposal } from "./dreamer.query";
import { parseAccess, proposalDiff, serializeAccess } from "./dreamer.utils";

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

describe("access filter", () => {
  it("drops Admin access for a reader who is not a dreamer admin", () => {
    expect(parseAccess("mine,admin", false)).toEqual({
      mine: true,
      team: false,
      admin: false,
    });
    expect(parseAccess("mine,admin", true)).toEqual({
      mine: true,
      team: false,
      admin: true,
    });
  });

  it("reads an empty or unknown selection as Mine and Team", () => {
    expect(parseAccess(null, true)).toEqual({
      mine: true,
      team: true,
      admin: false,
    });
    expect(parseAccess("admin", true)).toEqual({
      mine: true,
      team: true,
      admin: false,
    });
    expect(
      serializeAccess({ mine: true, team: true, admin: false }),
    ).toBeNull();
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
    lessonIds: [],
    label: null,
    ...fields,
  };
}
