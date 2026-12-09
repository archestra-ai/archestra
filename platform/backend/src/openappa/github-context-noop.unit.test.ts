// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { describe, expect, test } from "vitest";
import { bundledGithubContextNoop } from "./github-context-noop";

function contextConsult(tool: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    kind: "context",
    artifact: {
      tool,
      arguments: args,
    },
  });
}

describe("bundledGithubContextNoop", () => {
  test("short-circuits plain non-git Bash commands and non-GitHub tools", () => {
    expect(
      bundledGithubContextNoop(
        contextConsult("host/claude-code/Bash", { command: "ls -la" }),
      ),
    ).toBe(true);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "pnpm test --run" }),
      ),
    ).toBe(true);
    expect(
      bundledGithubContextNoop(
        contextConsult("host/claude-code/Read", { file_path: "README.md" }),
      ),
    ).toBe(true);
  });

  test("defers git/gh commands, quoted obfuscations, git config paths, dynamic shell syntax, and mcp/github tools to context.py", () => {
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "gh pr view 1" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "g''h pr view 1" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: 'g"it" status' }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "cat .git/config" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "cat ~/.gitconfig" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "echo $REPO" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("Bash", { command: "echo `id`" }),
      ),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(contextConsult("Bash", { command: "ls *.git" })),
    ).toBe(false);
    expect(
      bundledGithubContextNoop(
        contextConsult("mcp/github/get_pull_request", { pull_number: 1 }),
      ),
    ).toBe(false);
  });

  test("rejects malformed or non-context consult envelopes", () => {
    expect(bundledGithubContextNoop("not json")).toBe(false);
    expect(
      bundledGithubContextNoop(
        JSON.stringify({
          version: 1,
          kind: "annotation",
          artifact: { tool: "Bash", arguments: { command: "ls" } },
        }),
      ),
    ).toBe(false);
  });
});
