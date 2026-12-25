// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

/**
 * Whether the bundled `marketplace/batteries/github/context.py` would answer
 * this consult `null` before reading anything: a port of `call_targets`'s
 * early exit, which `context_of` turns into a null answer without parsing the
 * command or calling GitHub. A noop skips the helper's sandbox. A consult the
 * sandbox would have failed on now answers null instead, which is the
 * provider's answer for a call it does not follow.
 */
export function bundledGithubContextNoop(request: string): boolean {
  const consult = parseJsonObject(request);
  if (!consult || consult.version !== 1 || consult.kind !== "context") {
    return false;
  }
  const artifact = asObject(consult.artifact);
  if (!artifact) return false;
  const { tool, arguments: args } = artifact;
  const argumentsObject = asObject(args);
  if (typeof tool !== "string" || !argumentsObject) return true;
  if (tool.startsWith("mcp/github/")) return false;
  // context.py follows only Claude Code's `Bash`, compared exactly.
  if (tool.split("/").at(-1) !== "Bash") return true;
  const command = argumentsObject.command;
  return typeof command !== "string" || !namesGit(command);
}

// ===

// Python's `\b` is Unicode-aware; JS's `\b` is ASCII-only, so the word
// boundary is spelled out to match `re.compile(r"\b(git|gh)\b")`.
const MENTIONS_GIT = /(?<![\p{L}\p{N}_])(?:git|gh)(?![\p{L}\p{N}_])/u;
const QUOTING = /\\\n|["'\\]/g;

/** `names_git`: git or gh named as written or once the shell drops quotes. */
function namesGit(command: string): boolean {
  return (
    MENTIONS_GIT.test(command) ||
    MENTIONS_GIT.test(command.replaceAll(QUOTING, ""))
  );
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return null;
  }
}
