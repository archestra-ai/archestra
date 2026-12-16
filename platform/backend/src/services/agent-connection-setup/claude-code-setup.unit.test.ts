import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { EXTERNAL_AGENT_ID_HEADER } from "@archestra/shared/consts";
import { CLAUDE_CODE_CLIENT_ID } from "@archestra/shared/interactions/client";
import { describe, expect, test } from "vitest";
import {
  PROGRAM_SKIP_REASON,
  programBin,
  readJson,
  removeComputer,
  runSetup,
  type ScratchComputer,
  type SetupTarget,
  scratchComputer,
  setupTargets,
  undoSetup,
} from "./claude-code.test-runners";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "./types";

/**
 * What Claude Code's setup does to its files, run against today's installer
 * script and against the `archestra` program with the plan of the same setup
 * (`claude-code.test-runners.ts`). Each test runs for both, with the same
 * assertions; where the two keep their own bookkeeping (the script's ledger
 * and backup, the program's receipt), a test checks each one's own.
 *
 * Without the program's test build only the script runs.
 */

const AGENT_ID_HEADER_LINE = `${EXTERNAL_AGENT_ID_HEADER}: ${CLAUDE_CODE_CLIENT_ID}`;

const MCP = {
  serverName: "prod_gateway",
  toolPrefix: "archestra__",
  url: "https://archestra.example.com/v1/mcp/prod-gateway",
};

