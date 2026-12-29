import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { request } from "undici";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import {
  createPinnedOutboundDispatcher,
  isAllowedOutboundAddress,
  validateOutboundUrl,
} from "./outbound-url";

// DNS is a network boundary: every test host resolves to the loopback
// address where the test's own servers listen.
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

beforeEach(() => {
  config.production = true;
  config.test.enableE2eTestEndpoints = false;
});

test("allows only public unicast DNS answers in production", () => {
  expect(isAllowedOutboundAddress("8.8.8.8")).toBe(true);
  expect(isAllowedOutboundAddress("2001:4860:4860::8888")).toBe(true);
  expect(isAllowedOutboundAddress("127.0.0.1")).toBe(false);
  expect(isAllowedOutboundAddress("10.0.0.1")).toBe(false);
  expect(isAllowedOutboundAddress("169.254.169.254")).toBe(false);
  expect(isAllowedOutboundAddress("100.64.0.1")).toBe(false);
  expect(isAllowedOutboundAddress("224.0.0.1")).toBe(false);
  expect(isAllowedOutboundAddress("::")).toBe(false);
});

describe("validateOutboundUrl in production", () => {
  test("accepts an ordinary https endpoint", () => {
    const result = validateOutboundUrl("https://hooks.example.com/a2a");
    expect(result).toMatchObject({ ok: true });
  });

  test.for([
    ["not a URL at all", "definitely-not-a-url", "not_a_url"],
    ["a bare path", "/hooks/a2a", "not_a_url"],
    // http would put the caller's own credentials on the wire in clear text.
    ["plain http", "http://hooks.example.com/a2a", "scheme_not_https"],
    ["a non-web scheme", "file:///etc/passwd", "scheme_not_https"],
    [
      "embedded credentials",
      "https://user:password@hooks.example.com/a2a",
      "userinfo_not_allowed",
    ],
  ])("rejects %s", ([, url, reason]) => {
    expect(validateOutboundUrl(url)).toEqual({ ok: false, reason });
  });

  test.for([
    ["localhost", "https://localhost/hook"],
    ["a localhost subdomain", "https://api.localhost/hook"],
    ["IPv4 loopback", "https://127.0.0.1/hook"],
    ["IPv6 loopback", "https://[::1]/hook"],
    ["an RFC1918 address", "https://10.1.2.3/hook"],
    ["a private 192.168 address", "https://192.168.0.10/hook"],
    ["a 172.16 address", "https://172.16.5.5/hook"],
    // The classic cloud metadata endpoint — the payload SSRF checks exist for.
    ["link-local metadata", "https://169.254.169.254/latest/meta-data"],
  ])("rejects %s as an SSRF target", ([, url]) => {
    expect(validateOutboundUrl(url)).toEqual({
      ok: false,
      reason: "private_or_loopback_host",
    });
  });
});

describe("validateOutboundUrl outside production", () => {
  beforeEach(() => {
    config.production = false;
  });

  test("allows loopback DNS answers but not private ranges", () => {
    expect(isAllowedOutboundAddress("127.0.0.1")).toBe(true);
    expect(isAllowedOutboundAddress("10.0.0.1")).toBe(false);
  });

  // Local development points webhooks and IdP discovery at localhost, so the
  // scheme requirement and the loopback ban are both relaxed there.
  test.for([
    ["http localhost", "http://localhost:9310/hook"],
    ["http loopback ip", "http://127.0.0.1:9310/hook"],
    ["https localhost", "https://localhost/hook"],
  ])("allows %s for local development", ([, url]) => {
    expect(validateOutboundUrl(url)).toMatchObject({ ok: true });
  });

  test.for([
    // The relaxation stops at loopback: nothing legitimate needs a dev box to
    // reach cloud metadata or a cluster-internal address.
    ["link-local metadata", "http://169.254.169.254/latest/meta-data"],
    ["an RFC1918 address", "http://10.1.2.3/hook"],
    ["a private 192.168 address", "https://192.168.0.10/hook"],
  ])("still rejects %s", ([, url]) => {
    expect(validateOutboundUrl(url)).toEqual({
      ok: false,
      reason: "private_or_loopback_host",
    });
  });
});

describe("createPinnedOutboundDispatcher behind an environment proxy", () => {
  const servers: Server[] = [];
  /** Hosts the proxy was asked to reach, CONNECT or absolute-form. */
  let proxied: string[];
  let proxyUrl: string;
  /** Port of a server on the pinned address that answers directly. */
  let directPort: number;

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return (server.address() as AddressInfo).port;
  }

  beforeEach(async () => {
    vi.mocked(lookup).mockResolvedValue([
      { address: "127.0.0.1", family: 4 },
    ] as never);
    proxied = [];
    const proxy = createServer((req, res) => {
      if (!req.url?.startsWith("/")) proxied.push(new URL(req.url ?? "").host);
      res.end("via proxy");
    });
    proxy.on("connect", (req, socket) => {
      proxied.push(req.url ?? "");
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // Answer the tunnelled request from the proxy itself.
      proxy.emit("connection", socket);
    });
    proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
    directPort = await listen(createServer((_req, res) => res.end("direct")));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function fetchThroughPinned(hostname: string): Promise<string> {
    const pinned = await createPinnedOutboundDispatcher({
      hostname,
      allowLoopback: true,
    });
    if (!pinned.ok) throw new Error(pinned.reason);
    try {
      const response = await request(`http://${hostname}:${directPort}/`, {
        dispatcher: pinned.dispatcher,
        signal: AbortSignal.timeout(5_000),
      });
      return await response.body.text();
    } finally {
      await pinned.dispatcher.destroy();
    }
  }

  test("sends the request through the proxy Node is configured to use", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTP_PROXY", proxyUrl);
    vi.stubEnv("NO_PROXY", "internal.example.test");

    expect(await fetchThroughPinned("docs.example.test")).toBe("via proxy");
    expect(proxied).toEqual([`docs.example.test:${directPort}`]);
  });

  test("dials the checked address for hosts listed in NO_PROXY", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTP_PROXY", proxyUrl);
    vi.stubEnv("NO_PROXY", "internal.example.test");

    expect(await fetchThroughPinned("api.internal.example.test")).toBe(
      "direct",
    );
    expect(proxied).toEqual([]);
  });

  test("dials directly when Node does not use the environment proxy", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "");
    vi.stubEnv("HTTP_PROXY", proxyUrl);

    expect(await fetchThroughPinned("docs.example.test")).toBe("direct");
    expect(proxied).toEqual([]);
  });
});
