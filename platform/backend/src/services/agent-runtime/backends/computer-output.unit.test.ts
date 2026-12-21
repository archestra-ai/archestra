import { describe, expect, test } from "vitest";
import type { AgentBridgeRunEvent } from "@/services/agent-bridge";
import {
  AGENT_RUNTIME_FINAL_ANSWER_END,
  AGENT_RUNTIME_FINAL_ANSWER_START,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START,
} from "../runtime-contract";
import { ComputerRunOutput } from "./computer-output";

describe("ComputerRunOutput", () => {
  test("turns a Claude Code turn into text, an answer and a transcript", () => {
    const { shown, answer, entries } = render("claude-code", [
      working("Fix the bug"),
      line({ type: "system", subtype: "init" }),
      line({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Running the tests." },
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "pnpm test" },
            },
          ],
        },
      }),
      line({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: [{ type: "text", text: "exit 1\nstack" }],
            },
          ],
        },
      }),
      idle("Fixed it."),
    ]);

    expect(shown).toBe(
      "\n> Fix the bug\n\n\nRunning the tests.\n\n● Bash: pnpm test\n  failed: exit 1\n",
    );
    expect(answer).toBe("Fixed it.");
    expect(entries).toMatchObject([
      { type: "message", role: "user", text: "Fix the bug" },
      { type: "message", role: "assistant", text: "Running the tests." },
      {
        type: "tool_call",
        name: "Bash",
        input: '{"command":"pnpm test"}',
        toolCallId: "t1",
      },
      { type: "tool_result", text: "exit 1\nstack", isError: true },
    ]);
  });

  test("turns a Codex turn into the same", () => {
    const { shown, entries } = render("codex", [
      line({ type: "thread.started", thread_id: "x" }),
      line({
        type: "item.started",
        item: { id: "i1", type: "command_execution", command: "ls" },
      }),
      line({
        type: "item.completed",
        item: {
          id: "i1",
          type: "command_execution",
          command: "ls",
          aggregated_output: "a.txt",
          status: "completed",
        },
      }),
      line({
        type: "item.completed",
        item: { id: "i2", type: "agent_message", text: "One file." },
      }),
      idle("One file."),
    ]);

    expect(shown).toBe("● shell: ls\n\nOne file.\n\n");
    expect(entries).toMatchObject([
      { type: "tool_call", name: "shell", toolCallId: "i1" },
      { type: "tool_result", text: "a.txt", toolCallId: "i1" },
      { type: "message", role: "assistant", text: "One file." },
    ]);
  });

  test("reads a line that arrives in pieces once, whole", () => {
    const text = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello" }] },
    });
    const { shown } = render("claude-code", [
      stdout(text.slice(0, 20)),
      stdout(`${text.slice(20)}\n`),
    ]);
    expect(shown).toBe("\nHello\n\n");
  });

  test("shows what is not JSON as it is, without control characters", () => {
    const { shown } = render("claude-code", [
      stdout("plain \u001b[31mwarning\n"),
      { kind: "stderr", data: "bad\u0007 news\n", seq: 0, at: AT },
    ]);
    expect(shown).toBe("plain [31mwarning\nbad news\n");
  });

  test("shows a subagent's steps but keeps them out of the transcript", () => {
    const { shown, entries } = render("claude-code", [
      line({
        type: "assistant",
        parent_tool_use_id: "t1",
        message: { content: [{ type: "text", text: "Looking around." }] },
      }),
      line({
        type: "assistant",
        message: { content: [{ type: "text", text: "Done." }] },
      }),
    ]);
    expect(shown).toContain("Looking around.");
    expect(entries).toMatchObject([{ text: "Done." }]);
  });
});

const AT = "2026-01-01T00:00:00.000Z";

/** Everything a run prints, split the way the platform reads it back. */
function render(harness: string, events: AgentBridgeRunEvent[]) {
  const output = new ComputerRunOutput(harness);
  const shown = events.map((event) => output.append(event)).join("");
  const end = output.end();
  const transcript = between(
    end,
    AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START,
    AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END,
  );
  return {
    shown,
    answer: between(
      end,
      AGENT_RUNTIME_FINAL_ANSWER_START,
      AGENT_RUNTIME_FINAL_ANSWER_END,
    )?.trim(),
    entries: transcript
      ? JSON.parse(Buffer.from(transcript, "base64").toString("utf8")).entries
      : [],
  };
}

function between(text: string, start: string, end: string): string | null {
  const from = text.indexOf(start);
  if (from === -1) return null;
  return text.slice(from + start.length, text.indexOf(end, from));
}

function line(event: object): AgentBridgeRunEvent {
  return stdout(`${JSON.stringify(event)}\n`);
}

function stdout(data: string): AgentBridgeRunEvent {
  return { kind: "stdout", data, seq: 0, at: AT };
}

function working(prompt: string): AgentBridgeRunEvent {
  return { kind: "turn", state: "working", prompt, seq: 0, at: AT };
}

function idle(result: string): AgentBridgeRunEvent {
  return { kind: "turn", state: "idle", result, seq: 0, at: AT };
}
