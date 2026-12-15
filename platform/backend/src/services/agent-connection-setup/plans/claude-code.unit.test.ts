import {
  CONNECT_APP_FOOTPRINT,
  type ConnectPathRef,
  type ConnectPlan,
  ConnectPlanSchema,
} from "@archestra/shared/connect";
import {
  EXTERNAL_AGENT_ID_HEADER,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared/consts";
import { CLAUDE_CODE_CLIENT_ID } from "@archestra/shared/interactions/client";
import { describe, expect, test } from "vitest";
import {
  CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
  claudeCodeAppaPermissionRules,
} from "../agents/claude-code";
import { CLAUDE_APPA_PERMISSION_TOOL_NAMES } from "../guard/clients/claude-code";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildClaudeCodePlan } from "./claude-code";
import {
  CLAUDE_CODE_STARTUP_BLOCK,
  claudeCodeStartupWrapper,
} from "./startup-wrapper";

const ORIGIN = "https://archestra.example.com";

const MCP = {
  serverName: "prod_gateway",
  toolPrefix: "archestra__",
  url: `${ORIGIN}/v1/mcp/prod-gateway`,
};

const ANTHROPIC_KEY: SetupScriptProxySection = {
  authMode: "virtual-key",
  provider: "anthropic",
  providerLabel: "Anthropic",
  baseUrl: `${ORIGIN}/v1`,
  url: `${ORIGIN}/v1/anthropic/profile-123`,
  proxyName: "default_proxy",
  virtualKey: "arch_virtual_key_value",
  virtualKeyName: "Connection setup",
  passthroughVirtualKey: null,
  model: null,
};

const ANTHROPIC_PASSTHROUGH: SetupScriptProxySection = {
  ...ANTHROPIC_KEY,
  authMode: "provider-key",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthrough_value",
};

