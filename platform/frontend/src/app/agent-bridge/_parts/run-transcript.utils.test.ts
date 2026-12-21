import { describe, expect, test } from "vitest";
import type { AgentBridgeRunEvent } from "@/lib/agent-bridge.query";
import { buildTranscript } from "./run-transcript.utils";

const at = "2026-01-01T00:00:00.000Z";

function stdout(seq: number, value: unknown): AgentBridgeRunEvent {
  return {
    seq,
    at,
    kind: "stdout",
    data: typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
  };
}

describe("buildTranscript", () => {
  test("shows Claude Code's text, tool calls and the turn's answer, without its bookkeeping", () => {
    const transcript = buildTranscript([
      stdout(1, { type: "system", subtype: "init" }),
      stdout(2, {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Let me look." },
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/work/notes.txt" },
            },
          ],
        },
      }),
      stdout(3, { type: "rate_limit_event" }),
      stdout(4, { type: "result", result: "pineapple-42" }),
      { seq: 5, at, kind: "turn", state: "idle", result: "pineapple-42" },
    ]);

    expect(transcript.map(({ kind, text }) => [kind, text])).toEqual([
      ["assistant", "Let me look."],
      ["tool", "Read: /work/notes.txt"],
      ["result", "pineapple-42"],
    ]);
  });

  test("shows the lines of a harness that does not print JSON as they are", () => {
    const transcript = buildTranscript([
      stdout(1, "building...\n"),
      { seq: 2, at, kind: "stderr", data: "warning: slow disk\n" },
    ]);

    expect(transcript.map(({ kind, text }) => [kind, text])).toEqual([
      ["output", "building..."],
      ["error", "warning: slow disk"],
    ]);
  });

  test("marks a turn that ended in an error", () => {
    const transcript = buildTranscript([
      {
        seq: 1,
        at,
        kind: "turn",
        state: "idle",
        result: "Credit balance is too low",
        isError: true,
      },
      { seq: 2, at, kind: "turn", state: "working" },
    ]);

    expect(transcript).toEqual([
      { key: "1-0", kind: "error", text: "Credit balance is too low" },
    ]);
  });
});
