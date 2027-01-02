import { parseFullToolName } from "@archestra/shared";
import { getToolCardTitle } from "./chat-messages.utils";

/** A tool's name as words: `archestra_pm__archive_goal` is "Archive goal". */
export function toolStepTitle(toolName: string): string {
  const words =
    getToolCardTitle(toolName) ??
    parseFullToolName(toolName).toolName.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What a call was sent, on one line: `id: G-40, include_tasks: true`. Any
 * tool can be called with anything, so nothing is picked or renamed.
 */
export function toolStepDetail(input: unknown): string {
  if (typeof input === "string") return clip(input);
  if (typeof input !== "object" || input === null) return "";
  return clip(
    Object.entries(input)
      .map(
        ([key, value]) =>
          `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
      )
      .join(", "),
  );
}

/**
 * The steps an open work line lists, in order: each thought before the first
 * call after it, and a run of calls to one tool as a single row.
 */
export function layOutSteps<
  Entry extends { partIndex?: number },
  Thought extends { partIndex: number },
>({
  entries,
  thoughts,
  getRepeatName,
}: {
  entries: readonly Entry[];
  thoughts: readonly Thought[];
  /** What calls must share to be one row; null for a call that stands alone. */
  getRepeatName: (entry: Entry) => string | null;
}): (
  | { kind: "thought"; thought: Thought }
  | { kind: "call"; entry: Entry }
  | { kind: "repeat"; entries: Entry[] }
)[] {
  const steps: ReturnType<typeof layOutSteps<Entry, Thought>> = [];
  let run: Entry[] = [];
  let runName: string | null = null;
  const closeRun = () => {
    if (run.length >= MIN_REPEATS) steps.push({ kind: "repeat", entries: run });
    else for (const entry of run) steps.push({ kind: "call", entry });
    run = [];
  };

  let nextThought = 0;
  for (const entry of entries) {
    // A call announced before its part has no place yet: it comes last.
    const position = entry.partIndex ?? Number.POSITIVE_INFINITY;
    while (
      nextThought < thoughts.length &&
      thoughts[nextThought].partIndex < position
    ) {
      closeRun();
      steps.push({ kind: "thought", thought: thoughts[nextThought++] });
    }
    const name = getRepeatName(entry);
    if (name === null || name !== runName) closeRun();
    runName = name;
    run.push(entry);
  }
  closeRun();
  for (const thought of thoughts.slice(nextThought))
    steps.push({ kind: "thought", thought });
  return steps;
}

// === Internal helpers ===

/** Fewer calls than this to one tool in a row read better one by one. */
const MIN_REPEATS = 3;

/** The row cuts what does not fit; this keeps a whole file out of the page. */
const MAX_DETAIL_LENGTH = 300;

function clip(text: string): string {
  return text.slice(0, MAX_DETAIL_LENGTH).replace(/\s+/g, " ").trim();
}
