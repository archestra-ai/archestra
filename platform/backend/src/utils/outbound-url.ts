import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import {
  type Dispatcher,
  EnvHttpProxyAgent,
  Agent as UndiciAgent,
} from "undici";
import config from "@/config";
import {
  isLoopbackAddress,
  isPrivateOrLoopbackHostname,
} from "@/utils/network";
import {
  isAllowlistedPrivateDestination,
  type PrivateDestinationAllowlist,
} from "@/utils/private-destination-allowlist";

/**
 * Why an outbound URL was refused.
 *
 * Callers turn these into their own user-facing errors — an OIDC discovery
 * endpoint and an A2A webhook fail for the same reasons but should say so in
 * their own words.
 */
export type OutboundUrlRejection =
  | "not_a_url"
  | "scheme_not_https"
  | "userinfo_not_allowed"
  | "private_or_loopback_host";

type OutboundUrlValidation =
  | { ok: true; url: URL }
  | { ok: false; reason: OutboundUrlRejection };

type PinnedOutboundDispatcher =
  | {
      ok: true;
      dispatcher: Dispatcher;
      /** The answer that passed the check, which the dispatcher dials. */
      address: string;
      family: number;
      /**
       * Whether Node is configured to send outbound requests through the
       * HTTP(S)_PROXY environment proxy. The proxy resolves the name itself,
       * so requests to hosts outside NO_PROXY must name the host, not the
       * pinned address.
       */
      viaEnvironmentProxy: boolean;
    }
  | { ok: false; reason: "unresolved_host" | "private_or_loopback_host" };

/**
 * Validate a URL the platform is about to fetch on a caller's behalf.
 *
 * Any endpoint supplied by an API caller and then dialed by the server is an
 * SSRF vector: without this check a caller can point us at cluster-internal
 * services, cloud metadata endpoints, or localhost and read the response (or
 * simply cause the request). The rules are:
 *
 *  - it must parse as an absolute URL;
 *  - it must use https, so credentials we attach are not sent in clear text;
 *  - its host must not be a private or loopback address.
 *
 * Local development and e2e runs legitimately point at `http://localhost`, so
 * outside production the scheme requirement is dropped and LOOPBACK hosts are
 * allowed. The relaxation stops at loopback deliberately: a developer needs
 * `localhost`, but nothing legitimate needs a dev box to reach
 * `169.254.169.254` or a cluster-internal RFC1918 address, and those are the
 * targets an SSRF is actually after. Production allows neither.
 *
 * Note this is a syntactic check: it does not resolve DNS, so a hostname that
 * resolves to a private address still passes. Egress policy is the backstop
 * for that; this stops the obvious and much more common cases.
 */
export function validateOutboundUrl(
  rawUrl: string,
  options: {
    /** Private destinations the operator approved for this caller. */
    privateAllowlist?: PrivateDestinationAllowlist;
  } = {},
): OutboundUrlValidation {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "not_a_url" };
  }

  const allowLocalTargets =
    !config.production || config.test.enableE2eTestEndpoints;

  if (
    url.protocol !== "https:" &&
    !(allowLocalTargets && url.protocol === "http:")
  ) {
    return { ok: false, reason: "scheme_not_https" };
  }

  if (url.username || url.password) {
    return { ok: false, reason: "userinfo_not_allowed" };
  }

  if (
    isPrivateOrLoopbackHostname(url.hostname) &&
    !(allowLocalTargets && isLoopbackHost(url.hostname)) &&
    !(
      options.privateAllowlist &&
      isAllowlistedPrivateDestination({
        hostname: url.hostname,
        address: url.hostname.replace(/^\[(.*)\]$/, "$1"),
        allowlist: options.privateAllowlist,
      })
    )
  ) {
    return { ok: false, reason: "private_or_loopback_host" };
  }

  return { ok: true, url };
}

