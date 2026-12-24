import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ConnectPlan, ConnectPlanSchema } from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type { SetupScriptContext } from "../types";
import { buildAntigravityPlan } from "./antigravity";

/**
 * Antigravity's plan for fixed setups, checked in where the `archestra`
 * program's tests read them (`tests/fixtures/antigravity-plans`): the program
 * parses and runs each one, with a git repository on disk in the place of
 * the marketplace, so the two sides cannot drift apart. Rewrite them with
 * `UPDATE_PLAN_FIXTURES=1` after a deliberate change to the builder.
 */
const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../../../../desktop/tests/fixtures/antigravity-plans",
);
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";
const ORIGIN = "https://archestra.example.com";

const BASE: SetupScriptContext = {
  clientId: "antigravity",
  platform: "macos",
  appName: "Archestra",
  mcp: {
    serverName: "prod_gateway",
    toolPrefix: "archestra__",
    url: `${ORIGIN}/v1/mcp/prod-gateway`,
  },
  proxy: null,
  skills: {
    cloneUrl: `https://token:archestra_skc_fixture@archestra.example.com/skills/repo.git`,
    marketplaceName: "acme-skills",
    hasSkills: true,
    pluginNames: [],
  },
};

const FIXTURES: Record<string, { ctx: SetupScriptContext; grant: boolean }> = {
  "all-macos": { ctx: BASE, grant: true },
  "all-windows": { ctx: { ...BASE, platform: "windows" }, grant: true },
  "plugins-macos": {
    ctx: {
      ...BASE,
      skills: {
        cloneUrl: `https://token:archestra_skc_fixture@archestra.example.com/skills/repo.git`,
        marketplaceName: "acme-extensions",
        hasSkills: true,
        pluginNames: ["session-guard", "design-kit"],
      },
    },
    grant: true,
  },
  "mcp-only-linux": {
    ctx: { ...BASE, platform: "linux", skills: null },
    grant: true,
  },
  "no-grant-macos": { ctx: BASE, grant: false },
};

describe("Antigravity plan fixtures for the archestra program", () => {
  test.each(Object.entries(FIXTURES))(
    "antigravity-%s.json is the plan the builder renders",
    (name, { ctx, grant }) => {
      const file = path.join(FIXTURE_DIR, `antigravity-${name}.json`);
      const text = `${JSON.stringify(plan(ctx, grant), null, 2)}\n`;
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

  test("the plan is the same on macOS, Linux and Windows", () => {
    const { ctx, grant } = FIXTURES["plugins-macos"];
    const onMacos = plan(ctx, grant);
    expect(onMacos.steps.map((step) => step.part)).toEqual(
      expect.arrayContaining(["tools", "skills", "plugins"]),
    );
    for (const platform of ["linux", "windows"] as const) {
      expect(plan({ ...ctx, platform }, grant), platform).toEqual(onMacos);
    }
  });
});

// ===================================================================
// Internal helpers

function plan(ctx: SetupScriptContext, grant: boolean): ConnectPlan {
  return ConnectPlanSchema.parse(
    buildAntigravityPlan({
      setup: {} as never,
      context: ctx,
      grant: grant ? { appVersion: null } : null,
      plan: {
        format: 1,
        clientId: "antigravity",
        setupId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        baseUrl: ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "archestra_cst_fixture_revoke_token",
      },
    }),
  );
}
