import { getConnectionBaseUrlSources } from "@/config";
import type { Organization } from "@/types";

/**
 * baseUrl ends up verbatim in a script served from a public endpoint AND in
 * the copy-pasted curl one-liner, so it must EXACTLY match (normalized full
 * URL, not just host) a URL the deployment already trusts: the env-configured
 * public/internal URLs, the admin-curated connection URLs (each optionally
 * with the /v1 suffix the connection page appends), or — with no path beyond
 * /v1 — localhost or the origin the browser reached the app on (the request's
 * Origin header). The Origin match is what keeps zero-config deployments
 * working: without ARCHESTRA_API_BASE_URL/ARCHESTRA_FRONTEND_URL the
 * connection page derives its endpoint from window.location.origin, which no
 * env-derived source can know. Restricting origin-level matches to the exact
 * ""/"/v1" paths the page generates prevents a crafted path from smuggling
 * shell syntax into the rendered script, and URL parsing confines the origin
 * itself to the host/port charset.
 */
export function isAllowedBaseUrl(params: {
  baseUrl: string;
  organization: Organization;
  requestOrigin: string | undefined;
}): boolean {
  const normalized = normalizeBaseUrl(params.baseUrl);
  if (!normalized) return false;

  if (normalized.path === "" || normalized.path === "/v1") {
    const localHostnames = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
    if (localHostnames.has(normalized.hostname)) return true;

    const requestOrigin = params.requestOrigin
      ? normalizeBaseUrl(params.requestOrigin)
      : null;
    // A browser Origin header is origin-only; a path means it was forged.
    if (
      requestOrigin &&
      requestOrigin.path === "" &&
      requestOrigin.url === normalized.origin
    ) {
      return true;
    }
  }

  const allowed = new Set<string>();
  for (const source of configuredSources(params.organization)) {
    allowed.add(source.url);
    if (!source.url.endsWith("/v1")) allowed.add(`${source.url}/v1`);
  }

  return allowed.has(normalized.url);
}

/**
 * The given URLs whose origin this deployment serves: the public origin the
 * request reached, the frontend URL, ARCHESTRA_API_BASE_URL, the internal base
 * URL and the organization's connection URLs. Answers only about the URLs it
 * was given, so it never lists the deployment's own.
 */
export function knownConnectionOrigins(params: {
  urls: string[];
  organization: Organization | null;
  requestOrigin: string;
}): string[] {
  const served = new Set<string>();
  const requestOrigin = normalizeBaseUrl(params.requestOrigin);
  if (requestOrigin) served.add(requestOrigin.origin);
  for (const source of configuredSources(params.organization)) {
    served.add(source.origin);
  }
  return params.urls.filter((url) => {
    const origin = originOf(url);
    return origin !== null && served.has(origin);
  });
}

// ===================================================================
// Internal helpers
// ===================================================================

/** The env-configured URLs and the organization's connection URLs, normalized. */
function configuredSources(
  organization: Organization | null,
): NormalizedBaseUrl[] {
  const raw = [
    ...getConnectionBaseUrlSources(),
    ...(organization?.connectionBaseUrls ?? []).map((entry) => entry.url),
  ];
  return raw.flatMap((url) => {
    const normalized = normalizeBaseUrl(url);
    return normalized ? [normalized] : [];
  });
}

interface NormalizedBaseUrl {
  url: string;
  origin: string;
  hostname: string;
  path: string;
}

/**
 * Normalized comparable form of a base URL: lowercased origin + path with
 * trailing slashes stripped. Rejects non-http(s) URLs and anything carrying
 * a query, fragment, or credentials.
 */
function normalizeBaseUrl(raw: string): NormalizedBaseUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    return null;
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  const hostname = parsed.hostname.toLowerCase();
  const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  return {
    url: `${origin}${path}`,
    origin,
    hostname,
    path,
  };
}

/**
 * The origin of any http(s) URL a computer's setup holds, whatever its path,
 * query or credentials.
 */
function originOf(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}