const PROXY: SetupScriptProxySection = {
  authMode: "virtual-key",
  provider: "anthropic",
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
 * injected (the subscription token passes through), only the attribution
 * headers.
 */
const ANTHROPIC_PASSTHROUGH_PROXY: SetupScriptProxySection = {
  ...PROXY,
  authMode: "provider-key",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthroughcafe",
};

const AUTHENTICATED_SKILLS: SetupScriptSkillsSection = {
  cloneUrl:
    "http://token:archestra_mkt_test@stack2.localhost9002/skills/marketplace.git",
  marketplaceName: "acme-skills",
};

/** The system the script is written for: the one the test runs on. */
const PLATFORM = process.platform === "darwin" ? "macos" : "linux";

function setup(overrides: Partial<SetupScriptContext>): SetupScriptContext {
  return {
    clientId: "claude-code",
    platform: PLATFORM,
    appName: "Archestra",
    mcp: null,
    proxy: null,
    skills: null,
    ...overrides,
  };
}

type Settings = {
  env: Record<string, string>;
  permissions: { allow: string[]; [key: string]: unknown };
  [key: string]: unknown;
};

const RULES = [
  "run_tool",
  "get_remedy_plans",
  "execute_remedy_plan",
  "list_peer_messages",
  "read_peer_message",
  "yell",
  "ask_user",
].map((name) => `mcp__prod_gateway__archestra__${name}`);

// Without the program's build, the test output says why only the script ran.
if (!programBin()) test.skip(`the program: ${PROGRAM_SKIP_REASON}`, () => {});

describe.each(setupTargets())("Claude Code setup run by the %s", (target) => {
  /** Runs `contexts` one after another on one computer. */
  async function runAll(
    computer: ScratchComputer,
    contexts: SetupScriptContext[],
    env: Record<string, string> = {},
  ): Promise<void> {
    for (const context of contexts) {
      const result = await runSetup(target, computer, context, env);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    }
  }

  /** settings.json after the proxy setups, over `existing`. */
  async function proxySettings(
    existing: object | null,
    ...proxies: SetupScriptProxySection[]
  ): Promise<Settings> {
    const computer = await scratchComputer({
      before: existing
        ? { ".claude/settings.json": JSON.stringify(existing) }
        : {},
    });
    try {
      await runAll(
        computer,
        proxies.map((proxy) => setup({ proxy })),
      );
      return (await readJson(computer, ".claude/settings.json")) as Settings;
    } finally {
      await removeComputer(computer);
    }
  }

  describe("the LLM proxy in settings.json", () => {
    test("passthrough merge: preserves existing headers, no duplicate on re-run", async () => {
      // Existing user header must survive; ours is appended once and
      // replaced (not duplicated) on a second run.
      const existing = { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Foo: bar" } };
      const first = await proxySettings(existing, ANTHROPIC_PASSTHROUGH_PROXY);
      expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain("X-Foo: bar");
      expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain(
        AGENT_ID_HEADER_LINE,
      );
      expect(first.env.ANTHROPIC_CUSTOM_HEADERS).toContain(
        "X-Archestra-Virtual-Key: arch_passthroughcafe",
      );

      const second = await proxySettings(
        existing,
        ANTHROPIC_PASSTHROUGH_PROXY,
        ANTHROPIC_PASSTHROUGH_PROXY,
      );
      const lines = second.env.ANTHROPIC_CUSTOM_HEADERS.split("\n");
      // Both of our headers appear exactly once after a re-run; the user's
      // stays.
      expect(
        lines.filter((l) => l.startsWith("X-Archestra-Agent-Id:")),
      ).toEqual([AGENT_ID_HEADER_LINE]);
      expect(
        lines.filter((l) => l.startsWith("X-Archestra-Virtual-Key:")),
      ).toEqual(["X-Archestra-Virtual-Key: arch_passthroughcafe"]);
      expect(second.env.ANTHROPIC_CUSTOM_HEADERS).toContain("X-Foo: bar");
    }, 30_000);

    test.each(["arch_", "archestra_"])(
      "switching to passthrough removes %s primary credentials",
      async (prefix) => {
        const passthrough = await proxySettings(
          {
            env: { ANTHROPIC_API_KEY: `${prefix}older-key`, KEEP_ME: "value" },
            permissions: { deny: ["Bash"] },
          },
          { ...PROXY, virtualKey: `${prefix}revoked` },
          ANTHROPIC_PASSTHROUGH_PROXY,
        );
        expect(passthrough.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect(passthrough.env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(passthrough.env.KEEP_ME).toBe("value");
        expect(passthrough.permissions).toEqual({ deny: ["Bash"] });
        expect(passthrough.env.ANTHROPIC_CUSTOM_HEADERS).toContain(
          "X-Archestra-Virtual-Key: arch_passthroughcafe",
        );
      },
      30_000,
    );

    test.each(["arch_stale", "archestra_stale"])(
      "virtual key: removes a stale primary API key (%s)",
      async (credential) => {
        const result = await proxySettings(
          {
            env: {
              ANTHROPIC_API_KEY: credential,
              ANTHROPIC_CUSTOM_HEADERS:
                "X-User: retained\nX-Archestra-Virtual-Key: arch_old-attribution",
            },
          },
          PROXY,
        );
        expect(result.env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY.virtualKey);
        expect(result.env.ANTHROPIC_CUSTOM_HEADERS).toBe(
          `X-User: retained\n${AGENT_ID_HEADER_LINE}`,
        );
      },
      30_000,
    );

    test("virtual key: preserves a provider API key", async () => {
      const result = await proxySettings(
        { env: { ANTHROPIC_API_KEY: "sk-ant-api-provider-key" } },
        PROXY,
      );
      expect(result.env.ANTHROPIC_API_KEY).toBe("sk-ant-api-provider-key");
      expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY.virtualKey);
    }, 30_000);

    test("passthrough preserves provider credentials", async () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: "sk-ant-oat-provider-token",
        ANTHROPIC_API_KEY: "sk-ant-api-provider-key",
        AWS_BEARER_TOKEN_BEDROCK: "provider-bedrock-token",
      };
      const result = await proxySettings({ env }, ANTHROPIC_PASSTHROUGH_PROXY);
      expect(result.env).toMatchObject(env);
    }, 30_000);

    test.each(["arch_", "archestra_"])(
      "bedrock: switching to passthrough removes %s bearer credentials",
      async (prefix) => {
        const proxy: SetupScriptProxySection = {
          ...ANTHROPIC_PASSTHROUGH_PROXY,
          provider: "bedrock",
          providerLabel: "Bedrock",
          url: "https://archestra.example.com/v1/bedrock",
        };
        const passthrough = await proxySettings(
          null,
          { ...proxy, authMode: "virtual-key", virtualKey: `${prefix}revoked` },
          proxy,
        );
        expect(passthrough.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
        const providerCredential = await proxySettings(
          { env: { AWS_BEARER_TOKEN_BEDROCK: "provider-bedrock-token" } },
          proxy,
        );
        expect(providerCredential.env.AWS_BEARER_TOKEN_BEDROCK).toBe(
          "provider-bedrock-token",
        );
      },
      30_000,
    );

    test.each([
      { name: "virtual-key", proxy: PROXY },
      {
        name: "unattributed passthrough",
        proxy: { ...ANTHROPIC_PASSTHROUGH_PROXY, passthroughVirtualKey: null },
      },
    ])(
      "switching to $name removes the old passthrough header",
      async ({ proxy }) => {
        const result = await proxySettings(
          {
            env: {
              ANTHROPIC_CUSTOM_HEADERS:
                "X-Foo: keep\n  x-archestra-virtual-key: arch_revoked\nX-Archestra-Agent-Id: old-client",
            },
          },
          proxy,
        );
        expect(result.env.ANTHROPIC_CUSTOM_HEADERS.split("\n")).toEqual([
          "X-Foo: keep",
          AGENT_ID_HEADER_LINE,
        ]);
        if (proxy.virtualKey)
          expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe(proxy.virtualKey);
      },
      30_000,
    );
  });

  describe("the permission rules of the guardrail helpers", () => {
    /** Runs the tools-only setup `runs` times over `existing`. */
    async function withPermissions(
      existing: object,
      options: { runs?: number; configDir?: string } = {},
    ): Promise<{ computer: ScratchComputer; settings: Settings }> {
      const settingsFile = path.posix.join(
        options.configDir ?? ".claude",
        "settings.json",
      );
      const computer = await scratchComputer({
        before: { [settingsFile]: JSON.stringify(existing) },
        configDir: options.configDir,
      });
      await runAll(
        computer,
        Array.from({ length: options.runs ?? 1 }, () => setup({ mcp: MCP })),
      );
      const settings = (await readJson(computer, settingsFile)) as Settings;
      return { computer, settings };
    }

    test("MCP-only setup adds exact helper rules, preserves restrictions, and is idempotent", async () => {
      const existing = {
        permissions: {
          allow: ["Read", RULES.at(-1)],
          ask: [RULES[1]],
          deny: ["Bash"],
        },
        env: { ANTHROPIC_API_KEY: "provider-key" },
        theme: "dark",
      };
      const { computer, settings } = await withPermissions(existing, {
        runs: 2,
      });
      try {
        expect(settings).toEqual({
          ...existing,
          permissions: {
            ...existing.permissions,
            allow: ["Read", RULES.at(-1), ...RULES.slice(0, -1)],
          },
        });
        expect(settings.permissions.allow.every((r) => !r.includes("*"))).toBe(
          true,
        );
        if (target === "script") {
          // The script's copy of settings.json from before its change.
          expect(
            await readFile(
              path.join(
                computer.home,
                ".claude/settings.json.archestra-backup",
              ),
              "utf8",
            ),
          ).toBe(JSON.stringify(existing));
        }
        await expectOwnRulesOnly(
          target,
          computer,
          ".claude/settings.json",
          existing,
        );
      } finally {
        await removeComputer(computer);
      }
    }, 30_000);

    test("pre-approves the gateway tool runner and leaves a hand-added rule to the user", async () => {
      const runTool = "mcp__prod_gateway__archestra__run_tool";
      const fresh = await withPermissions({});
      try {
        expect(fresh.settings.permissions.allow).toContain(runTool);
        await expectOwnRulesOnly(
          target,
          fresh.computer,
          ".claude/settings.json",
          {},
        );
      } finally {
        await removeComputer(fresh.computer);
      }

      const existing = { permissions: { allow: [runTool] } };
      const handAdded = await withPermissions(existing);
      try {
        expect(
          handAdded.settings.permissions.allow.filter((r) => r === runTool),
        ).toHaveLength(1);
        await expectOwnRulesOnly(
          target,
          handAdded.computer,
          ".claude/settings.json",
          existing,
        );
      } finally {
        await removeComputer(handAdded.computer);
      }
    }, 30_000);

    test("writes the selected Claude configuration directory", async () => {
      const { computer, settings } = await withPermissions(
        {},
        { configDir: "profile" },
      );
      try {
        expect(settings.permissions.allow).toEqual(RULES);
      } finally {
        await removeComputer(computer);
      }
    }, 30_000);
  });

  describe("the skills marketplace", () => {
    /**
     * Runs the skills-only setup against a fake Claude CLI with a structured
     * source declaration that represents HTTP URL credentials as an
     * Authorization header. This catches a setup that always attempts
     * `marketplace add` on a matching fetch identity, and exercises both
     * supported credential representations without claiming that every CLI
     * version persists the header form.
     */
    async function marketplaceRegistration(params?: {
      addFailure?: boolean;
      initialSource?: "matching" | "changed" | "missing";
      initialAutoUpdate?: boolean;
      runs?: number;
    }): Promise<{
      code: number;
      output: string;
      commands: string[];
      settings: Record<string, unknown>;
      launchCheck: boolean;
    }> {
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
      const computer = await scratchComputer({
        before: {
          "claude-config/settings.json": JSON.stringify({
            unrelatedSetting: { keep: true },
            extraKnownMarketplaces: {
              "other-marketplace": {
                source: { source: "git", url: "https://example.com/other.git" },
              },
              ...declaration,
            },
          }),
        },
        configDir: "claude-config",
        claude: fakeClaude(AUTHENTICATED_SKILLS.marketplaceName),
      });
      try {
        let last = { code: 0, stdout: "", stderr: "" };
        for (let run = 0; run < (params?.runs ?? 1); run++) {
          last = await runSetup(
            target,
            computer,
            setup({ skills: AUTHENTICATED_SKILLS }),
            {
              ARCHESTRA_TEST_COMMAND_LOG: computer.log,
              ARCHESTRA_TEST_ADD_FAILURE: params?.addFailure ? "1" : "0",
            },
          );
          if (last.code !== 0) break;
        }
        const launchCheck = await stat(
          path.join(
            computer.home,
            target === "script"
              ? ".archestra/claude-startup-guard.sh"
              : ".archestra/connect/startup/claude-code.json",
          ),
        ).then(
          () => true,
          () => false,
        );
        return {
          code: last.code,
          output: last.stdout + last.stderr,
          commands: (await claudeCallsOfFake(computer)).filter(Boolean),
          settings: await readJson(computer, "claude-config/settings.json"),
          launchCheck,
        };
      } finally {
        await removeComputer(computer);
      }
    }

    const install = `plugin install ${AUTHENTICATED_SKILLS.marketplaceName}@${AUTHENTICATED_SKILLS.marketplaceName}`;
    const header = `Basic ${Buffer.from("token:archestra_mkt_test").toString("base64")}`;

    test("skips re-registration on matching normalized marketplace sources", async () => {
      const result = await marketplaceRegistration({ runs: 2 });
      expect(result.code, result.output).toBe(0);
      expect(result.commands).toEqual([install, install]);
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
              headers: { Authorization: header },
            },
          },
        },
      });
      // The program's plan has no launch check any more; the script keeps
      // its own.
      expect(result.launchCheck).toBe(target === "script");
    }, 30_000);

    test("enables marketplace auto-update so shipped skill revisions reach the client", async () => {
      const added = await marketplaceRegistration({ initialSource: "missing" });
      const existing = await marketplaceRegistration();
      for (const result of [added, existing]) {
        expect(result.code, result.output).toBe(0);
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
    }, 30_000);

    test("keeps a user's explicit marketplace auto-update choice", async () => {
      const result = await marketplaceRegistration({
        initialAutoUpdate: false,
        runs: 2,
      });
      expect(result.code, result.output).toBe(0);
      expect(result.settings).toMatchObject({
        extraKnownMarketplaces: {
          [AUTHENTICATED_SKILLS.marketplaceName]: { autoUpdate: false },
        },
      });
    }, 30_000);

    test("replaces only a changed user marketplace source before installing skills", async () => {
      const result = await marketplaceRegistration({
        initialSource: "changed",
      });
      expect(result.code, result.output).toBe(0);
      expect(result.commands).toEqual([
        `plugin marketplace remove --scope user ${AUTHENTICATED_SKILLS.marketplaceName}`,
        `plugin marketplace add --scope user ${AUTHENTICATED_SKILLS.cloneUrl}`,
        install,
      ]);
      expect(result.settings).toMatchObject({
        unrelatedSetting: { keep: true },
        extraKnownMarketplaces: {
          "other-marketplace": {
            source: { source: "git", url: "https://example.com/other.git" },
          },
          [AUTHENTICATED_SKILLS.marketplaceName]: {
            source: { headers: { Authorization: header } },
          },
        },
      });
    }, 30_000);

    test("stops before installing skills when marketplace registration fails", async () => {
      const result = await marketplaceRegistration({
        addFailure: true,
        initialSource: "missing",
      });
      expect(result.code).toBe(1);
      expect(result.commands).not.toContain(install);
      expect(result.output).not.toContain("INSTALL_RAN");
      // Each says it in its own words: the script that the skills are not
      // installed, the program which step did not work and that it put
      // back what it changed.
      expect(result.output).toContain(
        target === "script"
          ? "Shared skills were not installed."
          : 'Step "claude-code.marketplace" did not work',
      );
    }, 30_000);
  });
});

