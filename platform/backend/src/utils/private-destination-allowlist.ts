import ipaddr from "ipaddr.js";

/**
 * Private destinations an operator has approved for an outbound guard that
 * otherwise refuses every non-public address.
 *
 * Entries are exact hostnames (`auth.corp.internal`), subdomain wildcards
 * (`*.corp.internal`) and CIDRs (`10.20.0.0/16`, `fd00::/8`). An entry only
 * ever opens the private ranges below: loopback, link-local (which holds the
 * cloud metadata endpoint), unspecified, multicast and reserved addresses stay
 * refused whatever the list says, so a typo or an over-broad CIDR such as
 * `0.0.0.0/0` cannot reach them.
 */
export interface PrivateDestinationAllowlist {
  hostnames: ReadonlySet<string>;
  /** Wildcard suffixes, stored with their leading dot: `.corp.internal`. */
  hostnameSuffixes: readonly string[];
  cidrs: readonly [ipaddr.IPv4 | ipaddr.IPv6, number][];
}

/**
 * Parse allowlist entries, returning the entries it could not understand so
 * the caller can report them.
 */
export function parsePrivateDestinationAllowlist(entries: string[]): {
  allowlist: PrivateDestinationAllowlist;
  invalid: string[];
} {
  const hostnames = new Set<string>();
  const hostnameSuffixes: string[] = [];
  const cidrs: [ipaddr.IPv4 | ipaddr.IPv6, number][] = [];
  const invalid: string[] = [];

  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("/")) {
      try {
        cidrs.push(ipaddr.parseCIDR(entry));
      } catch {
        invalid.push(raw);
      }
      continue;
    }
    if (ipaddr.isValid(entry)) {
      const address = ipaddr.parse(entry);
      cidrs.push([address, address.kind() === "ipv4" ? 32 : 128]);
      continue;
    }
    if (entry.startsWith("*.") && HOSTNAME.test(entry.slice(2))) {
      hostnameSuffixes.push(entry.slice(1));
      continue;
    }
    if (HOSTNAME.test(entry)) {
      hostnames.add(entry);
      continue;
    }
    invalid.push(raw);
  }

  return { allowlist: { hostnames, hostnameSuffixes, cidrs }, invalid };
}

/**
 * Whether `address`, which `hostname` resolved to (or which is the hostname,
 * for an IP literal), is a private address the allowlist approves.
 */
export function isAllowlistedPrivateDestination(params: {
  hostname: string;
  address: string;
  allowlist: PrivateDestinationAllowlist;
}): boolean {
  const { allowlist } = params;
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(params.address);
  } catch {
    return false;
  }
  if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress())
    parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  if (!ALLOWLISTABLE_RANGES.has(parsed.range())) return false;

  const hostname = params.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
  if (allowlist.hostnames.has(hostname)) return true;
  if (allowlist.hostnameSuffixes.some((suffix) => hostname.endsWith(suffix)))
    return true;
  return allowlist.cidrs.some(
    ([network, bits]) =>
      network.kind() === parsed.kind() && parsed.match(network, bits),
  );
}

// === Internal helpers ===

/** RFC 1918, IPv6 unique-local (fc00::/7) and carrier-grade NAT (100.64.0.0/10, used by overlay VPNs). */
const ALLOWLISTABLE_RANGES = new Set([
  "private",
  "uniqueLocal",
  "carrierGradeNat",
]);

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/;
