import { describe, expect, it } from "vitest";
import {
  CONNECT_APP_COMMAND,
  CONNECT_APP_DETECT,
  CONNECT_APP_FOOTPRINT,
  CONNECT_APP_MIN_PROGRAM_VERSION,
  CONNECT_APP_QUITS,
  CONNECTION_SETUP_REVISION,
  ConnectPlanSchema,
  connectCommandReady,
  connectContextFileName,
  programAcceptsDeploymentUrl,
  programVersionAtLeast,
} from "./connect";
import { INSTALLER_CLIENT_IDS } from "./connection-setup";

describe("connectContextFileName", () => {
  it("carries the host of the deployment, and its port joined with -", () => {
    expect(connectContextFileName("https://Acme.Example.com")).toBe(
      "archestra-context-acme.example.com.json",
    );
    expect(connectContextFileName("http://127.0.0.1:3611/connection")).toBe(
      "archestra-context-127.0.0.1-3611.json",
    );
    // No character that Windows refuses in a file name.
    expect(connectContextFileName("http://[::1]:9000")).toBe(
      "archestra-context-1-9000.json",
    );
  });

  it("starts as every context file does, also with no address it can read", () => {
    expect(connectContextFileName("not an address")).toBe(
      "archestra-context.json",
    );
  });
});

describe("programVersionAtLeast", () => {
  it("compares major, minor and patch as numbers", () => {
    expect(programVersionAtLeast("0.2.0", "0.2.0")).toBe(true);
    expect(programVersionAtLeast("0.10.0", "0.2.0")).toBe(true);
    expect(programVersionAtLeast("v1.0.0", "0.2.0")).toBe(true);
    expect(programVersionAtLeast("0.1.9", "0.2.0")).toBe(false);
  });

  it("counts a prerelease as older than its version", () => {
    expect(programVersionAtLeast("0.2.0-rc.1", "0.2.0")).toBe(false);
    expect(programVersionAtLeast("0.2.1-rc.1", "0.2.0")).toBe(true);
    expect(programVersionAtLeast("0.2.0+build.5", "0.2.0")).toBe(true);
  });

  it("never treats a version it cannot read as new enough", () => {
    expect(programVersionAtLeast("dev", "0.2.0")).toBe(false);
    expect(programVersionAtLeast("0.2", "0.2.0")).toBe(false);
  });
});

describe("connectCommandReady", () => {
  const ready = { programVersion: "0.2.0", minProgramVersion: "0.2.0" };

  it("needs a served program, a new enough version and a plan", () => {
    expect(connectCommandReady({ ...ready, hasPlan: true })).toBe(true);
    expect(connectCommandReady({ ...ready, hasPlan: false })).toBe(false);
    expect(
      connectCommandReady({ ...ready, programVersion: null, hasPlan: true }),
    ).toBe(false);
    expect(
      connectCommandReady({ ...ready, programVersion: "0.1.4", hasPlan: true }),
    ).toBe(false);
  });
});

describe("programAcceptsDeploymentUrl", () => {
  it("accepts https, and http on this computer", () => {
    for (const url of [
      "https://archestra.example.com",
      "https://archestra.example.com:8443",
      "http://localhost:3000",
      "http://LOCALHOST:3000",
      "http://127.0.0.1:9000",
      "http://127.1.2.3",
      "http://127.1",
      "http://[::1]:3000",
      "http://[0:0:0:0:0:0:0:1]",
    ]) {
      expect(programAcceptsDeploymentUrl(url), url).toBe(true);
    }
  });

  it("refuses http to another computer, and anything that is not a web address", () => {
    for (const url of [
      "http://archestra.internal",
      "http://192.168.1.5:3000",
      "http://10.0.0.1",
      "http://localhost.example.com",
      "http://sub.localhost",
      "http://[::ffff:127.0.0.1]",
      "ftp://archestra.example.com",
      "archestra.example.com",
      "",
    ]) {
      expect(programAcceptsDeploymentUrl(url), url).toBe(false);
    }
  });
});

describe("connect plan schema", () => {
  it("accepts a plan with every step type", () => {
    expect(ConnectPlanSchema.safeParse(plan(EVERY_STEP)).success).toBe(true);
  });

  it("refuses an unknown step type, an unknown field and a repeated step id", () => {
    const note = { id: "a", type: "note", level: "ok", text: "Done." };
    for (const steps of [
      [{ id: "a", type: "shell", argv: ["rm"] }],
      [{ ...note, extra: true }],
      [note, { ...note, text: "Again." }],
    ]) {
      expect(ConnectPlanSchema.safeParse(plan(steps)).success).toBe(false);
    }
    expect(
      ConnectPlanSchema.safeParse({ ...plan([]), unexpected: 1 }).success,
    ).toBe(false);
  });

  it("refuses a TOML value of null, which TOML has no form for", () => {
    const step = {
      id: "provider",
      type: "tomlSet",
      file: codexConfig,
      at: ["model_provider"],
      value: null,
    };
    expect(ConnectPlanSchema.safeParse(plan([step])).success).toBe(false);
    expect(
      ConnectPlanSchema.safeParse(plan([{ ...step, value: "archestra" }]))
        .success,
    ).toBe(true);
  });

  it("refuses paths that leave their base folder", () => {
    for (const rel of [
      "/etc/passwd",
      "../.ssh/config",
      "a/../b",
      "a//b",
      "./a",
      "C:/Windows",
      "a\\b",
    ]) {
      const steps = [
        {
          id: "write",
          type: "fileWrite",
          path: { base: "home", rel },
          content: "",
        },
      ];
      expect(ConnectPlanSchema.safeParse(plan(steps)).success, rel).toBe(false);
    }
  });
});

