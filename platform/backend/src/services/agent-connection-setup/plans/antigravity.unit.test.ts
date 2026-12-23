import {
  CONNECT_APP_FOOTPRINT,
  type ConnectPlan,
  ConnectPlanSchema,
} from "@archestra/shared/connect";
import { describe, expect, test } from "vitest";
import type { SetupScriptContext, SetupScriptProxySection } from "../types";
import { buildAntigravityPlan } from "./antigravity";

const ORIGIN = "https://archestra.example.com";
const SECRET = "archestra_skc_secret";

describe("buildAntigravityPlan", () => {
  test("keeps every credential out of the files without a key for the models: only the skills step has one", () => {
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

  test("leaves the models on the person's own plan without a virtual key", () => {
    const built = plan(
      context({ proxy: proxy({ passthroughVirtualKey: "arch_key" }) }),
    );
    expect(built.steps.some((s) => s.part === "proxy")).toBe(false);
    expect(JSON.stringify(built)).not.toContain("arch_key");
    expect(built.ending.parts.map((p) => p.name)).not.toContain("LLM proxy");
  });

  test.each([
    ["https://archestra.example.com", true],
    ["http://localhost:9000", true],
    ["http://127.0.0.1:9000", true],
    // Antigravity fails to start its models with such an address.
    ["http://archestra.example.com", false],
    ["http://127.0.0.1.example.com", false],
  ])("routes the models through %s: %s", (origin, routed) => {
    const built = plan(
      context({
        proxy: proxy({
          virtualKey: "arch_virtual",
          url: `${origin}/v1/gemini`,
        }),
      }),
    );
    expect(built.steps.some((s) => s.type === "jsonSet")).toBe(routed);
    expect(JSON.stringify(built).includes("arch_virtual")).toBe(routed);
    expect(built.ending.parts.some((p) => p.name === "LLM proxy")).toBe(routed);
    expect(
      built.steps.filter((s) => s.part === "proxy").length,
    ).toBeGreaterThan(0);
  });

  test("changes only paths that the connect manifest announces", () => {
    const announced = (CONNECT_APP_FOOTPRINT.antigravity ?? []).map(
      (entry) => entry.path.rel,
    );
    const changed = plan(
      context({ proxy: proxy({ virtualKey: "arch_virtual" }) }),
    ).steps.flatMap((step) =>
      "file" in step && step.file
        ? [step.file.rel]
        : "folder" in step
          ? [step.folder.rel]
          : [],
    );
    expect(changed).toHaveLength(4);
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

function proxy(
  overrides: Partial<SetupScriptProxySection>,
): SetupScriptProxySection {
  return {
    authMode: "provider-key",
    provider: "gemini",
    providerLabel: "Gemini",
    baseUrl: `${ORIGIN}/v1`,
    url: `${ORIGIN}/v1/gemini`,
    proxyName: "default_proxy",
    virtualKey: null,
    virtualKeyName: null,
    passthroughVirtualKey: null,
    model: null,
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
