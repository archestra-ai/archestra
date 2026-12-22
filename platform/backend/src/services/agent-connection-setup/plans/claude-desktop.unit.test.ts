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

/** The file Desktop reads while it is signed in to Claude.ai. */
const STANDARD_CONFIG = {
  base: "claudeDesktopStandardDir",
  rel: "claude_desktop_config.json",
};

describe("buildClaudeDesktopPlan", () => {
  test("checks the credential first, applies the profile, then has each other part for the LLM proxy on and off", () => {
    const built = plan(context());
    const on = { ifOn: ["proxy"] };
    const off = { ifOff: ["proxy"] };
    expect(
      built.steps.map((s) => [
        s.id,
        s.type,
        s.part,
        { ...(s.ifOn && { ifOn: s.ifOn }), ...(s.ifOff && { ifOff: s.ifOff }) },
      ]),
    ).toEqual([
      [
        "claude-desktop.proxy.credential",
        "claudeDesktopCredential",
        "proxy",
        {},
      ],
      // Desktop reads the profile only with the LLM proxy: it is its step.
      ["claude-desktop.profile", "claudeDesktopProfile", "proxy", {}],
      ["claude-desktop.proxy.stale-key", "jsonRemove", "proxy", {}],
      ["claude-desktop.proxy.provider", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.base-url", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.auth-scheme", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.credential-kind", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.headers", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.model-discovery", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.egress", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.import", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.mode", "jsonSet", "proxy", {}],
      ["claude-desktop.proxy.note", "note", "proxy", {}],
      // In third-party mode: in the profile.
      ["claude-desktop.mcp", "claudeDesktopGateway", "tools", on],
      // Nothing of an installer of before stays in the profile.
      ["claude-desktop.instructions.stale", "jsonRemove", "tools", on],
      ["claude-desktop.marketplace", "claudeDesktopMarketplace", "skills", on],
      // Desktop installs a marketplace as a whole: Plugins has a line of
      // its own, and Skills says so where Plugins is off.
      ["claude-desktop.marketplace.plugins", "note", "plugins", on],
      [
        "claude-desktop.marketplace.whole",
        "note",
        "skills",
        { ifOn: ["proxy"], ifOff: ["plugins"] },
      ],
      // Signed in to Claude.ai: what Desktop takes there.
      ["claude-desktop.mcp.local", "claudeDesktopLocalGateway", "tools", off],
      ["claude-desktop.marketplace.needs-proxy", "note", "skills", off],
      [
        "claude-desktop.marketplace.plugins.needs-proxy",
        "note",
        "plugins",
        off,
      ],
      // Both: one step, as two steps cannot change one place.
      ["claude-desktop.permissions", "jsonListAdd", "tools", {}],
    ]);
    expect(built).toMatchObject({
      clientId: "claude-desktop",
      needsGit: false,
      ending: { signIn: null, launch: null },
    });
    expect(
      step(built, "claude-desktop.profile", "claudeDesktopProfile"),
    ).toMatchObject({
      profileId: CLAUDE_DESKTOP_PROFILE_ID,
      name: "Archestra Desktop",
    });
    // Said only while the LLM proxy is on: a step, not a note of the ending.
    expect(step(built, "claude-desktop.proxy.note", "note").text).toContain(
      "third-party mode",
    );
    expect(built.ending.notes.join(" ")).not.toContain("third-party mode");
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
    expect(
      step(built, "claude-desktop.proxy.credential-kind", "jsonSet").value,
    ).toBe("helper-script");
    expect(
      step(built, "claude-desktop.proxy.stale-key", "jsonRemove"),
    ).toMatchObject({
      file: PROFILE,
      at: ["inferenceGatewayApiKey"],
      owned: true,
    });
  });

  test("a virtual key goes to the program, never into a value written to a file", () => {
    const built = plan(context({ proxy: VIRTUAL_KEY }));
    expect(
      step(built, "claude-desktop.proxy.credential", "claudeDesktopCredential"),
    ).toMatchObject({
      key: "arch_virtual_key_value",
      model: "claude-sonnet-5",
    });
    expect(
      step(built, "claude-desktop.proxy.headers", "jsonSet").value,
    ).toEqual({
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

  test("with the LLM proxy, a signed-in program signs Desktop in to the gateway: nothing to connect in Desktop", () => {
    const built = plan(context({ skills: null }));
    expect(
      step(built, "claude-desktop.mcp", "claudeDesktopGateway"),
    ).toMatchObject({
      file: PROFILE,
      at: ["managedMcpServers"],
      name: "prod_gateway",
      url: MCP.url,
      deployment: ORIGIN,
      ifOn: ["proxy"],
    });
    expect(JSON.stringify(built)).not.toContain("Connectors");
  });

  test("with the LLM proxy and no sign-in of the program, the gateway is a server Desktop signs in to itself", () => {
    // A key of Archestra needs no sign-in of the program beside it.
    const built = plan(context({ skills: null, proxy: VIRTUAL_KEY }), null);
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
      ifOn: ["proxy"],
    });
    expect(
      step(built, "claude-desktop.permissions", "jsonListAdd").values,
    ).toContain("mcp__prod_gateway__archestra__run_tool");
    expect(step(built, "claude-desktop.mcp.connect", "note")).toMatchObject({
      part: "tools",
      ifOn: ["proxy"],
      text: expect.stringContaining(
        'open Settings, then Connectors, and connect "prod_gateway"',
      ),
    });
  });

  test("without the LLM proxy, the gateway is a local server that the program runs, and nothing is in a profile", () => {
    for (const built of [
      // The deployment offers no LLM proxy for the setup.
      plan(context({ proxy: null })),
      // The person turned it off on the computer: what the program keeps.
      onTheComputer(plan(context()), ["proxy"]),
    ]) {
      expect(built.steps.map((s) => s.id)).toEqual([
        "claude-desktop.mcp.local",
        "claude-desktop.marketplace.needs-proxy",
        "claude-desktop.marketplace.plugins.needs-proxy",
        "claude-desktop.permissions",
      ]);
      expect(
        step(built, "claude-desktop.mcp.local", "claudeDesktopLocalGateway"),
      ).toMatchObject({
        part: "tools",
        file: STANDARD_CONFIG,
        at: ["mcpServers", "prod_gateway"],
        url: MCP.url,
        deployment: ORIGIN,
      });
      // Desktop reads none of it there: nothing is written for it.
      const written = JSON.stringify(built.steps);
      expect(written).not.toContain("claudeDesktopDir");
      expect(written).not.toContain("managedMcpServers");
      expect(written).not.toContain("allowedPluginMarketplaces");
      expect(written).not.toContain("third-party mode");
    }
  });

  test("without the LLM proxy, skills and plugins say that they need it and do not show as connected", () => {
    const built = plan(context({ proxy: null }));
    expect(
      step(built, "claude-desktop.marketplace.needs-proxy", "note"),
    ).toMatchObject({
      part: "skills",
      level: "warn",
      byHand: true,
      text: expect.stringContaining("Turn the LLM proxy on"),
    });
    expect(built.steps.some((s) => s.type === "claudeDesktopMarketplace")).toBe(
      false,
    );
  });

  test("without the LLM proxy and without the program's sign-in, the tools say what they need", () => {
    const built = plan(context({ proxy: null, skills: null }), null);
    expect(step(built, "claude-desktop.mcp.local", "note")).toMatchObject({
      part: "tools",
      level: "warn",
      byHand: true,
      text: expect.stringContaining("archestra login"),
    });
    expect(
      built.steps.some((s) => s.type === "claudeDesktopLocalGateway"),
    ).toBe(false);
  });

  test("a Claude subscription with no sign-in of the program says what the LLM proxy needs, and sets none up", () => {
    const built = plan(context({ skills: null }), null);
    expect(
      step(built, "claude-desktop.proxy.needs-sign-in", "note"),
    ).toMatchObject({
      part: "proxy",
      level: "warn",
      byHand: true,
      text: expect.stringContaining("archestra login"),
    });
    // No step asks for a sign-in that is not there, or writes a profile
    // that would leave Desktop with no model.
    expect(built.steps.map((s) => s.type)).not.toContain(
      "claudeDesktopCredential",
    );
    expect(built.steps.map((s) => s.type)).not.toContain(
      "claudeDesktopProfile",
    );
    expect(JSON.stringify(built.steps)).not.toContain("inferenceProvider");
    expect(built.ending.parts.map((part) => part.name)).not.toContain(
      "LLM proxy",
    );
    // Nothing is written at all: the tools need the sign-in as well.
    expect(built.steps.map((s) => [s.id, s.type])).toEqual([
      ["claude-desktop.proxy.needs-sign-in", "note"],
      ["claude-desktop.mcp.local", "note"],
    ]);
  });

  test("with the LLM proxy on, the computer has the profile's setup and not the local server", () => {
    const built = onTheComputer(plan(context()), []);
    const ids = built.steps.map((s) => s.id);
    expect(ids).toContain("claude-desktop.mcp");
    expect(ids).toContain("claude-desktop.marketplace");
    expect(ids).not.toContain("claude-desktop.mcp.local");
    expect(ids).not.toContain("claude-desktop.marketplace.needs-proxy");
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

  test("a marketplace of skills alone, or of plugins alone, has the one part", () => {
    const skillsOnly = plan(
      context({ skills: { ...SKILLS, pluginNames: [] } }),
    );
    expect(
      skillsOnly.steps
        .filter((s) => s.id.startsWith("claude-desktop.marketplace"))
        .map((s) => [s.id, s.part]),
    ).toEqual([
      ["claude-desktop.marketplace", "skills"],
      ["claude-desktop.marketplace.needs-proxy", "skills"],
    ]);
    const pluginsOnly = plan(
      context({ skills: { ...SKILLS, hasSkills: false } }),
    );
    expect(
      pluginsOnly.steps
        .filter((s) => s.id.startsWith("claude-desktop.marketplace"))
        .map((s) => [s.id, s.part]),
    ).toEqual([
      ["claude-desktop.marketplace", "plugins"],
      ["claude-desktop.marketplace.needs-proxy", "plugins"],
    ]);
  });

  test("a setup with no tools or no skills takes out what an installer left of them in the profile", () => {
    const built = plan(context({ mcp: null, skills: null }));
    expect(
      built.steps
        .filter((s) => s.type === "jsonRemove")
        .map((s) => [s.id, s.part, s.at, s.owned, s.ifOn]),
    ).toEqual([
      [
        "claude-desktop.proxy.stale-key",
        "proxy",
        ["inferenceGatewayApiKey"],
        true,
        undefined,
      ],
      [
        "claude-desktop.mcp.stale",
        "proxy",
        ["managedMcpServers"],
        true,
        ["proxy"],
      ],
      [
        "claude-desktop.instructions.stale",
        "proxy",
        ["organizationInstructions"],
        true,
        ["proxy"],
      ],
      [
        "claude-desktop.marketplace.stale",
        "proxy",
        ["allowedPluginMarketplaces"],
        true,
        ["proxy"],
      ],
    ]);
    // With instructions of its own, the setup writes the key and removes
    // nothing there.
    const withInstructions = plan(
      context({ runtimeHandoffInstructions: "Hand off." }),
    );
    expect(
      withInstructions.steps.some(
        (s) => s.id === "claude-desktop.instructions.stale",
      ),
    ).toBe(false);
  });

  test("no two steps of the plan have one id", () => {
    for (const built of [plan(context()), plan(context(), null)]) {
      const ids = built.steps.map((s) => s.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

/**
 * The plan as the program keeps it on a computer where the parts in `off`
 * are off: without their steps, and with the steps that fit what is on.
 */
function onTheComputer(
  built: ConnectPlan,
  off: NonNullable<ConnectPlan["steps"][number]["part"]>[],
): ConnectPlan {
  return {
    ...built,
    steps: built.steps.filter(
      (s) =>
        !(s.part && off.includes(s.part)) &&
        (s.ifOn ?? []).every((part) => !off.includes(part)) &&
        (s.ifOff ?? []).every((part) => off.includes(part)),
    ),
  };
}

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
