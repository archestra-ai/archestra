import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ConnectPlan, ConnectPlanSchema } from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildClaudeCodePlan } from "./claude-code";

/**
 * Claude Code's plan for fixed setups, checked in where the `archestra`
 * program's tests read them (`tests/fixtures/plans`): the program parses and
 * runs every one, so the two sides cannot drift apart. Rewrite them with
 * `UPDATE_PLAN_FIXTURES=1` after a deliberate change to the builder.
 */
const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../../../../archestra-cli/tests/fixtures/plans",
);
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";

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

const ONLY = { mcp: null, proxy: null, skills: null };

/** The fixture contexts of contract-claude-code-plan §5, by file name. */
const FIXTURES: Record<string, SetupScriptContext> = {
  "mcp-only-macos": context({ ...ONLY, mcp: MCP }),
  "anthropic-virtual-key-macos": context({ ...ONLY, proxy: ANTHROPIC_KEY }),
  "anthropic-passthrough-macos": context({
    ...ONLY,
    proxy: ANTHROPIC_PASSTHROUGH,
  }),
  "bedrock-macos": context({ ...ONLY, proxy: BEDROCK }),
  "skills-plugins-macos": context({ ...ONLY, skills: SKILLS }),
  "all-macos": context(),
  "all-windows": context({ platform: "windows" }),
  // A program signed in with `archestra login`: the header helpers.
  "grant-macos": context({ proxy: ANTHROPIC_PASSTHROUGH }),
  "grant-windows": context({
    proxy: ANTHROPIC_PASSTHROUGH,
    platform: "windows",
  }),
};

/** The fixtures of a program that holds a CLI grant. */
const GRANT_FIXTURES = new Set(["grant-macos", "grant-windows"]);

function plan(name: string, ctx: SetupScriptContext): ConnectPlan {
  return ConnectPlanSchema.parse(
    buildClaudeCodePlan({
      setup: {} as never,
      grant: GRANT_FIXTURES.has(name) ? { appVersion: "2.1.347" } : null,
      context: ctx,
      plan: {
        format: 1,
        clientId: "claude-code",
        setupId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        baseUrl: ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "archestra_cst_fixture_revoke_token",
      },
    }),
  );
}

describe("Claude Code plan fixtures for the archestra program", () => {
  test.each(Object.entries(FIXTURES))(
    "claude-code-%s.json is the plan the builder renders",
    (name, ctx) => {
      const file = path.join(FIXTURE_DIR, `claude-code-${name}.json`);
      const text = `${JSON.stringify(plan(name, ctx), null, 2)}\n`;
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

  test.each(Object.entries(FIXTURES))(
    "claude-code-%s.json names the sign-out exactly when its sign-in has a command",
    (name, ctx) => {
      const signIn = plan(name, ctx).ending.signIn;
      if (!signIn) {
        // With a grant the gateway token comes from the headers helper.
        expect(ctx.mcp === null || GRANT_FIXTURES.has(name)).toBe(true);
        return;
      }
      expect(signIn.argv).not.toBeNull();
      expect(signIn.signOut).toEqual([
        "claude",
        "mcp",
        "logout",
        MCP.serverName,
      ]);
      expect(signIn.argv === null).toBe(signIn.signOut === undefined);
    },
  );
});
