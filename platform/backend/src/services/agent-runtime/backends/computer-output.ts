import type { AgentRunReadableTranscriptEntry } from "@archestra/shared";
import type { AgentBridgeRunEvent } from "@/services/agent-bridge";
import {
  AGENT_RUNTIME_FINAL_ANSWER_END,
  AGENT_RUNTIME_FINAL_ANSWER_START,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START,
} from "../runtime-contract";

/**
 * Turns the events of a harness on a person's computer into what a
 * maintained image prints: text to read, then the final answer and the
 * transcript in the form that `AgentRuntimeOutputCapture` takes out again.
 *
 * On a computer a harness runs without its terminal UI and prints one JSON
 * object per line. A line this does not know is shown as it is.
 */
export class ComputerRunOutput {
  private readonly entries: AgentRunReadableTranscriptEntry[] = [];
  /** A line that arrived in part; the host splits long ones. */
  private partialLine = "";
  private answer: string | null = null;

  constructor(private readonly harness: string) {}

  /** The readable text that this event adds. */
  append(event: AgentBridgeRunEvent): string {
    if (event.kind === "stderr") return printable(event.data);
    if (event.kind === "turn") {
      if (event.state === "idle") {
        this.answer = event.result ?? null;
        return "";
      }
      if (!event.prompt) return "";
      this.entries.push({
        type: "message",
        role: "user",
        text: event.prompt,
        timestamp: event.at,
      });
      return paragraph(quote(event.prompt));
    }
    const lines = (this.partialLine + event.data).split("\n");
    this.partialLine = lines.pop() ?? "";
    return lines.map((line) => this.readLine(line, event.at)).join("");
  }

  /** What closes the output once the harness has ended. */
  end(): string {
    const rest = this.partialLine ? this.readLine(this.partialLine) : "";
    this.partialLine = "";
    const answer = this.answer?.trim()
      ? `\n${AGENT_RUNTIME_FINAL_ANSWER_START}\n${printable(this.answer.trim())}\n${AGENT_RUNTIME_FINAL_ANSWER_END}\n`
      : "";
    return rest + answer + this.encodeTranscript();
  }

  private readLine(line: string, timestamp?: string): string {
    if (!line.trim()) return "";
    const event = parseObject(line);
    if (!event) return `${printable(line)}\n`;
    const entries =
      this.harness === "codex" ? readCodexEvent(event) : readClaudeEvent(event);
    // A subagent's steps are shown, but the conversation is the main agent's.
    if (!event.parent_tool_use_id) {
      for (const entry of entries) {
        this.entries.push(timestamp ? { ...entry, timestamp } : entry);
      }
    }
    return entries.map(describe).join("");
  }

  private encodeTranscript(): string {
    if (this.entries.length === 0) return "";
    const transcript = JSON.stringify({
      version: 1,
      provider: this.harness,
      entries: this.entries,
    });
    if (
      Buffer.byteLength(transcript) >
      AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES
    ) {
      return "";
    }
    return (
      AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START +
      Buffer.from(transcript).toString("base64") +
      AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END
    );
  }
}

// ===================== internals =====================

type Json = Record<string, unknown>;

/** A line of `claude -p --output-format stream-json`. */
function readClaudeEvent(event: Json): AgentRunReadableTranscriptEntry[] {
  if (event.type !== "assistant" && event.type !== "user") return [];
  const content = asObject(event.message)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((item): AgentRunReadableTranscriptEntry[] => {
    const block = asObject(item);
    if (event.type === "assistant") {
      if (block?.type === "text" && typeof block.text === "string") {
        return [{ type: "message", role: "assistant", text: block.text }];
      }
      if (block?.type === "tool_use" && typeof block.name === "string") {
        return [
          {
            type: "tool_call",
            name: block.name,
            input: asText(block.input),
            ...toolCallId(block.id),
          },
        ];
      }
    } else if (block?.type === "tool_result") {
      return [
        {
          type: "tool_result",
          text: contentText(block.content),
          ...toolCallId(block.tool_use_id),
          ...(block.is_error === true ? { isError: true } : {}),
        },
      ];
    }
    return [];
  });
}

/** A line of `codex exec --json`. */
function readCodexEvent(event: Json): AgentRunReadableTranscriptEntry[] {
  const item = asObject(event.item);
  if (!item || typeof item.type !== "string") return [];
  if (item.type === "agent_message") {
    return event.type === "item.completed" && typeof item.text === "string"
      ? [{ type: "message", role: "assistant", text: item.text }]
      : [];
  }
  const call = codexCall(item);
  if (!call || event.type !== "item.completed") return [];
  const failed = item.status === "failed" || Boolean(item.error);
  return [
    {
      type: "tool_call",
      name: call.name,
      input: call.input,
      ...toolCallId(item.id),
    },
    {
      type: "tool_result",
      text: call.output,
      ...toolCallId(item.id),
      ...(failed ? { isError: true } : {}),
    },
  ];
}

function codexCall(
  item: Json,
): { name: string; input: string; output: string } | null {
  switch (item.type) {
    case "command_execution":
      return {
        name: "shell",
        input: asText({ command: item.command }),
        output: asText(item.aggregated_output ?? ""),
      };
    case "file_change":
      return {
        name: "file_change",
        input: asText(item.changes),
        output: asText(item.status ?? ""),
      };
    case "mcp_tool_call":
      return {
        name: `${item.server}.${item.tool}`,
        input: asText(item.arguments),
        output:
          contentText(asObject(item.result)?.content) ||
          asText(asObject(item.error)?.message ?? ""),
      };
    case "web_search":
      return {
        name: "web_search",
        input: asText({ query: item.query }),
        output: "",
      };
    default:
      return null;
  }
}

function describe(entry: AgentRunReadableTranscriptEntry): string {
  if (entry.type === "message") return paragraph(printable(entry.text));
  if (entry.type === "tool_result") {
    return entry.isError
      ? `  failed: ${printable(firstLine(entry.text))}\n`
      : "";
  }
  return `● ${printable(entry.name)}${describeInput(entry.input)}\n`;
}

/** The argument that says most about a call. */
function describeInput(input: string | undefined): string {
  const args = input ? parseObject(input) : null;
  const main =
    args?.command ??
    args?.file_path ??
    args?.pattern ??
    args?.url ??
    args?.query ??
    args?.prompt;
  return typeof main === "string" ? `: ${printable(firstLine(main))}` : "";
}

function firstLine(text: string): string {
  const [line = ""] = text.trim().split("\n", 1);
  return line.length > MAX_LINE_CHARS
    ? `${line.slice(0, MAX_LINE_CHARS)}…`
    : line;
}

function paragraph(text: string): string {
  return text.trim() ? `\n${text.trim()}\n\n` : "";
}

function quote(text: string): string {
  return printable(text)
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/**
 * Control characters could steer the terminal this is shown in, or start a
 * transcript block of their own.
 */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, (character) =>
    character === "\n" || character === "\t" ? character : "",
  );
}

function toolCallId(id: unknown): { toolCallId?: string } {
  return typeof id === "string" ? { toolCallId: id } : {};
}

/** The text of an MCP or Messages API content list. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => asObject(block)?.text)
    .filter((text) => typeof text === "string")
    .join("\n");
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function parseObject(text: string): Json | null {
  if (!text.trimStart().startsWith("{")) return null;
  try {
    return asObject(JSON.parse(text));
  } catch {
    return null;
  }
}

const MAX_LINE_CHARS = 200;
