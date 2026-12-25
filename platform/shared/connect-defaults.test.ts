import { describe, expect, it } from "vitest";
import {
  ALL_INCLUDED,
  connectPluginPlatform,
  defaultConnectChoices,
  defaultConnectGatewayId,
  enforceConnectChoices,
  takesPlugins,
} from "./connect-defaults";

describe("connect defaults", () => {
  it("includes everything for a new setup", () => {
    expect(defaultConnectChoices("claude-code")).toEqual(ALL_INCLUDED);
    expect(defaultConnectChoices("codex")).toEqual(ALL_INCLUDED);
  });

  it("keeps Cursor on its own models", () => {
    expect(defaultConnectChoices("cursor")).toEqual({
      ...ALL_INCLUDED,
      proxy: false,
    });
  });

  it("always routes Pi's models and gives Pi no plugins", () => {
    expect(defaultConnectChoices("pi")).toEqual({
      ...ALL_INCLUDED,
      plugins: false,
    });
    expect(
      enforceConnectChoices("pi", {
        tools: false,
        skills: false,
        proxy: false,
        plugins: true,
      }),
    ).toEqual({ tools: true, skills: false, proxy: true, plugins: false });
  });

  it("always includes tools", () => {
    expect(
      enforceConnectChoices("codex", { ...ALL_INCLUDED, tools: false }),
    ).toEqual(ALL_INCLUDED);
  });

  it("gives plugins only to the apps a plugin can be made for", () => {
    for (const id of [
      "claude-code",
      "claude-desktop",
      "copilot-cli",
      "codex",
      "cursor",
      "antigravity",
    ]) {
      expect(takesPlugins(id)).toBe(true);
    }
    for (const id of ["pi", "grok-build", "chatgpt", "kimi-code", "opencode"]) {
      expect(takesPlugins(id)).toBe(false);
    }
  });

  it("asks Windows computers for the Windows build only", () => {
    expect(connectPluginPlatform("windows")).toBe("windows");
    expect(connectPluginPlatform("macos")).toBe("posix");
    expect(connectPluginPlatform("linux")).toBe("posix");
    expect(connectPluginPlatform(null)).toBe("posix");
  });

  it("prefers the admin's gateway, then the person's default", () => {
    expect(
      defaultConnectGatewayId({ adminDefaultId: "a", memberDefaultId: "m" }),
    ).toBe("a");
    expect(
      defaultConnectGatewayId({ adminDefaultId: null, memberDefaultId: "m" }),
    ).toBe("m");
    expect(
      defaultConnectGatewayId({
        adminDefaultId: undefined,
        memberDefaultId: undefined,
      }),
    ).toBeNull();
  });
});
