import { describe, expect, it } from "vitest";
import { serverHref, toNextRegistryHref } from "./registry-links";

describe("toNextRegistryHref", () => {
  it("moves old registry links onto the /next pages", () => {
    expect(toNextRegistryHref("/mcp/registry/abc?tab=logs")).toBe(
      "/next/mcp/registry/abc?tab=logs",
    );
    expect(
      toNextRegistryHref("/mcp/registry/abc/edit?step=configuration"),
    ).toBe("/next/mcp/registry/abc/edit?step=configuration");
    expect(toNextRegistryHref("/mcp/registry")).toBe("/next/mcp/registry");
  });

  it("leaves other links alone", () => {
    expect(toNextRegistryHref("/guardrails/rules")).toBe("/guardrails/rules");
    expect(toNextRegistryHref("/mcp/registry-other")).toBe(
      "/mcp/registry-other",
    );
  });
});

describe("serverHref", () => {
  it("encodes the id", () => {
    expect(serverHref("a/b")).toBe("/next/mcp/registry/a%2Fb");
  });
});
