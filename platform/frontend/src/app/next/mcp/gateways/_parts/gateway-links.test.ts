import { describe, expect, it } from "vitest";
import {
  gatewayEditRedirectHref,
  gatewayHref,
  parseGatewaySection,
  resolveLegacyGatewayRedirect,
} from "./gateway-links";

const params = (query: string) => new URLSearchParams(query);

describe("resolveLegacyGatewayRedirect", () => {
  it("sends ?create=true to the New page with the rest of the query", () => {
    expect(resolveLegacyGatewayRedirect(params("create=true&name=ops"))).toBe(
      "/next/mcp/gateways/new?name=ops",
    );
  });

  it("sends ?edit to the gateway's settings, keeping openTools", () => {
    expect(
      resolveLegacyGatewayRedirect(params("edit=g1&openTools=true&page=2")),
    ).toBe("/next/mcp/gateways/g1?page=2&section=settings&openTools=true");
  });

  it("sends ?view to the gateway's page", () => {
    expect(resolveLegacyGatewayRedirect(params("view=g1"))).toBe(
      "/next/mcp/gateways/g1",
    );
  });

  it("leaves an ordinary list URL alone", () => {
    expect(resolveLegacyGatewayRedirect(params("name=ops&page=2"))).toBeNull();
  });
});

describe("gatewayEditRedirectHref", () => {
  it("turns an old step into the settings section and carries the rest", () => {
    expect(
      gatewayEditRedirectHref("g1", params("step=tools&openTools=true")),
    ).toBe("/next/mcp/gateways/g1?openTools=true&section=settings");
  });

  it("goes to the page itself without a query", () => {
    expect(gatewayEditRedirectHref("g1", params(""))).toBe(
      "/next/mcp/gateways/g1",
    );
  });
});

describe("gatewayHref and parseGatewaySection", () => {
  it("encodes the id and adds a section", () => {
    expect(gatewayHref("a b", "connect")).toBe(
      "/next/mcp/gateways/a%20b?section=connect",
    );
  });

  it("reads only the sections the page has", () => {
    expect(parseGatewaySection("permissions")).toBe("permissions");
    expect(parseGatewaySection("runs")).toBeNull();
    expect(parseGatewaySection(null)).toBeNull();
  });
});
