// oxlint-disable no-template-curly-in-string -- asserts on emitted shell source, where `${VAR}` is shell parameter expansion

import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  EXTERNAL_AGENT_ID_HEADER,
  STARTUP_GUARD_INSTALL,
} from "@archestra/shared/consts";
import {
  CLAUDE_CODE_CLIENT_ID,
  CODEX_CLIENT_ID,
  KILO_CLIENT_ID,
  OPENCODE_CLIENT_ID,
} from "@archestra/shared/interactions/client";
import { PROVIDER_MODEL_TIERS } from "@archestra/shared/model-constants";
import { OPENCODE_PASSTHROUGH_PROVIDER_ROUTES } from "@archestra/shared/opencode-provider-routes";
import { parse as parseToml } from "smol-toml";
import { describe, expect, test } from "vitest";
import {
  CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
  claudeCodeAppaPermissionRules,
} from "./agents/claude-code";
import {
  buildSetupCommand,
  proxyBaseUrlToOrigin,
  renderSetupScript,
  type SetupScriptContext,
} from "./index";

const execFileAsync = promisify(execFile);

/** The client-attribution header line the Claude Code setup script emits. */
const AGENT_ID_HEADER_LINE = `${EXTERNAL_AGENT_ID_HEADER}: ${CLAUDE_CODE_CLIENT_ID}`;

/** The client-attribution header line the Codex setup script writes to config.toml. */
const CODEX_AGENT_ID_TOML_LINE = `"${EXTERNAL_AGENT_ID_HEADER}" = "${CODEX_CLIENT_ID}"`;

const MCP = {
  serverName: "prod_gateway",
  toolPrefix: "archestra__",
  url: "https://archestra.example.com/v1/mcp/prod-gateway",
};

const STARTER_PROMPT =
  "What can you do with my Archestra tools from the prod_gateway MCP server? Do not call, test, reconnect or sign in to my other MCP servers. Leave them out of your answer.";

const CODEX_CONFIG_WITH_TRAILING_TABLE = `model = "gpt-5"

[mcp_servers.docs]
url = "https://docs.example.com/mcp"

[model_providers.custom_proxy]
name = "custom_proxy"
base_url = "http://127.0.0.1:9/v1"

[notice]
hide_full_access_warning = true

[features]
shell_tool = true
`;

function codexMcpStub(homeEnv: "HOME" | "USERPROFILE"): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [command, action, name, , url] = process.argv.slice(2);
const file = path.join(process.env.${homeEnv}, ".codex", "config.toml");
function header(server) {
  if (/^[A-Za-z0-9_-]+$/.test(server)) return "[mcp_servers." + server + "]";
  return '[mcp_servers."' + server + '"]';
}
function serverBlock(line, server) {
  const own = header(server);
  return line === own || line.startsWith("[mcp_servers." + server + ".") || line.startsWith('[mcp_servers."' + server + '".');
}
if (command === "mcp" && action === "remove") {
  let skip = false;
  const kept = fs.readFileSync(file, "utf8").split(/\\r?\\n/).filter((line) => {
    if (line.startsWith("[")) skip = serverBlock(line, name);
    return !skip;
  });
  fs.writeFileSync(file, kept.filter((line, index, all) => line !== "" || index !== all.length - 1).join("\\n") + "\\n");
} else if (command === "mcp" && action === "add") {
  const lines = fs.readFileSync(file, "utf8").split(/\\r?\\n/);
  if (lines.at(-1) === "") lines.pop();
  let insertAt = lines.length;
  let seen = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("[mcp_servers.")) seen = true;
    else if (seen && lines[i].startsWith("[")) { insertAt = i; break; }
  }
  lines.splice(insertAt, 0, "", header(name), "url = " + JSON.stringify(url));
  fs.writeFileSync(file, lines.join("\\n") + "\\n");
} else if (command === "debug") {
  process.stdout.write(JSON.stringify({ models: [] }));
}
`;
}

const PROXY = {
  authMode: "virtual-key" as const,
  provider: "anthropic" as const,
  providerLabel: "Anthropic",
  baseUrl: "https://archestra.example.com/v1",
  url: "https://archestra.example.com/v1/anthropic",
  proxyName: "default_proxy",
  virtualKey: "arch_deadbeefcafe",
  virtualKeyName: "Connection setup — user@example.com",
  passthroughVirtualKey: null,
  model: null,
};

/**
 * Claude Code's Anthropic subscription passthrough: no provider credential is
 * injected (the subscription token passes through), only the attribution header.
 */
const ANTHROPIC_PASSTHROUGH_PROXY = {
  authMode: "provider-key" as const,
  provider: "anthropic" as const,
  providerLabel: "Anthropic",
  baseUrl: "https://archestra.example.com/v1",
  url: "https://archestra.example.com/v1/anthropic",
  proxyName: "default_proxy",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthroughcafe",
  model: null,
};

/**
 * Codex ChatGPT-subscription passthrough: no virtual key credential is injected
 * (Codex keeps its own login), so only the attribution headers are emitted —
 * including the passthrough key that attributes the request to the user.
 */
const OPENAI_PASSTHROUGH_PROXY = {
  authMode: "provider-key" as const,
  provider: "openai" as const,
  providerLabel: "OpenAI",
  baseUrl: "https://archestra.example.com/v1",
  url: "https://archestra.example.com/v1/openai",
  proxyName: "default_proxy",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthroughcafe",
  model: null,
};

const GITHUB_COPILOT_PROXY = {
  authMode: "provider-key" as const,
  provider: "github-copilot" as const,
  providerLabel: "GitHub Copilot",
  baseUrl: "https://archestra.example.com/v1",
  url: "https://archestra.example.com/v1/github-copilot",
  proxyName: "default_proxy",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: null,
  model: null,
  githubCopilot: {
    tokenExchangeUrl:
      "https://api.github.example.com/copilot_internal/v2/token",
    deviceAuthBaseUrl: "https://github.example.com",
    clientId: "Iv1.testclientid",
  },
};

const SKILLS = {
  cloneUrl:
    "https://archestra.example.com/skill-marketplace/archestra_skl_token123/repo.git",
  marketplaceName: "acme-skills",
};

const AUTHENTICATED_SKILLS = {
  ...SKILLS,
  cloneUrl:
    "http://token:archestra_mkt_test@stack2.localhost9002/skills/marketplace.git",
};

function fullContext(
  clientId: SetupScriptContext["clientId"],
  platform: SetupScriptContext["platform"] = "macos",
): SetupScriptContext {
  return {
    clientId,
    platform,
    appName: "Archestra",
    mcp: MCP,
    proxy:
      clientId === "claude-code"
        ? PROXY
        : {
            ...PROXY,
            provider: "openai",
            providerLabel: "OpenAI",
            ...(clientId === "opencode" || clientId === "kilo"
              ? {
                  primaryProviders: [
                    {
                      provider: "openai" as const,
                      name: "OpenAI",
                      models: [
                        {
                          id: "gpt-test",
                          name: "GPT test",
                          context: null,
                          output: null,
                        },
                      ],
                    },
                  ],
                }
              : {}),
          },
    skills: SKILLS,
  };
}

/**
 * The same gateway as {@link MCP}, as a client that connected before the
 * app-name change still holds it: registered under the gateway's own name.
 */
const MCP_WITH_LEGACY_NAME = {
  ...MCP,
  serverName: "archestra",
  legacyServerNames: ["my_gateway"],
};

/** Every rendered variant must be parseable bash. */
async function expectValidBash(script: string): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "archestra-script-"));
  const file = path.join(dir, "setup.sh");
  try {
    await writeFile(file, script, "utf8");
    await execFileAsync("bash", ["-n", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Runs the rendered settings merge, including its environment assignments,
 * against an isolated home directory.
 */
async function runClaudeSettingsMerge(params: {
  existing: object | null;
  proxy?: SetupScriptContext["proxy"];
}): Promise<{ env: Record<string, string>; [key: string]: unknown }> {
  const script = renderSetupScript({
    ...fullContext("claude-code"),
    mcp: null,
    skills: null,
    proxy: params.proxy ?? ANTHROPIC_PASSTHROUGH_PROXY,
  });
  const start = script.indexOf("if command -v python3");
  const endMarker = "\nARCHESTRA_MANUAL\nfi";
  const end = script.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error("Missing settings merge block");
  const home = await mkdtemp(path.join(tmpdir(), "archestra-home-"));
  try {
    await mkdir(path.join(home, ".claude"), { recursive: true });
    const settingsPath = path.join(home, ".claude", "settings.json");
    if (params.existing) {
      await writeFile(settingsPath, JSON.stringify(params.existing), "utf8");
    }
    const blockFile = path.join(home, "merge.sh");
    await writeFile(
      blockFile,
      `set -euo pipefail\n${script.slice(start, end + endMarker.length)}\n`,
      "utf8",
    );
    await execFileAsync("bash", [blockFile], {
      cwd: home,
      env: { ...process.env, HOME: home },
    });
    return JSON.parse(await readFile(settingsPath, "utf8"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function runClaudeAppaPermissionsMerge(params: {
  existing: object;
  contexts?: NonNullable<SetupScriptContext["mcp"]>[];
  ownership?: Record<string, string[]>;
  customConfigDir?: boolean;
  expectFailure?: boolean;
  lockSettings?: boolean;
}) {
  const home = await mkdtemp(
    path.join(tmpdir(), "archestra-appa-permissions-"),
  );
  const configDir = path.join(
    home,
    params.customConfigDir ? "profile" : ".claude",
  );
  const settingsPath = path.join(configDir, "settings.json");
  const statePath = path.join(
    params.customConfigDir ? configDir : home,
    ".archestra",
    "claude-appa-permissions.json",
  );
  try {
    await mkdir(configDir, { recursive: true });
    await mkdir(path.dirname(statePath), { recursive: true });
    const original = JSON.stringify(params.existing);
    await writeFile(settingsPath, original);
    if (params.lockSettings) await chmod(settingsPath, 0o444);
    await writeFile(statePath, JSON.stringify(params.ownership ?? {}));
    let failed = false;
    let failureMessage = "";
    for (const mcp of params.contexts ?? [MCP]) {
      const script = renderSetupScript({
        ...fullContext("claude-code", "linux"),
        mcp,
        proxy: null,
        skills: null,
      });
      const start = script.indexOf("ARCHESTRA_MCP_NAME=");
      const endMarker = "\nARCHESTRA_APPA_PERMISSIONS_PY";
      const end = script.indexOf(endMarker, start);
      if (start < 0 || end < 0)
        throw new Error("Missing APPA permissions merge block");
      const blockPath = path.join(home, "merge.sh");
      await writeFile(
        blockPath,
        `set -euo pipefail\n${script.slice(start, end + endMarker.length)}\n`,
      );
      try {
        await execFileAsync("bash", [blockPath], {
          cwd: home,
          env: {
            ...process.env,
            HOME: home,
            CLAUDE_CONFIG_DIR: params.customConfigDir ? configDir : "",
          },
        });
      } catch (error) {
        if (!params.expectFailure) throw error;
        failed = true;
        failureMessage = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      settings: JSON.parse(await readFile(settingsPath, "utf8")),
      ownership: JSON.parse(await readFile(statePath, "utf8")),
      original,
      backup: failed
        ? null
        : await readFile(`${settingsPath}.archestra-backup`, "utf8"),
      failed,
      failureMessage,
      settingsPath,
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("Claude Code APPA permission installation", () => {
  const rules = [
    "run_tool",
    "get_remedy_plans",
    "execute_remedy_plan",
    "list_peer_messages",
    "read_peer_message",
    "yell",
    "ask_user",
  ].map((name) => `mcp__prod_gateway__archestra__${name}`);

  test("MCP-only setup adds exact helper rules, preserves restrictions, and is idempotent", async () => {
    const existing = {
      permissions: {
        allow: ["Read", rules.at(-1)],
        ask: [rules[1]],
        deny: ["Bash"],
      },
      env: { ANTHROPIC_API_KEY: "provider-key" },
      theme: "dark",
    };
    const result = await runClaudeAppaPermissionsMerge({
      existing,
      contexts: [MCP, MCP],
    });
    expect(result.settings).toEqual({
      ...existing,
      permissions: {
        ...existing.permissions,
        allow: ["Read", rules.at(-1), ...rules.slice(0, -1)],
      },
    });
    expect(result.ownership).toEqual({ prod_gateway: rules.slice(0, -1) });
    expect(result.backup).toBe(result.original);
    expect(
      result.settings.permissions.allow.every(
        (rule: string) => !rule.includes("*"),
      ),
    ).toBe(true);
  });

  test("pre-approves the gateway tool runner and leaves a hand-added rule to the user", async () => {
    const runTool = "mcp__prod_gateway__archestra__run_tool";
    const fresh = await runClaudeAppaPermissionsMerge({ existing: {} });
    expect(fresh.settings.permissions.allow).toContain(runTool);
    expect(fresh.ownership.prod_gateway).toContain(runTool);

    const handAdded = await runClaudeAppaPermissionsMerge({
      existing: { permissions: { allow: [runTool] } },
    });
    expect(
      handAdded.settings.permissions.allow.filter(
        (rule: string) => rule === runTool,
      ),
    ).toHaveLength(1);
    expect(handAdded.ownership.prod_gateway).not.toContain(runTool);
  });

  test("migrates owned legacy rules and branded prefixes without removing user or other-gateway rules", async () => {
    const old = "mcp__my_gateway__archestra__get_remedy_plans";
    const userRule = "mcp__my_gateway__archestra__ask_user";
    const other = "mcp__other__archestra__yell";
    const branded = {
      ...MCP,
      serverName: "company_gateway",
      toolPrefix: "company__",
      legacyServerNames: ["my_gateway"],
    };
    const result = await runClaudeAppaPermissionsMerge({
      existing: {
        permissions: { allow: [old, userRule, other], deny: ["Bash"] },
      },
      ownership: { my_gateway: [old], other: [other] },
      contexts: [branded],
    });
    const desired = [
      "run_tool",
      "get_remedy_plans",
      "execute_remedy_plan",
      "list_peer_messages",
      "read_peer_message",
      "yell",
      "ask_user",
    ].map((name) => `mcp__company_gateway__company__${name}`);
    expect(result.settings.permissions.allow).toEqual([
      userRule,
      other,
      ...desired,
    ]);
    expect(result.ownership).toEqual({
      other: [other],
      company_gateway: desired,
    });
  });

  test("writes the selected Claude configuration directory", async () => {
    const result = await runClaudeAppaPermissionsMerge({
      existing: {},
      customConfigDir: true,
    });
    expect(result.settings.permissions.allow).toEqual(rules);
  });

  test.each(["Read", { allow: "Read" }])(
    "preserves invalid permissions %j and reports the settings path",
    async (permissions) => {
      const existing = { permissions, env: { KEEP: "value" } };
      const result = await runClaudeAppaPermissionsMerge({
        existing,
        expectFailure: true,
      });
      expect(result.failed).toBe(true);
      expect(result.settings).toEqual(existing);
      expect(result.ownership).toEqual({});
      expect(result.failureMessage).toContain(result.settingsPath);
    },
  );

  test("stops before registering the gateway when python3 is missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "archestra-no-python-"));
    try {
      const bin = path.join(dir, "bin");
      await mkdir(bin);
      const calls = path.join(dir, "claude-calls.log");
      const claudeStub = path.join(bin, "claude");
      await writeFile(claudeStub, `#!/bin/sh\necho "$*" >> '${calls}'\n`);
      await chmod(claudeStub, 0o755);
      const catShim = path.join(bin, "cat");
      await writeFile(catShim, `#!/bin/sh\nexec /bin/cat "$@"\n`);
      await chmod(catShim, 0o755);
      const scriptPath = path.join(dir, "setup.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("claude-code", "linux"),
          proxy: null,
          skills: null,
        }),
      );

      await expect(
        execFileAsync("/bin/bash", [scriptPath], {
          env: { HOME: dir, PATH: bin },
        }),
      ).rejects.toMatchObject({ code: 1 });
      await expect(readFile(calls, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips helper rules for an unsafe gateway name and still registers MCP", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: { ...MCP, serverName: "team_(eu)" },
    });
    expect(script).toContain("claude mcp add");
    expect(script).toContain("team_(eu)");
    expect(script).toContain(CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING);
    expect(script).not.toContain("without asking each time");
    expect(script).not.toContain("python3 is required");
    expect(script).not.toContain("mcp__team_(eu)__");
    expect(() =>
      claudeCodeAppaPermissionRules({ ...MCP, serverName: "team_(eu)" }),
    ).toThrow("literal server and tool names");
  });

  test("skips helper rules for an unsafe tool prefix without broadening allow syntax", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: { ...MCP, toolPrefix: "archestra__*" },
    });
    expect(script).toContain("claude mcp add");
    expect(script).toContain(CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING);
    expect(script).not.toContain("without asking each time");
    expect(script).not.toContain("mcp__prod_gateway__");
    expect(script).not.toContain("*get_remedy_plans");
    expect(() =>
      claudeCodeAppaPermissionRules({ ...MCP, toolPrefix: "archestra__*" }),
    ).toThrow("literal server and tool names");
  });

  test("a failed settings write after the ledger is recovered on retry", async () => {
    const rules = [
      "run_tool",
      "get_remedy_plans",
      "execute_remedy_plan",
      "list_peer_messages",
      "read_peer_message",
      "yell",
      "ask_user",
    ].map((name) => `mcp__prod_gateway__archestra__${name}`);
    const original = JSON.stringify({
      permissions: { allow: ["Read"], deny: ["Bash"] },
      env: { KEEP: "value" },
    });
    const failed = await runClaudeAppaPermissionsMerge({
      existing: JSON.parse(original),
      lockSettings: true,
      expectFailure: true,
    });
    expect(failed.failed).toBe(true);
    expect(JSON.stringify(failed.settings)).toBe(original);
    expect(failed.ownership).toEqual({ prod_gateway: rules });

    const recovered = await runClaudeAppaPermissionsMerge({
      existing: failed.settings,
      ownership: failed.ownership,
    });
    expect(recovered.failed).toBe(false);
    expect(recovered.settings.permissions.allow).toEqual(["Read", ...rules]);
    expect(recovered.settings.permissions.deny).toEqual(["Bash"]);
    expect(recovered.settings.env).toEqual({ KEEP: "value" });
    expect(recovered.ownership).toEqual({ prod_gateway: rules });
  });
});

/**
 * Runs the rendered Claude Code skills-only script against a fake Claude CLI
 * with a structured source declaration that represents HTTP URL credentials as
 * an Authorization header. This catches a setup script that always attempts
 * `marketplace add` on a matching fetch identity and exercises both supported
 * credential representations without claiming that every CLI version persists
 * the header form.
 */