describe("connect constants", () => {
  it("covers every installer app", () => {
    for (const id of INSTALLER_CLIENT_IDS) {
      expect(CONNECTION_SETUP_REVISION[id]).toBeGreaterThanOrEqual(0);
      expect(CONNECT_APP_COMMAND[id] === undefined).toBe(false);
      expect(Array.isArray(CONNECT_APP_DETECT[id])).toBe(true);
    }
    expect(CONNECTION_SETUP_REVISION["claude-code"]).toBe(2);
    expect(CONNECT_APP_FOOTPRINT["claude-code"]?.length).toBeGreaterThan(0);
  });

  it("gives Codex a plan revision, a program version and the paths its plan changes", () => {
    expect(CONNECTION_SETUP_REVISION.codex).toBe(3);
    expect(CONNECT_APP_MIN_PROGRAM_VERSION.codex).toBe("0.3.0");
    expect(CONNECT_APP_QUITS.codex).toBe(false);
    expect(
      CONNECT_APP_FOOTPRINT.codex?.map((entry) => entry.path),
    ).toContainEqual(codexConfig);
  });
});

// === Internal helpers

function plan(steps: unknown[]) {
  return {
    format: 1,
    clientId: "claude-code",
    setupId: "4f1c2b8e-8d1a-4c55-9a0e-3f2b1c0d9e8f",
    revision: 1,
    baseUrl: "https://archestra.example",
    deploymentId: null,
    needsGit: true,
    steps,
    ending: {
      parts: [{ name: "Tools", detail: "MCP gateway" }],
      signIn: null,
      launch: ["claude"],
      notes: [],
    },
    revokeToken: "archestra_cst_sample",
  };
}

const settings = { base: "claudeConfigDir", rel: "settings.json" };
const codexConfig = { base: "codexHome", rel: "config.toml" };

const EVERY_STEP = [
  {
    id: "guard",
    type: "fileWrite",
    path: { base: "archestraDir", rel: "claude/guard.sh" },
    content: "#!/bin/sh\n",
    mode: "executable",
  },
  {
    id: "env",
    type: "jsonSet",
    file: settings,
    at: ["env", "ANTHROPIC_BASE_URL"],
    value: { nested: [1, "two", null, true] },
    part: "proxy",
  },
  {
    id: "old-servers",
    type: "jsonRemove",
    file: settings,
    at: ["mcpServers", { anyKey: true }, "url"],
    when: { stringStartsWith: ["https://archestra.example"] },
    owned: true,
  },
  {
    id: "allow",
    type: "jsonListAdd",
    file: settings,
    at: ["permissions", "allow"],
    values: ["mcp__archestra"],
  },
  {
    id: "headers",
    type: "jsonStringLines",
    file: settings,
    at: ["env", "ANTHROPIC_CUSTOM_HEADERS"],
    dropNames: ["X-Archestra-Virtual-Key"],
    lines: ["X-Archestra-Virtual-Key: key"],
  },
  {
    id: "mcp-add",
    type: "command",
    argv: ["claude", "mcp", "add", "archestra"],
    redact: ["key"],
    onFailure: { warn: "Add the server by hand." },
    undo: {
      argv: ["claude", "mcp", "remove", "archestra"],
      cleanup: [
        {
          type: "jsonRemove",
          file: { base: "claudeConfigHome", rel: ".claude.json" },
          at: ["mcpServers", "archestra"],
        },
      ],
    },
    present: {
      file: { base: "claudeConfigHome", rel: ".claude.json" },
      at: ["mcpServers", "archestra"],
    },
  },
  {
    id: "profile",
    type: "profileBlock",
    block: "archestra-claude",
    shells: { bash: "alias c=claude", zsh: "alias c=claude" },
  },
  {
    id: "marketplace",
    type: "claudeCodeMarketplace",
    name: "skills",
    cloneUrl: "https://token:secret@archestra.example/skills.git",
    autoUpdate: true,
    part: "skills",
  },
  {
    id: "codex-server",
    type: "tomlSet",
    file: codexConfig,
    at: ["mcp_servers", "archestra"],
    value: { url: "https://archestra.example/v1/mcp", required: true },
    ifAbsent: false,
    part: "tools",
  },
  {
    id: "codex-old-server",
    type: "tomlRemove",
    file: codexConfig,
    at: ["mcp_servers", { anyKey: true }],
    when: { stringStartsWith: ["arch_"] },
    owned: true,
  },
  {
    id: "codex-marketplace",
    type: "codexMarketplace",
    name: "skills",
    cloneUrl: "https://token:secret@archestra.example/skills.git",
    part: "skills",
  },
  {
    id: "antigravity-server",
    type: "localGateway",
    file: { base: "home", rel: ".gemini/config/mcp_config.json" },
    at: ["mcpServers", "archestra"],
    url: "https://archestra.example/v1/mcp/gateway",
    deployment: "https://archestra.example",
    part: "tools",
  },
  {
    id: "antigravity-plugin",
    type: "antigravityPlugin",
    folder: { base: "home", rel: ".gemini/config/plugins/skills" },
    name: "skills",
    cloneUrl: "https://token:secret@archestra.example/skills.git",
    part: "skills",
  },
  { id: "done", type: "note", level: "info", text: "Connected.", say: "Done" },
];
