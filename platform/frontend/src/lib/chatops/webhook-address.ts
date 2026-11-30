/**
 * What is wrong with a webhook address a vendor's servers are asked to call,
 * as far as the address itself tells:
 *
 * - `"local"`: only this machine or its network resolves it (`localhost`,
 *   `127.0.0.1`, a private range, a bare host name);
 * - `"not-https"`: it looks public but is not served over HTTPS, which
 *   Microsoft, Slack and Atlassian all require;
 * - `null`: no visible flaw. That does not prove a firewall lets the vendor
 *   in; it only means there is nothing to warn about from here.
 *
 * An address that cannot be parsed (the config has not loaded yet) is not
 * reported either.
 */
export function webhookAddressProblem(
  address: string,
): "local" | "not-https" | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (isLocalHostname(url.hostname)) return "local";
  return url.protocol === "https:" ? null : "not-https";
}

// ===

function isLocalHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");

  // IPv6: loopback, unspecified, unique local (fc00::/7), link-local (fe80::/10).
  if (hostname.includes(":")) {
    return (
      hostname === "::1" ||
      hostname === "::" ||
      /^f[cd]/.test(hostname) ||
      /^fe[89ab]/.test(hostname)
    );
  }

  const octets = hostname.split(".").map(Number);
  if (octets.length === 4 && octets.every((n) => n >= 0 && n <= 255)) {
    const [a, b] = octets;
    return (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }

  return (
    // A bare name ("backend", "localhost") resolves on this network only.
    !hostname.includes(".") ||
    LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"];