async function runClaudeMarketplaceRegistration(params?: {
  addFailure?: boolean;
  initialSource?: "matching" | "changed" | "missing";
  initialAutoUpdate?: boolean;
  runs?: number;
}): Promise<{
  commands: string[];
  settings: Record<string, unknown>;
  guardExists: boolean;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "archestra-marketplace-"));
  const home = path.join(root, "home");
  const claudeConfig = path.join(root, "claude-config");
  const bin = path.join(root, "bin");
  const settingsPath = path.join(claudeConfig, "settings.json");
  const commandLog = path.join(root, "claude-commands.log");
  const scriptPath = path.join(root, "setup.sh");
  const fakeClaudePath = path.join(bin, "claude");
  try {
    await mkdir(claudeConfig, { recursive: true });
    await mkdir(bin, { recursive: true });
    const initialSource = params?.initialSource ?? "matching";
    const declaration =
      initialSource === "missing"
        ? {}
        : {
            [AUTHENTICATED_SKILLS.marketplaceName]: {
              source: {
                source: "git",
                url: "http://stack2.localhost9002/skills/marketplace.git",
                headers: {
                  Authorization: `Basic ${Buffer.from(
                    initialSource === "changed"
                      ? "archestra_mkt_old:"
                      : "token:archestra_mkt_test",
                  ).toString("base64")}`,
                },
              },
              ...(params?.initialAutoUpdate === undefined
                ? {}
                : { autoUpdate: params.initialAutoUpdate }),
            },
          };
    await writeFile(
      settingsPath,
      JSON.stringify({
        unrelatedSetting: { keep: true },
        extraKnownMarketplaces: {
          "other-marketplace": {
            source: { source: "git", url: "https://example.com/other.git" },
          },
          ...declaration,
        },
      }),
      "utf8",
    );
    await writeFile(
      fakeClaudePath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const settingsPath = process.env.CLAUDE_CONFIG_DIR + "/settings.json";
const logPath = process.env.ARCHESTRA_TEST_COMMAND_LOG;
fs.appendFileSync(logPath, args.join(" ") + "\\n");
const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const marketplaces = settings.extraKnownMarketplaces || (settings.extraKnownMarketplaces = {});
function normalizeSource(value) {
  const url = new URL(value);
  const credentials = url.username
    ? decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password)
    : null;
  url.username = "";
  url.password = "";
  return {
    source: "git",
    url: url.toString(),
    ...(credentials
      ? { headers: { Authorization: "Basic " + Buffer.from(credentials).toString("base64") } }
      : {}),
  };
}
if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
  if (process.env.ARCHESTRA_TEST_ADD_FAILURE === "1") {
    console.error("Marketplace host is unavailable");
    process.exit(1);
  }
  const source = args[args.length - 1];
  const marketplace = ${JSON.stringify(AUTHENTICATED_SKILLS.marketplaceName)};
  const declared = marketplaces[marketplace]?.source;
  const normalized = normalizeSource(source);
  if (declared && JSON.stringify(declared) !== JSON.stringify(normalized)) {
    console.error("Cannot add marketplace because its network source differs from the one declared for it in settings");
    process.exit(1);
  }
  marketplaces[marketplace] = { source: normalized };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "remove") {
  delete marketplaces[args[args.length - 1]];
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "install") {
  console.log("INSTALL_RAN");
}
process.exit(0);
`,
      "utf8",
    );
    await chmod(fakeClaudePath, 0o755);
    await writeFile(
      scriptPath,
      renderSetupScript({
        ...fullContext("claude-code"),
        mcp: null,
        proxy: null,
        skills: AUTHENTICATED_SKILLS,
      }),
      "utf8",
    );
    for (let run = 0; run < (params?.runs ?? 1); run++) {
      await execFileAsync("bash", [scriptPath], {
        env: {
          ...process.env,
          HOME: home,
          CLAUDE_CONFIG_DIR: claudeConfig,
          NO_COLOR: "1",
          PATH: `${bin}:${process.env.PATH}`,
          ARCHESTRA_TEST_COMMAND_LOG: commandLog,
          ARCHESTRA_TEST_ADD_FAILURE: params?.addFailure ? "1" : "0",
        },
      });
    }
    const guard = await stat(
      path.join(home, ".archestra", "claude-startup-guard.sh"),
    ).then(
      () => true,
      () => false,
    );
    return {
      commands: (await readFile(commandLog, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean),
      settings: JSON.parse(await readFile(settingsPath, "utf8")),
      guardExists: guard,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Runs the Copilot CLI setup's skills step against a fake `copilot` that keeps
 * marketplaces in COPILOT_HOME/settings.json as Copilot does and, like
 * Copilot, refuses `marketplace add` for a name it already holds.
 */
async function runCopilotMarketplaceRegistration(params: {
  initialSource: "stale" | "current" | "missing";
}): Promise<{
  commands: string[];
  settings: Record<string, unknown>;
  output: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "archestra-copilot-mkt-"));
  const home = path.join(root, "home");
  const copilotHome = path.join(root, "copilot-home");
  const bin = path.join(root, "bin");
  const settingsPath = path.join(copilotHome, "settings.json");
  const commandLog = path.join(root, "copilot-commands.log");
  const scriptPath = path.join(root, "setup.sh");
  const fakeCopilotPath = path.join(bin, "copilot");
  const name = AUTHENTICATED_SKILLS.marketplaceName;
  try {
    await mkdir(copilotHome, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(commandLog, "", "utf8");
    const url =
      params.initialSource === "stale"
        ? "http://token:archestra_mkt_earlier@stack2.localhost9002/skills/marketplace.git"
        : AUTHENTICATED_SKILLS.cloneUrl;
    await writeFile(
      settingsPath,
      JSON.stringify({
        model: "archestra/gpt-6.1-sol",
        extraKnownMarketplaces: {
          "other-marketplace": {
            source: { source: "git", url: "https://example.com/other.git" },
          },
          ...(params.initialSource === "missing"
            ? {}
            : { [name]: { source: { source: "git", url } } }),
        },
      }),
      "utf8",
    );
    await writeFile(
      fakeCopilotPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const settingsPath = process.env.COPILOT_HOME + "/settings.json";
if (args[0] !== "plugin") process.exit(0);
fs.appendFileSync(process.env.ARCHESTRA_TEST_COMMAND_LOG, args.join(" ") + "\\n");
const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const marketplaces = settings.extraKnownMarketplaces || (settings.extraKnownMarketplaces = {});
if (args[1] === "marketplace" && args[2] === "add") {
  const marketplace = ${JSON.stringify(name)};
  if (marketplaces[marketplace]) {
    console.error('Marketplace "' + marketplace + '" already registered');
    process.exit(1);
  }
  marketplaces[marketplace] = { source: { source: "git", url: args[3] } };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
}
process.exit(0);
`,
      "utf8",
    );
    await chmod(fakeCopilotPath, 0o755);
    await writeFile(
      scriptPath,
      renderSetupScript({
        ...fullContext("copilot-cli"),
        mcp: null,
        proxy: null,
        skills: AUTHENTICATED_SKILLS,
      }),
      "utf8",
    );
    const { stdout, stderr } = await execFileAsync("bash", [scriptPath], {
      env: {
        ...process.env,
        HOME: home,
        COPILOT_HOME: copilotHome,
        NO_COLOR: "1",
        PATH: `${bin}:${process.env.PATH}`,
        ARCHESTRA_TEST_COMMAND_LOG: commandLog,
      },
    });
    return {
      commands: (await readFile(commandLog, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean),
      settings: JSON.parse(await readFile(settingsPath, "utf8")),
      output: `${stdout}${stderr}`,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * A python pty driver that reproduces the exact `curl | bash` shape inside a
 * terminal: bash reads the script from a pipe (so its stdin is NOT a tty, and
 * every command inherits that pipe), while its stdout IS a real tty. The driver
 * also answers terminal probes the way an emulator would, so any probe reply
 * that leaks would show up in the captured output.
 */
const PTY_DRIVER = `import os, pty, select, sys, time, re
script_path = sys.argv[1]
r, w = os.pipe()
os.write(w, b"FROM-THE-CURL-PIPE\\n" * 20); os.close(w)
pid, master = os.forkpty()
if pid == 0:
    os.dup2(r, 0)                      # stdin = the download pipe (curl | bash)
    os.execvp("bash", ["bash", script_path])
    os._exit(1)
out = b""; end = time.time() + 20
while time.time() < end:
    rr, _, _ = select.select([master], [], [], 0.3)
    if rr:
        try: d = os.read(master, 65536)
        except OSError: break
        if not d: break
        out += d
        reply = b""
        if b"\\x1b]11;?" in d: reply += b"\\x1b]11;rgb:1e1e/1e1e/1e1e\\x1b\\\\"
        if re.search(rb"\\x1b\\[c", d): reply += b"\\x1b[?1;2c"
        if reply: os.write(master, reply)
    if os.waitpid(pid, os.WNOHANG)[0] != 0:
        time.sleep(0.3)
        rr, _, _ = select.select([master], [], [], 0.3)
        if rr:
            try: out += os.read(master, 65536)
            except OSError: pass
        break
try: os.kill(pid, 9)
except Exception: pass
sys.stdout.write(out.decode("latin1"))`;

/** The rendered helper block (color + terminal guard + `say`/`cli`/… helpers). */
function helperBlock(): string {
  return renderSetupScript(fullContext("claude-code"))
    .split("set -euo pipefail\n\n")[1]
    .split("\n\ncat <<'ARCHESTRA_BANNER'")[0];
}

/**
 * Runs arbitrary bash under {@link PTY_DRIVER} — i.e. as `curl | bash` would,
 * with the download pipe on stdin and a live tty on stdout, and an emulator that
 * answers terminal probes. Returns everything the terminal saw (escape bytes
 * shown as `^[`).
 */
async function runBashInTerminal(script: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "archestra-cli-"));
  try {
    const scriptFile = path.join(dir, "run.sh");
    const driver = path.join(dir, "pty.py");
    await writeFile(scriptFile, script, "utf8");
    await writeFile(driver, PTY_DRIVER, "utf8");
    const { stdout } = await execFileAsync("python3", [driver, scriptFile]);
    return stdout.replaceAll("\x1b", "^[");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs `body` after the real rendered helper block. */
function runInTerminal(body: string): Promise<string> {
  return runBashInTerminal(`set -euo pipefail\n${helperBlock()}\n${body}\n`);
}

const ALL_CLIENTS = [
  "claude-code",
  "codex",
  "copilot-cli",
  "cursor",
  "opencode",
  "kilo",
] as const;

describe("renderSetupScript", () => {
  test.each([
    { clientId: "claude-code" as const, binary: "claude", mode: "-p" },
    { clientId: "codex" as const, binary: "codex", mode: "exec" },
  ])(
    "$clientId: installed and reinstalled wrappers preserve PATH resolution, arguments and exit status",
    async ({ clientId, binary, mode }) => {
      const root = await mkdtemp(path.join(tmpdir(), "archestra-installer-"));
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      const alternateBin = path.join(root, "alternate-bin");
      const scriptPath = path.join(root, "setup.sh");
      const callsPath = path.join(root, "calls.jsonl");
      const guard = STARTUP_GUARD_INSTALL[clientId];
      const args = [
        mode,
        "two words",
        "",
        "single'quote",
        'double"quote',
        "$HOME",
        "*",
        "--flag=value",
      ];
      try {
        await Promise.all([home, bin, alternateBin].map((dir) => mkdir(dir)));
        for (const directory of [bin, alternateBin]) {
          const executable = path.join(directory, binary);
          await writeFile(
            executable,
            `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.ARCHESTRA_TEST_COMMAND_LOG, JSON.stringify({ executable: process.argv[1], args }) + "\\n");
if (args[0] === "sandbox" || (args[0] === "help" && args[1] === "sandbox")) process.exit(0);
if (args[0] === "debug") {
  process.stdout.write(JSON.stringify({models:[{slug:'one',tool_mode:'code_mode_only',supports_search_tool:true},{slug:'two',tool_mode:null}]}));
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "add") {
  const home = process.env.CODEX_HOME || require("node:path").join(process.env.HOME, ".codex");
  const file = require("node:path").join(home, "config.toml");
  const header = "[mcp_servers." + args[2] + "]";
  fs.mkdirSync(home, { recursive: true });
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (!current.split(/\\r?\\n/).includes(header)) {
    fs.appendFileSync(file, (current.endsWith("\\n") || current === "" ? "" : "\\n") + header + "\\nurl = " + JSON.stringify(args[4] || "") + "\\n");
  }
}
process.exit(args[0] === "mcp" ? 0 : 23);
`,
          );
          await chmod(executable, 0o755);
        }
        await writeFile(
          path.join(bin, "curl"),
          `#!/bin/sh
printf '%s\\n' '{"health":true}' >> "$ARCHESTRA_TEST_COMMAND_LOG"
printf '%s' '{"mcp":"ok","llm":"ok"}'
`,
        );
        await chmod(path.join(bin, "curl"), 0o755);
        const sentinel = "export ARCHESTRA_TEST_PROFILE_PRESERVED=1\n";
        await writeFile(path.join(home, ".bashrc"), sentinel);
        await writeFile(path.join(home, ".zshrc"), sentinel);
        await writeFile(
          scriptPath,
          renderSetupScript({
            ...fullContext(clientId, "linux"),
            proxy: null,
            skills: null,
          }),
        );
        const env = {
          HOME: home,
          CODEX_HOME: path.join(home, "custom codex"),
          SHELL: "/bin/bash",
          PATH: `${bin}:${process.env.PATH}`,
          ARCHESTRA_TEST_COMMAND_LOG: callsPath,
          NO_COLOR: "1",
        };
        for (let run = 0; run < 2; run++) {
          await writeFile(callsPath, "");
          await execFileAsync(
            "bash",
            [
              "--noprofile",
              "--norc",
              "-c",
              `
source "$HOME/.bashrc"
export -f ${binary} 2>/dev/null || true
cat "$1" | bash
`,
              "installer",
              scriptPath,
            ],
            { env, cwd: home },
          );
          const setupCalls = (await readFile(callsPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(setupCalls.length).toBeGreaterThan(0);
          expect(
            setupCalls.every(
              (call) =>
                call.executable === path.join(bin, binary) &&
                (call.args[0] === "mcp" ||
                  (clientId === "codex" &&
                    (call.args[0] === "debug" ||
                      call.args[0] === "sandbox" ||
                      (call.args[0] === "help" &&
                        call.args[1] === "sandbox")))),
            ),
          ).toBe(true);
          expect(setupCalls.some((call) => call.args.includes("add"))).toBe(
            true,
          );
          expect(
            (await stat(path.join(home, guard.scriptRelpath))).mode & 0o111,
          ).not.toBe(0);
          for (const profile of [".bashrc", ".zshrc"]) {
            const contents = await readFile(path.join(home, profile), "utf8");
            expect(contents).toContain(sentinel);
            expect(contents.split(guard.markerStart)).toHaveLength(2);
          }
          for (const directory of [bin, alternateBin]) {
            await writeFile(callsPath, "");
            await expect(
              execFileAsync(
                "bash",
                [
                  "--noprofile",
                  "--norc",
                  "-c",
                  `
source "$HOME/.bashrc"
test "$ARCHESTRA_TEST_PROFILE_PRESERVED" = 1 || exit 99
${binary} "$@"
`,
                  "invoke",
                  ...args,
                ],
                {
                  env: { ...env, PATH: `${directory}:${env.PATH}` },
                  cwd: home,
                },
              ),
            ).rejects.toMatchObject({ code: 23 });
            expect(
              (await readFile(callsPath, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line)),
            ).toEqual(
              clientId === "codex"
                ? [
                    { health: true },
                    // The wrapper's own look at the gateway, which answers:
                    // `codex exec` waits for the gateway's tools.
                    { health: true },
                    {
                      executable: path.join(directory, binary),
                      args: [
                        "-c",
                        `mcp_servers.${MCP.serverName}.required=true`,
                        ...args,
                      ],
                    },
                  ]
                : [
                    { health: true },
                    { executable: path.join(directory, binary), args },
                  ],
            );
            if (clientId === "codex") {
              await expect(
                readFile(
                  path.join(
                    env.CODEX_HOME,
                    "archestra-direct-model-catalog.json",
                  ),
                ),
              ).rejects.toMatchObject({ code: "ENOENT" });
            }
          }
        }
        if (clientId === "codex") {
          // The gateway is required for `codex exec` alone, and never while
          // it is unreachable or gone from config.toml: Codex would stop.
          const launched = async (launchArgs: string[]) => {
            await writeFile(callsPath, "");
            await expect(
              execFileAsync(
                "bash",
                [
                  "--noprofile",
                  "--norc",
                  "-c",
                  `source "$HOME/.bashrc"\n${binary} "$@"`,
                  "invoke",
                  ...launchArgs,
                ],
                { env, cwd: home },
              ),
            ).rejects.toMatchObject({ code: 23 });
            return (await readFile(callsPath, "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line))
              .filter((call) => call.executable)
              .map((call) => call.args);
          };
          expect(await launched(["hello"])).toEqual([["hello"]]);
          expect(await launched(["--", "exec"])).toEqual([["--", "exec"]]);
          const configPath = path.join(env.CODEX_HOME, "config.toml");
          const config = await readFile(configPath, "utf8");
          await writeFile(configPath, "");
          expect(await launched(["exec", "hi"])).toEqual([["exec", "hi"]]);
          await writeFile(configPath, config);
          await writeFile(path.join(bin, "curl"), "#!/bin/sh\nexit 7\n");
          expect(await launched(["exec", "hi"])).toEqual([["exec", "hi"]]);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  for (const clientId of ALL_CLIENTS) {
    test(`${clientId}: full script is valid bash with no placeholders`, async () => {
      const script = renderSetupScript(fullContext(clientId));

      await expectValidBash(script);
      expect(script).toContain("set -euo pipefail");
      // Every heredoc must use a quoted delimiter: unquoted heredocs expand
      // $(...) in embedded data (URLs derive from user-supplied baseUrl).
      expect(script).not.toMatch(/<<[ \t]*ARCHESTRA/);
      // No leftover template placeholders.
      // Copilot's embedded helper contains a runtime fallback for missing keys;
      // its executed output is checked in copilot-provider-config.unit.test.ts.
      if (clientId !== "copilot-cli")
        expect(script).not.toMatch(/<your-[a-z-]+>/);
      expect(script).not.toContain("archestra_TOKEN");
      // Secrets are injected.
      expect(script).toContain(PROXY.virtualKey);
      expect(script).toContain(SKILLS.cloneUrl);
      expect(script).toContain(SKILLS.marketplaceName);
    });

    test(`${clientId}: client CLIs never drive the terminal directly`, () => {
      const script = renderSetupScript(fullContext(clientId));
      // A client CLI renders a full-screen TUI when its stdout is a tty: it
      // probes the terminal (replies echo in as "rgb:1e1e/1e1e/1e1e" / "^[[?1;2c")
      // and positions text with absolute cursor moves that assume it owns the
      // screen, cascading every line to the right under `curl | bash`. Every
      // invocation must go through `cli`, which detaches stdout from the tty.
      // The ending's text shows commands for the person to type; it is
      // printed, never run.
      const bareInvocations = script
        .replace(/<<'ARCHESTRA_NEXT'\n[\s\S]*?\nARCHESTRA_NEXT/g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) =>
          /^(?:if\s+!\s+|!\s+)?(?:claude|codex|copilot)\s/.test(line),
        );
      expect(bareInvocations).toEqual([]);
    });

    test(`${clientId}: sections are omitted when not selected`, async () => {
      const script = renderSetupScript({
        clientId,
        platform: "macos",
        appName: "Archestra",
        mcp: MCP,
        proxy: null,
        skills: null,
      });

      await expectValidBash(script);
      expect(script).toContain(MCP.url);
      expect(script).not.toContain(PROXY.virtualKey);
      expect(script).not.toContain("marketplace");
    });
  }

  test("plugin-only marketplaces install each plugin per client", async () => {
    const pluginRef = "plugin-session-attribution-12345678@acme-skills";
    const context = (
      clientId: SetupScriptContext["clientId"],
    ): SetupScriptContext => ({
      clientId,
      platform: "linux",
      appName: "Archestra",
      mcp: null,
      proxy: null,
      skills: {
        ...SKILLS,
        hasSkills: false,
        pluginNames: ["plugin-session-attribution-12345678"],
      },
    });

    const claude = renderSetupScript(context("claude-code"));
    await expectValidBash(claude);
    expect(claude).toContain(`cli claude plugin install '${pluginRef}'`);
    expect(claude).not.toContain(
      "cli claude plugin install 'acme-skills@acme-skills'",
    );
    expect(claude).toContain("Sets up:    Plugins");
    expect(claude).toContain("1 plugin is installed");
    expect(claude).toContain("Plugins marketplace (acme-skills)");
    expect(claude).not.toContain("The shared skills are installed");

    const codex = renderSetupScript(context("codex"));
    await expectValidBash(codex);
    expect(codex).toContain(`cli codex plugin add '${pluginRef}'`);
    expect(codex).toContain("approve each new hook");

    const copilot = renderSetupScript(context("copilot-cli"));
    await expectValidBash(copilot);
    expect(copilot).toContain(`cli copilot plugin install '${pluginRef}'`);

    const cursor = renderSetupScript(context("cursor"));
    await expectValidBash(cursor);
    expect(cursor).toContain("plugin-session-attribution-12345678");
    expect(cursor).not.toContain("cli cursor");
  });

  test("Windows plugin-only marketplaces install and refresh supported clients", () => {
    const pluginName = "plugin-windows-terminal-hooks-12345678";
    const pluginRef = `${pluginName}@acme-skills`;
    const context = (
      clientId: SetupScriptContext["clientId"],
    ): SetupScriptContext => ({
      clientId,
      platform: "windows",
      appName: "Archestra",
      mcp: null,
      proxy: null,
      skills: {
        ...SKILLS,
        hasSkills: false,
        pluginNames: [pluginName],
      },
    });

    const claude = renderSetupScript(context("claude-code"));
    expect(claude).toContain(`claude plugin install '${pluginRef}'`);
    expect(claude).toContain(
      "plugin marketplace update $ArchRefreshMarketplace",
    );
    expect(claude).toContain("plugin update -y");
    expect(claude).toContain("'Application', 'ExternalScript'");
    expect(claude).toContain("Sets up:    Plugins");
    expect(claude).toContain("1 plugin is installed");
    expect(claude).toContain("Plugins marketplace (acme-skills)");
    expect(claude).not.toContain("The shared skills are installed");
    expect(claude).not.toContain("on the Skills page");

    const codex = renderSetupScript(context("codex"));
    expect(codex).toContain(`codex plugin add '${pluginRef}'`);
    expect(codex).toContain(
      "plugin marketplace upgrade $ArchRefreshMarketplace",
    );
    expect(codex).toContain("plugin remove ($archPlugin + '@'");

    const copilot = renderSetupScript(context("copilot-cli"));
    expect(copilot).toContain(`copilot plugin install '${pluginRef}'`);
    expect(copilot).toContain(
      "plugin marketplace update $ArchRefreshMarketplace",
    );
    expect(copilot).toContain("plugin update ($archPlugin + '@'");

    const cursor = renderSetupScript(context("cursor"));
    expect(cursor).toContain(pluginName);
    expect(cursor).toContain("Customize -> Plugins");
  });

  test("refreshes installed marketplace plugins after interactive sessions, never before startup", () => {
    const claude = renderSetupScript({
      ...fullContext("claude-code"),
      skills: {
        ...SKILLS,
        hasSkills: true,
        pluginNames: ["plugin-session-attribution-12345678"],
      },
    });
    const launchAt = claude.indexOf('command claude "$@"');
    const refreshAt = claude.indexOf(
      'archestra_refresh_claude_marketplace "$@"',
    );
    expect(refreshAt).toBeGreaterThan(launchAt);
    expect(claude).toContain(
      'command claude plugin marketplace update "$arch_refresh_marketplace"',
    );
    expect(claude).toContain(
      'command claude plugin update -y "$arch_plugin@$arch_refresh_marketplace"',
    );
    expect(claude).toContain('case "$archestra_arg" in -p|--print) return 0');
    expect(claude).toContain('" -lt 86400 ] && return 0');

    const codex = renderSetupScript({
      ...fullContext("codex"),
      skills: {
        ...SKILLS,
        hasSkills: false,
        pluginNames: ["plugin-session-attribution-12345678"],
      },
    });
    expect(codex).toContain(
      'command codex plugin marketplace upgrade "$arch_refresh_marketplace"',
    );
    const removeAt = codex.indexOf(
      'command codex plugin remove "$arch_plugin@$arch_refresh_marketplace"',
    );
    const addAt = codex.indexOf(
      'command codex plugin add "$arch_plugin@$arch_refresh_marketplace"',
    );
    expect(addAt).toBeGreaterThan(removeAt);
  });

  test("bash: `cli` detaches a command's stdout from the terminal", async () => {
    // Control + subject in one run. At script level stdout is a real tty (the
    // pty harness is faithful), so the control prints TTY-AT-SCRIPT. Through
    // `cli` the same probe sees a pipe, so it prints PIPE-VIA-CLI — that non-tty
    // stdout is what stops a client CLI probing the terminal or positioning text
    // with absolute cursor moves. `cat` reads stdin and gets EOF from /dev/null,
    // so the download pipe ("FROM-THE-CURL-PIPE") is never read as input.
    const probe = `[ -t 1 ] && echo TTY-AT-SCRIPT
cli sh -c '[ -t 1 ] && echo TTY-VIA-CLI || echo PIPE-VIA-CLI; cat'`;
    const out = await runInTerminal(probe);
    expect(out).toContain("TTY-AT-SCRIPT");
    expect(out).toContain("PIPE-VIA-CLI");
    expect(out).not.toContain("TTY-VIA-CLI");
    expect(out).not.toContain("FROM-THE-CURL-PIPE");
  });

  test("bash: `cli` leaks no terminal probe replies into the output", async () => {
    // Model a client CLI faithfully: it probes the terminal only when stdout is
    // a tty. Run bare (stdout = tty) it fires the probe and the harness's reply
    // echoes in as stray "rgb:1e1e/1e1e/1e1e" / "^[[?1;2c" text — the reported
    // bug. Through `cli` (stdout = pipe) the tty check fails, so nothing probes
    // and nothing leaks.
    const probe = `if [ -t 1 ]; then printf '\\033]11;?\\033[c'; fi; sleep 0.5`;

    const bare = await runInTerminal(`sh -c ${JSON.stringify(probe)}`);
    expect(bare).toContain("1e1e/1e1e/1e1e"); // harness answers, bare leaks

    const wrapped = await runInTerminal(`cli sh -c ${JSON.stringify(probe)}`);
    expect(wrapped).not.toContain("1e1e/1e1e/1e1e");
    expect(wrapped).not.toContain("^[[?1;2c");
  });

  test("bash: `cli` surfaces the command's failure through pipefail", async () => {
    // `cli` pipes stdout through cat; without `set -o pipefail` the pipeline
    // would mask a CLI failure behind cat's success, so `if ! cli ...` guards
    // (e.g. the skills-install fallback) would never fire.
    const out = await runInTerminal(
      `if ! cli sh -c 'exit 7'; then echo FAILURE-SEEN; fi`,
    );
    expect(out).toContain("FAILURE-SEEN");
  });

  test("bash: the script leaves the terminal's line discipline sane", async () => {
    // Regression: a CLI that grabbed the terminal (raw mode) leaves newline
    // translation (onlcr) off, so every line staircases to the right — including
    // a plain banner printed before any CLI runs. The helper block guards both
    // ends: it resets the terminal on entry (healing a terminal a *previous* run
    // wedged) and, via an EXIT trap, restores it on exit (so a CLI that wedges it
    // *mid-run* never leaves it broken for the next command).
    const state = (label: string) =>
      `printf '${label}:'; stty -a </dev/tty | grep -o -- '-\\?onlcr' | head -1`;

    // Sanity: the harness really can wedge the terminal (nothing heals it here).
    const wedged = await runBashInTerminal(
      `stty -onlcr </dev/tty\n${state("BARE")}\n`,
    );
    expect(wedged).toContain("BARE:-onlcr");

    // Start wedged (inherited). Inside a subshell running the helper block, entry
    // reset should have healed it (ENTRY); then re-wedge to mimic a CLI grabbing
    // the terminal mid-run; after the subshell exits its trap should heal it
    // again (AFTER). Both points must read `onlcr`, isolating the two guards.
    const helpers = helperBlock();
    const out = await runBashInTerminal(
      `stty -onlcr </dev/tty\n(\nset -euo pipefail\n${helpers}\n${state("ENTRY")}\nstty -onlcr </dev/tty\n)\n${state("AFTER")}\n`,
    );
    expect(out).toContain("ENTRY:onlcr"); // entry reset healed the inherited wedge
    expect(out).toContain("AFTER:onlcr"); // exit trap healed the mid-run wedge
  });

  test("claude-code: registers gateway idempotently and merges settings.json", () => {
    const script = renderSetupScript(fullContext("claude-code"));
    // The terminal is reset on entry and on exit so a raw-mode-wedged terminal
    // is healed and never handed back broken.
    expect(script).toContain("stty sane </dev/tty");
    expect(script).toContain(
      "trap 'stty sane </dev/tty 2>/dev/null || true' EXIT",
    );
    // Client CLIs run detached from the tty so they print plain linear text.
    expect(script).toContain('cli() { "$@" </dev/null 2>&1 | cat; }');
    // Remove per-scope: a scopeless `claude mcp remove` errors ("exists in
    // multiple scopes") when both a local and user entry exist, which would
    // abort the script under `set -euo pipefail`. Add at user scope so the
    // gateway is visible from every directory, not just where connect ran.
    expect(script).toContain(
      "cli claude mcp remove --scope local 'prod_gateway' >/dev/null 2>&1 || true",
    );
    expect(script).toContain(
      "cli claude mcp remove --scope user 'prod_gateway' >/dev/null 2>&1 || true",
    );
    expect(script).toContain(
      `cli claude mcp add --scope user --transport http 'prod_gateway' '${MCP.url}'`,
    );
    expect(script).toContain("ANTHROPIC_BASE_URL");
    expect(script).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(script).toContain(
      `cli_redacted claude plugin marketplace add --scope user '${SKILLS.cloneUrl}'`,
    );
    // The skill plugin is installed by the script, not via a manual browse step.
    expect(script).toContain(
      `cli claude plugin install '${SKILLS.marketplaceName}@${SKILLS.marketplaceName}'`,
    );
    expect(script).not.toContain("marketplace browse");
    // python3 fallback prints a manual snippet rather than failing.
    expect(script).toContain("python3 not found");
    // The ending names the exact sign-in command and server.
    expect(script).toContain(`claude mcp login ${MCP.serverName}`);
  });

  test("claude-code: skips re-registration on matching normalized marketplace sources", async () => {
    const result = await runClaudeMarketplaceRegistration({ runs: 2 });

    expect(result.commands).toEqual([
      `plugin install ${AUTHENTICATED_SKILLS.marketplaceName}@${AUTHENTICATED_SKILLS.marketplaceName}`,
      `plugin install ${AUTHENTICATED_SKILLS.marketplaceName}@${AUTHENTICATED_SKILLS.marketplaceName}`,
    ]);
    expect(result.settings).toMatchObject({
      unrelatedSetting: { keep: true },
      extraKnownMarketplaces: {
        "other-marketplace": {
          source: { source: "git", url: "https://example.com/other.git" },
        },
        [AUTHENTICATED_SKILLS.marketplaceName]: {
          source: {
            source: "git",
            url: "http://stack2.localhost9002/skills/marketplace.git",
            headers: {
              Authorization: `Basic ${Buffer.from("token:archestra_mkt_test").toString("base64")}`,
            },
          },
        },
      },
    });
    expect(result.guardExists).toBe(true);
  });

  test("claude-code: enables marketplace auto-update so shipped skill revisions reach the client", async () => {
    const added = await runClaudeMarketplaceRegistration({
      initialSource: "missing",
    });
    const existing = await runClaudeMarketplaceRegistration();

    for (const result of [added, existing]) {
      expect(result.settings).toMatchObject({
        unrelatedSetting: { keep: true },
        extraKnownMarketplaces: {
          [AUTHENTICATED_SKILLS.marketplaceName]: { autoUpdate: true },
        },
      });
      const marketplaces = result.settings.extraKnownMarketplaces as Record<
        string,
        Record<string, unknown>
      >;
      expect(marketplaces["other-marketplace"]).not.toHaveProperty(
        "autoUpdate",
      );
    }
  });

  test("claude-code: keeps a user's explicit marketplace auto-update choice", async () => {
    const result = await runClaudeMarketplaceRegistration({
      initialAutoUpdate: false,
      runs: 2,
    });

    expect(result.settings).toMatchObject({
      extraKnownMarketplaces: {
        [AUTHENTICATED_SKILLS.marketplaceName]: { autoUpdate: false },
      },
    });
  });

  test("claude-code: replaces only a changed user marketplace source before installing skills", async () => {
    const result = await runClaudeMarketplaceRegistration({
      initialSource: "changed",
    });

    expect(result.commands).toEqual([
      `plugin marketplace remove --scope user ${AUTHENTICATED_SKILLS.marketplaceName}`,
      `plugin marketplace add --scope user ${AUTHENTICATED_SKILLS.cloneUrl}`,
      `plugin install ${AUTHENTICATED_SKILLS.marketplaceName}@${AUTHENTICATED_SKILLS.marketplaceName}`,
    ]);
    expect(result.settings).toMatchObject({
      unrelatedSetting: { keep: true },
      extraKnownMarketplaces: {
        "other-marketplace": {
          source: { source: "git", url: "https://example.com/other.git" },
        },
        [AUTHENTICATED_SKILLS.marketplaceName]: {
          source: {
            headers: {
              Authorization: `Basic ${Buffer.from("token:archestra_mkt_test").toString("base64")}`,
            },
          },
        },
      },
    });
  });

  test("claude-code: stops before installing skills when marketplace registration fails", async () => {
    try {
      await runClaudeMarketplaceRegistration({
        addFailure: true,
        initialSource: "missing",
      });
      throw new Error("expected marketplace registration to fail");
    } catch (error) {
      const result = error as {
        code?: number;
        stderr?: string;
        stdout?: string;
      };
      expect(result.code).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "Shared skills were not installed.",
      );
      expect(`${result.stdout}${result.stderr}`).not.toContain("INSTALL_RAN");
    }
  });

  test("copilot-cli: points an earlier marketplace registration at this setup's credential", async () => {
    // `copilot plugin marketplace add` refuses a name Copilot already holds,
    // so a re-run used to keep the earlier setup's credential and every
    // marketplace refresh failed once that credential stopped working.
    const result = await runCopilotMarketplaceRegistration({
      initialSource: "stale",
    });

    expect(result.commands).toEqual([
      `plugin marketplace update ${AUTHENTICATED_SKILLS.marketplaceName}`,
    ]);
    expect(result.settings).toEqual({
      model: "archestra/gpt-6.1-sol",
      extraKnownMarketplaces: {
        "other-marketplace": {
          source: { source: "git", url: "https://example.com/other.git" },
        },
        [AUTHENTICATED_SKILLS.marketplaceName]: {
          source: { source: "git", url: AUTHENTICATED_SKILLS.cloneUrl },
        },
      },
    });
    expect(result.output).toContain(
      `Pointed the "${AUTHENTICATED_SKILLS.marketplaceName}" marketplace at this setup's source`,
    );
    expect(result.output).not.toContain("archestra_mkt_");
  });

  test.each([
    ["current", []],
    ["missing", [`plugin marketplace add ${AUTHENTICATED_SKILLS.cloneUrl}`]],
  ] as const)(
    "copilot-cli: a %s marketplace registration ends on this setup's source",
    async (initialSource, commands) => {
      const result = await runCopilotMarketplaceRegistration({ initialSource });

      expect(result.commands).toEqual(commands);
      expect(result.settings).toMatchObject({
        extraKnownMarketplaces: {
          [AUTHENTICATED_SKILLS.marketplaceName]: {
            source: { source: "git", url: AUTHENTICATED_SKILLS.cloneUrl },
          },
        },
      });
      expect(result.output).not.toContain(
        "Marketplace may already be registered",
      );
    },
  );

  test.each([
    ["macos", [], 'Marketplace "acme-skills" registered'],
    ["windows", [], 'Marketplace "acme-skills" registered'],
    ["macos", ["acme-plugin"], 'Installed from "acme-skills"'],
  ] as const)(
    "copilot-cli on %s with plugins %j says what setup did with the marketplace",
    (platform, pluginNames, detail) => {
      // Copilot installs only the plugins setup names; the shared skills are
      // added from its marketplace browser, as the closing note says.
      const script = renderSetupScript({
        ...fullContext("copilot-cli", platform),
        skills: { ...AUTHENTICATED_SKILLS, pluginNames: [...pluginNames] },
      });
      expect(script).toContain(detail);
      expect(script).not.toContain(
        pluginNames.length === 0
          ? 'Installed from "acme-skills"'
          : 'Marketplace "acme-skills" registered',
      );
    },
  );

  test("copilot-cli on Windows points an earlier marketplace registration at this setup's source", () => {
    const script = renderSetupScript({
      ...fullContext("copilot-cli", "windows"),
      skills: AUTHENTICATED_SKILLS,
    });
    expect(script).toContain(
      `$env:ARCHESTRA_MARKETPLACE_URL = '${AUTHENTICATED_SKILLS.cloneUrl}'`,
    );
    expect(script).toContain(
      "} elseif ($archMarketplaceState -eq 'updated') {",
    );
    expect(script).toContain(
      `Invoke-ArchRedacted { copilot plugin marketplace update '${AUTHENTICATED_SKILLS.marketplaceName}' }`,
    );
    expect(script).toContain(
      `Invoke-ArchRedacted { copilot plugin marketplace add '${AUTHENTICATED_SKILLS.cloneUrl}' }`,
    );
    // The credential reaches the helper through the environment only.
    expect(script).toContain(
      "Remove-Item Env:ARCHESTRA_MARKETPLACE_NAME, Env:ARCHESTRA_MARKETPLACE_URL",
    );
  });

  test("claude-code: installs the startup guard and wraps claude in the shell profiles", () => {
    const script = renderSetupScript(fullContext("claude-code"));
    // The guard file is written and made executable…
    expect(script).toContain(
      'cat > "$HOME/.archestra/claude-startup-guard.sh"',
    );
    expect(script).toContain(
      'chmod +x "$HOME/.archestra/claude-startup-guard.sh"',
    );
    // …and the profile hook is marker-delimited so re-runs never duplicate it.
    expect(script).toContain("# >>> archestra claude guard >>>");
    expect(script).toContain("# <<< archestra claude guard <<<");
    expect(script).toContain('command claude "$@"');
    // The guard probes every configured remote, in pre-loader order.
    expect(script).toContain("LLM proxy (Anthropic)");
    expect(script).toContain(`MCP gateway (${MCP.serverName})`);
    expect(script).toContain(`Skills marketplace (${SKILLS.marketplaceName})`);
    expect(script).toContain("ARCHESTRA_CLAUDE_GUARD");
    // The single health URL is derived from the connect-wired data-plane
    // URLs, so the guard can tell a resource the platform reports down
    // (prompt immediately) from an unreachable platform (retry ladder).
    expect(script).toContain(
      "https://archestra.example.com/v1/health?mcp=prod-gateway",
    );
  });

  test("codex and copilot each install their own startup guard wrapping their own binary", () => {
    const codex = renderSetupScript(fullContext("codex"));
    expect(codex).toContain('cat > "$HOME/.archestra/codex-startup-guard.sh"');
    expect(codex).toContain("# >>> archestra codex guard >>>");
    expect(codex).toContain('command codex "$@"');
    expect(codex).toContain("ARCHESTRA_CODEX_GUARD");
    // never the wrong client's guard
    expect(codex).not.toContain("claude-startup-guard");

    const copilot = renderSetupScript(fullContext("copilot-cli"));
    expect(copilot).toContain(
      'cat > "$HOME/.archestra/copilot-startup-guard.sh"',
    );
    expect(copilot).toContain("# >>> archestra copilot guard >>>");
    expect(copilot).toContain('command copilot "$@"');
    expect(copilot).toContain("ARCHESTRA_COPILOT_GUARD");
    expect(copilot).not.toContain("claude-startup-guard");
  });

  test("re-connect unshadows the wrapper (non-destructively) before the CLI runs, then reinstalls at the end", () => {
    for (const { clientId, binary, unshadowMarker } of [
      {
        clientId: "claude-code" as const,
        binary: "claude",
        unshadowMarker: "unset -f claude",
      },
      {
        clientId: "codex" as const,
        binary: "codex",
        unshadowMarker: "unset -f codex",
      },
      {
        clientId: "copilot-cli" as const,
        binary: "copilot",
        unshadowMarker: "unset -f copilot",
      },
    ]) {
      const script = renderSetupScript(fullContext(clientId));
      const unshadowAt = script.indexOf(unshadowMarker);
      const firstCliAt = script.indexOf(`cli ${binary} `);
      // the guard install writes the fresh guard file at the end
      const installAt = script.indexOf(
        `cat > "$HOME/.archestra/${binary === "copilot" ? "copilot" : binary === "codex" ? "codex" : "claude"}-startup-guard.sh"`,
      );
      expect(unshadowAt).toBeGreaterThan(-1);
      // unshadow runs before the first client-CLI command (no old guard splash)…
      expect(unshadowAt).toBeLessThan(firstCliAt);
      // …and before the fresh guard is (re)installed at the end (delivers updates)
      expect(unshadowAt).toBeLessThan(installAt);
      // …but it is the ONLY guard-directed action before the CLI runs: it must not
      // delete the installed guard, so a connect step failing under `set -e`
      // between here and the install can never strand the user with no guard.
      const preConnect = script.slice(0, firstCliAt);
      expect(preConnect).not.toContain(
        `rm -f "$HOME/.archestra/${binary}-startup-guard.sh"`,
      );
      expect(preConnect).not.toContain(`> "$profile.archestra-tmp"`);
    }
  });

  test("cursor (a GUI IDE) never gets a startup guard", () => {
    expect(renderSetupScript(fullContext("cursor"))).not.toContain(
      "startup-guard",
    );
    expect(renderSetupScript(fullContext("cursor", "windows"))).not.toContain(
      "startup-guard",
    );
  });

  test("codex and copilot get a PowerShell startup guard too (Windows parity)", () => {
    for (const { clientId, binary, disableEnvVar } of [
      {
        clientId: "codex" as const,
        binary: "codex",
        disableEnvVar: "ARCHESTRA_CODEX_GUARD",
      },
      {
        clientId: "copilot-cli" as const,
        binary: "copilot",
        disableEnvVar: "ARCHESTRA_COPILOT_GUARD",
      },
    ]) {
      const script = renderSetupScript(fullContext(clientId, "windows"));
      // the guard .ps1 is written and the client's own wrapper hooked
      expect(script).toContain(`${binary}-startup-guard.ps1`);
      expect(script).toContain(`function ${binary} {`);
      expect(script).toContain(`if ($env:${disableEnvVar} -eq '0') { return }`);
      expect(script).not.toContain("exit 0");
      // unshadow runs before the CLI, install (with in-session arming) after
      const unshadowAt = script.indexOf(
        `Remove-Item Function:${binary} -ErrorAction SilentlyContinue`,
      );
      const firstCliAt = script.indexOf(`${binary} mcp `);
      const installAt = script.indexOf("Invoke-Expression $archGuardBlock");
      expect(unshadowAt).toBeGreaterThan(-1);
      expect(unshadowAt).toBeLessThan(firstCliAt);
      expect(unshadowAt).toBeLessThan(installAt);
    }
  });

  test("claude-code (windows): the ending carries the same sign-in command", () => {
    const script = renderSetupScript(fullContext("claude-code", "windows"));
    expect(script).toContain(`claude mcp login ${MCP.serverName}`);
  });

  test.each(["macos", "windows"] as const)(
    "opencode (%s): the ending offers sign-in and a launch command",
    (platform) => {
      const script = renderSetupScript(fullContext("opencode", platform));
      expect(script).toContain(`opencode mcp auth ${MCP.serverName}`);
      expect(script).toContain(`opencode --prompt '${STARTER_PROMPT}'`);
      expect(script).toContain("If OpenCode is already open, close it first");
      // No instructions addressed to an agent.
      expect(script).not.toContain("relay the URL");
      expect(script).not.toContain("tell the user");
    },
  );

  test("opencode: rerunning setup preserves a connected gateway and LLM proxy without requiring OAuth again", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "opencode-rerun-"));
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    const scriptPath = path.join(root, "setup.sh");
    const configPath = path.join(home, ".config", "opencode", "opencode.json");
    const pluginPath = path.join(
      home,
      ".config",
      "opencode",
      "plugins",
      "archestra-llm-proxy.js",
    );
    const commandLog = path.join(root, "opencode-commands.log");
    try {
      await mkdir(home);
      await mkdir(bin);
      await writeFile(
        path.join(bin, "opencode"),
        `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_OPENCODE_LOG"
case "$1 $2" in
  "mcp list")
    if [ -f "$HOME/oauth-connected" ]; then
      printf '✓ prod_gateway connected (OAuth)\n'
    else
      printf '⚠ prod_gateway needs authentication\n'
    fi
    ;;
  "debug config") cat "$HOME/.config/opencode/opencode.json" ;;
  *) exit 1 ;;
esac
`,
      );
      await chmod(path.join(bin, "opencode"), 0o755);
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("opencode", "linux"),
          proxy: OPENAI_PASSTHROUGH_PROXY,
          skills: null,
        }),
      );
      const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".local", "share"),
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_OPENCODE_LOG: commandLog,
      };

      const first = await execFileAsync("bash", [scriptPath], {
        cwd: root,
        env,
      });
      expect(first.stdout).toContain("prod_gateway needs authentication");
      const originalConfig = await readFile(configPath, "utf8");
      const originalPlugin = await readFile(pluginPath, "utf8");

      await writeFile(path.join(home, "oauth-connected"), "");
      const second = await execFileAsync("bash", [scriptPath], {
        cwd: root,
        env,
      });
      expect(second.stdout).toContain("prod_gateway connected (OAuth)");
      expect(second.stdout).toContain("OpenCode is connected to Archestra.");
      expect(second.stdout).not.toContain(
        "Run `opencode mcp auth prod_gateway` now",
      );
      expect(await readFile(configPath, "utf8")).toBe(originalConfig);
      expect(await readFile(pluginPath, "utf8")).toBe(originalPlugin);
      expect((await readFile(commandLog, "utf8")).split("\n")).not.toContain(
        "mcp auth prod_gateway",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(["macos", "windows"] as const)(
    "opencode (%s): preserves provider/model ids and routes native providers",
    (platform) => {
      const script = renderSetupScript({
        ...fullContext("opencode", platform),
        proxy: OPENAI_PASSTHROUGH_PROXY,
      });

      expect(script).not.toContain(".opencode/opencode.json");
      expect(script).toContain(EXTERNAL_AGENT_ID_HEADER);
      expect(script).toContain(OPENCODE_CLIENT_ID);
      expect(script).toContain("/v1/anthropic/v1");
      expect(script).toContain("/v1/gemini/v1beta");
      expect(script).toContain("moonshotai");
      expect(script).toContain("kimi-code-plan-global");
      expect(script).toContain("/v1/kimi-code");
      expect(script).toContain("enabled_providers");
      expect(script).toContain("archestra-llm-proxy.js");
      expect(script).toContain("opencode-routing-plugin-state.json");
      expect(script).not.toContain('cfg["model"]');
      expect(script).not.toContain("Set-ArchProp $archCfg 'model'");
    },
  );

  test.each(["linux", "windows"] as const)(
    "opencode (%s): reconnecting a Kimi key clears the model an older connection pinned",
    (platform) => {
      const script = renderSetupScript({
        ...fullContext("opencode", platform),
        proxy: {
          ...OPENAI_PASSTHROUGH_PROXY,
          provider: "kimi",
          providerLabel: "Moonshot (Kimi)",
          url: "https://archestra.example.com/v1/kimi",
        },
      });

      // Older connections pinned the Kimi default of their time; a later
      // default must not stop the cleanup from recognizing that pin.
      expect(script).toContain("moonshotai/kimi-k2-0711-preview");
      expect(script).not.toContain(
        `moonshotai/${PROVIDER_MODEL_TIERS.kimi.normal}`,
      );
    },
  );

  test.each([
    ["opencode v2.0.25", 'id: "archestra.llm-proxy"'],
    ["1.18.30", "export const ArchestraLlmProxy"],
    ["", "export const ArchestraLlmProxy"],
  ])(
    "opencode setup installs the routing plugin for the reported version (%j)",
    async (version, expected) => {
      const script = renderSetupScript({
        ...fullContext("opencode", "linux"),
        proxy: OPENAI_PASSTHROUGH_PROXY,
      });
      const detectStart = script.indexOf("ARCHESTRA_OPENCODE_MAJOR=");
      const detectEnd = script.indexOf(
        "ARCHESTRA_OPENCODE_MAJOR=1",
        detectStart + 1,
      );
      const pluginStart = script.indexOf("ARCHESTRA_OC_PLUGIN=");
      const pluginEnd = script.indexOf(
        'ok "Installed the OpenCode LLM proxy routing guard"',
      );
      expect(detectStart).toBeGreaterThan(-1);
      expect(detectEnd).toBeGreaterThan(detectStart);
      expect(pluginStart).toBeGreaterThan(detectEnd);
      expect(pluginEnd).toBeGreaterThan(pluginStart);

      const root = await mkdtemp(path.join(tmpdir(), "opencode-version-"));
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      try {
        await mkdir(home);
        await mkdir(bin);
        await writeFile(
          path.join(bin, "opencode"),
          `#!/usr/bin/env bash
[ "$1" = "--version" ] && [ -n "$FAKE_OPENCODE_VERSION" ] && printf '%s\\n' "$FAKE_OPENCODE_VERSION" && exit 0
exit 1
`,
        );
        await chmod(path.join(bin, "opencode"), 0o755);
        const block = path.join(root, "plugin.sh");
        await writeFile(
          block,
          `set -euo pipefail
err() { :; }
ok() { :; }
ARCHESTRA_OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
${script.slice(detectStart, detectEnd + "ARCHESTRA_OPENCODE_MAJOR=1".length)}
${script.slice(pluginStart, pluginEnd)}
`,
        );
        await execFileAsync("bash", [block], {
          env: {
            ...process.env,
            HOME: home,
            PATH: `${bin}:${process.env.PATH}`,
            FAKE_OPENCODE_VERSION: version,
          },
        });
        const plugin = await readFile(
          path.join(
            home,
            ".config",
            "opencode",
            "plugins",
            "archestra-llm-proxy.js",
          ),
          "utf8",
        );
        expect(plugin).toContain(expected);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each(["macos", "windows"] as const)(
    "kilo (%s): sets up Kilo Code in its own folders and never touches OpenCode's",
    (platform) => {
      const script = renderSetupScript({
        ...fullContext("kilo", platform),
        proxy: OPENAI_PASSTHROUGH_PROXY,
        runtimeHandoffInstructions: "Hand runtime work to Archestra.",
      });

      expect(script).toContain("kilo.json");
      expect(script).toContain("kilo-routing-plugin-state.json");
      expect(script).toContain("archestra-llm-proxy.js");
      expect(script).toContain(KILO_CLIENT_ID);
      expect(script).toContain("ARCHESTRA_KILO_GUARD");
      expect(script).toContain("KILO_CONFIG_CONTENT");
      expect(script).toContain(`kilo mcp auth ${MCP.serverName}`);
      expect(script).toContain(`kilo --prompt '${STARTER_PROMPT}'`);
      expect(script).toContain("If Kilo Code is already open, close it first");
      // The guard removes the handoff plugin it installed when it removes itself.
      expect(script).toContain(
        platform === "windows"
          ? "($GuardPath + '.prompt.md'), ($GuardPath + '.handoff.mjs')"
          : '"$GUARD_PATH.prompt.md" "$GUARD_PATH.handoff.mjs"',
      );
      for (const openCodeOnly of [
        "opencode.json",
        "opencode-routing-plugin-state",
        "opencode-connection-state",
        "OPENCODE_CONFIG_CONTENT",
        "ARCHESTRA_OPENCODE_GUARD",
        "opencode mcp",
        "opencode --",
        "/opencode/",
        "'opencode'",
      ]) {
        expect(script).not.toContain(openCodeOnly);
      }
    },
  );

  test.each([false, true])(
    "kilo: migrates a private JSONC gateway into a private managed config (existing config: %s)",
    async (existingConfig) => {
      const root = await mkdtemp(path.join(tmpdir(), "kilo-setup-"));
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      const scriptPath = path.join(root, "setup.sh");
      const commandLog = path.join(root, "kilo-commands.log");
      try {
        await mkdir(home);
        await mkdir(bin);
        const siblingPath = path.join(home, ".config/kilo/kilo.jsonc");
        await mkdir(path.dirname(siblingPath), { recursive: true });
        await writeFile(
          siblingPath,
          JSON.stringify({
            mcp: {
              my_gateway: {
                type: "remote",
                url: MCP.url,
                enabled: true,
                headers: { Authorization: "Bearer example-test-token" },
              },
            },
          }),
        );
        await chmod(siblingPath, 0o600);
        if (existingConfig) {
          const ownedPath = path.join(home, ".config/kilo/kilo.json");
          await writeFile(ownedPath, "{}");
          await chmod(ownedPath, 0o644);
        }
        // Kilo numbers its releases 7.x; OpenCode's check would read that as v2.
        await writeFile(
          path.join(bin, "kilo"),
          `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_KILO_LOG"
case "$1 $2" in
  "--version ") printf '7.8.8\n' ;;
  "mcp list") printf '⚠ prod_gateway needs authentication\n' ;;
  "debug config") cat "$HOME/.config/kilo/kilo.json" ;;
  *) exit 1 ;;
esac
`,
        );
        await chmod(path.join(bin, "kilo"), 0o755);
        await writeFile(
          scriptPath,
          renderSetupScript({
            ...fullContext("kilo", "linux"),
            proxy: OPENAI_PASSTHROUGH_PROXY,
            skills: null,
          }).replace("#!/usr/bin/env bash", "#!/usr/bin/env bash\numask 022"),
        );
        const result = await execFileAsync("bash", [scriptPath], {
          cwd: root,
          env: {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
            XDG_DATA_HOME: path.join(home, ".local", "share"),
            PATH: `${bin}:${process.env.PATH}`,
            FAKE_KILO_LOG: commandLog,
          },
        });

        expect(result.stdout).toContain("prod_gateway needs authentication");
        expect(result.stdout).toContain("Kilo Code is connected to Archestra.");
        const config = JSON.parse(
          await readFile(path.join(home, ".config/kilo/kilo.json"), "utf8"),
        );
        expect(config.$schema).toBe("https://app.kilo.ai/config.json");
        expect(config.mcp[MCP.serverName]).toEqual({
          type: "remote",
          url: MCP.url,
          headers: { Authorization: "Bearer example-test-token" },
        });
        const sibling = JSON.parse(await readFile(siblingPath, "utf8"));
        expect(sibling.mcp.my_gateway.enabled).toBe(false);
        expect(
          (await stat(path.join(home, ".config/kilo/kilo.json"))).mode & 0o777,
        ).toBe(0o600);
        expect(
          Object.entries({ ...config.mcp, ...sibling.mcp })
            .filter(
              ([, entry]) => (entry as { enabled?: boolean }).enabled !== false,
            )
            .map(([name]) => name),
        ).toEqual([MCP.serverName]);
        const plugin = await readFile(
          path.join(home, ".config/kilo/plugins/archestra-llm-proxy.js"),
          "utf8",
        );
        expect(plugin).toContain("export const ArchestraLlmProxy");
        expect(plugin).toContain('const clientDir = "kilo";');
        expect(plugin).toContain(`"${EXTERNAL_AGENT_ID_HEADER}":"kilo"`);
        await expect(
          readFile(path.join(home, ".config/opencode/opencode.json")),
        ).rejects.toThrow();
        // The script never asks Kilo its version: OpenCode 1's API is fixed.
        expect(await readFile(commandLog, "utf8")).not.toContain("--version");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each([
    {
      major: 1,
      authMode: "primary-providers" as const,
      provider: "xai" as const,
    },
    {
      major: 2,
      authMode: "primary-providers" as const,
      provider: "xai" as const,
    },
    {
      major: 1,
      authMode: "virtual-key" as const,
      provider: "anthropic" as const,
    },
    {
      major: 2,
      authMode: "virtual-key" as const,
      provider: "anthropic" as const,
    },
  ])(
    "OpenCode $major $authMode setup carries a large catalog in the plugin and writes no provider",
    async ({ major, authMode, provider }) => {
      const models = Array.from({ length: 1500 }, (_, i) => ({
        id: `accounts/example/models/coder-${i}`,
        name: `Coding model ${i}`,
        context: 200000,
        output: 8192,
      }));
      const script = renderSetupScript({
        ...fullContext("opencode", "linux"),
        proxy: {
          ...PROXY,
          authMode,
          provider,
          primaryProviders: [
            { provider, name: "Selected inference", models },
            ...(authMode === "primary-providers"
              ? [
                  {
                    provider: "openai" as const,
                    name: "My subscription",
                    models: [models[0]],
                  },
                ]
              : []),
          ],
        },
      });
      const start = script.indexOf('say "Configuring model providers');
      const end = script.indexOf("\nsay ", start + 5);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const home = await mkdtemp(
        path.join(tmpdir(), "opencode-primary-script-"),
      );
      try {
        const block = path.join(home, "install.sh");
        await writeFile(
          block,
          `set -euo pipefail
say() { :; }
ok() { :; }
err() { echo "$*" >&2; }
ARCHESTRA_OPENCODE_MAJOR=${major}
ARCHESTRA_OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
${script.slice(start, end)}
`,
        );
        await execFileAsync("bash", [block], {
          env: {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
          },
        });
        // The client's config gains no provider: the plugin filters the
        // client's own catalog from the routes and model lists it carries.
        await expect(
          readFile(path.join(home, ".config/opencode/opencode.json")),
        ).rejects.toThrow();
        const plugin = await readFile(
          path.join(home, ".config/opencode/plugins/archestra-llm-proxy.js"),
          "utf8",
        );
        const embedded = (name: string) =>
          JSON.parse(
            plugin.match(new RegExp(`const ${name} = (.*);`))?.[1] ?? "null",
          ) as Record<string, unknown>;
        const routes = embedded("catalogRoutes");
        const managed = embedded("catalogManaged") as Record<string, string[]>;
        const suffix = provider === "anthropic" ? "/v1" : "";
        expect(routes[provider]).toBe(
          `https://archestra.example.com/v1/${provider}${suffix}`,
        );
        expect(managed[provider]).toHaveLength(1500);
        expect(managed[provider][0]).toBe(models[0].id);
        expect(
          Object.keys(routes).some((id) => id.startsWith("archestra-")),
        ).toBe(false);
        if (authMode === "primary-providers") {
          expect(routes.openai).toBe("https://archestra.example.com/v1/openai");
          expect(managed.openai).toEqual([models[0].id]);
        } else {
          expect(routes).not.toHaveProperty("openai");
          expect(Object.keys(routes)).toEqual([provider]);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test("opencode provider-key merge preserves local auth options and model selection", async () => {
    const script = renderSetupScript({
      ...fullContext("opencode", "linux"),
      proxy: OPENAI_PASSTHROUGH_PROXY,
    });
    const start = script.indexOf(
      'say "Routing supported OpenCode providers through the LLM proxy"',
    );
    const end = script.indexOf("\nsay ", start + 5);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const root = await mkdtemp(path.join(tmpdir(), "opencode-routing-"));
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    const configDir = path.join(home, ".config", "opencode");
    const configPath = path.join(configDir, "opencode.json");
    const pluginPath = path.join(
      configDir,
      "plugins",
      "archestra-llm-proxy.js",
    );
    try {
      await mkdir(configDir, { recursive: true });
      await mkdir(path.dirname(pluginPath), { recursive: true });
      await mkdir(bin);
      await writeFile(pluginPath, "export const ExistingPlugin = true;\n");
      await writeFile(
        configPath,
        JSON.stringify({
          enabled_providers: ["local-provider"],
          disabled_providers: ["google", "local-provider"],
          model: "google/gemini-3.8-flash",
          provider: {
            google: {
              options: {
                apiVersion: "v1beta",
                headers: { "X-Local-Header": "kept" },
              },
            },
          },
        }),
      );
      const opencode = path.join(bin, "opencode");
      await writeFile(
        opencode,
        `#!/usr/bin/env bash
cat "$HOME/.config/opencode/opencode.json"`,
      );
      await chmod(opencode, 0o755);
      const block = path.join(root, "merge.sh");
      await writeFile(
        block,
        `set -euo pipefail
say() { :; }
ok() { :; }
warn() { :; }
ARCHESTRA_OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
ARCHESTRA_OPENCODE_MAJOR=1
${script.slice(start, end)}
`,
      );
      await execFileAsync("bash", [block], {
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      });

      const config = JSON.parse(await readFile(configPath, "utf8"));
      expect(config.enabled_providers).toEqual(["local-provider"]);
      expect(config.disabled_providers).toEqual(["google", "local-provider"]);
      expect(config.model).toBe("google/gemini-3.8-flash");
      expect(config.provider.google.options).toMatchObject({
        apiVersion: "v1beta",
        headers: { "X-Local-Header": "kept" },
      });
      expect(config.provider).not.toHaveProperty("anthropic");
      expect(config.provider).not.toHaveProperty("openai");
      expect(await readFile(pluginPath, "utf8")).toContain(
        "export const ArchestraLlmProxy",
      );
      expect(
        JSON.parse(
          await readFile(
            path.join(home, ".archestra", "opencode-routing-plugin-state.json"),
            "utf8",
          ),
        ),
      ).toEqual({
        existed: true,
        contentBase64: Buffer.from(
          "export const ExistingPlugin = true;\n",
        ).toString("base64"),
      });
      await expect(
        stat(path.join(home, ".archestra", "opencode-connection-state.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      const providerState = Object.fromEntries(
        OPENCODE_PASSTHROUGH_PROVIDER_ROUTES.map(({ openCodeProviderId }) => [
          openCodeProviderId,
          openCodeProviderId === "google"
            ? {
                options: {
                  apiVersion: "v1beta",
                  headers: { "X-Local-Header": "kept" },
                },
              }
            : null,
        ]),
      );
      await writeFile(
        path.join(home, ".archestra", "opencode-connection-state.json"),
        JSON.stringify({
          enabledProvidersPresent: true,
          enabledProviders: ["local-provider"],
          disabledProvidersPresent: true,
          disabledProviders: ["google", "local-provider"],
          providerState,
        }),
      );
      await writeFile(
        configPath,
        JSON.stringify({
          enabled_providers: OPENCODE_PASSTHROUGH_PROVIDER_ROUTES.map(
            ({ openCodeProviderId }) => openCodeProviderId,
          ),
          disabled_providers: ["local-provider"],
          model: "google/gemini-3.8-flash",
          provider: {
            google: {
              options: {
                baseURL: "https://archestra.example.com/v1/gemini/v1beta",
                headers: {
                  "X-Local-Header": "kept",
                  [EXTERNAL_AGENT_ID_HEADER]: OPENCODE_CLIENT_ID,
                },
              },
            },
            anthropic: {
              options: {
                baseURL: "https://archestra.example.com/v1/anthropic/v1",
              },
            },
          },
        }),
      );
      await execFileAsync("bash", [block], {
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      });
      const restored = JSON.parse(await readFile(configPath, "utf8"));
      expect(restored.enabled_providers).toEqual(["local-provider"]);
      expect(restored.disabled_providers).toEqual(["google", "local-provider"]);
      expect(restored.provider).toEqual({
        google: {
          options: {
            apiVersion: "v1beta",
            headers: { "X-Local-Header": "kept" },
          },
        },
      });
      await expect(
        stat(path.join(home, ".archestra", "opencode-connection-state.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      // What a pre-runtime-routing connection pinned as the default.
      restored.model = "openai/gpt-5.5";
      await writeFile(configPath, JSON.stringify(restored));
      await execFileAsync("bash", [block], {
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      });
      const migrated = JSON.parse(await readFile(configPath, "utf8"));
      expect(migrated).not.toHaveProperty("model");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("claude-code (windows): installs the PowerShell startup guard and profile wrapper", () => {
    const script = renderSetupScript(fullContext("claude-code", "windows"));
    expect(script).toContain("claude-startup-guard.ps1");
    expect(script).toContain("# >>> archestra claude guard >>>");
    expect(script).toContain("# <<< archestra claude guard <<<");
    expect(script).toContain("function claude {");
    // Same probe set and retry contract as the bash guard.
    expect(script).toContain("LLM proxy (Anthropic)");
    expect(script).toContain(`MCP gateway (${MCP.serverName})`);
    expect(script).toContain(`Skills marketplace (${SKILLS.marketplaceName})`);
    expect(script).toContain("$RetryTotalSeconds = 15");
    expect(script).toContain("ARCHESTRA_CLAUDE_GUARD");
  });

  test("claude-code (windows): re-connect unshadows the wrapper non-destructively before running claude", () => {
    const script = renderSetupScript(fullContext("claude-code", "windows"));
    // irm|iex runs in the current session; unhook the profile's claude function
    // before the first `claude mcp` command so an old guard can't splash
    const unshadowAt = script.indexOf(
      "Remove-Item Function:claude -ErrorAction SilentlyContinue",
    );
    const firstClaudeAt = script.indexOf("claude mcp remove");
    // an install-only marker (the unshadow block never writes the guard body)
    const installAt = script.indexOf("New-Object System.Text.UTF8Encoding");
    expect(unshadowAt).toBeGreaterThan(-1);
    expect(unshadowAt).toBeLessThan(firstClaudeAt);
    expect(unshadowAt).toBeLessThan(installAt);
    // the pre-connect step must not delete the installed guard: under
    // $ErrorActionPreference='Stop' a failing connect step would otherwise
    // abort before the reinstall and leave the user with no startup screen.
    const preConnect = script.slice(0, firstClaudeAt);
    expect(preConnect).not.toContain("Remove-Item -Force");
    expect(preConnect).not.toContain("claude-startup-guard.ps1");
  });

  test("claude-code bedrock: merges the bearer token into settings.json env", async () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      proxy: {
        ...PROXY,
        provider: "bedrock",
        providerLabel: "Bedrock",
        url: "https://archestra.example.com/v1/bedrock",
      },
    });
    await expectValidBash(script);
    expect(script).toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(script).toContain("ANTHROPIC_BEDROCK_BASE_URL");
    // The virtual key is applied automatically, exactly like
    // ANTHROPIC_AUTH_TOKEN on the Anthropic path — no manual paste step.
    expect(script).toContain(
      `export ARCHESTRA_SET_ENV_AWS_BEARER_TOKEN_BEDROCK='arch_deadbeefcafe'`,
    );
    expect(script).not.toContain("Add this to your shell profile");
    // The client-attribution header rides along for Bedrock too (no passthrough
    // key in virtual-key mode, so only the agent-id line).
    expect(script).toContain(
      "export ARCHESTRA_APPEND_ANTHROPIC_CUSTOM_HEADERS",
    );
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).not.toContain("X-Archestra-Virtual-Key");
  });

  test("claude-code bedrock (windows): merges the bearer token into settings.json env", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code", "windows"),
      proxy: {
        ...PROXY,
        provider: "bedrock",
        providerLabel: "Bedrock",
        url: "https://archestra.example.com/v1/bedrock",
      },
    });
    expect(script).toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(script).toContain("ANTHROPIC_BEDROCK_BASE_URL");
    // Written by the settings.json merge (the guard's strip list also names the
    // key, so assert the merge assignment itself), not printed as a manual step.
    expect(script).toContain(
      "$arch_nested.AWS_BEARER_TOKEN_BEDROCK = 'arch_deadbeefcafe'",
    );
    expect(script).not.toContain("$env:AWS_BEARER_TOKEN_BEDROCK");
  });

  test("claude-code anthropic passthrough: injects the attribution header, not an auth token", async () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: null,
      skills: null,
      proxy: ANTHROPIC_PASSTHROUGH_PROXY,
    });
    await expectValidBash(script);
    // Both attribution headers are appended into ANTHROPIC_CUSTOM_HEADERS (colon
    // form), passed via env so the token never lands in argv: the client-id
    // header and the passthrough virtual-key header.
    expect(script).toContain("ARCHESTRA_APPEND_ANTHROPIC_CUSTOM_HEADERS");
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).toContain("X-Archestra-Virtual-Key: arch_passthroughcafe");
    expect(script).toContain("ANTHROPIC_CUSTOM_HEADERS");
    // The base URL is still set; the subscription token passes through, so no
    // ANTHROPIC_AUTH_TOKEN is injected into the settings merge (that would
    // override the subscription). The key name itself still appears in the
    // startup guard's disconnect strip list.
    expect(script).toContain("ANTHROPIC_BASE_URL");
    expect(script).not.toContain("ARCHESTRA_SET_ENV_ANTHROPIC_AUTH_TOKEN");
  });

  test("claude-code anthropic passthrough: always sends the client-id header, no virtual key when there's no passthrough key", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: null,
      skills: null,
      proxy: { ...ANTHROPIC_PASSTHROUGH_PROXY, passthroughVirtualKey: null },
    });
    // The client-attribution header is always exported (it is not a secret and
    // does not depend on the passthrough key); only the virtual-key line is gated.
    expect(script).toContain(
      "export ARCHESTRA_APPEND_ANTHROPIC_CUSTOM_HEADERS",
    );
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).not.toContain("X-Archestra-Virtual-Key");
    expect(script).toContain("ANTHROPIC_BASE_URL");
  });

  test("claude-code bedrock passthrough: injects both attribution headers, no bearer token", async () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: null,
      skills: null,
      proxy: {
        ...ANTHROPIC_PASSTHROUGH_PROXY,
        provider: "bedrock",
        providerLabel: "Bedrock",
        url: "https://archestra.example.com/v1/bedrock",
      },
    });
    await expectValidBash(script);
    // ANTHROPIC_CUSTOM_HEADERS applies to the Bedrock transport too, so both
    // attribution headers are appended exactly like the Anthropic section.
    expect(script).toContain(
      "export ARCHESTRA_APPEND_ANTHROPIC_CUSTOM_HEADERS",
    );
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).toContain("X-Archestra-Virtual-Key: arch_passthroughcafe");
    expect(script).toContain("CLAUDE_CODE_USE_BEDROCK");
    // Passthrough: the user's own AWS credentials keep working — no bearer
    // token export is printed. (The startup guard's disconnect note may still
    // *mention* the variable; only the export line injects a secret.)
    expect(script).not.toContain("export AWS_BEARER_TOKEN_BEDROCK");
  });

  test("claude-code passthrough merge: preserves existing headers, no duplicate on re-run", async () => {
    // Existing user header must survive; ours is appended once and replaced
    // (not duplicated) on a second run.
    const first = await runClaudeSettingsMerge({
      existing: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Foo: bar" } },
    });
    expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain("X-Foo: bar");
    expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain(AGENT_ID_HEADER_LINE);
    expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain(
      "X-Archestra-Virtual-Key: arch_passthroughcafe",
    );

    const second = await runClaudeSettingsMerge({ existing: first });
    const lines = second.env.ANTHROPIC_CUSTOM_HEADERS.split("\n");
    // Both of our headers appear exactly once after a re-run; the user's stays.
    expect(lines.filter((l) => l.startsWith("X-Archestra-Agent-Id:"))).toEqual([
      AGENT_ID_HEADER_LINE,
    ]);
    expect(
      lines.filter((l) => l.startsWith("X-Archestra-Virtual-Key:")),
    ).toEqual(["X-Archestra-Virtual-Key: arch_passthroughcafe"]);
    expect(second.env.ANTHROPIC_CUSTOM_HEADERS).toContain("X-Foo: bar");
  });

  test.each(["arch_", "archestra_"])(
    "claude-code settings merge: switching to passthrough removes %s primary credentials",
    async (prefix) => {
      const standard = await runClaudeSettingsMerge({
        proxy: { ...PROXY, virtualKey: `${prefix}revoked` },
        existing: {
          env: { ANTHROPIC_API_KEY: `${prefix}older-key`, KEEP_ME: "value" },
          permissions: { deny: ["Bash"] },
        },
      });
      const passthrough = await runClaudeSettingsMerge({ existing: standard });
      expect(passthrough.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(passthrough.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(passthrough.env.KEEP_ME).toBe("value");
      expect(passthrough.permissions).toEqual({ deny: ["Bash"] });
      expect(passthrough.env.ANTHROPIC_CUSTOM_HEADERS).toContain(
        "X-Archestra-Virtual-Key: arch_passthroughcafe",
      );
    },
  );

  test.each(["arch_stale", "archestra_stale"])(
    "claude-code virtual-key settings merge: removes a stale primary API key (%s)",
    async (credential) => {
      const result = await runClaudeSettingsMerge({
        proxy: PROXY,
        existing: {
          env: {
            ANTHROPIC_API_KEY: credential,
            ANTHROPIC_CUSTOM_HEADERS:
              "X-User: retained\nX-Archestra-Virtual-Key: arch_old-attribution",
          },
        },
      });
      expect(result.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY.virtualKey);
      expect(result.env.ANTHROPIC_CUSTOM_HEADERS).toBe(
        `X-User: retained\n${AGENT_ID_HEADER_LINE}`,
      );
    },
  );

  test("claude-code virtual-key settings merge: preserves a provider API key", async () => {
    const result = await runClaudeSettingsMerge({
      proxy: PROXY,
      existing: { env: { ANTHROPIC_API_KEY: "sk-ant-api-provider-key" } },
    });
    expect(result.env.ANTHROPIC_API_KEY).toBe("sk-ant-api-provider-key");
    expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY.virtualKey);
  });

  test("claude-code settings merge: passthrough preserves provider credentials", async () => {
    const env = {
      ANTHROPIC_AUTH_TOKEN: "sk-ant-oat-provider-token",
      ANTHROPIC_API_KEY: "sk-ant-api-provider-key",
      AWS_BEARER_TOKEN_BEDROCK: "provider-bedrock-token",
    };
    const result = await runClaudeSettingsMerge({ existing: { env } });
    expect(result.env).toMatchObject(env);
  });

  test.each(["arch_", "archestra_"])(
    "claude-code bedrock settings merge: switching to passthrough removes %s bearer credentials",
    async (prefix) => {
      const proxy = {
        ...ANTHROPIC_PASSTHROUGH_PROXY,
        provider: "bedrock" as const,
        providerLabel: "Bedrock",
        url: "https://archestra.example.com/v1/bedrock",
      };
      const standard = await runClaudeSettingsMerge({
        existing: null,
        proxy: {
          ...proxy,
          authMode: "virtual-key",
          virtualKey: `${prefix}revoked`,
        },
      });
      const passthrough = await runClaudeSettingsMerge({
        existing: standard,
        proxy,
      });
      expect(passthrough.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
      const providerCredential = await runClaudeSettingsMerge({
        existing: {
          env: { AWS_BEARER_TOKEN_BEDROCK: "provider-bedrock-token" },
        },
        proxy,
      });
      expect(providerCredential.env.AWS_BEARER_TOKEN_BEDROCK).toBe(
        "provider-bedrock-token",
      );
    },
  );

  test.each([
    { name: "virtual-key", proxy: PROXY },
    {
      name: "unattributed passthrough",
      proxy: { ...ANTHROPIC_PASSTHROUGH_PROXY, passthroughVirtualKey: null },
    },
  ])(
    "claude-code settings merge: switching to $name removes the old passthrough header",
    async ({ proxy }) => {
      const result = await runClaudeSettingsMerge({
        existing: {
          env: {
            ANTHROPIC_CUSTOM_HEADERS:
              "X-Foo: keep\n  x-archestra-virtual-key: arch_revoked\nX-Archestra-Agent-Id: old-client",
          },
        },
        proxy,
      });
      expect(result.env.ANTHROPIC_CUSTOM_HEADERS.split("\n")).toEqual([
        "X-Foo: keep",
        AGENT_ID_HEADER_LINE,
      ]);
      if (proxy.virtualKey)
        expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(proxy.virtualKey);
    },
  );

  test("claude-code settings merge: expands $HOME, creates the config dir, and backs up on re-run", async () => {
    // Regression: sh()-quoting the config path kept $HOME literal, so the
    // merge block dropped a junk ./'$HOME' dir in the cwd, never took the
    // promised backup, and crashed the whole script (set -e) on a machine
    // without ~/.claude. Run the real rendered block against a fresh HOME.
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: null,
      skills: null,
      proxy: ANTHROPIC_PASSTHROUGH_PROXY,
    });
    const start = script.indexOf("if command -v python3");
    const endMarker = "\nARCHESTRA_MANUAL\nfi";
    const end = script.indexOf(endMarker, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = `set -euo pipefail\n${script.slice(start, end + endMarker.length)}\n`;

    const home = await mkdtemp(path.join(tmpdir(), "archestra-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "archestra-cwd-"));
    try {
      const blockFile = path.join(cwd, "merge-block.sh");
      await writeFile(blockFile, block, "utf8");
      const env = { ...process.env, HOME: home };

      // Fresh machine: no ~/.claude yet — the merge creates it, no crash.
      await execFileAsync("bash", [blockFile], { cwd, env });
      const settingsPath = path.join(home, ".claude", "settings.json");
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      expect(settings.env.ANTHROPIC_BASE_URL).toBe(
        ANTHROPIC_PASSTHROUGH_PROXY.url,
      );
      // No junk literal-$HOME directory in the cwd.
      await expect(stat(path.join(cwd, "$HOME"))).rejects.toThrow();
      // Nothing existed on the first run, so no backup yet…
      await expect(stat(`${settingsPath}.archestra-backup`)).rejects.toThrow();
      // …and a re-run backs up the now-existing file, exactly once.
      await execFileAsync("bash", [blockFile], { cwd, env });
      const backup = JSON.parse(
        await readFile(`${settingsPath}.archestra-backup`, "utf8"),
      );
      expect(backup).toEqual(settings);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("codex: manages a marker-delimited TOML block and logs in via stdin", () => {
    const script = renderSetupScript(fullContext("codex"));
    expect(script).toContain("# >>> archestra:default_proxy >>>");
    expect(script).toContain("[model_providers.default_proxy]");
    expect(script).toContain('wire_api = "responses"');
    expect(script).toContain("requires_openai_auth = true");
    // Attribution parity with Claude Code: every proxied Codex request carries
    // the client-id header via config.toml's http_headers table.
    expect(script).toContain("[model_providers.default_proxy.http_headers]");
    expect(script).toContain(CODEX_AGENT_ID_TOML_LINE);
    // Virtual-key mode: the injected key carries user attribution, so no
    // separate passthrough-key header is written.
    expect(script).not.toContain('"X-Archestra-Virtual-Key"');
    expect(script).toContain(
      `printf '%s' "$ARCHESTRA_VIRTUAL_KEY" | codex login --with-api-key`,
    );
    // The virtual key is assigned to a variable, never an argv of codex.
    expect(script).not.toContain(
      `codex login --with-api-key ${PROXY.virtualKey}`,
    );
  });

  test("codex: approves the guardrail helpers once, under the gateway's own entry", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "archestra-codex-approvals-"),
    );
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    const codexHome = path.join(home, ".codex");
    const scriptPath = path.join(root, "setup.sh");
    try {
      await Promise.all(
        [bin, codexHome].map((dir) => mkdir(dir, { recursive: true })),
      );
      // A config the person already had, including a table after mcp_servers.
      await writeFile(
        path.join(codexHome, "config.toml"),
        CODEX_CONFIG_WITH_TRAILING_TABLE,
      );
      await writeFile(path.join(bin, "codex"), codexMcpStub("HOME"));
      await chmod(path.join(bin, "codex"), 0o755);
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("codex", "linux"),
          proxy: null,
          skills: null,
        }),
      );
      // A rerun of setup must not define the tables twice.
      for (let run = 0; run < 2; run++) {
        await execFileAsync("bash", [scriptPath], {
          env: {
            HOME: home,
            SHELL: "/bin/bash",
            PATH: `${bin}:${process.env.PATH}`,
            NO_COLOR: "1",
          },
          cwd: home,
        });
      }

      const configPath = path.join(codexHome, "config.toml");
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      const raw = await readFile(configPath, "utf8");
      // Never required: Codex would open no conversation while the gateway
      // is unreachable.
      expect(raw).not.toMatch(/^required\b/m);
      const config = parseToml(raw) as {
        model: string;
        mcp_servers: Record<
          string,
          {
            url: string;
            required?: boolean;
            tools?: Record<string, { approval_mode: string }>;
          }
        >;
        model_providers: Record<string, { name: string; base_url: string }>;
        notice: { hide_full_access_warning: boolean };
        features: { shell_tool: boolean };
      };
      expect(config.model).toBe("gpt-5");
      expect(config.mcp_servers.docs).toEqual({
        url: "https://docs.example.com/mcp",
      });
      expect(config.model_providers).toEqual({
        custom_proxy: {
          name: "custom_proxy",
          base_url: "http://127.0.0.1:9/v1",
        },
      });
      expect(config.notice).toEqual({ hide_full_access_warning: true });
      expect(config.features).toEqual({ shell_tool: true });
      expect(config.mcp_servers[MCP.serverName]).toEqual({
        url: MCP.url,
        // The tool runner and other gateway tools keep Codex's question.
        tools: Object.fromEntries(
          [
            "get_remedy_plans",
            "execute_remedy_plan",
            "list_peer_messages",
            "read_peer_message",
            "yell",
            "ask_user",
          ].map((name) => [
            `${MCP.toolPrefix}${name}`,
            { approval_mode: "approve" },
          ]),
        ),
      });
      await execFileAsync(
        path.join(bin, "codex"),
        ["mcp", "remove", MCP.serverName],
        {
          env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
        },
      );
      const removed = await readFile(configPath, "utf8");
      expect(removed).not.toContain(`[mcp_servers.${MCP.serverName}]`);
      expect(removed).toContain("[mcp_servers.docs]");
      expect(removed).toContain("[model_providers.custom_proxy]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(["my-gateway", "gw.with.dots"])(
    "codex: leaves the gateway optional in the inserted %s table, before a trailing table",
    async (serverName) => {
      const root = await mkdtemp(
        path.join(tmpdir(), "archestra-codex-required-"),
      );
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      const codexHome = path.join(home, ".codex");
      const scriptPath = path.join(root, "setup.sh");
      try {
        await Promise.all(
          [bin, codexHome].map((dir) => mkdir(dir, { recursive: true })),
        );
        await writeFile(
          path.join(codexHome, "config.toml"),
          CODEX_CONFIG_WITH_TRAILING_TABLE,
        );
        await writeFile(path.join(bin, "codex"), codexMcpStub("HOME"));
        await chmod(path.join(bin, "codex"), 0o755);
        await writeFile(
          scriptPath,
          renderSetupScript({
            ...fullContext("codex", "linux"),
            proxy: null,
            skills: null,
            mcp: { ...MCP, serverName },
          }),
        );
        for (let run = 0; run < 2; run++) {
          await execFileAsync("bash", [scriptPath], {
            env: {
              HOME: home,
              SHELL: "/bin/bash",
              PATH: `${bin}:${process.env.PATH}`,
              NO_COLOR: "1",
            },
            cwd: home,
          });
        }
        const raw = await readFile(path.join(codexHome, "config.toml"), "utf8");
        const header = /^[A-Za-z0-9_-]+$/.test(serverName)
          ? `[mcp_servers.${serverName}]`
          : `[mcp_servers."${serverName}"]`;
        expect(raw).not.toMatch(/^required\b/m);
        expect(raw.indexOf(header)).toBeLessThan(
          raw.indexOf("[model_providers.custom_proxy]"),
        );
        const config = parseToml(raw) as {
          mcp_servers: Record<string, { url?: string; required?: boolean }>;
        };
        expect(config.mcp_servers[serverName]?.url).toBe(MCP.url);
        expect(config.mcp_servers[serverName]?.required).toBeUndefined();
        await execFileAsync(
          path.join(bin, "codex"),
          ["mcp", "remove", serverName],
          {
            env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
          },
        );
        const removed = await readFile(
          path.join(codexHome, "config.toml"),
          "utf8",
        );
        expect(removed).not.toContain(header);
        expect(removed).toContain("[model_providers.custom_proxy]");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("codex: aborts when Codex did not write the expected gateway entry", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "archestra-codex-required-miss-"),
    );
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    const codexHome = path.join(home, ".codex");
    const scriptPath = path.join(root, "setup.sh");
    try {
      await Promise.all(
        [bin, codexHome].map((dir) => mkdir(dir, { recursive: true })),
      );
      await writeFile(
        path.join(codexHome, "config.toml"),
        CODEX_CONFIG_WITH_TRAILING_TABLE,
      );
      await writeFile(
        path.join(bin, "codex"),
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [command, action] = process.argv.slice(2);
const file = path.join(process.env.HOME, ".codex", "config.toml");
if (command === "mcp" && action === "add") {
  fs.appendFileSync(file, "\\n[mcp_servers.not_the_gateway]\\nurl = \\"http://127.0.0.1:9/mcp\\"\\n");
}
`,
      );
      await chmod(path.join(bin, "codex"), 0o755);
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("codex", "linux"),
          proxy: null,
          skills: null,
        }),
      );
      await expect(
        execFileAsync("bash", [scriptPath], {
          env: {
            HOME: home,
            SHELL: "/bin/bash",
            PATH: `${bin}:${process.env.PATH}`,
            NO_COLOR: "1",
          },
          cwd: home,
        }),
      ).rejects.toThrow(/Codex did not write the expected gateway entry/);
      const raw = await readFile(path.join(codexHome, "config.toml"), "utf8");
      // No approval table either: alone it would define a gateway with no address.
      expect(raw).not.toContain(`[mcp_servers.${MCP.serverName}`);
      expect(raw).toContain("[model_providers.custom_proxy]");
      expect(raw).toContain("shell_tool = true");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("codex passthrough: attributes user + client via config.toml http_headers", () => {
    const script = renderSetupScript({
      ...fullContext("codex"),
      proxy: OPENAI_PASSTHROUGH_PROXY,
    });
    expect(script).toContain("[model_providers.default_proxy.http_headers]");
    expect(script).toContain(CODEX_AGENT_ID_TOML_LINE);
    expect(script).toContain("requires_openai_auth = true");
    // Passthrough mode: the user is attributed via the passthrough virtual key,
    // exactly like the Claude Code Anthropic-subscription passthrough.
    expect(script).toContain(
      '"X-Archestra-Virtual-Key" = "arch_passthroughcafe"',
    );
    // Codex keeps either its ChatGPT login or its own API-key login.
    expect(script).toContain(
      "Codex uses your existing ChatGPT or OpenAI API-key login.",
    );
    expect(script).not.toContain(
      `printf '%s' "$ARCHESTRA_VIRTUAL_KEY" | codex login --with-api-key`,
    );
  });

  test("codex passthrough selects the proxy for plain launches and keeps the existing config", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "archestra-codex-"));
    try {
      const bin = path.join(home, "bin");
      const codexHome = path.join(home, ".codex");
      await mkdir(bin);
      await mkdir(codexHome);
      await writeFile(
        path.join(bin, "codex"),
        `#!/usr/bin/env node
if (process.argv[2] === 'debug') {
  require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:new Date().toISOString()}));
  console.log(JSON.stringify({models:[{slug:'gpt-5.5',tool_mode:null,supports_search_tool:true}]}));
}
`,
      );
      await chmod(path.join(bin, "codex"), 0o755);
      const configPath = path.join(codexHome, "config.toml");
      const original =
        'model_provider = "openai"\nmodel = "gpt-5.5"\napproval_policy = "on-request"\n[tools]\nweb_search = true\n';
      await writeFile(configPath, original);
      const scriptPath = path.join(home, "setup.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("codex"),
          mcp: null,
          skills: null,
          proxy: OPENAI_PASSTHROUGH_PROXY,
        }),
      );
      const env = {
        ...process.env,
        HOME: home,
        CODEX_HOME: codexHome,
        PATH: `${bin}:${process.env.PATH}`,
        SHELL: "/bin/bash",
        OPENAI_API_KEY: "sk-test-user-key",
      };
      await execFileAsync("bash", [scriptPath], { env });
      const installed = await readFile(configPath, "utf8");
      const parsed = parseToml(installed);
      expect(parsed.model_provider).toBe("default_proxy");
      expect(parsed.model).toBe("gpt-5.5");
      expect(parsed.approval_policy).toBe("on-request");
      expect(parsed.tools).toEqual({ web_search: true });
      expect(parsed.features).toEqual({ code_mode_host: false });
      expect(parsed.web_search).toBe("disabled");
      // Relative to the Codex folder, which another system reaches by another path.
      expect(parsed.model_catalog_json).toBe(
        "archestra-direct-model-catalog.json",
      );
      expect(parsed.model_providers).toMatchObject({
        default_proxy: {
          requires_openai_auth: true,
          http_headers: {
            "X-Archestra-Agent-Id": CODEX_CLIENT_ID,
            "X-Archestra-Virtual-Key": "arch_passthroughcafe",
          },
        },
      });
      expect(await readFile(`${configPath}.archestra-backup`, "utf8")).toBe(
        original,
      );
      await execFileAsync("bash", [scriptPath], { env });
      const reinstalled = await readFile(configPath, "utf8");
      expect(parseToml(reinstalled)).toEqual(parsed);
      expect(
        reinstalled.split("# >>> archestra:codex-direct:root >>>"),
      ).toHaveLength(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("codex rerun keeps a table Codex added inside the provider block", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "archestra-codex-"));
    try {
      const bin = path.join(home, "bin");
      const codexHome = path.join(home, ".codex");
      await mkdir(bin);
      await mkdir(codexHome);
      await writeFile(
        path.join(bin, "codex"),
        `#!/usr/bin/env node
if (process.argv[2] === 'debug') {
  require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:new Date().toISOString()}));
  console.log(JSON.stringify({models:[{slug:'gpt-5.5',tool_mode:null,supports_search_tool:true}]}));
}
`,
      );
      await chmod(path.join(bin, "codex"), 0o755);
      const configPath = path.join(codexHome, "config.toml");
      // Codex 0.162 writes a new table before the comments at the end of the
      // file, so a marketplace added after the provider sits inside its block.
      await writeFile(
        configPath,
        'model_provider = "default_proxy"\nmodel = "gpt-5.5"\n# >>> archestra:default_proxy >>>\n[model_providers.default_proxy]\nname = "default_proxy"\n\n[model_providers.default_proxy.http_headers]\n"X-Archestra-Agent-Id" = "codex"\n\n[marketplaces.team-skills]\nsource_type = "git"\n# <<< archestra:default_proxy <<<\n',
      );
      const scriptPath = path.join(home, "setup.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("codex"),
          mcp: null,
          skills: null,
          proxy: OPENAI_PASSTHROUGH_PROXY,
        }),
      );
      await execFileAsync("bash", [scriptPath], {
        env: {
          ...process.env,
          HOME: home,
          CODEX_HOME: codexHome,
          PATH: `${bin}:${process.env.PATH}`,
          SHELL: "/bin/bash",
          OPENAI_API_KEY: "sk-test-user-key",
        },
      });
      const installed = await readFile(configPath, "utf8");
      expect(parseToml(installed).marketplaces).toEqual({
        "team-skills": { source_type: "git" },
      });
      expect(installed.split("[model_providers.default_proxy]")).toHaveLength(
        2,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("copilot-cli github-copilot passthrough: links GitHub in-script, token never in argv", async () => {
    const script = renderSetupScript({
      ...fullContext("copilot-cli"),
      proxy: GITHUB_COPILOT_PROXY,
    });
    await expectValidBash(script);

    // token reuse from the Copilot CLI's local config, then validation
    expect(script).toContain("github-copilot/apps.json");
    expect(script).toContain("github-copilot/hosts.json");
    expect(script).toContain("ghcp_validate");
    // device-flow endpoints + client id from the server-provided config
    expect(script).toContain("https://github.example.com/login/device/code");
    expect(script).toContain(
      "https://github.example.com/login/oauth/access_token",
    );
    expect(script).toContain('{"client_id":"Iv1.testclientid"');
    expect(script).toContain("urn:ietf:params:oauth:grant-type:device_code");
    // RFC 8628 poll semantics: slow_down backoff + expires_in deadline
    expect(script).toContain("slow_down) ghcp_interval=$((ghcp_interval + 5))");
    expect(script).toContain("ghcp_deadline");
    // the token travels via stdin curl config / printf, never argv
    expect(script).toContain(`printf 'header = "authorization: token %s"`);
    // never the well-known CI variable name
    expect(script).not.toContain("GITHUB_TOKEN");
    // export lines come from printf with the runtime token
    expect(script).toContain(
      'ARCHESTRA_COPILOT_API_KEY="${ARCHESTRA_GHCP_TOKEN:-}"',
    );
    // client attribution rides the provider's headers in providers.json
    expect(script).toContain('"X-Archestra-Agent-Id":"github_copilot_cli"');
  });

  test("copilot-cli github-copilot virtual-key: injects the virtual key, no device flow", async () => {
    const script = renderSetupScript({
      ...fullContext("copilot-cli"),
      proxy: {
        ...GITHUB_COPILOT_PROXY,
        authMode: "virtual-key" as const,
        virtualKey: "arch_deadbeefcafe",
        virtualKeyName: "Connection setup — user@example.com",
        githubCopilot: null,
      },
    });
    await expectValidBash(script);
    expect(script).toContain("'arch_deadbeefcafe'");
    expect(script).not.toContain("login/device/code");
    expect(script).not.toContain("ghcp_validate");
    // client attribution header suggested alongside the provider exports
    expect(script).toContain('"X-Archestra-Agent-Id":"github_copilot_cli"');
  });

  test("github-copilot passthrough without device-flow config throws", () => {
    expect(() =>
      renderSetupScript({
        ...fullContext("copilot-cli"),
        proxy: { ...GITHUB_COPILOT_PROXY, githubCopilot: null },
      }),
    ).toThrow(/device-flow configuration/);
  });

  test.each([
    ["openai", true],
    ["github-copilot", true],
    ["azure", true],
    ["groq", false],
    ["mistral", false],
  ] as const)(
    "copilot-cli on %s selects the Responses API in providers.json: %s",
    async (provider, responses) => {
      const ctx = fullContext("copilot-cli");
      const script = renderSetupScript({
        ...ctx,
        proxy: {
          ...(provider === "github-copilot" ? GITHUB_COPILOT_PROXY : PROXY),
          provider,
          providerLabel: provider,
          url: `https://archestra.example.com/v1/${provider}`,
        },
      });
      await expectValidBash(script);
      const config = script.match(/ARCHESTRA_COPILOT_CONFIG='([^']*)' /)?.[1];
      expect(config).toBeDefined();
      const parsed = JSON.parse(config ?? "");
      expect(parsed.url).toBe(`https://archestra.example.com/v1/${provider}`);
      if (responses) expect(parsed.wireApi).toBe("responses");
      else expect(parsed).not.toHaveProperty("wireApi");
    },
  );

  test("copilot-cli lets the guardrail helpers run without a prompt while the gateway is connected", async () => {
    const script = renderSetupScript(fullContext("copilot-cli"));
    await expectValidBash(script);
    // The approvals live in the shell-profile wrapper, after the guard ran.
    const wrapper = script.slice(script.indexOf(`${"copilot"}() {`));
    expect(wrapper).toContain(
      '"$HOME/.archestra/copilot-startup-guard.sh" "$@" || true',
    );
    for (const name of [
      "get_remedy_plans",
      "execute_remedy_plan",
      "yell",
      "ask_user",
    ]) {
      expect(wrapper).toContain(
        `'--allow-tool=${MCP.serverName}(${MCP.toolPrefix}${name})'`,
      );
    }
    // Only while the gateway stays connected from the guard's menu, and
    // before the user's own arguments.
    expect(wrapper).toMatch(
      /grep -qx mcp "\$HOME\/\.archestra\/copilot-startup-guard\.skip" 2>\/dev\/null; then\n\s+set -- '--allow-tool=/,
    );
    expect(wrapper).toContain(
      `'--allow-tool=${MCP.serverName}(${MCP.toolPrefix}ask_user)' "$@"`,
    );
    // Not without a gateway: the helpers live on it.
    const proxyOnly = renderSetupScript({
      ...fullContext("copilot-cli"),
      mcp: null,
    });
    expect(proxyOnly).not.toContain("--allow-tool=");
    // Other clients keep their own approval mechanisms.
    expect(renderSetupScript(fullContext("codex"))).not.toContain(
      "--allow-tool=",
    );
  });

  test("github-copilot: hostile server values stay literal in the link section", async () => {
    const hostile = "https://github.example.com/$(touch /tmp/pwned)";
    const script = renderSetupScript({
      ...fullContext("copilot-cli"),
      proxy: {
        ...GITHUB_COPILOT_PROXY,
        url: `${hostile}/v1/github-copilot`,
        githubCopilot: {
          tokenExchangeUrl: `${hostile}/token`,
          deviceAuthBaseUrl: hostile,
          clientId: `Iv1.$(touch /tmp/pwned)`,
        },
      },
    });
    await expectValidBash(script);
    expect(script).toContain(hostile);
    expect(script).not.toMatch(/<<[ \t]*ARCHESTRA/);
  });

  test.each(["macos", "windows"] as const)(
    "cursor (%s): writes the model settings, with steps to enter them by hand as a fallback",
    (platform) => {
      const script = renderSetupScript(fullContext("cursor", platform));
      expect(script).toContain(
        platform === "windows"
          ? "$arch_server_name"
          : "ARCHESTRA_MCP_SERVER_NAME",
      );
      expect(script).not.toContain("Authorization");
      expect(script).toContain("Cursor/User/globalStorage/state.vscdb");
      expect(script).toContain("Override OpenAI Base URL");
      expect(script).toContain("open Customize > MCPs");
      expect(script).toContain('turn on "Use OpenAI API Key"');
      expect(script).not.toContain("click Verify");
      expect(script).toContain(".cursor/skills/");
      expect(script).toContain("git clone");
      expect(script).toContain("Customize > Skills");
      expect(script).not.toContain("command palette");
    },
  );

  test.each(["macos", "windows"] as const)(
    "cursor (%s): asks for a new setup when it has no virtual key",
    (platform) => {
      const script = renderSetupScript({
        ...fullContext("cursor", platform),
        proxy: OPENAI_PASSTHROUGH_PROXY,
      });
      expect(script).toContain("Generate a new setup command");
      expect(script).not.toContain("state.vscdb");
    },
  );

  test("cursor: setup preserves MCP servers and installs discoverable skills from a Git repository", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-connect-"));
    try {
      await mkdir(path.join(home, ".cursor"));
      const source = path.join(home, "source");
      await mkdir(path.join(source, "plugins", "skills", "skills", "example"), {
        recursive: true,
      });
      await writeFile(
        path.join(source, "plugins", "skills", "skills", "example", "SKILL.md"),
        "---\nname: example\ndescription: Example skill\n---\n",
      );
      await execFileAsync("git", [
        "-C",
        source,
        "init",
        "-q",
        "--initial-branch=main",
      ]);
      await execFileAsync("git", ["-C", source, "add", "."]);
      await execFileAsync("git", [
        "-C",
        source,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "-qm",
        "Initial skills",
      ]);
      await writeFile(
        path.join(home, ".cursor/mcp.json"),
        JSON.stringify({
          mcpServers: { existing: { url: "https://example.test/mcp" } },
        }),
      );
      const stateDb = path.join(
        home,
        "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
      );
      await mkdir(path.dirname(stateDb), { recursive: true });
      await sqlite(
        stateDb,
        `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", '{"theme": "dark"}'))`,
      );
      const scriptPath = path.join(home, "connect.sh");
      const context = fullContext("cursor");
      if (!context.skills) throw new Error("Missing skills");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...context,
          skills: { ...context.skills, cloneUrl: source },
        }),
      );
      const { stdout } = await execFileAsync("bash", [scriptPath], {
        env: {
          ...process.env,
          HOME: home,
          NO_COLOR: "1",
        },
      });
      const mcp = JSON.parse(
        await readFile(path.join(home, ".cursor/mcp.json"), "utf8"),
      );
      expect(mcp.mcpServers).toMatchObject({
        existing: { url: "https://example.test/mcp" },
        [MCP.serverName]: { url: MCP.url },
      });
      expect(stdout).toContain("Reload Cursor and open Customize > Skills");
      expect(stdout).toContain("settings now point at Archestra");
      expect(stdout).not.toContain('turn on "Use OpenAI API Key"');
      expect(stdout).not.toContain(source);
      const rows = JSON.parse(
        await sqlite(
          stateDb,
          `print(json.dumps(dict(db.execute("SELECT key, value FROM ItemTable").fetchall())))`,
        ),
      );
      expect(JSON.parse(rows[CURSOR_APPLICATION_USER_KEY])).toEqual({
        theme: "dark",
        openAIBaseUrl: context.proxy?.url,
        useOpenAIKey: true,
      });
      expect(rows["cursorAuth/openAIKey"]).toBe(context.proxy?.virtualKey);
      expect(
        JSON.parse(
          await sqlite(
            `${stateDb}.archestra-backup`,
            `print(json.dumps(db.execute("SELECT COUNT(*) FROM ItemTable").fetchone()[0]))`,
          ),
        ),
      ).toBe(1);
      expect(
        await readFile(
          path.join(
            home,
            ".cursor/skills",
            SKILLS.marketplaceName,
            "plugins/skills/skills/example/SKILL.md",
          ),
          "utf8",
        ),
      ).toContain("name: example");

      await writeFile(
        path.join(source, "plugins", "skills", "skills", "example", "SKILL.md"),
        "---\nname: example\ndescription: Updated skill\n---\n",
      );
      await execFileAsync("git", ["-C", source, "add", "."]);
      await execFileAsync("git", [
        "-C",
        source,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "-qm",
        "Update skill",
      ]);
      await execFileAsync("bash", [scriptPath], {
        env: { ...process.env, HOME: home, NO_COLOR: "1" },
      });
      expect(
        await readFile(
          path.join(
            home,
            ".cursor/skills",
            SKILLS.marketplaceName,
            "plugins/skills/skills/example/SKILL.md",
          ),
          "utf8",
        ),
      ).toContain("Updated skill");
    } finally {
      // Git auto-maintenance may still be writing pack files after fetch exits.
      await rm(home, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  });

  test("cursor: the model picker lists only Model Router models, and a re-run replaces them", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-models-"));
    try {
      const stateDb = path.join(
        home,
        "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
      );
      await mkdir(path.dirname(stateDb), { recursive: true });
      const user = {
        availableDefaultModels2: [
          { name: "default" },
          { name: "grok-4.6" },
          { name: "claude-sonnet-4-6" },
        ],
        aiSettings: {
          userAddedModels: ["my-own-model"],
          modelOverrideEnabled: ["grok-4.6", "my-own-model"],
          modelOverrideDisabled: ["claude-sonnet-4-6"],
          modelConfig: {
            composer: {
              modelName: "grok-4.6",
              maxMode: false,
              selectedModels: [{ modelId: "grok-4.6", parameters: [] }],
            },
          },
        },
      };
      await sqlite(
        stateDb,
        `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", ${JSON.stringify(JSON.stringify(user))}))`,
      );
      const run = async (cursorModels: {
        ids: string[];
        defaultId: string | null;
      }) => {
        const base = fullContext("cursor");
        if (!base.proxy) throw new Error("Missing proxy");
        const scriptPath = path.join(home, "connect.sh");
        await writeFile(
          scriptPath,
          renderSetupScript({
            ...base,
            mcp: null,
            skills: null,
            proxy: {
              ...base.proxy,
              authMode: "primary-providers",
              cursorModels,
            },
          }),
        );
        const { stdout } = await execFileAsync("bash", [scriptPath], {
          env: { ...process.env, HOME: home, NO_COLOR: "1" },
        });
        const rows = JSON.parse(
          await sqlite(
            stateDb,
            `print(json.dumps(dict(db.execute("SELECT key, value FROM ItemTable").fetchall())))`,
          ),
        );
        return {
          stdout,
          settings: JSON.parse(rows[CURSOR_APPLICATION_USER_KEY]).aiSettings,
        };
      };

      const first = await run({
        ids: ["anthropic:claude-sonnet-4-6", "openai:gpt-5.4"],
        defaultId: "anthropic:claude-sonnet-4-6",
      });
      expect(first.stdout).toContain("model picker now lists only Archestra");
      // Cursor routes every mapped provider, so the banner names none.
      expect(first.stdout).toContain("Sets up:    LLM proxy\n");
      expect(first.settings.userAddedModels).toEqual([
        "my-own-model",
        "anthropic:claude-sonnet-4-6",
        "openai:gpt-5.4",
      ]);
      expect(first.settings.modelOverrideEnabled).toEqual([
        "my-own-model",
        "anthropic:claude-sonnet-4-6",
        "openai:gpt-5.4",
      ]);
      expect(first.settings.modelOverrideDisabled).toEqual([
        "default",
        "grok-4.6",
        "claude-sonnet-4-6",
      ]);
      expect(first.settings.modelConfig.composer).toEqual({
        modelName: "anthropic:claude-sonnet-4-6",
        maxMode: false,
        selectedModels: [
          { modelId: "anthropic:claude-sonnet-4-6", parameters: [] },
        ],
      });

      // The router stopped listing the Anthropic model: it leaves the picker,
      // the user's own model stays, and a model with no router default keeps
      // its selection.
      const second = await run({ ids: ["openai:gpt-5.4"], defaultId: null });
      expect(second.settings.userAddedModels).toEqual([
        "my-own-model",
        "openai:gpt-5.4",
      ]);
      expect(second.settings.modelOverrideEnabled).toEqual([
        "my-own-model",
        "openai:gpt-5.4",
      ]);
      expect(second.settings.modelConfig.composer.modelName).toBe(
        "anthropic:claude-sonnet-4-6",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test.each([
    {
      name: "undoes an earlier setup's model routing",
      before: {
        // The setting is this deployment's: its address is the gateway's.
        openAIBaseUrl: "https://archestra.example.com/v1/unified-model",
        useOpenAIKey: true,
        userAddedModels: ["my-own-model", "openai:gpt-5.4"],
        modelOverrideEnabled: ["my-own-model", "openai:gpt-5.4"],
        modelOverrideDisabled: ["default", "grok-4.6", "claude-sonnet-4-6"],
        composer: "openai:gpt-5.4",
        marker: ["openai:gpt-5.4"],
      },
      after: {
        useOpenAIKey: false,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: [],
        composer: "default",
        said: true,
      },
    },
    {
      name: "leaves a Cursor that points its key at another service alone",
      before: {
        openAIBaseUrl: "https://llm.example.com/v1",
        useOpenAIKey: true,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: ["claude-sonnet-4-6"],
        composer: "my-own-model",
        marker: null,
      },
      after: {
        useOpenAIKey: true,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: ["claude-sonnet-4-6"],
        composer: "my-own-model",
        said: false,
      },
    },
    {
      name: "takes its models out of the picker and leaves a key the person has since pointed at another service",
      before: {
        openAIBaseUrl: "https://llm.example.com/v1",
        useOpenAIKey: true,
        userAddedModels: ["my-own-model", "openai:gpt-5.4"],
        modelOverrideEnabled: ["my-own-model", "openai:gpt-5.4"],
        modelOverrideDisabled: ["default", "grok-4.6", "claude-sonnet-4-6"],
        composer: "openai:gpt-5.4",
        marker: ["openai:gpt-5.4"],
      },
      after: {
        useOpenAIKey: true,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: ["default", "grok-4.6", "claude-sonnet-4-6"],
        composer: "default",
        said: false,
      },
    },
    {
      name: "leaves another service alone when its address ends like this deployment's",
      before: {
        openAIBaseUrl: "https://llm.example.com/v1/unified-model",
        useOpenAIKey: true,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: ["default", "grok-4.6", "claude-sonnet-4-6"],
        composer: "my-own-model",
        marker: null,
      },
      after: {
        useOpenAIKey: true,
        userAddedModels: ["my-own-model"],
        modelOverrideEnabled: ["my-own-model"],
        modelOverrideDisabled: ["default", "grok-4.6", "claude-sonnet-4-6"],
        composer: "my-own-model",
        said: false,
      },
    },
  ])(
    "cursor: a setup that keeps Cursor's own models $name",
    async ({ before, after }) => {
      const home = await mkdtemp(path.join(tmpdir(), "cursor-plan-models-"));
      try {
        const stateDb = path.join(
          home,
          "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
        );
        await mkdir(path.dirname(stateDb), { recursive: true });
        const user = {
          openAIBaseUrl: before.openAIBaseUrl,
          useOpenAIKey: before.useOpenAIKey,
          availableDefaultModels2: [
            { name: "default" },
            { name: "grok-4.6" },
            { name: "claude-sonnet-4-6" },
          ],
          aiSettings: {
            userAddedModels: before.userAddedModels,
            modelOverrideEnabled: before.modelOverrideEnabled,
            modelOverrideDisabled: before.modelOverrideDisabled,
            modelConfig: {
              composer: {
                modelName: before.composer,
                maxMode: false,
                selectedModels: [{ modelId: before.composer, parameters: [] }],
              },
            },
          },
        };
        await sqlite(
          stateDb,
          `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", ${JSON.stringify(JSON.stringify(user))}))${
            before.marker
              ? `\ndb.execute("INSERT INTO ItemTable VALUES (?, ?)", ("archestra/cursorModelRouterModels", ${JSON.stringify(JSON.stringify(before.marker))}))`
              : ""
          }`,
        );
        const scriptPath = path.join(home, "connect.sh");
        await writeFile(
          scriptPath,
          renderSetupScript({
            ...fullContext("cursor"),
            proxy: null,
            skills: null,
            cursorGuardrailsHook: {
              url: "http://127.0.0.1:9/v1/connection-hooks/cursor",
              token: "chk1_test-credential",
            },
          }),
        );
        const { stdout } = await execFileAsync("bash", [scriptPath], {
          env: { ...process.env, HOME: home, NO_COLOR: "1" },
        });
        const rows = JSON.parse(
          await sqlite(
            stateDb,
            `print(json.dumps(dict(db.execute("SELECT key, value FROM ItemTable").fetchall())))`,
          ),
        );
        const stored = JSON.parse(rows[CURSOR_APPLICATION_USER_KEY]);

        expect(stdout.includes("Cursor uses its own models again")).toBe(
          after.said,
        );
        expect(stdout).toContain("Cursor keeps its own models");
        expect(stored.useOpenAIKey).toBe(after.useOpenAIKey);
        expect(stored.aiSettings.userAddedModels).toEqual(
          after.userAddedModels,
        );
        expect(stored.aiSettings.modelOverrideEnabled).toEqual(
          after.modelOverrideEnabled,
        );
        expect(stored.aiSettings.modelOverrideDisabled).toEqual(
          after.modelOverrideDisabled,
        );
        expect(stored.aiSettings.modelConfig.composer.modelName).toBe(
          after.composer,
        );
        expect("archestra/cursorModelRouterModels" in rows).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  test("cursor: a setup without the LLM proxy and without the gateway still gives Cursor its own models back", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-plan-models-"));
    try {
      const stateDb = path.join(
        home,
        "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
      );
      await mkdir(path.dirname(stateDb), { recursive: true });
      const user = {
        openAIBaseUrl: "https://archestra.example.com/v1/unified-model",
        useOpenAIKey: true,
        availableDefaultModels2: [{ name: "default" }],
        aiSettings: {
          userAddedModels: ["openai:gpt-5.4"],
          modelOverrideEnabled: ["openai:gpt-5.4"],
          modelOverrideDisabled: ["default"],
          modelConfig: {},
        },
      };
      await sqlite(
        stateDb,
        `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", ${JSON.stringify(JSON.stringify(user))}))
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("archestra/cursorModelRouterModels", ${JSON.stringify(JSON.stringify(["openai:gpt-5.4"]))}))`,
      );
      const scriptPath = path.join(home, "connect.sh");
      // No hook and no gateway: the deployment has no Guardrails, or the
      // person left the gateway out. Only its address says whose setting it is.
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("cursor"),
          mcp: null,
          proxy: null,
          skills: null,
          cursorGuardrailsHook: null,
          deploymentOrigin: "https://archestra.example.com",
        }),
      );
      const { stdout } = await execFileAsync("bash", [scriptPath], {
        env: { ...process.env, HOME: home, NO_COLOR: "1" },
      });
      expect(stdout).toContain("Cursor uses its own models again");
      const rows = JSON.parse(
        await sqlite(
          stateDb,
          `print(json.dumps(dict(db.execute("SELECT key, value FROM ItemTable").fetchall())))`,
        ),
      );
      const stored = JSON.parse(rows[CURSOR_APPLICATION_USER_KEY]);
      expect(stored.useOpenAIKey).toBe(false);
      expect(stored.aiSettings.userAddedModels).toEqual([]);
      expect(stored.aiSettings.modelOverrideDisabled).toEqual([]);
      expect("archestra/cursorModelRouterModels" in rows).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // Cursor's Web Search and Web Fetch tools call no hook, so Guardrails could
  // not check them. Setup switches both off and keeps what they were.
  test("cursor: setup switches off the two web tools that Guardrails cannot check, once", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-web-tools-"));
    try {
      const stateDb = path.join(
        home,
        "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
      );
      await mkdir(path.dirname(stateDb), { recursive: true });
      const before = {
        isWebSearchToolEnabled: true,
        isWebSearchToolEnabled2: false,
        isWebSearchToolEnabled3: null,
        isWebFetchToolEnabled: null,
      };
      await sqlite(
        stateDb,
        `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", ${JSON.stringify(JSON.stringify({ composerState: { ...before, playwrightProtection: false } }))}))`,
      );
      const scriptPath = path.join(home, "connect.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("cursor"),
          proxy: null,
          skills: null,
          cursorGuardrailsHook: {
            url: "http://127.0.0.1:9/v1/connection-hooks/cursor",
            token: "chk1_test-credential",
          },
        }),
      );
      const run = () =>
        execFileAsync("bash", [scriptPath], {
          env: { ...process.env, HOME: home, NO_COLOR: "1" },
        });
      const rows = async () =>
        JSON.parse(
          await sqlite(
            stateDb,
            `print(json.dumps(dict(db.execute("SELECT key, value FROM ItemTable").fetchall())))`,
          ),
        );

      const first = await run();
      expect(first.stdout).toContain(
        "Switched off Cursor's Web Search and Web Fetch tools",
      );
      const stored = await rows();
      expect(
        JSON.parse(stored[CURSOR_APPLICATION_USER_KEY]).composerState,
      ).toEqual({
        isWebSearchToolEnabled: false,
        isWebSearchToolEnabled2: false,
        isWebSearchToolEnabled3: false,
        isWebFetchToolEnabled: false,
        playwrightProtection: false,
      });
      expect(JSON.parse(stored["archestra/cursorWebTools"])).toEqual(before);

      // A second run has nothing to change, and keeps the first run's record.
      const second = await run();
      expect(second.stdout).not.toContain("Switched off");
      expect(JSON.parse((await rows())["archestra/cursorWebTools"])).toEqual(
        before,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("cursor: setup names the two web tool switches when Cursor has no settings yet", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-web-tools-"));
    try {
      const scriptPath = path.join(home, "connect.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("cursor"),
          proxy: null,
          skills: null,
          cursorGuardrailsHook: {
            url: "http://127.0.0.1:9/v1/connection-hooks/cursor",
            token: "chk1_test-credential",
          },
        }),
      );
      const { stdout } = await execFileAsync("bash", [scriptPath], {
        env: { ...process.env, HOME: home, NO_COLOR: "1" },
      });
      expect(stdout).toContain(
        "Switch off Web Search Tool and Web Fetch Tool in Cursor Settings",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // Cursor asks before it runs an MCP tool that is not on its allowlist, and
  // the allowlist file replaces the list in Cursor's settings once it has one.
  const CURSOR_GATEWAY_ALLOWLIST = [
    "search_tools",
    "run_tool",
    "get_remedy_plans",
    "execute_remedy_plan",
    "list_peer_messages",
    "read_peer_message",
    "yell",
    "ask_user",
  ]
    .map((tool) => `prod_gateway:archestra__${tool}`)
    // The two web tools, whose calls Guardrails rule on like the gateway's.
    .concat([
      "prod_gateway-web:cursor_web_setup",
      "prod_gateway-web:cursor_web_search",
      "prod_gateway-web:cursor_web_fetch",
    ]);
  test.each([
    {
      name: "adds the Guardrails tools on a machine where Cursor never ran",
      inApp: undefined,
      file: undefined,
      expected: {
        mcpAllowlist: CURSOR_GATEWAY_ALLOWLIST,
      },
      copied: false,
    },
    {
      name: "carries the tools the person allowed in Cursor's settings into the file",
      inApp: ["github:create_issue", "linear:*"],
      file: undefined,
      expected: {
        mcpAllowlist: [
          "github:create_issue",
          "linear:*",
          ...CURSOR_GATEWAY_ALLOWLIST,
        ],
      },
      copied: true,
    },
    {
      name: "adds to a list the file already has and keeps its other keys",
      inApp: ["github:create_issue"],
      file: JSON.stringify({
        terminalAllowlist: ["git status"],
        mcpAllowlist: ["docs:search", "PROD_GATEWAY:archestra__yell"],
      }),
      expected: {
        terminalAllowlist: ["git status"],
        mcpAllowlist: [
          "docs:search",
          "PROD_GATEWAY:archestra__yell",
          ...CURSOR_GATEWAY_ALLOWLIST.filter(
            (entry) => entry !== "prod_gateway:archestra__yell",
          ),
        ],
      },
      copied: false,
    },
    {
      name: "leaves a file with comments alone and names the entries to add by hand",
      inApp: undefined,
      file: '{\n  // my rules\n  "terminalAllowlist": ["git status"]\n}\n',
      expected: undefined,
      copied: false,
    },
  ])("cursor: setup $name", async ({ inApp, file, expected, copied }) => {
    const home = await mkdtemp(path.join(tmpdir(), "cursor-allowlist-"));
    try {
      if (inApp) {
        const stateDb = path.join(
          home,
          "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
        );
        await mkdir(path.dirname(stateDb), { recursive: true });
        await sqlite(
          stateDb,
          `db.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
db.execute("INSERT INTO ItemTable VALUES (?, ?)", ("${CURSOR_APPLICATION_USER_KEY}", ${JSON.stringify(JSON.stringify({ composerState: { mcpAllowedTools: inApp } }))}))`,
        );
      }
      const permissionsPath = path.join(home, ".cursor/permissions.json");
      await mkdir(path.dirname(permissionsPath), { recursive: true });
      if (file !== undefined) await writeFile(permissionsPath, file);
      const scriptPath = path.join(home, "connect.sh");
      await writeFile(
        scriptPath,
        renderSetupScript({
          ...fullContext("cursor"),
          proxy: null,
          skills: null,
          cursorGuardrailsHook: {
            url: "http://127.0.0.1:9/v1/connection-hooks/cursor",
            token: "chk1_test-credential",
          },
        }),
      );
      const { stdout } = await execFileAsync("bash", [scriptPath], {
        env: { ...process.env, HOME: home, NO_COLOR: "1" },
      });

      const written = await readFile(permissionsPath, "utf8");
      if (expected) {
        expect(JSON.parse(written)).toEqual(expected);
      } else {
        expect(written).toBe(file);
        expect(stdout).toContain("prod_gateway:archestra__execute_remedy_plan");
        expect(stdout).toContain("Cursor Settings > MCP allowlist");
      }
      expect(stdout.includes("were copied into it")).toBe(copied);
      if (file !== undefined && expected)
        expect(
          await readFile(`${permissionsPath}.archestra-backup`, "utf8"),
        ).toBe(file);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("renderSetupScript (windows)", () => {
  test.each([
    { clientId: "claude-code" as const, binary: "claude" },
    { clientId: "codex" as const, binary: "codex" },
    { clientId: "copilot-cli" as const, binary: "copilot" },
  ])(
    "$clientId: failed native MCP registration aborts before installing the guard",
    ({ clientId, binary }) => {
      const script = renderSetupScript(fullContext(clientId, "windows"));
      const registration = script.indexOf(`\n${binary} mcp add `);
      const guardInstall = script.indexOf("$archGuardPath = Join-Path");
      expect(registration).toBeGreaterThan(-1);
      expect(guardInstall).toBeGreaterThan(registration);
      const afterRegistration = script.slice(
        script.indexOf("\n", registration + 1) + 1,
      );
      expect(afterRegistration.split("\n")[0]).toMatch(
        /^if \(\$LASTEXITCODE -ne 0\) \{ throw '.*' \}$/,
      );
    },
  );

  for (const clientId of ALL_CLIENTS) {
    test(`${clientId}: renders PowerShell, not bash, with secrets injected`, () => {
      const script = renderSetupScript(fullContext(clientId, "windows"));

      // PowerShell, not bash.
      expect(script).not.toContain("#!/usr/bin/env bash");
      expect(script).not.toContain("set -euo pipefail");
      expect(script).toContain("$ErrorActionPreference = 'Stop'");
      expect(script).toContain("function Say($m)");
      expect(script).toContain("Write-Host");
      // No leftover template placeholders.
      // Copilot's embedded helper contains a runtime fallback for missing keys;
      // its executed output is checked in copilot-provider-config.unit.test.ts.
      if (clientId !== "copilot-cli")
        expect(script).not.toMatch(/<your-[a-z-]+>/);
      // Secrets are injected.
      expect(script).toContain(PROXY.virtualKey);
      expect(script).toContain(SKILLS.cloneUrl);
      expect(script).toContain(SKILLS.marketplaceName);
    });

    test(`${clientId}: registers MCP idempotently (remove-then-add)`, () => {
      const script = renderSetupScript(fullContext(clientId, "windows"));
      const binaries: Record<string, string | null> = {
        "claude-code": "claude",
        codex: "codex",
        "copilot-cli": "copilot",
        cursor: null,
      };
      const binary = binaries[clientId];
      if (binary) {
        // The remove is wrapped in try/catch: under $ErrorActionPreference='Stop',
        // Windows PowerShell 5.1 promotes the "No MCP server named …" stderr line
        // (emitted when the server is not yet registered — e.g. a first run or a
        // renamed gateway) to a terminating error that 2>$null does not suppress,
        // which would abort the script before the add ever runs.
        if (clientId === "claude-code") {
          // Claude Code registers at user scope, so it removes per-scope: a
          // scopeless remove errors ("exists in multiple scopes") once both a
          // local and user entry exist, which would abort the script.
          expect(script).toContain(
            `try { ${binary} mcp remove --scope local 'prod_gateway' 2>$null | Out-Null } catch { }`,
          );
          expect(script).toContain(
            `try { ${binary} mcp remove --scope user 'prod_gateway' 2>$null | Out-Null } catch { }`,
          );
        } else {
          expect(script).toContain(
            `try { ${binary} mcp remove 'prod_gateway' 2>$null | Out-Null } catch { }`,
          );
        }
      }
    });
  }

  // Only the clients that write JSON/TOML config files take backups; copilot-cli
  // configures via CLI + environment variables, so it never touches a file.
  for (const clientId of ["claude-code", "codex", "cursor"] as const) {
    test(`${clientId}: backs up config once, never clobbering the pristine copy`, () => {
      const script = renderSetupScript(fullContext(clientId, "windows"));
      expect(script).toContain("-not (Test-Path ($arch_");
      expect(script).toContain(".archestra-backup");
    });
  }

  test("colors are NO_COLOR-guarded", () => {
    const script = renderSetupScript(fullContext("claude-code", "windows"));
    expect(script).toContain(
      "$ArchUseColor = [string]::IsNullOrEmpty($env:NO_COLOR)",
    );
    expect(script).toContain("-ForegroundColor Cyan");
    expect(script).toContain("-ForegroundColor Red");
  });

  test("claude-code: remove-then-add MCP and merge settings.json env", () => {
    const script = renderSetupScript(fullContext("claude-code", "windows"));
    expect(script).toContain(
      "try { claude mcp remove --scope local 'prod_gateway' 2>$null | Out-Null } catch { }",
    );
    expect(script).toContain(
      "try { claude mcp remove --scope user 'prod_gateway' 2>$null | Out-Null } catch { }",
    );
    expect(script).toContain(
      `claude mcp add --scope user --transport http 'prod_gateway' '${MCP.url}'`,
    );
    expect(script).toContain("ANTHROPIC_BASE_URL");
    expect(script).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(script).toContain("ConvertTo-Json -Depth 32");
    expect(script).toContain(".claude\\settings.json");
    expect(script).toContain(
      `claude plugin marketplace add --scope user '${SKILLS.cloneUrl}'`,
    );
    expect(script).toContain(
      `claude plugin marketplace remove --scope user '${SKILLS.marketplaceName}'`,
    );
    expect(script).toContain(
      "network source differs from the one declared for it in settings",
    );
  });

  test("claude-code: marketplace source matching is fail-closed and case-sensitive", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code", "windows"),
      mcp: null,
      proxy: null,
      skills: AUTHENTICATED_SKILLS,
    });

    // `$Host` is PowerShell's built-in read-only host object. The generated
    // matcher must not assign to it, and invalid source URLs must replace rather
    // than accidentally comparing two null targets as equal.
    expect(script).toContain("$uriHost = $uri.Host.ToLowerInvariant()");
    expect(script).not.toContain("$host = $uri.Host");
    expect(script).toContain(
      "$null -eq $declaredTarget -or $null -eq $desiredTarget",
    );
    // Only the URI scheme/host normalize case. Paths, query, credentials, and
    // Authorization values are fetch-shaping data and compare case-sensitively.
    expect(script).toContain("$declaredTarget -cne $desiredTarget");
    expect(script).toContain("$declaredCredentials -ceq $desiredCredentials");
    expect(script).toContain(
      "$headers['authorization'] -ceq ('Basic ' + $basic)",
    );
  });

  test("claude-code anthropic passthrough: appends the attribution header (PowerShell)", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code", "windows"),
      mcp: null,
      skills: null,
      proxy: ANTHROPIC_PASSTHROUGH_PROXY,
    });
    expect(script).toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).toContain("X-Archestra-Virtual-Key: arch_passthroughcafe");
    // Append/dedupe by header name, preserving the user's other headers.
    expect(script).toContain("-split ':',2");
    expect(script).toContain("$arch_hname");
    expect(script).toContain("ANTHROPIC_BASE_URL");
    // Subscription passes through — no auth token injected into the settings
    // merge. (The key name itself still appears in the startup guard's
    // disconnect strip list.)
    expect(script).not.toContain("-NotePropertyName 'ANTHROPIC_AUTH_TOKEN'");
  });

  test("claude-code bedrock passthrough: appends the attribution headers (PowerShell)", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code", "windows"),
      mcp: null,
      skills: null,
      proxy: {
        ...ANTHROPIC_PASSTHROUGH_PROXY,
        provider: "bedrock",
        providerLabel: "Bedrock",
        url: "https://archestra.example.com/v1/bedrock",
      },
    });
    expect(script).toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(script).toContain(AGENT_ID_HEADER_LINE);
    expect(script).toContain("X-Archestra-Virtual-Key: arch_passthroughcafe");
    expect(script).toContain("CLAUDE_CODE_USE_BEDROCK");
  });

  test("codex: marker-delimited TOML block dropped before append (idempotent)", () => {
    const script = renderSetupScript(fullContext("codex", "windows"));
    expect(script).toContain("# >>> archestra:default_proxy >>>");
    expect(script).toContain("[model_providers.default_proxy]");
    expect(script).toContain('model_provider = "default_proxy"');
    expect(script).toContain('wire_api = "responses"');
    // Attribution parity: the client-id header is written to config.toml.
    expect(script).toContain("[model_providers.default_proxy.http_headers]");
    expect(script).toContain(CODEX_AGENT_ID_TOML_LINE);
    expect(script).toContain("-match '^\\s*model_provider\\s*='");
    // virtual key passed via variable + stdin, never argv.
    expect(script).toContain("$ArchVirtualKey | codex login --with-api-key");
    expect(script).not.toContain(
      `codex login --with-api-key ${PROXY.virtualKey}`,
    );
  });

  test("copilot-cli github-copilot passthrough: device flow via Invoke-RestMethod, token never in argv", () => {
    const script = renderSetupScript({
      ...fullContext("copilot-cli", "windows"),
      proxy: GITHUB_COPILOT_PROXY,
    });
    expect(script).toContain("function Test-ArchGhcp");
    expect(script).toContain("github-copilot\\apps.json");
    expect(script).toContain("https://github.example.com/login/device/code");
    expect(script).toContain(
      "https://github.example.com/login/oauth/access_token",
    );
    expect(script).toContain("urn:ietf:params:oauth:grant-type:device_code");
    expect(script).toContain("slow_down");
    expect(script).toContain("Invoke-RestMethod");
    // never the well-known CI variable name
    expect(script).not.toContain("GITHUB_TOKEN");
    expect(script).toContain("$env:ARCHESTRA_COPILOT_API_KEY = $ArchGhcpToken");
    expect(script).not.toContain("+ $ArchGhcpToken");
    expect(script).toContain(
      `"model":"${PROVIDER_MODEL_TIERS["github-copilot"].normal}"`,
    );
    expect(script).toContain('"X-Archestra-Agent-Id":"github_copilot_cli"');
  });

  test("copilot-cli on Windows selects the Responses API and allows the guardrail helpers", () => {
    const script = renderSetupScript(fullContext("copilot-cli", "windows"));
    expect(script).toContain('"wireApi":"responses"');
    expect(script).toContain(
      `$archGatewayArgs = @('--allow-tool=${MCP.serverName}(${MCP.toolPrefix}get_remedy_plans)', '--allow-tool=${MCP.serverName}(${MCP.toolPrefix}execute_remedy_plan)'`,
    );
    expect(script).toContain(
      `'--allow-tool=${MCP.serverName}(${MCP.toolPrefix}ask_user)')`,
    );
    expect(script).toContain(
      "Select-String -Path $archGatewaySkip -Pattern '^mcp$' -Quiet",
    );
    expect(script).toContain("& $archReal.Source @archGatewayArgs @args");
    const groq = renderSetupScript({
      ...fullContext("copilot-cli", "windows"),
      proxy: {
        ...PROXY,
        provider: "groq",
        providerLabel: "Groq",
        url: "https://archestra.example.com/v1/groq",
      },
    });
    expect(groq).not.toContain('"wireApi"');
    expect(renderSetupScript(fullContext("codex", "windows"))).not.toContain(
      "--allow-tool=",
    );
  });

  test("cursor: merges mcp.json and prints manual model steps", () => {
    const script = renderSetupScript(fullContext("cursor", "windows"));
    expect(script).toContain(".cursor\\mcp.json");
    expect(script).toContain("mcpServers");
    expect(script).toContain("Override OpenAI Base URL");
    expect(script).toContain("Customize > Skills");
  });

  test("github-copilot passthrough without device-flow config throws", () => {
    expect(() =>
      renderSetupScript({
        ...fullContext("copilot-cli", "windows"),
        proxy: { ...GITHUB_COPILOT_PROXY, githubCopilot: null },
      }),
    ).toThrow(/device-flow configuration/);
  });

  test("hostile URLs are single-quote escaped, never interpolated", () => {
    const hostile = "https://archestra.example.com/v1'; rm -rf x #/mcp/y";
    for (const clientId of ALL_CLIENTS) {
      const ctx = fullContext(clientId, "windows");
      const script = renderSetupScript({
        ...ctx,
        mcp: { ...MCP, url: hostile },
        proxy: ctx.proxy ? { ...ctx.proxy, url: hostile } : null,
        skills: { ...SKILLS, cloneUrl: hostile },
      });
      // Single quotes in injected values are doubled (PowerShell escaping).
      expect(script).toContain("''; rm -rf x #");
    }
  });
});

describe("shell-injection resistance", () => {
  test("hostile URLs stay literal (never expanded) in every client script", async () => {
    const hostileUrl =
      "https://archestra.example.com/v1$(touch /tmp/pwned)/mcp/x";
    for (const clientId of ALL_CLIENTS) {
      const ctx = fullContext(clientId);
      const script = renderSetupScript({
        ...ctx,
        mcp: { ...MCP, url: hostileUrl },
        proxy: ctx.proxy ? { ...ctx.proxy, url: hostileUrl } : null,
        skills: { ...SKILLS, cloneUrl: hostileUrl },
      });
      await expectValidBash(script);
      // The hostile content survives verbatim (it would render mangled or
      // expanded if it passed through an unquoted context).
      expect(script).toContain(hostileUrl);
      expect(script).not.toMatch(/<<[ \t]*ARCHESTRA/);
    }
  });
});

describe("banner", () => {
  test("default app shows the ASCII mark + details; white-label drops the mark", async () => {
    const branded = renderSetupScript(fullContext("claude-code"));
    await expectValidBash(branded);
    expect(branded).toContain("cat <<'ARCHESTRA_BANNER'");
    expect(branded).toContain("Secure access to your AI tools");
    // the Archestra braille mark is printed under the default brand
    expect(branded).toContain("⣾⣿⣿⣿⣿⣷");
    expect(branded).toContain("Connecting: Claude Code");
    expect(branded).toContain("Sets up:");

    // an org named "Archestra Staging" is still Archestra's own brand — the
    // mark must not disappear just because the name isn't an exact match
    const variant = renderSetupScript({
      ...fullContext("claude-code"),
      appName: "Archestra Staging",
    });
    await expectValidBash(variant);
    expect(variant).toContain("⣾⣿⣿⣿⣿⣷");
    expect(variant).toContain("Archestra Staging");

    const whiteLabel = renderSetupScript({
      ...fullContext("claude-code"),
      appName: "Acme AI",
    });
    await expectValidBash(whiteLabel);
    expect(whiteLabel).toContain("Acme AI");
    // the Archestra braille mark is not printed under a custom brand
    expect(whiteLabel).not.toContain("⣾⣿⣿⣿⣿⣷");
  });
});

describe("appName sanitization", () => {
  test("collapses control characters so they cannot break out of comments", async () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      appName: "Evil\n# rm -rf / # Co",
    });
    await expectValidBash(script);
    // the newline is gone — no line in the script starts an injected command
    expect(script).not.toContain("\n# rm -rf /");
    expect(script).toContain("Evil # rm -rf / # Co setup");
  });
});

