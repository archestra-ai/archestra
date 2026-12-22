import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ConnectPlan, ConnectPlanSchema } from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildChatGptPlan } from "./chatgpt";

/**
 * ChatGPT's plan for fixed setups, checked in where the `archestra` program's
 * tests read them (`tests/fixtures/plans`): the program parses and runs every
 * one, so the two sides cannot drift apart. Rewrite them with
 * `UPDATE_PLAN_FIXTURES=1` after a deliberate change to the builder.
 */
const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../../../../desktop/tests/fixtures/plans",
);
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";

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

/** The plugin of a setup with no shared skills: every setup has the plugin. */
const GATEWAY_PLUGIN: SetupScriptSkillsSection = {
  ...PLUGIN,
  hasSkills: false,
};

const ONLY = { mcp: null, proxy: null, skills: null };

/** The fixture contexts, by file name. */
const FIXTURES: Record<string, SetupScriptContext> = {
  "mcp-only-macos": context({ proxy: null, skills: GATEWAY_PLUGIN }),
  "openai-virtual-key-macos": context({ mcp: null, skills: GATEWAY_PLUGIN }),
  "openai-passthrough-macos": context({
    mcp: null,
    proxy: OPENAI_PASSTHROUGH,
    skills: GATEWAY_PLUGIN,
  }),
  "skills-macos": context({ ...ONLY, skills: PLUGIN }),
  "all-macos": context(),
  "all-windows": context({ platform: "windows" }),
  "grant-macos": context(),
  "grant-windows": context({ platform: "windows" }),
};

/** The fixtures of a program that holds a CLI grant. */
const GRANT_FIXTURES = new Set(["grant-macos", "grant-windows"]);

describe("ChatGPT plan fixtures for the archestra program", () => {
  test.each(Object.entries(FIXTURES))(
    "chatgpt-%s.json is the plan the builder renders",
    (name, ctx) => {
      const file = path.join(FIXTURE_DIR, `chatgpt-${name}.json`);
      const text = `${JSON.stringify(plan(ctx, GRANT_FIXTURES.has(name)), null, 2)}\n`;
      if (UPDATE) {
        writeFileSync(file, text);
        return;
      }
      expect(
        existsSync(file),
        `${file} is missing: run this test with UPDATE_PLAN_FIXTURES=1`,
      ).toBe(true);
      expect(
        readFileSync(file, "utf8"),
        "The plan changed: check the change, then run this test with UPDATE_PLAN_FIXTURES=1",
      ).toBe(text);
    },
  );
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

function plan(ctx: SetupScriptContext, grant: boolean): ConnectPlan {
  return ConnectPlanSchema.parse(
    buildChatGptPlan({
      setup: {} as never,
      context: ctx,
      grant: grant ? { appVersion: "0.177.1" } : null,
      plan: {
        format: 1,
        clientId: "chatgpt",
        setupId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        baseUrl: ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "archestra_cst_fixture_revoke_token",
      },
    }),
  );
}
