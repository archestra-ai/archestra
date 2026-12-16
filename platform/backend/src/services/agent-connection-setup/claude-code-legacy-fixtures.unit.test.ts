import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  removeComputer,
  runSetup,
  scratchComputer,
} from "./claude-code.test-runners";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "./types";

/**
 * Claude Code as the installer script of an earlier version left it, checked
 * in where the `archestra` program's tests read it
 * (`tests/fixtures/legacy`). The program finds such a setup by a list of its
 * own and removes it, or replaces it with a new one: these fixtures keep that
 * list in step with what the script writes. This test runs the script with
 * bash, python3 and the program's stand-in for `claude` in a scratch home
 * folder, and each fixture holds that folder before and after. Rewrite them
 * with `UPDATE_LEGACY_FIXTURES=1` after a deliberate change to the script.
 */
const CLI_DIR = path.resolve(__dirname, "../../../../archestra-cli");
const FIXTURE_DIR = path.join(CLI_DIR, "tests/fixtures/legacy");
const UPDATE = process.env.UPDATE_LEGACY_FIXTURES === "1";

/** Where the program's test puts its scratch home folder. */
const HOME = "{{HOME}}";
/**
 * A longer file keeps its first lines only: the startup check names what it
 * covers at its top, and the rest is not the program's concern.
 */
const LONG_FILE_BYTES = 8 * 1024;
const KEPT_LINES = 100;
const CUT = "[the rest of the file is left out of the fixture]\n";

const ORIGIN = "https://archestra.example.com";

const MCP = {
  serverName: "archestra",
  toolPrefix: "archestra__",
  url: `${ORIGIN}/v1/mcp/default-gateway`,
};

const ANTHROPIC_KEY: SetupScriptProxySection = {
  authMode: "virtual-key",
  provider: "anthropic",
  providerLabel: "Anthropic",
  baseUrl: `${ORIGIN}/v1`,
  url: `${ORIGIN}/v1/anthropic/profile-1`,
  proxyName: "default_proxy",
  virtualKey: "arch_test_value",
  virtualKeyName: "Connection setup",
  passthroughVirtualKey: null,
  model: null,
};

const ANTHROPIC_PASSTHROUGH: SetupScriptProxySection = {
  ...ANTHROPIC_KEY,
  authMode: "provider-key",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_test_passthrough_value",
};

const BEDROCK_KEY: SetupScriptProxySection = {
  ...ANTHROPIC_KEY,
  provider: "bedrock",
  providerLabel: "Amazon Bedrock",
  url: `${ORIGIN}/v1/bedrock/profile-1`,
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_test_value/repo.git`,
  marketplaceName: "acme-skills",
  hasSkills: true,
  pluginNames: ["acme-tools", "Acme Review"],
};

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
    clientId: "claude-code",
    platform: "linux",
    appName: "Archestra",
    mcp: MCP,
    proxy: ANTHROPIC_KEY,
    skills: SKILLS,
    managedInstructionsSource: {
      url: `${ORIGIN}/v1/connection-instructions`,
      token: "cmi1_test_value",
    },
    ...overrides,
  };
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A person's own Claude Code files from before the installer. */
const USER_CLAUDE_JSON = json({
  numStartups: 12,
  projects: {
    "/work/app": {
      allowedTools: [],
      mcpServers: { notes: { type: "stdio", command: "notes-server" } },
    },
  },
  theme: "dark",
});

const USER_SETTINGS = json({
  model: "opus",
  env: {
    ANTHROPIC_BASE_URL: "https://llm.internal.example",
    ANTHROPIC_CUSTOM_HEADERS: "X-Team: platform",
    AWS_REGION: "eu-west-1",
  },
  permissions: { allow: ["Bash(ls:*)"] },
});

interface Case {
  context: SetupScriptContext;
  /** The home folder before the installer, by path. */
  before: Record<string, string>;
}

const ONLY = { mcp: null, proxy: null, skills: null };

/** The setups, by fixture name. */
const CASES: Record<string, Case> = {
  // Everything, over a person's own settings and shell profile.
  "all-linux": {
    context: context(),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".claude/settings.json": USER_SETTINGS,
      ".bashrc": "alias ll='ls -l'\n",
    },
  },
  // On a computer where Claude Code had made nothing yet: Bedrock, and
  // plugins with no skills of their own.
  "bedrock-plugins-linux": {
    context: context({
      proxy: BEDROCK_KEY,
      skills: { ...SKILLS, hasSkills: false, pluginNames: ["acme-tools"] },
    }),
    before: {},
  },
  // The subscription passes through; skills with no plugins.
  "passthrough-skills-linux": {
    context: context({
      ...ONLY,
      proxy: ANTHROPIC_PASSTHROUGH,
      skills: { ...SKILLS, pluginNames: [] },
    }),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".claude/settings.json": USER_SETTINGS,
    },
  },
  // Only the tools.
  "mcp-only-linux": {
    context: context({ ...ONLY, mcp: MCP }),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".zshrc": "export EDITOR=vi\n",
    },
  },
};

/** Every file of `root`, by path with `/`, as the fixture holds it. */
async function filesOf(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(folder: string): Promise<void> {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
        continue;
      }
      const rel = path.relative(root, file).split(path.sep).join("/");
      let text = (await readFile(file, "utf8")).split(root).join(HOME);
      if (Buffer.byteLength(text) > LONG_FILE_BYTES) {
        text = `${text.split("\n").slice(0, KEPT_LINES).join("\n")}\n${CUT}`;
      }
      files[rel] = text;
    }
  }
  await walk(root);
  return Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Runs the installer of `setup` in a scratch home folder. */
async function install(setup: Case): Promise<Record<string, string>> {
  const computer = await scratchComputer({ before: setup.before });
  try {
    const result = await runSetup("script", computer, setup.context);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    return await filesOf(computer.home);
  } finally {
    await removeComputer(computer);
  }
}

describe("Claude Code setups of the earlier installer, for the archestra program", () => {
  test.each(Object.entries(CASES))(
    "claude-code-%s.json is what the installer leaves",
    async (name, setup) => {
      const after = await install(setup);
      const text = json({
        about:
          "Written by backend/src/services/agent-connection-setup/claude-code-legacy-fixtures.unit.test.ts: the home folder before and after the installer script of an earlier version. {{HOME}} is the home folder.",
        origin: ORIGIN,
        before: setup.before,
        after,
      });
      const file = path.join(FIXTURE_DIR, `claude-code-${name}.json`);
      if (UPDATE) {
        writeFileSync(file, text);
        return;
      }
      expect(
        existsSync(file),
        `${file} is missing: run this test with UPDATE_LEGACY_FIXTURES=1`,
      ).toBe(true);
      expect(
        readFileSync(file, "utf8"),
        "What the installer leaves changed: check the program's list of earlier setups (archestra-cli/src/connect/legacy), then run this test with UPDATE_LEGACY_FIXTURES=1",
      ).toBe(text);
    },
    30_000,
  );
});
