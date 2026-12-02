// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  mcpServerVariant,
  runsInEnvironment,
  usesInstallations,
} from "./mcp-server-type";

describe("mcpServerVariant", () => {
  it.each([
    ["builtin", "builtin"],
    ["remote", "remote"],
    ["local", "local"],
    ["desktop_mcp", "desktop"],
  ] as const)("shows a %s server as %s", (serverType, variant) => {
    expect(mcpServerVariant(serverType)).toBe(variant);
  });
});

describe("usesInstallations", () => {
  it.each(["local", "desktop_mcp"] as const)(
    "a %s server is installed",
    (serverType) => {
      expect(usesInstallations(serverType)).toBe(true);
    },
  );

  it.each(["remote", "builtin", undefined] as const)(
    "a %s server is not",
    (serverType) => {
      expect(usesInstallations(serverType)).toBe(false);
    },
  );
});

describe("runsInEnvironment", () => {
  it("names no environment for a built-in or a desktop MCP server", () => {
    expect(runsInEnvironment("builtin")).toBe(false);
    expect(runsInEnvironment("desktop_mcp")).toBe(false);
    expect(runsInEnvironment("local")).toBe(true);
    expect(runsInEnvironment("remote")).toBe(true);
  });
});
