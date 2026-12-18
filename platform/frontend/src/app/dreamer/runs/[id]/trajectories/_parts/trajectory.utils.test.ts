import { describe, expect, it } from "vitest";
import type {
  DreamerTrajectorySummary,
  DreamerTrajectoryTurn,
} from "../../../../_parts/dreamer.query";
import {
  hostStatus,
  markRepeats,
  pickTrajectory,
  readableText,
  scopeLabel,
} from "./trajectory.utils";

describe("scopeLabel", () => {
  const people = [{ userId: "u1", name: "Ada" }];

  it("names a repo scope by its repo", () => {
    expect(scopeLabel("repo:github.com/acme/app", people)).toBe(
      "repo github.com/acme/app",
    );
  });

  it("names a personal scope by the person, or their id when unknown", () => {
    expect(scopeLabel("personal:u1", people)).toBe("personal · Ada");
    expect(scopeLabel("personal:u2", people)).toBe("personal · u2");
  });

  it("keeps any other key as it is", () => {
    expect(scopeLabel("abc#none", people)).toBe("abc#none");
    expect(scopeLabel("other:x", people)).toBe("other:x");
  });
});

describe("pickTrajectory", () => {
  const a = summary("repo:a");
  const b = summary("repo:b");

  it("picks the scope of the URL, else the first", () => {
    expect(pickTrajectory([a, b], "repo:b")).toBe(b);
    expect(pickTrajectory([a, b], "repo:gone")).toBe(a);
    expect(pickTrajectory([a, b], null)).toBe(a);
    expect(pickTrajectory([], null)).toBeUndefined();
  });
});

describe("hostStatus", () => {
  it("reads the status and its telling field", () => {
    expect(
      hostStatus({
        callId: "c",
        tool: "resolve_target",
        result: { status: "resolved", destination: "AGENTS.md" },
      }),
    ).toEqual({ status: "resolved", detail: "AGENTS.md" });
    expect(
      hostStatus({
        callId: "c",
        tool: "submit_proposal",
        result: { status: "rejected", reason: "base_changed" },
      }),
    ).toEqual({ status: "rejected", detail: "base_changed" });
    expect(
      hostStatus({ callId: "c", tool: "submit_proposal", result: {} }),
    ).toEqual({ status: "unknown", detail: null });
  });
});

describe("markRepeats", () => {
  it("marks a turn that repeats an earlier ordinal, keeping the order", () => {
    const turns = [turn("t1", 0), turn("t2", 1), turn("t3", 1)];
    expect(
      markRepeats(turns).map(({ turn, repeat }) => [turn.id, repeat]),
    ).toEqual([
      ["t1", false],
      ["t2", false],
      ["t3", true],
    ]);
  });
});

describe("readableText", () => {
  it("indents JSON and leaves other text alone", () => {
    expect(readableText('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(readableText("{not json")).toBe("{not json");
    expect(readableText("plain")).toBe("plain");
  });
});

function summary(scopeKey: string): DreamerTrajectorySummary {
  return {
    id: scopeKey,
    scopeKey,
    turnCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    outcome: null,
    createdAt: "2026-12-18T00:00:00.000Z",
  };
}

function turn(id: string, ordinal: number): DreamerTrajectoryTurn {
  return {
    id,
    ordinal,
    purpose: "agent",
    input: null,
    output: { kind: "failed", reason: "model_failed" },
    hostResults: [],
    createdAt: "2026-12-18T00:00:00.000Z",
  };
}
