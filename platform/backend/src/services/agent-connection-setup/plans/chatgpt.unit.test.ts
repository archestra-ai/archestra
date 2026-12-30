import { REQUIRED_OPENAPPA_TOOL_SHORT_NAMES } from "@archestra/shared/archestra-mcp-server";
import {
  CHATGPT_MODEL_CATALOG_FILE,
  CONNECT_APP_COMMAND,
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
import { buildChatGptPlan } from "./chatgpt";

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

/** As the redemption makes it: one marketplace, with the connection plugin. */
const PLUGIN: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_token123/repo.git`,
  marketplaceName: "acme-extensions",
  hasSkills: true,
  connectionPlugin: true,
  pluginNames: ["acme-extensions"],
};

const REF = "acme-extensions@acme-extensions";
const CONFIG = { base: "codexHome", rel: "config.toml" };

describe("buildChatGptPlan", () => {
  test("sets up every part in order, each step tagged with its part", () => {
    const built = plan(context());
    expect(built.steps.map((s) => [s.id, s.type, s.part])).toEqual([
      ["chatgpt.mcp.standalone", "tomlRemove", "tools"],
      ["chatgpt.proxy.provider", "tomlSet", "proxy"],
      ["chatgpt.proxy.select", "tomlSet", "proxy"],
      ["chatgpt.proxy.catalog", "codexModelCatalog", "proxy"],
      ["chatgpt.proxy.catalog.select", "tomlSet", "proxy"],
      ["chatgpt.proxy.web-search", "tomlSet", "proxy"],
      ["chatgpt.proxy.code-mode", "tomlSet", "proxy"],
      ["chatgpt.marketplace", "codexMarketplace", "tools"],
      ["chatgpt.plugin", "command", "tools"],
      ["chatgpt.plugin.approvals", "tomlSet", "tools"],
      ["chatgpt.plugin.notice", "note", "tools"],
      // The skills are in the plugin, which is the Tools part.
      ["chatgpt.skills", "note", "tools"],
    ]);
    expect(built.needsGit).toBe(true);
    expect(built).toMatchObject({ format: 1, clientId: "chatgpt" });
  });

  test("the gateway comes with the plugin, so no table of its name stays in mcp_servers", () => {
    const built = plan(
      context({
        mcp: { ...MCP, legacyServerNames: ["archestra", MCP.serverName] },
      }),
    );
    // An earlier setup's own entries: a disconnect does not put them back.
    expect(step(built, "chatgpt.mcp.legacy.0", "tomlRemove")).toMatchObject({
      file: CONFIG,
      at: ["mcp_servers", "archestra"],
      owned: true,
    });
    expect(step(built, "chatgpt.mcp.standalone", "tomlRemove")).toMatchObject({
      file: CONFIG,
      at: ["mcp_servers", MCP.serverName],
      owned: true,
    });
    expect(built.steps.map((s) => s.id)).not.toContain("chatgpt.mcp.legacy.1");
    expect(built.steps.map((s) => s.id)).not.toContain("chatgpt.mcp");
  });

  test("installs the connection plugin with codex, and a failure stops the plan", () => {
    const built = plan(context());
    expect(
      step(built, "chatgpt.marketplace", "codexMarketplace"),
    ).toMatchObject({
      say: 'Adding Archestra tools as "prod_gateway"',
      name: "acme-extensions",
      cloneUrl: PLUGIN.cloneUrl,
    });
    const install = step(built, "chatgpt.plugin", "command");
    expect(install).toMatchObject({
      argv: ["codex", "plugin", "add", REF],
      present: { file: CONFIG, at: ["plugins", REF] },
      undo: {
        argv: ["codex", "plugin", "remove", REF],
        cleanup: [{ type: "jsonRemove", file: CONFIG, at: ["plugins", REF] }],
      },
    });
    // Without the plugin there is no gateway: no warning stands in for it.
    expect(install.onFailure).toBeUndefined();
  });

  test("approves the guardrail helpers under the plugin, where Codex keeps a plugin's approvals", () => {
    const approvals = step(
      plan(context()),
      "chatgpt.plugin.approvals",
      "tomlSet",
    );
    expect(approvals).toMatchObject({
      file: CONFIG,
      at: ["plugins", REF, "mcp_servers", MCP.serverName],
      // The person's own "Always allow" is written there too.
      appKeys: [["tools"]],
    });
    const tools = (approvals.value as { tools: Record<string, unknown> }).tools;
    expect(Object.keys(tools)).toEqual(
      [...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES, "ask_user"].map(
        (name) => `archestra__${name}`,
      ),
    );
    expect(new Set(Object.values(tools).map((v) => JSON.stringify(v)))).toEqual(
      new Set(['{"approval_mode":"approve"}']),
    );
  });

  test("with the LLM proxy, the direct tool calls are in config.toml, the catalog file before its key", () => {
    const built = plan(context());
    const ids = built.steps.map((s) => s.id);
    expect(ids.indexOf("chatgpt.proxy.catalog")).toBeLessThan(
      ids.indexOf("chatgpt.proxy.catalog.select"),
    );
    expect(
      step(built, "chatgpt.proxy.catalog", "codexModelCatalog").path,
    ).toEqual({
      base: "codexHome",
      rel: CHATGPT_MODEL_CATALOG_FILE,
    });
    // The name alone: Codex for Windows and Codex in WSL read one folder.
    expect(
      step(built, "chatgpt.proxy.catalog.select", "tomlSet"),
    ).toMatchObject({
      at: ["model_catalog_json"],
      value: CHATGPT_MODEL_CATALOG_FILE,
    });
    expect(step(built, "chatgpt.proxy.web-search", "tomlSet")).toMatchObject({
      at: ["web_search"],
      value: "disabled",
    });
    expect(step(built, "chatgpt.proxy.code-mode", "tomlSet")).toMatchObject({
      at: ["features", "code_mode_host"],
      value: false,
    });
  });

  test("a virtual key goes into the provider's table and leaves the app's sign-in alone", () => {
    const built = plan(context());
    expect(step(built, "chatgpt.proxy.provider", "tomlSet")).toMatchObject({
      at: ["model_providers", "default_proxy"],
      value: {
        name: "default_proxy",
        base_url: OPENAI_KEY.url,
        wire_api: "responses",
        requires_openai_auth: false,
        experimental_bearer_token: "arch_virtual_key_value",
        // Codex on the computer reads the same provider.
        http_headers: { [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID },
      },
    });
    expect(step(built, "chatgpt.proxy.select", "tomlSet")).toMatchObject({
      at: ["model_provider"],
      value: "default_proxy",
    });
    expect(built.steps.map((s) => s.id)).not.toContain("chatgpt.proxy.note");
  });

  test("passthrough keeps the user's sign-in and names the user in a header", () => {
    const built = plan(context({ proxy: OPENAI_PASSTHROUGH }));
    const provider = step(built, "chatgpt.proxy.provider", "tomlSet");
    expect(provider.value).toMatchObject({
      requires_openai_auth: true,
      http_headers: {
        [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID,
        [VIRTUAL_KEY_HEADER]: "arch_passthrough_value",
      },
    });
    expect(provider.value).not.toHaveProperty("experimental_bearer_token");
    expect(step(built, "chatgpt.proxy.note", "note").text).toBe(
      "ChatGPT keeps using your ChatGPT or OpenAI API-key sign-in.",
    );
  });

  test("with no gateway the plugin only carries the skills, and belongs to them", () => {
    const built = plan(context({ mcp: null, proxy: null }));
    expect(built.steps.map((s) => [s.id, s.part])).toEqual([
      ["chatgpt.marketplace", "skills"],
      ["chatgpt.plugin", "skills"],
    ]);
    expect(step(built, "chatgpt.marketplace", "codexMarketplace").say).toBe(
      'Registering the "acme-extensions" marketplace',
    );
    expect(built.ending.signIn).toBeNull();
    expect(built.ending.parts).toEqual([
      {
        name: "Skills",
        detail: 'Installed with the "acme-extensions" plugin',
      },
    ]);
  });

  test("a plugin with no gateway and no shared skills is the Plugins part", () => {
    const built = plan(
      context({ mcp: null, skills: { ...PLUGIN, hasSkills: false } }),
    );
    // Never a step of no part: an earlier setup is taken over part by part.
    expect(step(built, "chatgpt.marketplace", "codexMarketplace").part).toBe(
      "plugins",
    );
    expect(step(built, "chatgpt.plugin", "command").part).toBe("plugins");
    expect(built.ending.parts.map((part) => part.name)).toEqual([
      "LLM proxy",
      "Plugins",
    ]);
  });

  test("the ending names the parts, signs in with codex, and says to restart the app", () => {
    const { ending } = plan(context());
    // The skills come and go with the plugin, which is the Tools part:
    // they have no line of their own to stay when Tools is turned off.
    expect(ending.parts).toEqual([
      {
        name: "Tools",
        detail: 'Added as "prod_gateway", with your shared skills',
      },
      {
        name: "LLM proxy",
        detail:
          "ChatGPT's local conversations now use the Archestra LLM proxy with a virtual key made for you",
      },
    ]);
    expect(ending.signIn).toEqual({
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
    // The app is not started from a terminal.
    expect(ending.launch).toBeNull();
    expect(ending.notes).toEqual([
      "Restart ChatGPT, then start a new local Work or Codex conversation.",
      // Codex downloads no model list of its own beside the catalog.
      "The model list is the one of today. To list a model that comes later, disconnect ChatGPT, start it once, then connect again.",
    ]);
    // No catalog without the LLM proxy, so nothing to say of the list.
    expect(plan(context({ proxy: null })).ending.notes).toEqual([
      "Restart ChatGPT, then start a new local Work or Codex conversation.",
    ]);
  });

  test("every file a step names is in ChatGPT's footprint, and every command is codex", () => {
    const footprint = CONNECT_APP_FOOTPRINT.chatgpt ?? [];
    const allowed = (ref: ConnectPathRef) =>
      footprint.some(
        (entry) =>
          entry.path.base === ref.base &&
          (entry.folder
            ? ref.rel === entry.path.rel ||
              ref.rel.startsWith(`${entry.path.rel}/`)
            : ref.rel === entry.path.rel),
      );
    for (const candidate of plan(context()).steps) {
      const refs: ConnectPathRef[] = [];
      if ("file" in candidate) refs.push(candidate.file);
      if ("path" in candidate) refs.push(candidate.path);
      if (candidate.type === "command") {
        expect(candidate.argv[0]).toBe(CONNECT_APP_COMMAND.chatgpt);
        if (candidate.present) refs.push(candidate.present.file);
        for (const cleanup of candidate.undo.cleanup ?? []) {
          refs.push(cleanup.file);
        }
      }
      for (const ref of refs) {
        expect(allowed(ref), `${candidate.id}: ${ref.base}/${ref.rel}`).toBe(
          true,
        );
      }
    }
  });

  test("a setup with nothing in it has no steps", () => {
    const built = plan(context({ mcp: null, proxy: null, skills: null }));
    expect(built.steps).toEqual([]);
    expect(built.needsGit).toBe(false);
  });

  test("a gateway with no marketplace is its own table, as in Codex's plan", () => {
    const built = plan(context({ proxy: null, skills: null }));
    expect(built.steps.map((s) => s.id)).toEqual([
      "chatgpt.mcp",
      "chatgpt.mcp.notice",
    ]);
    expect(step(built, "chatgpt.mcp", "tomlSet")).toMatchObject({
      at: ["mcp_servers", MCP.serverName],
      appKeys: [["tools"]],
      value: { url: MCP.url },
    });
    expect(step(built, "chatgpt.mcp", "tomlSet").value).not.toHaveProperty(
      "required",
    );
  });

  test("with a CLI grant the gateway's own table gets its token from the program, and nothing signs in", () => {
    const built = plan(context(), { appVersion: "0.179.0" });
    expect(built.steps.map((s) => [s.id, s.part])).toEqual([
      ["chatgpt.mcp", "tools"],
      ["chatgpt.mcp.own-sign-in.file", "tools"],
      ["chatgpt.mcp.own-sign-in", undefined],
      ["chatgpt.mcp.notice", "tools"],
      ["chatgpt.proxy.provider", "proxy"],
      ["chatgpt.proxy.select", "proxy"],
      ["chatgpt.proxy.catalog", "proxy"],
      ["chatgpt.proxy.catalog.select", "proxy"],
      ["chatgpt.proxy.web-search", "proxy"],
      ["chatgpt.proxy.code-mode", "proxy"],
      ["chatgpt.marketplace", "tools"],
      ["chatgpt.plugin", "tools"],
      ["chatgpt.skills", "tools"],
    ]);
    // The table has the plugin's server name, so Codex uses it in place of
    // the plugin's gateway.
    expect(step(built, "chatgpt.mcp", "tomlSet")).toMatchObject({
      at: ["mcp_servers", MCP.serverName],
      appKeys: [["tools"]],
      value: {
        url: MCP.url,
        http_headers_helper: `"$HOME/.archestra/bin/archestra" token --url ${ORIGIN} --for mcp --resource ${MCP.url} --format headers`,
      },
    });
    expect(step(built, "chatgpt.mcp.own-sign-in", "command").argv).toEqual([
      "codex",
      "mcp",
      "logout",
      MCP.serverName,
    ]);
    expect(step(built, "chatgpt.marketplace", "codexMarketplace").say).toBe(
      'Registering the "acme-extensions" marketplace',
    );
    expect(built.ending.signIn).toBeNull();
  });

  test("a Codex too old for the helper keeps the plugin's gateway and its own sign-in", () => {
    const built = plan(context(), { appVersion: "0.140.0" });
    expect(built.steps.map((s) => s.id)).toContain("chatgpt.mcp.standalone");
    expect(built.steps.map((s) => s.id)).not.toContain("chatgpt.mcp");
    expect(built.ending.signIn?.argv).toEqual([
      "codex",
      "mcp",
      "login",
      MCP.serverName,
    ]);
  });

  test("refuses a marketplace without the connection plugin", () => {
    expect(() =>
      plan(context({ skills: { ...PLUGIN, connectionPlugin: false } })),
    ).toThrow("A ChatGPT plan needs the connection plugin");
  });
});

// ===================================================================
// Internal helpers

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
    clientId: "chatgpt",
    platform: "macos",
    appName: "Archestra",
    mcp: MCP,
    proxy: OPENAI_KEY,
    skills: PLUGIN,
    ...overrides,
  };
}

function plan(
  ctx: SetupScriptContext,
  grant: { appVersion: string | null } | null = null,
): ConnectPlan {
  // Every plan is valid as the route returns it.
  return ConnectPlanSchema.parse(
    buildChatGptPlan({
      setup: {} as never,
      context: ctx,
      grant,
      plan: {
        format: 1,
        clientId: "chatgpt",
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
