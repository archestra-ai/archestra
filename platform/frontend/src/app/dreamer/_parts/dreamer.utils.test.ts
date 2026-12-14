import { describe, expect, it } from "vitest";
import type { DreamerProposal } from "./dreamer.query";
import {
  dreamerSendPrompt,
  parseAccess,
  proposalDiff,
  serializeAccess,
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

describe("dreamerSendPrompt", () => {
  it("gives the agent the three commands in order and leaves the key and the sending to me", () => {
    const prompt = dreamerSendPrompt(
      "Acme",
      "curl -fsSL https://archestra.example/api/archestra-cli/install.sh | sh",
      "archestra dreamer connect --url https://archestra.example",
    );

    const install = prompt.indexOf("install.sh | sh");
    const config = prompt.indexOf(
      "printf 'dreamer:\\n  enabled: true\\n' \\\n  >> ~/.archestra/config.yaml",
    );
    const connect = prompt.indexOf(
      "\narchestra dreamer connect --url https://archestra.example\n",
    );
    const mine = prompt.indexOf("\narchestra dreamer mine\n");
    expect(install).toBeGreaterThan(-1);
    expect(config).toBeGreaterThan(install);
    expect(connect).toBeGreaterThan(config);
    expect(mine).toBeGreaterThan(connect);
    expect(prompt).toContain("If the file already has a `dreamer:` section");
    expect(prompt).toContain("do not ask me to paste the key here");
    expect(prompt).toContain(
      "Do not run `archestra dreamer mine` yourself: it asks me y/n in a terminal. Ask me to run it.",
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
    lessonIds: [],
    label: null,
    ...fields,
  };
}