const BEDROCK: SetupScriptProxySection = {
  ...ANTHROPIC_PASSTHROUGH,
  provider: "bedrock",
  providerLabel: "Amazon Bedrock",
  url: `${ORIGIN}/v1/bedrock/profile-123`,
  passthroughVirtualKey: null,
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_token123/repo.git`,
  marketplaceName: "acme-skills",
  pluginNames: ["acme-tools", "Acme Review"],
};

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
    clientId: "claude-code",
    platform: "macos",
    appName: "Archestra",
    mcp: MCP,
    proxy: ANTHROPIC_KEY,
    skills: SKILLS,
    managedInstructionsSource: {
      url: `${ORIGIN}/v1/connection-instructions`,
      token: "cmi1_instructions_token",
    },
    ...overrides,
  };
}

function plan(
  ctx: SetupScriptContext,
  grant: { appVersion: string | null } | null = null,
): ConnectPlan {
  const built = buildClaudeCodePlan({
    setup: {} as never,
    grant,
    context: ctx,
    plan: {
      format: 1,
      clientId: "claude-code",
      setupId: "00000000-0000-4000-8000-000000000001",
      revision: 1,
      baseUrl: ORIGIN,
      deploymentId: "deployment-1",
      revokeToken: "revoke-token",
    },
  });
  // Every plan is valid as the route returns it.
  return ConnectPlanSchema.parse(built);
}

function step<T extends ConnectPlan["steps"][number]["type"]>(
  built: ConnectPlan,
  id: string,
  type: T,
): Extract<ConnectPlan["steps"][number], { type: T }> {
  const found = built.steps.find((candidate) => candidate.id === id);
  expect(found?.type).toBe(type);
  return found as Extract<ConnectPlan["steps"][number], { type: T }>;
}

function descriptor(built: ConnectPlan) {
  return JSON.parse(
    step(built, "claude-code.startup.descriptor", "fileWrite").content,
  );
}

const CLAUDE_JSON = { base: "claudeConfigHome", rel: ".claude.json" };
const SETTINGS = { base: "claudeConfigDir", rel: "settings.json" };

describe("buildClaudeCodePlan", () => {
  test("sets up every part in today's order, each step tagged with its part", () => {
    const built = plan(context());
    expect(built.steps.map((s) => [s.id, s.part])).toEqual([
      ["claude-code.mcp.local.0", "tools"],
      ["claude-code.mcp", "tools"],
      ["claude-code.permissions", "tools"],
      ["claude-code.permissions.notice", "tools"],
      ["claude-code.proxy.stale-api-key", "proxy"],
      ["claude-code.proxy.base-url", "proxy"],
      ["claude-code.proxy.hint", "proxy"],
      ["claude-code.proxy.auth-token", "proxy"],
      ["claude-code.proxy.headers", "proxy"],
      ["claude-code.marketplace", "skills"],
      ["claude-code.skills", "skills"],
      ["claude-code.plugin.acme-tools", "plugins"],
      ["claude-code.plugin.acme-review", "plugins"],
      ["claude-code.startup.descriptor", "launch"],
      ["claude-code.startup.wrapper", "launch"],
      ["claude-code.startup.notice", "launch"],
    ]);
    expect(built.needsGit).toBe(true);
    expect(built).toMatchObject({
      format: 1,
      clientId: "claude-code",
      revision: 1,
      revokeToken: "revoke-token",
    });
  });

  test("registers the gateway at user scope and clears the per-folder entries in every folder", () => {
    const built = plan(
      context({
        mcp: { ...MCP, legacyServerNames: ["archestra", MCP.serverName] },
      }),
    );
    expect(step(built, "claude-code.mcp", "jsonSet")).toMatchObject({
      say: 'Adding Archestra tools as "prod_gateway"',
      file: CLAUDE_JSON,
      at: ["mcpServers", "prod_gateway"],
      value: { type: "http", url: MCP.url },
    });
    expect(step(built, "claude-code.mcp.local.1", "jsonRemove")).toMatchObject({
      file: CLAUDE_JSON,
      at: ["projects", { anyKey: true }, "mcpServers", "archestra"],
      owned: true,
    });
    expect(step(built, "claude-code.mcp.legacy.0", "jsonRemove")).toMatchObject(
      { at: ["mcpServers", "archestra"], owned: true },
    );
    // The server's own name is not a legacy name.
    expect(built.steps.map((s) => s.id)).not.toContain(
      "claude-code.mcp.legacy.1",
    );
  });

  test("allows the gateway's tools with today's exact rules", () => {
    const built = plan(context());
    expect(step(built, "claude-code.permissions", "jsonListAdd")).toMatchObject(
      {
        file: SETTINGS,
        at: ["permissions", "allow"],
        values: claudeCodeAppaPermissionRules(MCP),
      },
    );
    expect(descriptor(built).permissions).toEqual({
      serverName: "prod_gateway",
      toolNames: [...CLAUDE_APPA_PERMISSION_TOOL_NAMES],
      stepId: "claude-code.permissions",
    });
  });

  test("a gateway name that cannot be a rule gets today's warning instead", () => {
    const built = plan(
      context({ mcp: { ...MCP, serverName: "prod gateway" } }),
    );
    expect(step(built, "claude-code.permissions", "note")).toMatchObject({
      level: "warn",
      text: CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
    });
    expect(built.steps.map((s) => s.id)).not.toContain(
      "claude-code.permissions.notice",
    );
    expect(descriptor(built).permissions).toBeNull();
  });

  test("a virtual key goes into the env and replaces no provider sign-in", () => {
    const built = plan(context());
    expect(
      step(built, "claude-code.proxy.auth-token", "jsonSet"),
    ).toMatchObject({
      file: SETTINGS,
      at: ["env", "ANTHROPIC_AUTH_TOKEN"],
      value: "arch_virtual_key_value",
    });
    expect(
      step(built, "claude-code.proxy.stale-api-key", "jsonRemove"),
    ).toMatchObject({
      say: "Routing Claude Code through the Anthropic proxy",
      at: ["env", "ANTHROPIC_API_KEY"],
      when: { stringStartsWith: expect.arrayContaining(["archestra_"]) },
      owned: true,
    });
    const ids = built.steps.map((s) => s.id);
    expect(ids).not.toContain("claude-code.proxy.stale-auth-token");
    expect(ids).not.toContain("claude-code.proxy.note");
  });

  test("passthrough keeps the user's sign-in and names the user in a header", () => {
    const built = plan(context({ proxy: ANTHROPIC_PASSTHROUGH }));
    expect(
      step(built, "claude-code.proxy.stale-auth-token", "jsonRemove"),
    ).toMatchObject({ at: ["env", "ANTHROPIC_AUTH_TOKEN"], owned: true });
    expect(step(built, "claude-code.proxy.headers", "jsonStringLines")).toEqual(
      {
        id: "claude-code.proxy.headers",
        part: "proxy",
        type: "jsonStringLines",
        file: SETTINGS,
        at: ["env", "ANTHROPIC_CUSTOM_HEADERS"],
        dropNames: ["x-archestra-agent-id", "x-archestra-virtual-key"],
        lines: [
          `${EXTERNAL_AGENT_ID_HEADER}: ${CLAUDE_CODE_CLIENT_ID}`,
          `${VIRTUAL_KEY_HEADER}: arch_passthrough_value`,
        ],
      },
    );
    expect(step(built, "claude-code.proxy.note", "note").text).toBe(
      "Your existing Anthropic credentials keep working — only the base URL changed.",
    );
    expect(built.steps.map((s) => s.id)).not.toContain(
      "claude-code.proxy.auth-token",
    );
  });

  test("Bedrock routes through its own keys and says to check the region", () => {
    const built = plan(context({ proxy: BEDROCK }));
    const proxy = built.steps.filter((s) => s.part === "proxy");
    expect(proxy.map((s) => s.id)).toEqual([
      "claude-code.proxy.stale-bearer",
      "claude-code.proxy.use-bedrock",
      "claude-code.proxy.region",
      "claude-code.proxy.bedrock-base-url",
      "claude-code.proxy.hint",
      "claude-code.proxy.headers",
      "claude-code.proxy.region-note",
      "claude-code.proxy.note",
    ]);
    expect(step(built, "claude-code.proxy.region", "jsonSet").value).toBe(
      "us-east-1",
    );
    expect(step(built, "claude-code.proxy.note", "note").text).toBe(
      "Your existing AWS credentials keep working — only the base URL changed.",
    );
    const withKey = plan(
      context({ proxy: { ...BEDROCK, virtualKey: "arch_bedrock_key" } }),
    );
    expect(step(withKey, "claude-code.proxy.bearer", "jsonSet")).toMatchObject({
      at: ["env", "AWS_BEARER_TOKEN_BEDROCK"],
      value: "arch_bedrock_key",
    });
    expect(withKey.steps.map((s) => s.id)).not.toContain(
      "claude-code.proxy.stale-bearer",
    );
  });

  test("installs the marketplace, the skills and each plugin, each undone with claude", () => {
    const built = plan(context());
    expect(
      step(built, "claude-code.marketplace", "claudeCodeMarketplace"),
    ).toMatchObject({
      say: 'Installing the "acme-skills" marketplace',
      name: "acme-skills",
      cloneUrl: SKILLS.cloneUrl,
      autoUpdate: true,
    });
    expect(step(built, "claude-code.plugin.acme-review", "command")).toEqual({
      id: "claude-code.plugin.acme-review",
      part: "plugins",
      type: "command",
      argv: ["claude", "plugin", "install", "Acme Review@acme-skills"],
      onFailure: {
        warn: "Could not install plugin — run 'claude plugin install Acme Review@acme-skills'.",
      },
      present: {
        file: SETTINGS,
        at: ["enabledPlugins", "Acme Review@acme-skills"],
      },
      undo: {
        argv: ["claude", "plugin", "uninstall", "Acme Review@acme-skills"],
        cleanup: [
          {
            type: "jsonRemove",
            file: SETTINGS,
            at: ["enabledPlugins", "Acme Review@acme-skills"],
          },
        ],
      },
    });
  });

  test("a marketplace of plugins only belongs to the plugins part", () => {
    const built = plan(
      context({
        mcp: null,
        proxy: null,
        skills: { ...SKILLS, hasSkills: false, pluginNames: ["acme-tools"] },
      }),
    );
    expect(built.steps.map((s) => [s.id, s.part])).toEqual([
      ["claude-code.marketplace", "plugins"],
      ["claude-code.plugin.acme-tools", "plugins"],
      ["claude-code.startup.descriptor", "launch"],
      ["claude-code.startup.wrapper", "launch"],
      ["claude-code.startup.notice", "launch"],
    ]);
    const read = descriptor(built);
    expect(read.resources).toEqual([
      {
        part: "plugins",
        label: "Plugins marketplace (acme-skills)",
        failName: "Plugins marketplace (acme-skills)",
        query: null,
        ref: null,
      },
    ]);
    expect(read.refresh).toEqual({
      marketplace: "acme-skills",
      plugins: ["acme-tools"],
    });
    // Without a gateway or proxy in the URLs, the origin is the one redeemed on.
    expect(read.origin).toBe(ORIGIN);
    expect(read.prompt).toBeNull();
    expect(read.instructions).toBeNull();
  });

  test("two plugin names that make the same id stay apart", () => {
    const built = plan(
      context({ skills: { ...SKILLS, pluginNames: ["a b", "a-b"] } }),
    );
    expect(
      built.steps.filter((s) => s.part === "plugins").map((s) => s.id),
    ).toEqual(["claude-code.plugin.a-b", "claude-code.plugin.a-b-2"]);
  });

  test("the launch check's descriptor carries what the check needs", () => {
    const read = descriptor(plan(context()));
    expect(read).toMatchObject({
      format: 1,
      clientId: "claude-code",
      label: "Claude Code",
      command: "claude",
      promptName: "Claude",
      appName: "Archestra",
      origin: ORIGIN,
      toolPrefix: "archestra__",
      nonInteractiveArgs: ["-p", "--print"],
      instructions: {
        url: `${ORIGIN}/v1/connection-instructions`,
        token: "cmi1_instructions_token",
      },
      refresh: {
        marketplace: "acme-skills",
        plugins: ["acme-skills", "acme-tools", "Acme Review"],
      },
    });
    expect(read.utilitySubcommands).toContain("mcp");
    expect(read.prompt.skipFlags).toContain("--append-system-prompt-file");
    // Today's labels and fail names, in today's order.
    expect(read.resources).toEqual([
      {
        part: "proxy",
        label: "LLM proxy (Anthropic)",
        failName: "LLM proxy (profile-123)",
        query: "llm",
        ref: "profile-123",
      },
      {
        part: "tools",
        label: "MCP gateway (prod_gateway)",
        failName: "MCP gateway (prod-gateway)",
        query: "mcp",
        ref: "prod-gateway",
      },
      {
        part: "skills",
        label: "Skills + plugins marketplace (acme-skills)",
        failName: "Skills + plugins marketplace (acme-skills)",
        query: null,
        ref: null,
      },
    ]);
    expect(
      step(plan(context()), "claude-code.startup.descriptor", "fileWrite"),
    ).toMatchObject({
      path: { base: "archestraDir", rel: "connect/startup/claude-code.json" },
      mode: "private",
    });
  });

  test("the launch check goes into bash and zsh, or PowerShell on Windows", () => {
    expect(
      step(plan(context()), "claude-code.startup.wrapper", "profileBlock"),
    ).toMatchObject({
      block: CLAUDE_CODE_STARTUP_BLOCK,
      shells: {
        bash: claudeCodeStartupWrapper("bash"),
        zsh: claudeCodeStartupWrapper("zsh"),
      },
    });
    const windows = step(
      plan(context({ platform: "windows" })),
      "claude-code.startup.wrapper",
      "profileBlock",
    );
    expect(windows.shells).toEqual({
      powershell: claudeCodeStartupWrapper("powershell"),
    });
  });

  test("ends with today's summary, sign-in and launch", () => {
    const built = plan(context());
    expect(built.ending.parts.map((part) => part.name)).toEqual([
      "Tools",
      "LLM proxy",
      "Skills, plugins",
      "Launch check",
    ]);
    expect(built.ending.signIn).toEqual({
      argv: ["claude", "mcp", "login", "prod_gateway"],
      howTo: 'Start claude, run /mcp, pick "prod_gateway" and sign in.',
      check: {
        argv: ["claude", "mcp", "get", "prod_gateway"],
        prefix: "Status:",
        signedIn: ["Connected"],
        signedOut: ["Needs authentication"],
      },
      terminal: true,
      signOut: ["claude", "mcp", "logout", "prod_gateway"],
    });
    expect(built.ending.launch?.[0]).toBe("claude");
    expect(built.ending.notes).toEqual([
      "2 plugins are installed and load on their own.",
    ]);
    const proxyOnly = plan(context({ mcp: null, skills: null }));
    expect(proxyOnly.ending.signIn).toBeNull();
    expect(proxyOnly.needsGit).toBe(false);
  });

  test("every file a step names is in Claude Code's footprint", () => {
    const footprint = CONNECT_APP_FOOTPRINT["claude-code"] ?? [];
    const inside = (ref: ConnectPathRef) =>
      footprint.some(
        (entry) =>
          entry.path.base === ref.base &&
          (entry.path.rel === ref.rel ||
            (entry.folder && ref.rel.startsWith(`${entry.path.rel}/`))),
      );
    for (const ctx of [
      context(),
      context({ platform: "windows", proxy: BEDROCK }),
    ]) {
      const paths = plan(ctx).steps.flatMap((s): ConnectPathRef[] => {
        switch (s.type) {
          case "fileWrite":
            return [s.path];
          case "jsonSet":
          case "jsonRemove":
          case "jsonListAdd":
          case "jsonStringLines":
            return [s.file];
          case "command":
            return [
              ...(s.present ? [s.present.file] : []),
              ...(s.undo?.cleanup ?? []).map((cleanup) => cleanup.file),
            ];
          default:
            return [];
        }
      });
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.filter((ref) => !inside(ref))).toEqual([]);
    }
  });

  test("a setup with nothing in it has no steps", () => {
    const built = plan(context({ mcp: null, proxy: null, skills: null }));
    expect(built.steps).toEqual([]);
    expect(built.ending.parts).toEqual([]);
  });
});

describe("buildClaudeCodePlan with a CLI grant", () => {
  const GRANT = { appVersion: "2.1.347" };

  test("Claude Code gets the gateway's token from archestra token at each connection", () => {
    const built = plan(context({ proxy: null, skills: null }), GRANT);
    // One step writes the whole entry: two steps cannot change one place.
    expect(
      step(built, "claude-code.mcp", "jsonSetProgramCommand"),
    ).toMatchObject({
      part: "tools",
      file: CLAUDE_JSON,
      at: ["mcpServers", MCP.serverName],
      args: [
        "token",
        "--url",
        ORIGIN,
        "--for",
        "mcp",
        "--resource",
        MCP.url,
        "--format",
        "headers",
      ],
      within: { value: { type: "http", url: MCP.url }, key: "headersHelper" },
    });
    // No gateway sign-in to run or to undo.
    expect(built.ending.signIn).toBeNull();
  });

  test("passthrough writes no key: the identity comes from the headers helper", () => {
    const built = plan(context({ proxy: ANTHROPIC_PASSTHROUGH }), GRANT);
    expect(
      step(built, "claude-code.proxy.stale-auth-token", "jsonRemove"),
    ).toMatchObject({ at: ["env", "ANTHROPIC_AUTH_TOKEN"], owned: true });
    expect(
      step(built, "claude-code.proxy.headers", "jsonStringLines").lines,
    ).toEqual([`${EXTERNAL_AGENT_ID_HEADER}: ${CLAUDE_CODE_CLIENT_ID}`]);
    expect(
      step(built, "claude-code.proxy.headers-helper", "jsonSetProgramCommand"),
    ).toMatchObject({
      part: "proxy",
      file: SETTINGS,
      at: ["customHeadersHelper"],
      args: ["token", "--url", ORIGIN, "--for", "llm", "--format", "headers"],
    });
    expect(JSON.stringify(built)).not.toContain("arch_passthrough_value");
  });

  test("a Claude Code without customHeadersHelper gets the tools and no proxy", () => {
    for (const appVersion of ["2.1.340", null]) {
      const built = plan(context({ proxy: ANTHROPIC_PASSTHROUGH }), {
        appVersion,
      });
      expect(built.steps.some((s) => s.part === "proxy")).toBe(false);
      expect(step(built, "claude-code.proxy.too-old", "note").text).toContain(
        "Claude Code 2.1.341 or later",
      );
      expect(built.ending.parts.map((p) => p.name)).not.toContain("LLM proxy");
      expect(
        step(built, "claude-code.mcp", "jsonSetProgramCommand").within,
      ).toBeDefined();
    }
  });

  test("a key of Archestra and Bedrock keep their steps", () => {
    for (const proxy of [ANTHROPIC_KEY, BEDROCK]) {
      const withGrant = plan(context({ proxy }), { appVersion: "2.1.300" });
      const without = plan(context({ proxy }));
      expect(withGrant.steps.filter((s) => s.part === "proxy")).toEqual(
        without.steps.filter((s) => s.part === "proxy"),
      );
    }
  });
});
