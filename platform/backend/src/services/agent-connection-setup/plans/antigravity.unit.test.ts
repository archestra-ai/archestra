import {
  CONNECT_APP_FOOTPRINT,
  type ConnectPlan,
  ConnectPlanSchema,
} from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type { SetupScriptContext } from "../types";
import { buildAntigravityPlan } from "./antigravity";

const ORIGIN = "https://archestra.example.com";
const SECRET = "archestra_skc_secret";

describe("buildAntigravityPlan", () => {
  test("keeps every credential out of the files: only the skills step has one", () => {
    const { steps, revokeToken: _, ...rest } = plan(context());
    const others = steps.filter((step) => step.type !== "antigravityPlugin");
    expect(JSON.stringify([others, rest])).not.toContain(SECRET);
    expect(steps.length - others.length).toBe(1);
  });

  test("adds no tools and no allow rules without the program's sign-in, and says how to get them", () => {
    const built = plan(context(), false);
    const tools = built.steps.filter((step) => step.part === "tools");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ type: "note", byHand: true });
    // The skills do not need that sign-in.
    expect(built.steps.some((s) => s.type === "antigravityPlugin")).toBe(true);
    expect(built.needsGit).toBe(true);
  });

  test("adds each plugin with all its files, and no skills when there are none", () => {
    const built = plan(
      context({
        skills: {
          cloneUrl: `https://token:${SECRET}@archestra.example.com/skills/repo.git`,
          marketplaceName: "acme-plugins",
          hasSkills: false,
          pluginNames: ["session-guard", "design-kit"],
        },
      }),
    );
    const plugins = built.steps.filter((s) => s.type === "antigravityPlugin");
    expect(plugins.map((step) => [step.part, step.name, step.whole])).toEqual([
      ["plugins", "session-guard", true],
      ["plugins", "design-kit", true],
    ]);
    // One that cannot be added does not stop the setup, and the text that
    // says so has no credential.
    for (const step of plugins) {
      expect(step.onFailure?.warn).toContain(step.name);
      expect(step.onFailure?.warn).not.toContain(SECRET);
    }
    expect(built.needsGit).toBe(true);
  });

  test("writes no allow rule for a name that would change what the rule allows", () => {
    for (const mcp of [
      { serverName: "prod/*", toolPrefix: "archestra__" },
      { serverName: "prod_gateway", toolPrefix: "a) mcp(*" },
    ]) {
      const built = plan(
        context({ mcp: { ...mcp, url: `${ORIGIN}/v1/mcp/prod` } }),
      );
      expect(built.steps.some((s) => s.type === "jsonListAdd")).toBe(false);
      expect(built.steps.some((s) => s.type === "localGateway")).toBe(true);
    }
  });

  test("never routes models, also when a setup names an LLM proxy", () => {
    const built = plan(
      context({
        proxy: {
          authMode: "provider-key",
          provider: "gemini",
          providerLabel: "Gemini",
          baseUrl: `${ORIGIN}/v1`,
          url: `${ORIGIN}/v1/gemini/profile`,
          proxyName: "default_proxy",
          virtualKey: null,
          virtualKeyName: null,
          passthroughVirtualKey: "arch_key",
          model: null,
        },
      }),
    );
    expect(built.steps.some((s) => s.part === "proxy")).toBe(false);
    expect(JSON.stringify(built)).not.toContain("arch_key");
    expect(built.ending.parts.map((p) => p.name)).not.toContain("LLM proxy");
  });

  test("changes only paths that the connect manifest announces", () => {
    const announced = (CONNECT_APP_FOOTPRINT.antigravity ?? []).map(
      (entry) => entry.path.rel,
    );
    const changed = plan(context()).steps.flatMap((step) =>
      "file" in step && step.file
        ? [step.file.rel]
        : "folder" in step
          ? [step.folder.rel]
          : [],
    );
    expect(changed).toHaveLength(3);
    for (const rel of changed) {
      expect(
        announced.some((path) => rel === path || rel.startsWith(`${path}/`)),
        rel,
      ).toBe(true);
    }
  });
});

// ===================================================================
// Internal helpers

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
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
      cloneUrl: `https://token:${SECRET}@archestra.example.com/skills/repo.git`,
      marketplaceName: "acme-skills",
      hasSkills: true,
      pluginNames: [],
    },
    ...overrides,
  };
}

function plan(ctx: SetupScriptContext, grant = true): ConnectPlan {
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
