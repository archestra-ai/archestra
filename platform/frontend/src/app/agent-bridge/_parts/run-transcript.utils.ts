import type { AgentBridgeRunEvent } from "@/lib/agent-bridge.query";

/** One line a person reads in a run's transcript. */
export type TranscriptEntry = {
  key: string;
  kind: "assistant" | "tool" | "result" | "error" | "output";
  text: string;
};

/**
 * Turns a run's raw events into what a person reads.
 *
 * Claude Code prints one JSON object per line. Its assistant text and tool
 * calls are shown; its bookkeeping lines (hooks, session start, rate limits)
 * are left out. The final text of a turn comes from the `turn` event, so
 * Claude's own `result` line is skipped. A line that is not such JSON, as
 * from another harness, is shown as it is.
 */
export function buildTranscript(
  events: AgentBridgeRunEvent[],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const add = (
    event: AgentBridgeRunEvent,
    part: number,
    kind: TranscriptEntry["kind"],
    text: string,
  ) => {
    if (text.trim()) {
      entries.push({ key: `${event.seq}-${part}`, kind, text: text.trimEnd() });
    }
  };

  for (const event of events) {
    if (event.kind === "turn") {
      if (event.state === "idle" && event.result !== undefined) {
        add(event, 0, event.isError ? "error" : "result", event.result);
      }
      continue;
    }
    if (event.kind === "stderr") {
      add(event, 0, "error", event.data);
      continue;
    }
    const line = parseClaudeLine(event.data);
    if (!line) {
      add(event, 0, "output", event.data);
      continue;
    }
    if (line.type !== "assistant") continue;
    line.message?.content?.forEach((block, index) => {
      if (block.type === "text" && typeof block.text === "string") {
        add(event, index, "assistant", block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        add(event, index, "tool", describeToolCall(block.name, block.input));
      }
    });
  }
  return entries;
}

type ClaudeLine = {
  type: string;
  message?: {
    content?: Array<{
      type?: string;
      text?: unknown;
      name?: unknown;
      input?: unknown;
    }>;
  };
};

function parseClaudeLine(data: string): ClaudeLine | null {
  const text = data.trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.type === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** A tool call in one line: its name and the argument that says most. */
function describeToolCall(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return name;
  const args = input as Record<string, unknown>;
  const main =
    args.command ?? args.file_path ?? args.pattern ?? args.url ?? args.prompt;
  return typeof main === "string" ? `${name}: ${main.slice(0, 200)}` : name;
}
