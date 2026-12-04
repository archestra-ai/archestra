const TERMINAL_TASK_STATES = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);

export function buildTaskCompletionNotification(params: {
  state: string;
  statusReason: string | null;
  output: string;
}): string | null {
  if (!TERMINAL_TASK_STATES.has(params.state)) {
    return null;
  }

  if (params.state === "TASK_STATE_COMPLETED") {
    const output = cleanFinalOutput(params.output);
    if (output) {
      return output;
    }

    const pullRequestUrl = findPullRequestUrl(params.output);
    if (pullRequestUrl) {
      return `PR ready: ${pullRequestUrl}`;
    }

    return "Task finished.";
  }

  const reason = params.statusReason?.trim();
  if (
    params.state === "TASK_STATE_CANCELED" &&
    (!reason || reason === "The task was canceled by the client.")
  ) {
    return "The run was canceled.";
  }
  const outcome =
    params.state === "TASK_STATE_CANCELED" ? "was canceled" : "failed";
  return `Task ${outcome}.${reason ? ` ${reason}` : ""}`;
}

// === Internal helpers ===

function findPullRequestUrl(output: string): string | null {
  const matches = output.match(
    /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g,
  );
  return matches?.at(-1) ?? null;
}

function cleanFinalOutput(output: string): string {
  // Native catalog clients write their complete interactive transcript to the
  // execution log. That belongs in the execution console, not in a completion
  // message. PR links remain available as a fallback after this guard.
  if (
    output.includes("[archestra] agent session exited") ||
    looksLikeTerminalControlStream(output)
  ) {
    return "";
  }

  const cleaned = output
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return (
        !trimmed.startsWith("[tool]") &&
        trimmed !== "[waiting for direction]" &&
        !trimmed.startsWith("Agent Runtime run for ") &&
        !trimmed.startsWith("Model ") &&
        !trimmed.endsWith(" tools available.") &&
        !trimmed.startsWith("Type into this session to steer")
      );
    })
    .join("\n")
    .trim();

  // This is the final answer, not a log tail. Delivery providers split long
  // messages at their own limits; preserve the outcome and any caveats here.
  return cleaned;
}

function looksLikeTerminalControlStream(output: string): boolean {
  const escapeCharacter = String.fromCharCode(27);
  const controlSequenceIntroducer = String.fromCharCode(155);
  if (
    output.includes(`${escapeCharacter}[`) ||
    output.includes(controlSequenceIntroducer)
  ) {
    return true;
  }

  // Some transcript transports drop the escape byte while preserving the CSI
  // payload. Repeated cursor/style commands are still enough to identify a TUI
  // redraw, without rejecting ordinary prose containing square brackets.
  const bareControlSequences = output.match(
    /\[(?:\?[0-9;:]*|[0-9;:]+)[ -/]*[@-~]/g,
  );
  return (bareControlSequences?.length ?? 0) >= 3;
}
