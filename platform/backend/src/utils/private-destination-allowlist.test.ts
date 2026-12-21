import { describe, expect, test } from "vitest";
import {
  isAllowlistedPrivateDestination,
  parsePrivateDestinationAllowlist,
} from "./private-destination-allowlist";

function allowed(entries: string[], hostname: string, address: string) {
  const { allowlist } = parsePrivateDestinationAllowlist(entries);
  return isAllowlistedPrivateDestination({ hostname, address, allowlist });
}

describe("parsePrivateDestinationAllowlist", () => {
  test("sorts hostnames, wildcards and CIDRs and reports the rest", () => {
    const { allowlist, invalid } = parsePrivateDestinationAllowlist([
      "Auth.Corp.Internal",
      "*.svc.cluster.local",
      "10.20.0.0/16",
      "192.168.1.7",
      "fd00::/8",
      "",
      "not a host",
      "10.0.0.0/99",
      "https://auth.corp.internal",
    ]);
    expect([...allowlist.hostnames]).toEqual(["auth.corp.internal"]);
    expect(allowlist.hostnameSuffixes).toEqual([".svc.cluster.local"]);
    expect(allowlist.cidrs.map(([ip, bits]) => `${ip}/${bits}`)).toEqual([
      "10.20.0.0/16",
      "192.168.1.7/32",
      "fd00::/8",
    ]);
    expect(invalid).toEqual([
      "not a host",
      "10.0.0.0/99",
      "https://auth.corp.internal",
    ]);
  });
});

describe("isAllowlistedPrivateDestination", () => {
  test("an exact hostname admits its private answers, case-insensitively", () => {
    expect(
      allowed(["auth.corp.internal"], "AUTH.corp.internal", "10.1.2.3"),
    ).toBe(true);
    expect(
      allowed(["auth.corp.internal"], "other.corp.internal", "10.1.2.3"),
    ).toBe(false);
  });

  test("a wildcard admits subdomains but not the bare domain", () => {
    const entries = ["*.svc.cluster.local"];
    expect(
      allowed(entries, "keycloak.auth.svc.cluster.local", "10.96.0.5"),
    ).toBe(true);
    expect(allowed(entries, "svc.cluster.local", "10.96.0.5")).toBe(false);
    expect(allowed(entries, "evilsvc.cluster.local", "10.96.0.5")).toBe(false);
  });

  test("a CIDR admits any host resolving inside it, IPv4-mapped included", () => {
    const entries = ["10.20.0.0/16", "fd00::/8"];
    expect(allowed(entries, "anything.example", "10.20.9.9")).toBe(true);
    expect(allowed(entries, "anything.example", "::ffff:10.20.9.9")).toBe(true);
    expect(allowed(entries, "anything.example", "10.21.0.1")).toBe(false);
    expect(allowed(entries, "anything.example", "fd12::1")).toBe(true);
    expect(allowed(entries, "10.20.1.1", "10.20.1.1")).toBe(true);
  });

  test("carrier-grade NAT (overlay VPNs) can be allowlisted", () => {
    expect(allowed(["100.64.0.0/10"], "vpn.example", "100.100.1.1")).toBe(true);
  });

  test.for([
    ["loopback", "127.0.0.1"],
    ["IPv6 loopback", "::1"],
    ["cloud metadata (link-local)", "169.254.169.254"],
    ["unspecified", "0.0.0.0"],
    ["multicast", "224.0.0.1"],
    ["IPv6 link-local", "fe80::1"],
  ])("never opens %s, even for a catch-all list", ([, address]) => {
    const everything = ["0.0.0.0/0", "::/0", "*.example", "auth.example"];
    expect(allowed(everything, "auth.example", address)).toBe(false);
  });

  test("leaves public addresses to the normal guard", () => {
    expect(allowed(["auth.example"], "auth.example", "8.8.8.8")).toBe(false);
  });
});
