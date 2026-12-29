import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ConnectPlan, ConnectPlanSchema } from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildClaudeDesktopPlan } from "./claude-desktop";

/**
 * Claude Desktop's plan for fixed setups, checked in where the `archestra`
 * program's tests read them (`tests/fixtures/desktop-plans`): the program
 * parses and runs each one with stand-ins for the network, the browser and
 * the app, so the two sides cannot drift apart. They are apart from
 * `tests/fixtures/plans`, whose runs reach the network. Rewrite them with
 * `UPDATE_PLAN_FIXTURES=1` after a deliberate change to the builder.
 */
const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../../../../desktop/tests/fixtures/desktop-plans",
);
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";

const ORIGIN = "https://archestra.example.com";

const MCP = {
  serverName: "prod_gateway",
  toolPrefix: "archestra__",
  url: `${ORIGIN}/v1/mcp/prod-gateway`,
};

const SUBSCRIPTION: SetupScriptProxySection = {
  authMode: "provider-key",
  provider: "anthropic",
  providerLabel: "Anthropic",
  baseUrl: `${ORIGIN}/v1`,
  url: `${ORIGIN}/v1/anthropic/profile-123`,
  proxyName: "default_proxy",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_passthrough_value",
  model: null,
};

const VIRTUAL_KEY: SetupScriptProxySection = {
  ...SUBSCRIPTION,
  authMode: "virtual-key",
  virtualKey: "arch_virtual_key_value",
  virtualKeyName: "Connection setup",
  passthroughVirtualKey: null,
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_token123/repo.git`,
  marketplaceName: "acme-skills",
  pluginNames: ["acme-tools"],
};

/** The fixture contexts, by file name. */
const FIXTURES: Record<string, SetupScriptContext> = {
  "all-macos": context(),
  "virtual-key-windows": context({ platform: "windows", proxy: VIRTUAL_KEY }),
  // No LLM proxy offered: Desktop stays signed in to Claude.ai.
  "no-proxy-macos": context({ proxy: null }),
  "mcp-only-macos": context({ proxy: null, skills: null }),
  // With no sign-in of the program: a key of Archestra still works, and a
  // Claude subscription says what it needs.
  "no-grant-macos": context({ skills: null, proxy: VIRTUAL_KEY }),
  "no-grant-subscription-macos": context({ skills: null }),
};

/** The fixtures of a program with no sign-in of its own (no CLI grant). */
const NO_GRANT_FIXTURES = new Set([
  "no-grant-macos",
  "no-grant-subscription-macos",
]);

describe("Claude Desktop plan fixtures for the archestra program", () => {
  test.each(Object.entries(FIXTURES))(
    "claude-desktop-%s.json is the plan the builder renders",
    (name, ctx) => {
      const file = path.join(FIXTURE_DIR, `claude-desktop-${name}.json`);
      const text = `${JSON.stringify(plan(ctx, !NO_GRANT_FIXTURES.has(name)), null, 2)}\n`;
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
    clientId: "claude-desktop",
    platform: "macos",
    appName: "Archestra",
    mcp: MCP,
    proxy: SUBSCRIPTION,
    skills: SKILLS,
    ...overrides,
  };
}

function plan(ctx: SetupScriptContext, grant: boolean): ConnectPlan {
  return ConnectPlanSchema.parse(
    buildClaudeDesktopPlan({
      setup: {} as never,
      context: ctx,
      grant: grant ? { appVersion: null } : null,
      plan: {
        format: 1,
        clientId: "claude-desktop",
        setupId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        baseUrl: ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "archestra_cst_fixture_revoke_token",
      },
    }),
  );
}