/**
 * The setup added only its own permission rules: the script lists them in
 * its ledger, and a disconnect of the program leaves settings.json as it was
 * before, with the person's own rules.
 */
async function expectOwnRulesOnly(
  target: SetupTarget,
  computer: ScratchComputer,
  settingsFile: string,
  existing: { permissions?: { allow?: unknown[] } },
): Promise<void> {
  const own = (existing.permissions?.allow ?? []) as string[];
  if (target === "script") {
    const ledger = await readJson(
      computer,
      ".archestra/claude-appa-permissions.json",
    );
    expect(ledger).toEqual({
      prod_gateway: RULES.filter((rule) => !own.includes(rule)),
    });
    return;
  }
  const undone = await undoSetup(computer);
  expect(undone.code, undone.stdout + undone.stderr).toBe(0);
  const after = await readJson(computer, settingsFile);
  expect(after).toEqual(existing);
}

/**
 * A fake `claude` that keeps the marketplace declarations in
 * `$CLAUDE_CONFIG_DIR/settings.json`, and logs each call.
 */
function fakeClaude(marketplace: string): string {
  return `#!/usr/bin/env node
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
  const marketplace = ${JSON.stringify(marketplace)};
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
`;
}

/** The calls of {@link fakeClaude}: one line of arguments each. */
async function claudeCallsOfFake(computer: ScratchComputer): Promise<string[]> {
  const text = await readFile(computer.log, "utf8").catch(() => "");
  return text.trim().split("\n");
}
