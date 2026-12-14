import { beforeEach, describe, expect, it, vi } from "vitest";
import { runEnded, signInOverdue } from "@/lib/client-connection-run.query";
import {
  partStatus,
  programTookRunHere,
  type RunView,
  rememberProgramTookRun,
  runOutcome,
  runSteps,
} from "./connect-run.utils";

const now = Date.parse("2026-12-12T10:00:00.000Z");
const minutesAgo = (minutes: number) =>
  new Date(now - minutes * 60_000).toISOString();

/** A run the program set up, with the sign-in it reported, if any. */
function done(signIn?: "needed" | "done" | "failed", reportedAt = now) {
  return {
    state: "done",
    result: {
      clientId: "claude-code",
      outcome: "applied",
      parts: [
        { part: "tools", label: "Tools", state: "done" },
        {
          part: "plugins",
          label: "Plugins",
          state: "needs_step",
          detail: "Run /plugin in Claude Code to install them.",
        },
      ],
      ...(signIn ? { signIn: { state: signIn } } : {}),
      reportedAt: new Date(reportedAt).toISOString(),
    },
  } as RunView;
}

const steps = (run: RunView, signInExpected = true) =>
  runSteps({ run, appLabel: "Claude Code", signInExpected, now }).map(
    (step) => [step.label, step.state, step.status],
  );

describe("runOutcome", () => {
  it("is under way until the program reports its setup", () => {
    for (const state of ["waiting", "taken", "approval", "working"] as const) {
      expect(runOutcome({ state }, now)).toBe("working");
    }
  });

  it("ends without the setup when declined, timed out or failed", () => {
    for (const state of ["declined", "expired", "failed"] as const) {
      expect(runOutcome({ state }, now)).toBe(state);
    }
  });

  it("says when another account approved it, which is no plain refusal", () => {
    expect(
      runOutcome({ state: "declined", approvedByAnotherAccount: true }, now),
    ).toBe("approvedByAnotherAccount");
  });

  it("is connected once set up and signed in, or with no sign-in to do", () => {
    expect(runOutcome(done("done"), now)).toBe("connected");
    expect(runOutcome(done(), now)).toBe("connected");
  });

  it("waits for the sign-in while it has its time, then says it is needed", () => {
    expect(runOutcome(done("needed"), now)).toBe("working");
    expect(runOutcome(done("needed", now - 7 * 60_000), now)).toBe(
      "signInNeeded",
    );
    expect(runOutcome(done("failed"), now)).toBe("signInNeeded");
  });
});