/**
 * Resolve a hostname once, refuse it if any answer is private or reserved, and
 * return a dispatcher pinned to the first answer.
 *
 * Pinning closes the gap where the name could resolve to an internal address
 * between this check and the connection (DNS rebinding): the socket dials the
 * address that was checked, and TLS still uses the original hostname for SNI.
 * Callers must `close()` the dispatcher once the request has completed.
 *
 * When Node sends requests through the environment proxy (NODE_USE_ENV_PROXY
 * with HTTP_PROXY / HTTPS_PROXY), the dispatcher does too: an explicit
 * dispatcher replaces Node's global one, so without this the request would
 * dial the target directly in networks that only allow egress via the proxy.
 * Hosts listed in NO_PROXY are still dialed at the pinned address.
 */
export async function createPinnedOutboundDispatcher(params: {
  hostname: string;
  /** Defaults to the dev-only loopback relaxation; pass false to always refuse loopback. */
  allowLoopback?: boolean;
  /** Private destinations the operator approved for this caller. */
  privateAllowlist?: PrivateDestinationAllowlist;
}): Promise<PinnedOutboundDispatcher> {
  const normalizedHostname = params.hostname.replace(/^\[(.*)\]$/, "$1");
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(normalizedHostname, {
      all: true,
      verbatim: true,
    });
  } catch {
    return { ok: false, reason: "unresolved_host" };
  }
  if (addresses.length === 0) {
    return { ok: false, reason: "unresolved_host" };
  }
  const { privateAllowlist } = params;
  const allowed = addresses.every(
    ({ address }) =>
      isAllowedOutboundAddress(address, {
        allowLoopback: params.allowLoopback,
      }) ||
      (privateAllowlist !== undefined &&
        isAllowlistedPrivateDestination({
          hostname: normalizedHostname,
          address,
          allowlist: privateAllowlist,
        })),
  );
  if (!allowed) {
    return { ok: false, reason: "private_or_loopback_host" };
  }

  const pinned = addresses[0];
  const connect: UndiciAgent.Options["connect"] = {
    lookup: (_hostname, options, callback) => {
      if (options.all) {
        callback(null, [pinned]);
        return;
      }
      callback(null, pinned.address, pinned.family);
    },
  };
  const viaEnvironmentProxy = usesEnvironmentProxy();
  return {
    ok: true,
    address: pinned.address,
    family: pinned.family,
    viaEnvironmentProxy,
    // The proxy agent dials the proxy itself; `connect` only applies to the
    // direct connections it makes for NO_PROXY hosts.
    dispatcher: viaEnvironmentProxy
      ? new EnvHttpProxyAgent({ connect })
      : new UndiciAgent({ connect }),
  };
}

/** Mirrors when Node installs its environment proxy as the global dispatcher. */
function usesEnvironmentProxy(): boolean {
  const enabled =
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    (process.env.NODE_OPTIONS ?? "").split(/\s+/).includes("--use-env-proxy");
  if (!enabled) return false;
  return ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some(
    (name) => Boolean(process.env[name]),
  );
}

/**
 * Reject DNS answers that could route an outbound request into a trusted network.
 * @public — exported so outbound-url.test.ts can pin the address policy directly
 */
export function isAllowedOutboundAddress(
  address: string,
  options: { allowLoopback?: boolean } = {},
): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    return false;
  }
  if (parsed.kind() === "ipv6") {
    const ipv6 = parsed as ipaddr.IPv6;
    if (ipv6.isIPv4MappedAddress()) {
      parsed = ipv6.toIPv4Address();
    }
  }
  const range = parsed.range();
  if (range === "unicast") return true;
  const allowLocalTargets =
    options.allowLoopback ??
    (!config.production || config.test.enableE2eTestEndpoints);
  return allowLocalTargets && range === "loopback";
}

/** localhost / *.localhost / 127.0.0.0.0/8 / ::1 — the dev-only exception. */
function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    isLoopbackAddress(normalized)
  );
}
