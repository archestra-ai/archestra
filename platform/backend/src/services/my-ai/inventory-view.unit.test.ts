import { describe, expect, test } from "vitest";
import type { MyAiReportedServer, MyAiStoredSkill } from "@/types/my-ai";
import { mergeServers, mergeSkills } from "./inventory-view";

describe("mergeServers", () => {
  test("merges one http server from both harnesses by its normalized URL, showing the Claude Code variant", () => {
    const rows = mergeServers([
      http({
        harness: "codex",
        name: "Linear",
        url: "HTTPS://MCP.Linear.app:443/mcp/",
      }),
      http({
        harness: "claude_code",
        scope: "project",
        scopeRef: "/code/app",
        name: "linear",
        url: "https://mcp.linear.app/mcp",
      }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("linear");
    expect(rows[0].sources.map((s) => s.harness)).toEqual([
      "claude_code",
      "codex",
    ]);
  });

  test("merges stdio servers whose command and args differ only by a trailing transport flag, npx -y and the server's name", () => {
    const rows = mergeServers([
      stdio({
        harness: "claude_code",
        name: "GitHub",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
      }),
      stdio({
        harness: "codex",
        name: "github",
        command: "npx",
        args: ["@modelcontextprotocol/server-github", "--stdio"],
      }),
      stdio({
        harness: "codex",
        name: "github",
        command: "npx",
        args: ["@modelcontextprotocol/server-gitlab"],
      }),
    ]);

    expect(rows.map((row) => [row.name, row.sources.length])).toEqual([
      ["GitHub", 2],
      ["github", 1],
    ]);
  });

  test("the config keeps key names only, each value a reference to a secret", () => {
    const [row] = mergeServers([
      stdio({
        name: "GitHub",
        command: "npx",
        args: ["@modelcontextprotocol/server-github"],
        envKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
        inlineSecretKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      }),
    ]);

    expect(row.config).toEqual({
      type: "stdio",
      command: "npx",
      args: ["@modelcontextprotocol/server-github"],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: {
          secret: "github-github-personal-access-token",
        },
      },
    });
    expect(row.inlineValueCount).toBe(1);
  });
});

describe("mergeSkills", () => {
  test("merges the same skill from both harnesses by digest and keeps its marketplace upload", () => {
    const rows = mergeSkills([
      skill({
        harness: "codex",
        digest: "a".repeat(64),
        marketplace: { status: "not_uploaded", reason: "Another version" },
      }),
      skill({
        harness: "claude_code",
        digest: "a".repeat(64),
        marketplace: { status: "uploaded", skillId: "skill-1" },
      }),
      skill({
        harness: "codex",
        source: "plugin",
        sourceRef: "superpowers",
        name: "brainstorm",
        digest: "b".repeat(64),
        marketplace: { status: "not_uploaded", reason: "Comes with a plugin." },
      }),
    ]);

    expect(rows).toEqual([
      expect.objectContaining({
        name: "brainstorm",
        sources: [
          { harness: "codex", source: "plugin", sourceRef: "superpowers" },
        ],
      }),
      expect.objectContaining({
        name: "investigate",
        sources: [
          { harness: "claude_code", source: "user", sourceRef: null },
          { harness: "codex", source: "user", sourceRef: null },
        ],
        marketplace: { status: "uploaded", skillId: "skill-1" },
      }),
    ]);
  });

  test("leaves out the skills a harness ships with, itself or in its own plugins", () => {
    const rows = mergeSkills([
      skill({ harness: "codex", source: "system", name: "imagegen" }),
      skill({
        harness: "codex",
        source: "plugin",
        sourceRef: "pdf@openai-primary-runtime",
        name: "pdf",
        digest: "b".repeat(64),
      }),
      skill({
        harness: "codex",
        source: "plugin",
        sourceRef: "visualize@openai-bundled",
        name: "visualize",
        digest: "c".repeat(64),
      }),
      skill({
        harness: "codex",
        source: "plugin",
        sourceRef: "superpowers@openai-curated",
        name: "brainstorm",
        digest: "d".repeat(64),
      }),
    ]);

    expect(rows.map((row) => row.name)).toEqual(["brainstorm"]);
  });

  test("keeps the person's own copy of a skill a harness also ships with", () => {
    const [row] = mergeSkills([
      skill({ harness: "codex", source: "system" }),
      skill({ harness: "claude_code", source: "user" }),
    ]);

    expect(row.sources).toEqual([
      { harness: "claude_code", source: "user", sourceRef: null },
    ]);
  });
});

// === helpers ===

function http(overrides: Partial<MyAiReportedServer>): MyAiReportedServer {
  return {
    harness: "claude_code",
    scope: "user",
    scopeRef: undefined,
    name: "linear",
    transport: "http",
    command: undefined,
    cwd: undefined,
    url: "https://mcp.linear.app/mcp",
    args: [],
    envKeys: [],
    headerKeys: [],
    inlineSecretKeys: [],
    enabled: true,
    ...overrides,
  };
}

function stdio(overrides: Partial<MyAiReportedServer>): MyAiReportedServer {
  return {
    harness: "claude_code",
    scope: "user",
    scopeRef: undefined,
    name: "fetch",
    transport: "stdio",
    command: "uvx",
    cwd: undefined,
    url: undefined,
    args: [],
    envKeys: [],
    headerKeys: [],
    inlineSecretKeys: [],
    enabled: true,
    ...overrides,
  };
}

function skill(overrides: Partial<MyAiStoredSkill>): MyAiStoredSkill {
  return {
    harness: "claude_code",
    source: "user",
    sourceRef: undefined,
    name: "investigate",
    description: "Find the root cause",
    digest: "a".repeat(64),
    marketplace: { status: "uploaded", skillId: "skill-1" },
    ...overrides,
  };
}