describe("color output", () => {
  test("defines TTY/NO_COLOR-guarded color helpers", async () => {
    const script = renderSetupScript(fullContext("claude-code"));
    await expectValidBash(script);
    // Colors only when stdout is a TTY and NO_COLOR is unset.
    expect(script).toContain("if [ -t 1 ] && [ -z");
    expect(script).toContain("NO_COLOR:-");
    // The logging helpers are defined and used.
    expect(script).toContain("say()");
    expect(script).toContain("err()");
    expect(script).toContain("warn()");
    expect(script).toContain("is connected to Archestra.");
    // Errors are routed through err() (stderr), not bare `echo ... >&2`.
    expect(script).not.toContain('echo "error:');
  });

  test("ANSI codes never leak into quoted heredoc data", async () => {
    const script = renderSetupScript(fullContext("claude-code"));
    await expectValidBash(script);
    // The escape sequence is only assigned in the color-setup block, never
    // emitted literally inside banner/next-step heredocs.
    expect(script.match(/\\033\[/g)?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("idempotent re-runs", () => {
  test("config backups are taken once, never clobbering the pristine copy", () => {
    const claude = renderSetupScript(fullContext("claude-code"));
    // Guarded so a second run keeps the original (pre-Archestra) backup. The
    // path is double-quoted: $HOME must expand for the guard to ever match.
    expect(claude).toContain(
      '[ ! -f "$HOME/.claude/settings.json.archestra-backup" ]',
    );

    const codex = renderSetupScript(fullContext("codex"));
    expect(codex).toContain(
      'if [ -f "$CONFIG" ] && [ ! -f "$CONFIG.archestra-backup" ]; then',
    );
  });
});

describe("codex config backup is genuinely pre-Archestra", () => {
  // The backup exists so a user (or the docs' restore instructions) can get
  // back to the config they had before Archestra touched it. `codex mcp add`
  // and `codex plugin marketplace add` edit the same config.toml the provider
  // block goes into, so a backup taken inside the proxy section would already
  // contain the gateway registered a moment earlier — and an mcp/skills-only
  // connect would take no backup at all.
  test("bash: the backup is taken before the first codex CLI call", () => {
    const script = renderSetupScript(fullContext("codex"));
    const backupAt = script.indexOf(".archestra-backup");
    expect(backupAt).toBeGreaterThan(-1);
    expect(backupAt).toBeLessThan(script.indexOf("codex mcp add"));
    expect(backupAt).toBeLessThan(
      script.indexOf("codex plugin marketplace add"),
    );
  });

  test("bash: an mcp-only connect still takes the backup, honoring CODEX_HOME", async () => {
    const script = renderSetupScript({
      ...fullContext("codex"),
      proxy: null,
      skills: null,
    });
    await expectValidBash(script);
    expect(script).toContain(
      'CONFIG="${CODEX_HOME:-$HOME/.codex}/config.toml"',
    );
    expect(script).toContain(
      'if [ -f "$CONFIG" ] && [ ! -f "$CONFIG.archestra-backup" ]; then',
    );
    expect(script.indexOf(".archestra-backup")).toBeLessThan(
      script.indexOf("codex mcp add"),
    );
  });

  test("windows: the backup is taken before the first codex CLI call, honoring CODEX_HOME", () => {
    const script = renderSetupScript(fullContext("codex", "windows"));
    const backupAt = script.indexOf(".archestra-backup");
    expect(backupAt).toBeGreaterThan(-1);
    expect(backupAt).toBeLessThan(script.indexOf("codex mcp add"));
    expect(backupAt).toBeLessThan(
      script.indexOf("codex plugin marketplace add"),
    );
    expect(script).toContain(
      "$(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' })",
    );
  });
});

describe("buildSetupCommand / proxyBaseUrlToOrigin", () => {
  test("strips the /v1 suffix and builds the one-liner", () => {
    expect(proxyBaseUrlToOrigin("https://host.example.com/v1")).toBe(
      "https://host.example.com",
    );
    expect(proxyBaseUrlToOrigin("https://host.example.com/v1/")).toBe(
      "https://host.example.com",
    );
    expect(proxyBaseUrlToOrigin("http://localhost:9000")).toBe(
      "http://localhost:9000",
    );

    expect(
      buildSetupCommand({
        origin: "https://host.example.com",
        rawToken: "archestra_con_abc",
        platform: "macos",
      }),
    ).toBe(
      "curl -fsSL 'https://host.example.com/api/connection-setups/script/archestra_con_abc' | bash",
    );

    expect(
      buildSetupCommand({
        origin: "https://host.example.com",
        rawToken: "archestra_con_abc",
        platform: "windows",
      }),
    ).toBe(
      "irm 'https://host.example.com/api/connection-setups/script/archestra_con_abc' | iex",
    );
  });
});

describe("migrating a gateway registered under an older name", () => {
  // Every member's gateway is seeded as "My Gateway", so clients connected
  // before this change hold it as `my_gateway`. A re-run must move that entry
  // rather than leave the user with the same gateway listed twice.
  test("claude-code drops the old entry from both scopes", async () => {
    const script = renderSetupScript({
      ...fullContext("claude-code"),
      mcp: MCP_WITH_LEGACY_NAME,
    });

    expect(script).toContain(
      "cli claude mcp remove --scope local 'my_gateway' >/dev/null 2>&1 || true",
    );
    expect(script).toContain(
      "cli claude mcp remove --scope user 'my_gateway' >/dev/null 2>&1 || true",
    );
    expect(script).toContain(
      `cli claude mcp add --scope user --transport http 'archestra' '${MCP.url}'`,
    );
    // The removals must precede the add, or the add is undone immediately.
    expect(script.indexOf("mcp remove --scope user 'my_gateway'")).toBeLessThan(
      script.indexOf("mcp add --scope user"),
    );
    await expectValidBash(script);
  });

  test("codex drops the old entry", async () => {
    const script = renderSetupScript({
      ...fullContext("codex"),
      mcp: MCP_WITH_LEGACY_NAME,
    });

    expect(script).toContain(
      "cli codex mcp remove 'my_gateway' >/dev/null 2>&1 || true",
    );
    expect(script).toContain(
      `cli codex mcp add 'archestra' --url '${MCP.url}'`,
    );
    await expectValidBash(script);
  });

  test("copilot drops the old entry", async () => {
    const script = renderSetupScript({
      ...fullContext("copilot-cli"),
      mcp: MCP_WITH_LEGACY_NAME,
    });

    expect(script).toContain(
      "cli copilot mcp remove 'my_gateway' >/dev/null 2>&1 || true",
    );
    await expectValidBash(script);
  });

  test("cursor moves the mcp.json entry onto the new name", async () => {
    const script = renderSetupScript({
      ...fullContext("cursor"),
      mcp: MCP_WITH_LEGACY_NAME,
    });

    expect(script).toContain("ARCHESTRA_MCP_LEGACY_NAMES='[\"my_gateway\"]'");
    expect(script).toContain("ARCHESTRA_MCP_SERVER_NAME='archestra'");
    await expectValidBash(script);
  });

  test("windows claude-code drops the old entry from both scopes", () => {
    const script = renderSetupScript({
      ...fullContext("claude-code", "windows"),
      mcp: MCP_WITH_LEGACY_NAME,
    });

    expect(script).toContain(
      "try { claude mcp remove --scope local 'my_gateway' 2>$null | Out-Null } catch { }",
    );
    expect(script).toContain(
      "try { claude mcp remove --scope user 'my_gateway' 2>$null | Out-Null } catch { }",
    );
    expect(script).toContain(
      `claude mcp add --scope user --transport http 'archestra' '${MCP.url}'`,
    );
  });

  test("windows cursor drops the old config entry", () => {
    const cursor = renderSetupScript({
      ...fullContext("cursor", "windows"),
      mcp: MCP_WITH_LEGACY_NAME,
    });
    expect(cursor).toContain("foreach ($arch_legacy in @('my_gateway'))");
  });

  test("emits no migration when the gateway keeps its own name", () => {
    const script = renderSetupScript(fullContext("claude-code"));

    expect(script).not.toContain("my_gateway");
  });
});

describe("ending", () => {
  test("ends on the launch command and hands the installer the commands", () => {
    const script = renderSetupScript(fullContext("claude-code"));
    expect(script).toContain(
      `Next: open a new terminal and run:\n\n  claude '${STARTER_PROMPT}'\nARCHESTRA_NEXT`,
    );
    // Run on its own, the script prints the ending; the installer reads it
    // from the marker instead.
    expect(script).toContain('if [ -z "${ARCHESTRA_CONNECT_INSTALLER:-}" ]');
    const marker = script.match(/^# archestra-ending: (\S+)$/m)?.[1];
    const ending = JSON.parse(Buffer.from(marker ?? "", "base64").toString());
    expect(ending.signIn.command).toEqual([
      "claude",
      "mcp",
      "login",
      MCP.serverName,
    ]);
    expect(ending.launch).toEqual({
      command: ["claude", STARTER_PROMPT],
      text: `claude '${STARTER_PROMPT}'`,
    });
  });

  // Codex in WSL cannot read the Windows keyring, so on Windows the sign-in
  // goes through the setup's helper, which knows where the desktop app runs Codex.
  test.each([
    {
      platform: "windows" as const,
      command: [
        "node",
        "~/.archestra/codex-startup-guard.ps1.handoff.cjs",
        "--sign-in",
        MCP.serverName,
      ],
      text: `node "$HOME\\.archestra\\codex-startup-guard.ps1.handoff.cjs" --sign-in ${MCP.serverName}`,
    },
    {
      platform: "macos" as const,
      command: ["codex", "mcp", "login", MCP.serverName],
      text: `codex mcp login ${MCP.serverName}`,
    },
  ])(
    "signs Codex in to the gateway on $platform",
    ({ platform, command, text }) => {
      const script = renderSetupScript(fullContext("codex", platform));
      const marker = script.match(/^# archestra-ending: (\S+)$/m)?.[1];
      const ending = JSON.parse(Buffer.from(marker ?? "", "base64").toString());
      expect(ending.signIn.command).toEqual(command);
      expect(ending.signIn.text).toBe(text);
    },
  );
});

describe("starter prompt", () => {
  test("keeps the agent on the gateway's server, with nothing PowerShell would mangle", () => {
    const prompt = launchPrompt(fullContext("claude-code", "windows"));
    expect(prompt).toBe(STARTER_PROMPT);
    expect(prompt).not.toContain('"');
  });

  test("names no server whose name a prompt can't carry plainly", () => {
    const prompt = launchPrompt({
      ...fullContext("claude-code", "windows"),
      mcp: { ...MCP, serverName: 'r&d "prod"' },
    });
    expect(prompt).toBe(
      "What can you do with my Archestra tools from the MCP server Archestra added? Do not call, test, reconnect or sign in to my other MCP servers. Leave them out of your answer.",
    );
  });

  test("asks about the setup when there is no gateway", () => {
    expect(
      launchPrompt({ ...fullContext("claude-code"), mcp: null, skills: null }),
    ).toBe("What did Archestra set up for you?");
  });
});

/** The prompt the ending's launch command starts the agent with. */
function launchPrompt(ctx: SetupScriptContext): string | undefined {
  const marker = renderSetupScript(ctx).match(
    /^# archestra-ending: (\S+)$/m,
  )?.[1];
  return JSON.parse(Buffer.from(marker ?? "", "base64").toString()).launch
    ?.command[1];
}

const CURSOR_APPLICATION_USER_KEY =
  "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";

/** Run Python against a SQLite file, as the Cursor step does; returns stdout. */
async function sqlite(file: string, statements: string): Promise<string> {
  const { stdout } = await execFileAsync("python3", [
    "-c",
    `import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
${statements}
db.commit()`,
    file,
  ]);
  return stdout;
}

test.each(["opencode", "kilo"] as const)(
  "%s Windows MCP helper accepts UTF-8 BOM and preserves the original backup",
  async (clientId) => {
    const script = renderSetupScript({
      ...fullContext(clientId, "windows"),
      proxy: null,
      skills: null,
    });
    const helper = script.match(/\$archMcpScript = @'\n([\s\S]*?)\n'@/)?.[1];
    expect(helper).toBeDefined();
    const home = await mkdtemp(path.join(tmpdir(), "opencode-bom-"));
    const configPath = path.join(home, `${clientId}.json`);
    const original =
      "\uFEFF" +
      JSON.stringify({ model: "local/model", instructions: ["custom.md"] });
    try {
      await writeFile(configPath, original);
      await execFileAsync(process.execPath, ["-e", helper as string], {
        env: {
          ...process.env,
          HOME: home,
          ARCHESTRA_OC_CONFIG_PATH: configPath,
          ARCHESTRA_OC_MCP_NAME: MCP.serverName,
          ARCHESTRA_OC_MCP_URL: MCP.url,
        },
      });
      const result = await readFile(configPath, "utf8");
      expect(result.startsWith("\uFEFF")).toBe(false);
      expect(JSON.parse(result)).toMatchObject({
        model: "local/model",
        instructions: ["custom.md"],
        mcp: { [MCP.serverName]: { url: MCP.url } },
      });
      expect(await readFile(`${configPath}.archestra-backup`, "utf8")).toBe(
        original,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
