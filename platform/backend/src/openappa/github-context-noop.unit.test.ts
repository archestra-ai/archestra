// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { describe, expect, test } from "vitest";
import { bundledGithubContextNoop } from "./github-context-noop";

function contextConsult(tool: unknown, args: unknown): string {
  return JSON.stringify({
    version: 1,
    kind: "context",
    artifact: { tool, arguments: args },
  });
}

describe("bundledGithubContextNoop", () => {
  test.each([
    ["host/archestra/Bash", { command: "ls -la" }],
    ["Bash", { command: "rg -n 'fn .*' src | head" }],
    [
      "host/archestra/Bash",
      { command: "find . -name '*.ts' -exec wc -l {} +" },
    ],
    ["host/archestra/Bash", { command: 'sed -n "$a,$b p" file; echo `id`' }],
    ["host/archestra/Bash", { command: "cat ~/.gitconfig" }],
    ["host/archestra/Bash", { command: "echo égit" }],
    ["host/archestra/Bash", { cmd: "git push origin main" }],
    ["host/archestra/Bash", {}],
    ["host/archestra/bash", { command: "git push" }],
    ["host/codex/exec_command", { cmd: "git push origin main" }],
    ["host/archestra/write_stdin", { chars: "git push\n" }],
    ["host/archestra/Read", { file_path: "README.md" }],
    ["host/archestra/Bash", "git push"],
    [42, { command: "git push" }],
  ])("answers null without the sandbox for %s %j", (tool, args) => {
    expect(bundledGithubContextNoop(contextConsult(tool, args))).toBe(true);
  });

  test.each([
    ["host/archestra/Bash", { command: "git status --short" }],
    ["Bash", { command: "gh pr view 42" }],
    ["host/archestra/Bash", { command: "cat .git/config" }],
    ["host/archestra/Bash", { command: "ls *.git" }],
    ["host/archestra/Bash", { command: "g''h pr view 1" }],
    ["host/archestra/Bash", { command: 'g"it" status' }],
    ["host/archestra/Bash", { command: "g\\it push" }],
    ["host/archestra/Bash", { command: "gi\\\nt push" }],
    ["host/archestra/Bash", { command: "echo $(git rev-parse HEAD)" }],
    ["mcp/github/get_pull_request", { pull_number: 1 }],
    ["mcp/github/Bash", { command: "echo hello" }],
  ])("runs the helper for %s %j", (tool, args) => {
    expect(bundledGithubContextNoop(contextConsult(tool, args))).toBe(false);
  });

  test.each([
    "not json",
    "[]",
    JSON.stringify({ version: 2, kind: "context", artifact: {} }),
    JSON.stringify({
      version: 1,
      kind: "audience",
      artifact: { tool: "Bash", arguments: { command: "ls" } },
    }),
    JSON.stringify({ version: 1, kind: "context" }),
    JSON.stringify({ version: 1, kind: "context", artifact: [] }),
  ])("runs the helper for an envelope it does not recognize: %s", (request) => {
    expect(bundledGithubContextNoop(request)).toBe(false);
  });
});