describe("runSteps", () => {
  it("waits for the approval first, with the setup and the sign-in next", () => {
    for (const state of ["waiting", "taken", "approval"] as const) {
      expect(steps({ state })).toEqual([
        ["Approve in the tab that opens", "working", "Waiting for you"],
        ["Set up Claude Code on this computer", "next", null],
        ["Sign in to the MCP gateway in the tab that opens", "next", null],
      ]);
    }
    expect(steps({ state: "approval" }, false)).toHaveLength(2);
  });

  it("expects the sign-in the plan of the app has, once the program redeemed it", () => {
    const howTo = { howTo: "Start claude, run /mcp, pick it and sign in." };
    // The page's choices left the gateway out; the plan has its sign-in.
    expect(
      steps({ state: "working", plan: { signIn: howTo } }, false),
    ).toHaveLength(3);
    // The page's choices had the gateway; the plan has no sign-in.
    expect(steps({ state: "working", plan: { signIn: null } }, true)).toEqual([
      ["Approve in the tab that opens", "done", "Approved"],
      ["Set up Claude Code on this computer", "working", "In progress"],
    ]);
  });

  it("shows the setup under way once approved", () => {
    expect(steps({ state: "working" })).toEqual([
      ["Approve in the tab that opens", "done", "Approved"],
      ["Set up Claude Code on this computer", "working", "In progress"],
      ["Sign in to the MCP gateway in the tab that opens", "next", null],
    ]);
  });

  it("shows the setup's parts, and the sign-in as the program reports it", () => {
    const [, setup, signIn] = runSteps({
      run: done("needed"),
      appLabel: "Claude Code",
      signInExpected: true,
      now,
    });
    expect(setup.parts?.map((part) => [part.label, partStatus(part)])).toEqual([
      ["Tools", "Connected"],
      ["Plugins", "Needs a step"],
    ]);
    expect(signIn.status).toBe("Waiting for you");
    expect(steps(done("done")).at(-1)).toEqual([
      "Sign in to the MCP gateway in the tab that opens",
      "done",
      "Signed in",
    ]);
    // No tab opens any more: the card's text says where.
    expect(steps(done("needed", now - 7 * 60_000)).at(-1)).toEqual([
      "Sign in to the MCP gateway",
      "attention",
      "Sign-in needed",
    ]);
    // A program that reports no sign-in: the app has none to do.
    expect(steps(done())).toHaveLength(2);
  });

  it("leaves the approval and the waits out of a connect again with no approval", () => {
    const again = (run: RunView): RunView => ({ ...run, reconnect: true });
    const howTo = { howTo: "Start claude, run /mcp, pick it and sign in." };
    expect(steps(again({ state: "working", plan: { signIn: howTo } }))).toEqual(
      [["Set up Claude Code on this computer", "working", "In progress"]],
    );
    expect(steps(again({ state: "failed" }))).toEqual([
      ["Set up Claude Code on this computer", "failed", "Failed"],
    ]);
    // No tab opens for the sign-in: needed is said at once.
    expect(steps(again(done("needed")))).toEqual([
      ["Set up Claude Code on this computer", "done", "Connected"],
      ["Sign in to the MCP gateway", "attention", "Sign-in needed"],
    ]);
    expect(runOutcome(again(done("needed")), now)).toBe("signInNeeded");
    expect(runEnded(again(done("needed")), now)).toBe(true);
    // The app kept its sign-in.
    expect(steps(again(done("done")))).toEqual([
      ["Set up Claude Code on this computer", "done", "Connected"],
      ["Sign in to the MCP gateway", "done", "Signed in"],
    ]);
    expect(runOutcome(again(done("done")), now)).toBe("connected");
  });

  it("stops at the step that failed", () => {
    expect(steps({ state: "declined" })).toEqual([
      ["Approve in the tab that opens", "failed", "Not approved"],
    ]);
    expect(
      steps({ state: "declined", approvedByAnotherAccount: true }),
    ).toEqual([
      [
        "Approve in the tab that opens",
        "attention",
        "Approved by another account",
      ],
    ]);
    expect(steps({ state: "expired" })).toEqual([
      ["Approve in the tab that opens", "failed", "Timed out"],
    ]);
    expect(steps({ state: "failed" })).toEqual([
      ["Approve in the tab that opens", "done", "Approved"],
      ["Set up Claude Code on this computer", "failed", "Failed"],
    ]);
  });
});

describe("runEnded", () => {
  it("keeps reading until the run ends, and the sign-in with it", () => {
    for (const state of ["waiting", "taken", "approval", "working"] as const) {
      expect(runEnded({ state }, now)).toBe(false);
    }
    for (const state of ["declined", "expired", "failed"] as const) {
      expect(runEnded({ state }, now)).toBe(true);
    }
    expect(runEnded(done("done"), now)).toBe(true);
    expect(runEnded(done(), now)).toBe(true);
    expect(runEnded(done("needed"), now)).toBe(false);
    expect(runEnded(done("needed", now - 7 * 60_000), now)).toBe(true);
    expect(runEnded(undefined, now)).toBe(false);
  });

  it("gives the program's sign-in six minutes from its report", () => {
    const at = (minutes: number) => ({
      result: { ...done("needed").result!, reportedAt: minutesAgo(minutes) },
    });
    expect(signInOverdue(at(5), now)).toBe(false);
    expect(signInOverdue(at(6.1), now)).toBe(true);
  });
});

describe("the browser that saw the program take a run", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("is remembered in this browser profile", () => {
    expect(programTookRunHere()).toBe(false);
    rememberProgramTookRun();
    expect(programTookRunHere()).toBe(true);
  });

  it("is not remembered without storage, and waits as the first time", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => rememberProgramTookRun()).not.toThrow();
    expect(programTookRunHere()).toBe(false);
  });
});
