// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { isCommandExecutionTool } from "./command-normalization";

/**
 * Matches bundled `marketplace/batteries/github/context.py`'s `call_targets`
 * noop path so trivial non-GitHub commands skip Dagger cold starts while any
 * dynamic, quoted-git, or git-config-touching command across any supported
 * shell tool (`Bash`, `bash`, `shell`, `exec_command`, `run_command`, `cmd`)
 * still runs `context.py`.
 */
export function bundledGithubContextNoop(request: string): boolean {
  const consult = parseJsonObject(request);
  if (!consult || consult.version !== 1 || consult.kind !== "context") {
    return false;
  }
  const artifact =
    typeof consult.artifact === "object" &&
    consult.artifact !== null &&
    !Array.isArray(consult.artifact)
      ? (consult.artifact as Record<string, unknown>)
      : null;
  const tool = artifact?.tool;
  const args =
    typeof artifact?.arguments === "object" &&
    artifact.arguments !== null &&
    !Array.isArray(artifact.arguments)
      ? (artifact.arguments as Record<string, unknown>)
      : null;
  if (typeof tool !== "string" || !args) return false;
  if (tool.startsWith("mcp/github/")) return false;
  const leafTool = tool.split("/").at(-1) ?? tool;
  if (!isCommandExecutionTool(tool) && !isCommandExecutionTool(leafTool)) {
    return true;
  }
  const candidates = [args.command, args.cmd].filter(
    (value) => value !== undefined && value !== null,
  );
  if (candidates.length === 0) return false;
  for (const command of candidates) {
    if (typeof command !== "string") return false;
    if (DYNAMIC_SHELL_SYNTAX.test(command)) return false;
    const unquoted = command.replaceAll(GITHUB_SHELL_QUOTING, "");
    if (
      GITHUB_MENTIONS_GIT.test(command) ||
      GITHUB_MENTIONS_GIT.test(unquoted) ||
      GITHUB_CONFIG_PATH.test(command) ||
      GITHUB_CONFIG_PATH.test(unquoted)
    ) {
      return false;
    }
  }
  return true;
}

// ===

const GITHUB_MENTIONS_GIT = /\b(?:git|gh)\b/;
const GITHUB_SHELL_QUOTING = /\\\n|["'\\]/g;
const GITHUB_CONFIG_PATH =
  /(?<![\w-])\.git(?![\w-])|\.gitconfig\b|\bgit\/config\b/;
const DYNAMIC_SHELL_SYNTAX = /[$`*?[]/;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
