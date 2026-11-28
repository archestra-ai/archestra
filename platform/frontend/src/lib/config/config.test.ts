import {
  DOCUMENT_BOOT_GLOBAL,
  type DocumentPublicEnv,
} from "@archestra/shared/document-boot";
import { afterEach, describe, expect, it } from "vitest";
import {
  getBackendBaseUrl,
  getConfiguredExternalProxyUrls,
  getExternalProxyUrls,
  getInternalProxyUrl,
  getMcpSandboxBaseUrl,
  getWebSocketUrl,
} from "./config";

const originalLocation = window.location;
const documentGlobals = window as unknown as Record<string, unknown>;

/** The deployment settings the backend wrote into the document. */
function boot(env: Partial<DocumentPublicEnv>) {
  documentGlobals[DOCUMENT_BOOT_GLOBAL] = {
    env: {
      enterpriseLicenseActivated: false,
      fullWhiteLabeling: false,
      ...env,
    },
    hasSessionCookie: false,
    shell: null,
  };
}

function setLocation(location: Partial<Location>) {
  Object.defineProperty(window, "location", {
    value: location,
    writable: true,
  });
}

afterEach(() => {
  delete documentGlobals[DOCUMENT_BOOT_GLOBAL];
  setLocation(originalLocation);
});

describe("getBackendBaseUrl", () => {
  it("is the default in a document that names no internal address", () => {
    expect(getBackendBaseUrl()).toBe("http://127.0.0.1:3000");
  });

  it("is the internal address the document names", () => {
    boot({ internalApiBaseUrl: "http://archestra.svc:9000/base" });

    expect(getBackendBaseUrl()).toBe("http://archestra.svc:9000/base");
  });

  it("is the default when the document names an empty one", () => {
    boot({ internalApiBaseUrl: "" });

    expect(getBackendBaseUrl()).toBe("http://127.0.0.1:3000");
  });
});

describe("getInternalProxyUrl", () => {
  it.each([
    ["http://archestra.svc:9000", "http://archestra.svc:9000/v1"],
    ["http://archestra.svc:9000/", "http://archestra.svc:9000/v1"],
    ["http://archestra.svc:9000/v1", "http://archestra.svc:9000/v1"],
  ])("ends %s with one /v1", (internalApiBaseUrl, expected) => {
    boot({ internalApiBaseUrl });

    expect(getInternalProxyUrl()).toBe(expected);
  });
});

describe("getExternalProxyUrls", () => {
  it("falls back to the page's origin when the deployment configures none", () => {
    setLocation({ origin: "https://app.example.com" });

    expect(getExternalProxyUrls()).toEqual(["https://app.example.com/v1"]);
    expect(getConfiguredExternalProxyUrls()).toEqual([]);
  });

  it.each([
    ["https://api.example.com", ["https://api.example.com/v1"]],
    ["https://api.example.com/", ["https://api.example.com/v1"]],
    ["https://api.example.com/v1", ["https://api.example.com/v1"]],
    ["https://api.example.com/proxy", ["https://api.example.com/proxy/v1"]],
    [
      " http://internal.svc:9000 , https://api.example.com/,, ",
      ["http://internal.svc:9000/v1", "https://api.example.com/v1"],
    ],
  ])("reads %j as %j", (apiBaseUrl, expected) => {
    boot({ apiBaseUrl });

    expect(getExternalProxyUrls()).toEqual(expected);
    expect(getConfiguredExternalProxyUrls()).toEqual(expected);
  });
});

describe("getWebSocketUrl", () => {
  it.each([
    [{ protocol: "http:", host: "localhost:3000" }, "ws://localhost:3000/ws"],
    [
      { protocol: "https:", host: "secure.example.com" },
      "wss://secure.example.com/ws",
    ],
  ])("is on the page's own origin (%j)", (location, expected) => {
    setLocation(location);

    expect(getWebSocketUrl()).toBe(expected);
  });
});

describe("getMcpSandboxBaseUrl", () => {
  // hostname mirrors origin: the swap branches on window.location.hostname, so a
  // mock without it would no-op the swap and let assertions pass vacuously.
  const setOrigin = (origin: string, protocol = "http:") => {
    setLocation({ origin, protocol, hostname: new URL(origin).hostname });
  };

  it("swaps a localhost page origin to 127.0.0.1 for a zero-config cross-origin sandbox", () => {
    setOrigin("http://localhost:3000");

    expect(getMcpSandboxBaseUrl()).toEqual({
      baseUrl: "http://127.0.0.1:3000",
      hasCrossOrigin: true,
    });
  });

  it("swaps the page's actual port, not the backend port — so it works behind a tunnel", () => {
    // Pin the backend to a different port than the page so the assertion proves
    // the swap targets the page origin, not the backend URL.
    boot({ internalApiBaseUrl: "http://localhost:9000" });
    setOrigin("http://localhost:13000");

    expect(getMcpSandboxBaseUrl()).toEqual({
      baseUrl: "http://127.0.0.1:13000",
      hasCrossOrigin: true,
    });
  });

  it("swaps a 127.0.0.1 page origin back to localhost", () => {
    setOrigin("http://127.0.0.1:3000");

    expect(getMcpSandboxBaseUrl()).toEqual({
      baseUrl: "http://localhost:3000",
      hasCrossOrigin: true,
    });
  });

  it("uses the page origin as an opaque same-origin sandbox for a non-loopback host", () => {
    setOrigin("https://app.example.com", "https:");

    expect(getMcpSandboxBaseUrl()).toEqual({
      baseUrl: "https://app.example.com",
      hasCrossOrigin: false,
    });
  });

  it("uses a per-server subdomain (real cross-origin) when a sandbox domain is configured", () => {
    setOrigin("https://app.example.com", "https:");

    const result = getMcpSandboxBaseUrl("mcp.example.com", "server-prefix");

    expect(result.hasCrossOrigin).toBe(true);
    expect(result.baseUrl).toMatch(/^https:\/\/[a-z0-9]+\.mcp\.example\.com$/);
  });
});
