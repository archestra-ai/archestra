import { REQUIRED_OPENAPPA_TOOL_SHORT_NAMES } from "@archestra/shared/archestra-mcp-server";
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
import { CODEX_CLIENT_ID } from "@archestra/shared/interactions/client";
import { describe, expect, test } from "vitest";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildCodexPlan } from "./codex";
import { CODEX_STARTUP_BLOCK, codexStartupWrapper } from "./startup-wrapper";

const ORIGIN = "https://archestra.example.com";

const MCP = {
  serverName: "prod_gateway",
  toolPrefix: "archestra__",
  url: `${ORIGIN}/v1/mcp/prod-gateway`,
};

const OPENAI_KEY: SetupScriptProxySection = {
  authMode: "virtual-key",
  provider: "openai",
  providerLabel: "OpenAI",
  baseUrl: `${ORIGIN}/v1`,
  url: `${ORIGIN}/v1/openai/profile-123`,
  proxyName: "default_proxy",
  virtualKey: "arch_virtual_key_value",
  virtualKeyName: "Connection setup",
  passthroughVirtualKey: null,
  model: null,
};

const OPENAI_PASSTHROUGH: SetupScriptProxySection = {
  ...OPENAI_KEY,
  authMode: "provider-key",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthrough_value",
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_token123/repo.git`,
  marketplaceName: "acme-skills",
  pluginNames: ["acme-tools", "Acme Review"],
};

const CONFIG = { base: "codexHome", rel: "config.toml" };

describe("buildCodexPlan", () => {
  test("sets up every part in order, each step tagged with its part", () => {
    const built = plan(context());
    expect(built.steps.map((s) => [s.id, s.type, s.part])).toEqual([
      ["codex.mcp", "tomlSet", "tools"],
      ["codex.mcp.notice", "note", "tools"],
      ["codex.proxy.provider", "tomlSet", "proxy"],
      ["codex.proxy.select", "tomlSet", "proxy"],
      ["codex.marketplace", "codexMarketplace", "skills"],
      ["codex.plugin.acme-tools", "command", "plugins"],
      ["codex.plugin.acme-review", "command", "plugins"],
      ["codex.startup.descriptor", "fileWrite", "launch"],
      ["codex.startup.wrapper", "profileBlock", "launch"],
    ]);
    expect(built.needsGit).toBe(true);
    expect(built).toMatchObject({ format: 1, clientId: "codex", revision: 1 });
  });

  test("writes the gateway into config.toml, never required, with the guardrail helpers approved", () => {
    const value = step(plan(context()), "codex.mcp", "tomlSet");
    expect(value).toMatchObject({
      say: 'Adding Archestra tools as "prod_gateway"',
      file: CONFIG,
      at: ["mcp_servers", "prod_gateway"],
    });
    const server = value.value as {
      url: string;
      tools: Record<string, unknown>;
    };
    expect(server.url).toBe(MCP.url);
    // Required, Codex opens no conversation while the gateway is unreachable.
    expect(server).not.toHaveProperty("required");
    expect(server.tools).toMatchObject({
      archestra__ask_user: { approval_mode: "approve" },
    });
    for (const name of REQUIRED_OPENAPPA_TOOL_SHORT_NAMES) {
      expect(server.tools[`archestra__${name}`]).toEqual({
        approval_mode: "approve",
      });
    }
  });

  test("takes out an earlier name of the gateway, but not its own name", () => {
    const built = plan(
      context({
        mcp: { ...MCP, legacyServerNames: ["archestra", MCP.serverName] },
      }),
    );
    expect(step(built, "codex.mcp.legacy.0", "tomlRemove")).toMatchObject({
      file: CONFIG,
      at: ["mcp_servers", "archestra"],
      owned: true,
    });
    expect(built.steps.map((s) => s.id)).not.toContain("codex.mcp.legacy.1");
  });

  test("a virtual key goes into the provider's table and leaves Codex's sign-in alone", () => {
    const built = plan(context());
    expect(step(built, "codex.proxy.provider", "tomlSet")).toMatchObject({
      file: CONFIG,
      at: ["model_providers", "default_proxy"],
      value: {
        name: "default_proxy",
        base_url: OPENAI_KEY.url,
        wire_api: "responses",
        requires_openai_auth: false,
        experimental_bearer_token: "arch_virtual_key_value",
        http_headers: { [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID },
      },
    });
    expect(step(built, "codex.proxy.select", "tomlSet")).toMatchObject({
      at: ["model_provider"],
      value: "default_proxy",
    });
    expect(built.steps.map((s) => s.id)).not.toContain("codex.proxy.note");
    // No step runs codex login: its key would apply to every Codex run.
    expect(JSON.stringify(built.steps)).not.toContain('"login"');
  });

  test("passthrough keeps the user's sign-in and names the user in a header", () => {
    const built = plan(context({ proxy: OPENAI_PASSTHROUGH }));
    const provider = step(built, "codex.proxy.provider", "tomlSet").value;
    expect(provider).toEqual({
      name: "default_proxy",
      base_url: OPENAI_KEY.url,
      wire_api: "responses",
      requires_openai_auth: true,
      http_headers: {
        [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID,
        [VIRTUAL_KEY_HEADER]: "arch_passthrough_value",
      },
    });
    expect(step(built, "codex.proxy.note", "note")).toMatchObject({
      level: "info",
      text: "Codex keeps using your ChatGPT or OpenAI API-key sign-in.",
    });
  });

  test("registers the marketplace and adds each plugin, each undone with codex", () => {
    const built = plan(context());
    expect(step(built, "codex.marketplace", "codexMarketplace")).toMatchObject({
      name: "acme-skills",
      cloneUrl: SKILLS.cloneUrl,
      part: "skills",
    });
    expect(step(built, "codex.plugin.acme-review", "command")).toEqual({
      id: "codex.plugin.acme-review",
      part: "plugins",
      type: "command",
      argv: ["codex", "plugin", "add", "Acme Review@acme-skills"],
      onFailure: {
        warn: "Could not install plugin — run 'codex plugin add Acme Review@acme-skills'.",
      },
      present: { file: CONFIG, at: ["plugins", "Acme Review@acme-skills"] },
      undo: {
        argv: ["codex", "plugin", "remove", "Acme Review@acme-skills"],
        cleanup: [
          {
            type: "jsonRemove",
            file: CONFIG,
            at: ["plugins", "Acme Review@acme-skills"],
          },
        ],
      },
    });
    // The skills themselves are added in Codex: the ending says how.
    expect(built.ending.notes).toContain(
      'In Codex, run /plugins and choose "Install Plugin" to add the shared skills.',
    );
  });

  test("a marketplace of plugins only belongs to the plugins part, and the check refreshes it", () => {
    const built = plan(
      context({
        mcp: null,
        proxy: null,
        skills: { ...SKILLS, hasSkills: false, pluginNames: ["acme-tools"] },
      }),
    );
    expect(built.steps.map((s) => [s.id, s.part])).toEqual([
      ["codex.marketplace", "plugins"],
      ["codex.plugin.acme-tools", "plugins"],
      ["codex.startup.descriptor", "launch"],
      ["codex.startup.wrapper", "launch"],
    ]);
    const read = descriptor(built);
    expect(read.refresh).toEqual({
      marketplace: "acme-skills",
      plugins: ["acme-tools"],
      commands: [
        ["plugin", "marketplace", "upgrade", "acme-skills"],
        ["plugin", "remove", "acme-tools@acme-skills"],
        ["plugin", "add", "acme-tools@acme-skills"],
      ],
    });
    expect(read.prompt).toBeNull();
    expect(read.directTools).toBe(false);
    expect(read.origin).toBe(ORIGIN);
  });

  test("the launch check's descriptor carries what the check needs for Codex", () => {
    const read = descriptor(plan(context()));
    expect(read).toMatchObject({
      format: 1,
      clientId: "codex",
      label: "Codex",
      command: "codex",
      promptName: "Codex",
      appName: "Archestra",
      origin: ORIGIN,
      toolPrefix: "archestra__",
      nonInteractiveArgs: ["exec"],
      prompt: {
        skipFlags: ["--help", "-h", "--version", "-V"],
        style: "codexDeveloperInstructions",
      },
      instructions: {
        url: `${ORIGIN}/v1/connection-instructions`,
        token: "cmi1_instructions_token",
      },
      permissions: null,
      directTools: true,
      // The launcher shows nothing: a program that knows the field only
      // makes the tool calls direct.
      quiet: true,
      // `codex exec` alone waits for the gateway's tools, while it answers.
      unattendedGateway: {
        configLine: "[mcp_servers.prod_gateway]",
        url: MCP.url,
        arguments: ["-c", "mcp_servers.prod_gateway.required=true"],
      },
    });
    expect(read.utilitySubcommands).toContain("mcp");
    expect(read.prompt.skipSubcommands).toContain("app-server");
    expect(read.resources.map((r: { label: string }) => r.label)).toEqual([
      "LLM proxy (OpenAI)",
      "MCP gateway (prod_gateway)",
      "Skills + plugins marketplace (acme-skills)",
    ]);
    expect(
      step(plan(context()), "codex.startup.descriptor", "fileWrite"),
    ).toMatchObject({
      path: { base: "archestraDir", rel: "connect/startup/codex.json" },
      mode: "private",
    });
  });

  test("the launch check goes into bash and zsh, or PowerShell on Windows", () => {
    const unix = step(plan(context()), "codex.startup.wrapper", "profileBlock");
    expect(unix.block).toBe(CODEX_STARTUP_BLOCK);
    expect(unix.shells).toEqual({
      bash: codexStartupWrapper("bash"),
      zsh: codexStartupWrapper("zsh"),
    });
    expect(unix.shells.zsh).toContain("startup-check run codex --shell sh");
    const windows = step(
      plan(context({ platform: "windows" })),
      "codex.startup.wrapper",
      "profileBlock",
    );
    expect(windows.shells).toEqual({
      powershell: codexStartupWrapper("powershell"),
    });
    expect(windows.shells.powershell).toContain("function codex {");
  });

  test("signs in with codex itself on every system, and checks it with codex mcp list", () => {
    for (const platform of ["macos", "windows"] as const) {
      const built = plan(context({ platform }));
      expect(built.ending.signIn).toEqual({
        argv: ["codex", "mcp", "login", "prod_gateway"],
        howTo:
          "Run codex mcp login prod_gateway and finish the sign-in in your browser.",
        check: {
          argv: ["codex", "mcp", "list"],
          prefix: "prod_gateway",
          signedIn: ["OAuth", "Bearer token"],
          signedOut: ["Not logged in"],
        },
        terminal: true,
        signOut: ["codex", "mcp", "logout", "prod_gateway"],
      });
    }
    const built = plan(context());
    expect(built.ending.parts.map((part) => part.name)).toEqual([
      "Tools",
      "LLM proxy",
      "Skills, plugins",
    ]);
    expect(built.ending.launch?.[0]).toBe("codex");
    const proxyOnly = plan(context({ mcp: null, skills: null }));
    expect(proxyOnly.ending.signIn).toBeNull();
    expect(proxyOnly.needsGit).toBe(false);
  });

  test("with a grant the program's helper signs Codex in to the gateway, and no sign-in runs", () => {
    const helper = (platform: "macos" | "linux" | "windows") => {
      const built = plan(context({ platform }), { appVersion: "0.152.0" });
      expect(built.ending.signIn).toBeNull();
      return step(built, "codex.mcp", "tomlSet").value as {
        url: string;
        http_headers_helper: string;
      };
    };
    const args = `token --url ${ORIGIN} --for mcp --resource ${MCP.url} --format headers`;
    // Codex runs the line with `sh -c`, or with `cmd /C` on Windows.
    for (const platform of ["macos", "linux"] as const) {
      expect(helper(platform)).toMatchObject({
        url: MCP.url,
        http_headers_helper: `"$HOME/.archestra/bin/archestra" ${args}`,
      });
    }
    expect(helper("windows").http_headers_helper).toBe(
      `"%USERPROFILE%\\.archestra\\bin\\archestra.exe" ${args}`,
    );
  });

  // A keyring with no sign-in for the gateway makes `codex mcp logout` fail:
  // on macOS and Windows a fresh setup always has none, and a Linux computer
  // may have no keyring. A step of the tools clears the file store, which
  // succeeds when nothing is stored; the keyring's step has no part, so its
  // failure never marks the tools as waiting for a step by hand.
  test("with a grant Codex's own sign-in to the gateway is cleared, after the gateway is in config.toml, on every system", () => {
    for (const platform of ["macos", "windows", "linux"] as const) {
      const built = plan(context({ platform }), { appVersion: "0.177.1" });
      const ids = built.steps.map((s) => s.id);
      expect(ids.indexOf("codex.mcp.own-sign-in.file")).toBe(
        ids.indexOf("codex.mcp") + 1,
      );
      expect(ids.indexOf("codex.mcp.own-sign-in")).toBe(
        ids.indexOf("codex.mcp.own-sign-in.file") + 1,
      );
      const file = step(built, "codex.mcp.own-sign-in.file", "command");
      expect(file.part).toBe("tools");
      expect(file.undo).toEqual({});
      expect(file.argv).toEqual([
        "codex",
        "-c",
        "mcp_oauth_credentials_store=file",
        "mcp",
        "logout",
        "prod_gateway",
      ]);
      const keyring = step(built, "codex.mcp.own-sign-in", "command");
      expect(keyring.part).toBeUndefined();
      expect(keyring.argv).toEqual(["codex", "mcp", "logout", "prod_gateway"]);
      expect(keyring.onFailure?.warn).toContain(
        "codex mcp logout prod_gateway",
      );
    }
    // Without a grant Codex's own sign-in is the one in use.
    expect(plan(context()).steps.map((s) => s.id)).not.toContain(
      "codex.mcp.own-sign-in",
    );
  });

  // Under a grant the program's login is the only one: a Codex that cannot
  // get the gateway's token from the program gets no tools, never a sign-in.
  test("with a grant a Codex before the helper gets no tools and no sign-in, and the run says why", () => {
    const built = plan(context(), { appVersion: "0.151.9" });
    expect(
      built.steps.filter((s) => s.part === "tools" || s.id === "codex.mcp"),
    ).toEqual([]);
    expect(built.ending.signIn).toBeNull();
    const note = step(built, "codex.mcp.too-old", "note");
    expect(note.level).toBe("warn");
    expect(note.text).toContain("Codex 0.152.0 or later");
    expect(note.text.startsWith("This is Codex 0.151.9. ")).toBe(true);
    // A setup with no tools has nothing to warn about.
    const proxyOnly = plan(context({ mcp: null }), { appVersion: "0.151.9" });
    expect(proxyOnly.steps.map((s) => s.id)).not.toContain("codex.mcp.too-old");
  });

  // Codex releases often: a version the program could not read gets the
  // helper rather than losing tools that work.
  test("with a grant a Codex of a version the program could not read gets the helper", () => {
    const built = plan(context(), { appVersion: null });
    expect(built.steps.map((s) => s.id)).toContain("codex.mcp");
    expect(built.steps.map((s) => s.id)).not.toContain("codex.mcp.too-old");
    expect(built.ending.signIn).toBeNull();
  });

  test("with a grant an address that cmd cannot take as one word gets no tools and no sign-in", () => {
    const built = plan(
      context({ mcp: { ...MCP, url: `${ORIGIN}/v1/mcp/prod%20gateway` } }),
      { appVersion: "0.177.1" },
    );
    expect(built.steps.map((s) => s.id)).not.toContain("codex.mcp");
    expect(built.ending.signIn).toBeNull();
    expect(step(built, "codex.mcp.address", "note").level).toBe("warn");
    expect(built.steps.map((s) => s.id)).not.toContain("codex.mcp.too-old");
  });

  test("every file a step names is in Codex's footprint", () => {
    const footprint = CONNECT_APP_FOOTPRINT.codex ?? [];
    const inside = (ref: ConnectPathRef) =>
      footprint.some(
        (entry) =>
          entry.path.base === ref.base &&
          (entry.path.rel === ref.rel ||
            (entry.folder && ref.rel.startsWith(`${entry.path.rel}/`))),
      );
    for (const ctx of [
      context(),
      context({ platform: "windows", proxy: OPENAI_PASSTHROUGH }),
    ]) {
      const paths = plan(ctx).steps.flatMap((s): ConnectPathRef[] => {
        switch (s.type) {
          case "fileWrite":
            return [s.path];
          case "tomlSet":
          case "tomlRemove":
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

  test("two plugin names that make the same id stay apart", () => {
    const built = plan(
      context({ skills: { ...SKILLS, pluginNames: ["a b", "a-b"] } }),
    );
    expect(
      built.steps.filter((s) => s.part === "plugins").map((s) => s.id),
    ).toEqual(["codex.plugin.a-b", "codex.plugin.a-b-2"]);
  });

  test("a setup with nothing in it has no steps", () => {
    const built = plan(context({ mcp: null, proxy: null, skills: null }));
    expect(built.steps).toEqual([]);
    expect(built.ending.parts).toEqual([]);
  });

  test("refuses a connection plugin, which only the ChatGPT app's setup has", () => {
    expect(() =>
      plan(context({ skills: { ...SKILLS, connectionPlugin: true } })),
    ).toThrow();
  });
});

// ===================================================================
// Internal helpers

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
    clientId: "codex",
    platform: "macos",
    appName: "Archestra",
    mcp: MCP,
    proxy: OPENAI_KEY,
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
  // Every plan is valid as the route returns it.
  return ConnectPlanSchema.parse(
    buildCodexPlan({
      setup: {} as never,
      context: ctx,
      grant,
      plan: {
        format: 1,
        clientId: "codex",
        setupId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        baseUrl: ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "revoke-token",
      },
    }),
  );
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
    step(built, "codex.startup.descriptor", "fileWrite").content,
  );
}
