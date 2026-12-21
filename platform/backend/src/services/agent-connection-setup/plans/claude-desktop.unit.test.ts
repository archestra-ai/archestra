import {
  CLAUDE_DESKTOP_PROFILE_ID,
  CONNECT_APP_FOOTPRINT,
  type ConnectPlan,
  ConnectPlanSchema,
} from "@archestra/shared/connect";
import { EXTERNAL_AGENT_ID_HEADER } from "@archestra/shared/consts";
import { CLAUDE_DESKTOP_CLIENT_ID } from "@archestra/shared/interactions/client";
import { describe, expect, test } from "vitest";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { buildClaudeDesktopPlan } from "./claude-desktop";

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
  model: "claude-sonnet-5",
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${ORIGIN}/skill-marketplace/archestra_skl_token123/repo.git`,
  marketplaceName: "acme-skills",
  pluginNames: ["acme-tools"],
};

const PROFILE = {
  base: "claudeDesktopDir",
  rel: `configLibrary/${CLAUDE_DESKTOP_PROFILE_ID}.json`,
};

describe("buildClaudeDesktopPlan", () => {
  test("checks the credential first, applies the profile, then fills it part by part", () => {
    const built = plan(context());
    expect(built.steps.map((s) => [s.id, s.type, s.part])).toEqual([
      ["claude-desktop.proxy.credential", "claudeDesktopCredential", "proxy"],
      ["claude-desktop.profile", "claudeDesktopProfile", undefined],
      ["claude-desktop.proxy.stale-key", "jsonRemove", "proxy"],
      ["claude-desktop.proxy.provider", "jsonSet", "proxy"],
      ["claude-desktop.proxy.base-url", "jsonSet", "proxy"],
      ["claude-desktop.proxy.auth-scheme", "jsonSet", "proxy"],
      ["claude-desktop.proxy.credential-kind", "jsonSet", "proxy"],
      ["claude-desktop.proxy.headers", "jsonSet", "proxy"],
      ["claude-desktop.proxy.model-discovery", "jsonSet", "proxy"],
      ["claude-desktop.proxy.egress", "jsonSet", "proxy"],
      ["claude-desktop.proxy.import", "jsonSet", "proxy"],
      ["claude-desktop.proxy.mode", "jsonSet", "proxy"],
      ["claude-desktop.mcp", "claudeDesktopGateway", "tools"],
      ["claude-desktop.permissions", "jsonListAdd", "tools"],
      ["claude-desktop.marketplace", "claudeDesktopMarketplace", "skills"],
    ]);
    expect(built).toMatchObject({
      clientId: "claude-desktop",
      needsGit: false,
      ending: { signIn: null, launch: null },
    });
    expect(step(built, "claude-desktop.profile", "claudeDesktopProfile")).toMatchObject({
      profileId: CLAUDE_DESKTOP_PROFILE_ID,
      name: "Archestra Desktop",
    });
  });

  test("a Claude subscription comes from the person, and only its headers go into the profile", () => {
    const built = plan(context());
    const credential = step(
      built,
      "claude-desktop.proxy.credential",
      "claudeDesktopCredential",
    );
    expect(credential).toMatchObject({
      file: PROFILE,
      deployment: ORIGIN,
      url: SUBSCRIPTION.url,
      model: "claude-haiku-4-5-20251001",
      headers: {
        [EXTERNAL_AGENT_ID_HEADER]: CLAUDE_DESKTOP_CLIENT_ID,
        "anthropic-beta": "oauth-2025-04-20",
      },
    });
    expect(credential).not.toHaveProperty("key");
    expect(step(built, "claude-desktop.proxy.credential-kind", "jsonSet").value).toBe(
      "helper-script",
    );
    expect(step(built, "claude-desktop.proxy.stale-key", "jsonRemove")).toMatchObject({
      file: PROFILE,
      at: ["inferenceGatewayApiKey"],
      owned: true,
    });
  });

  test("a virtual key goes to the program, never into a value written to a file", () => {
    const built = plan(context({ proxy: VIRTUAL_KEY }));
    expect(
      step(built, "claude-desktop.proxy.credential", "claudeDesktopCredential"),
    ).toMatchObject({ key: "arch_virtual_key_value", model: "claude-sonnet-5" });
    expect(step(built, "claude-desktop.proxy.headers", "jsonSet").value).toEqual({
      [EXTERNAL_AGENT_ID_HEADER]: CLAUDE_DESKTOP_CLIENT_ID,
    });
    for (const proxy of [SUBSCRIPTION, VIRTUAL_KEY]) {
      const written = JSON.stringify(
        plan(context({ proxy })).steps.filter(
          (s) => s.type !== "claudeDesktopCredential",
        ),
      );
      expect(written).not.toContain("arch_virtual_key_value");
      expect(written).not.toContain("arch_passthrough_value");
    }
  });

  test("a signed-in program signs Desktop in to the gateway: nothing to connect in Desktop", () => {
    const built = plan(context({ proxy: null, skills: null }));
    expect(built.steps.map((s) => s.id)).toEqual([
      "claude-desktop.profile",
      "claude-desktop.mcp",
      "claude-desktop.permissions",
    ]);
    expect(
      step(built, "claude-desktop.mcp", "claudeDesktopGateway"),
    ).toMatchObject({
      file: PROFILE,
      at: ["managedMcpServers"],
      name: "prod_gateway",
      url: MCP.url,
      deployment: ORIGIN,
    });
    expect(built.ending.notes.join(" ")).not.toContain("Connectors");
  });

  test("without the program's sign-in, the gateway is a server Desktop signs in to itself", () => {
    const built = plan(context({ proxy: null, skills: null }), null);
    expect(step(built, "claude-desktop.mcp", "jsonSet")).toMatchObject({
      file: PROFILE,
      at: ["managedMcpServers"],
      value: [
        {
          name: "prod_gateway",
          transport: "http",
          url: MCP.url,
          oauth: { mode: "dcr" },
        },
      ],
    });
    expect(step(built, "claude-desktop.permissions", "jsonListAdd").values).toContain(
      "mcp__prod_gateway__archestra__run_tool",
    );
    expect(built.ending.notes.join(" ")).toContain(
      'open Settings, then Connectors, and connect "prod_gateway"',
    );
  });

  test("handoff instructions longer than Desktop takes are left out with a warning", () => {
    expect(
      step(
        plan(context({ runtimeHandoffInstructions: "Hand off." })),
        "claude-desktop.instructions",
        "jsonSet",
      ).value,
    ).toBe("Hand off.");
    expect(
      step(
        plan(context({ runtimeHandoffInstructions: "x".repeat(3001) })),
        "claude-desktop.instructions",
        "note",
      ).level,
    ).toBe("warn");
  });

  test("every path the plan writes is in the app's footprint", () => {
    const footprint = (CONNECT_APP_FOOTPRINT["claude-desktop"] ?? []).map(
      (entry) => `${entry.path.base}:${entry.path.rel}`,
    );
    for (const s of plan(context()).steps) {
      const file = "file" in s ? s.file : null;
      if (file) expect(footprint).toContain(`${file.base}:${file.rel}`);
    }
  });
});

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

function plan(
  ctx: SetupScriptContext,
  grant: { appVersion: string | null } | null = { appVersion: null },
): ConnectPlan {
  // Every plan is valid as the route returns it.
  return ConnectPlanSchema.parse(
    buildClaudeDesktopPlan({
      setup: {} as never,
      context: ctx,
      grant,
      plan: {
        format: 1,
        clientId: "claude-desktop",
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
