import { z } from "zod";

/** Requirements for remote authorization-code OAuth apps supplied by their catalog. */
export function getRequiredOAuthAppCredentialState({
  serverType,
  oauthConfig,
  hasSavedSecret = false,
}: {
  serverType: string | undefined;
  oauthConfig?: {
    requires_client_credentials?: boolean;
    grant_type?: string;
    client_id?: string;
    client_secret?: string;
  } | null;
  hasSavedSecret?: boolean;
}) {
  const required =
    serverType === "remote" &&
    oauthConfig?.grant_type !== "client_credentials" &&
    oauthConfig?.requires_client_credentials === true;
  return {
    required,
    missingClientId: required && !oauthConfig?.client_id?.trim(),
    missingClientSecret:
      required && !hasSavedSecret && !oauthConfig?.client_secret?.trim(),
  };
}

/**
 * Scopes supported by the OAuth 2.1 authorization server.
 * Used by better-auth oauthProvider config, well-known endpoints, and consent UI.
 */
export const LLM_PROXY_OAUTH_SCOPE = "llm:proxy";

/** Scope for MCP endpoints; A2A endpoints require their own scope. */
export const MCP_GATEWAY_OAUTH_SCOPE = "mcp";
export const A2A_OAUTH_SCOPE = "a2a";

/** API capabilities of a managed OAuth client; OIDC scopes are separate. */
export const OAuthClientScopeSchema = z.enum(["mcp", "a2a", "llm:proxy"]);
export type OAuthClientScope = z.infer<typeof OAuthClientScopeSchema>;
export const OAUTH_CLIENT_REFERENCE_PREFIX = "oauth-client:";

/**
 * Standard OIDC offline-access scope. Requested by authorization_code MCP OAuth
 * clients so the token endpoint issues a refresh token for long-running servers.
 */
export const OFFLINE_ACCESS_OAUTH_SCOPE = "offline_access";

export const OAUTH_SCOPES = [
  MCP_GATEWAY_OAUTH_SCOPE,
  A2A_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  "openid",
  "profile",
  "email",
  OFFLINE_ACCESS_OAUTH_SCOPE,
] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

/**
 * Human-readable descriptions for each OAuth scope.
 * Used by the consent page to explain what each scope grants.
 */
export const OAUTH_SCOPE_DESCRIPTIONS: Record<OAuthScope, string> = {
  mcp: "Access MCP gateways and read skills you can access from the marketplace",
  a2a: "Access A2A agents",
  "llm:proxy": "Access LLM proxy endpoints",
  openid: "Verify your identity",
  profile: "Access your profile information",
  email: "Access your email address",
  offline_access: "Maintain access when you're not present",
};

/**
 * OAuth 2.1 endpoint paths (relative to base URL).
 * These are served by better-auth and proxied through the frontend catch-all.
 */
export const OAUTH_ENDPOINTS = {
  authorize: "/api/auth/oauth2/authorize",
  token: "/api/auth/oauth2/token",
  register: "/api/auth/oauth2/register",
  jwks: "/api/auth/jwks",
  consent: "/api/auth/oauth2/consent",
} as const;

/**
 * Issuer-root aliases for the OAuth 2.1 endpoints.
 *
 * RFC 8414 (OAuth 2.0 Authorization Server Metadata) lets a client discover the
 * real endpoint locations from `/.well-known/oauth-authorization-server`, so a
 * client that performs discovery always uses the canonical {@link OAUTH_ENDPOINTS}
 * paths advertised in that metadata. A client that *skips* discovery — e.g. one
 * configured manually with "bring your own credentials", given only an issuer or
 * token URL — instead falls back to the conventional issuer-relative paths that
 * RFC 6749 uses throughout its examples: the authorization endpoint at
 * `/authorize` (RFC 6749 Section 3.1) and the token endpoint at `/token`
 * (RFC 6749 Section 3.2), plus `/register` for Dynamic Client Registration
 * (RFC 7591 Section 3). Because our authorization server (better-auth) mounts
 * those endpoints under `/api/auth/oauth2/*`, we alias each conventional root
 * path onto its canonical endpoint so non-discovering clients reach the right
 * handler instead of a 404.
 *
 * `jwks` is intentionally omitted: it is never guessed at a conventional path,
 * only ever dereferenced via the `jwks_uri` value published in the metadata
 * (RFC 8414 Section 2), so there is no root path for a client to fall back to.
 */
export const OAUTH_ISSUER_ROOT_ALIASES: ReadonlyArray<{
  root: string;
  canonical: string;
}> = [
  { root: "/authorize", canonical: OAUTH_ENDPOINTS.authorize },
  { root: "/token", canonical: OAUTH_ENDPOINTS.token },
  { root: "/register", canonical: OAUTH_ENDPOINTS.register },
];

/**
 * OAuth 2.1 page paths (frontend routes).
 */
export const OAUTH_PAGES = {
  login: "/auth/sign-in",
  consent: "/oauth/consent",
} as const;

/**
 * Prefix for OAuth-derived token IDs in TokenAuthResult.
 * Used when constructing tokenId from OAuth access tokens (e.g. `oauth-${accessToken.id}`)
 * and when detecting OAuth auth method from tokenId.
 */
export const OAUTH_TOKEN_ID_PREFIX = "oauth-";

/**
 * clientId prefix for MCP OAuth clients. Used to route the `client_credentials`
 * grant at the token endpoint to the MCP issuer (vs. the LLM proxy issuer).
 */
export const MCP_OAUTH_CLIENT_ID_PREFIX = "mcp_oauth_";

/**
 * referenceId prefix that binds a client_credentials access token to the MCP
 * OAuth client that minted it. The MCP gateway validator keys its
 * service-account authorization branch on this prefix. Distinct from
 * `mcp-resource:` (per-profile enterprise-managed binding) so the existing
 * audience check passes through to the service-account branch.
 */
export const MCP_OAUTH_CLIENT_REFERENCE_PREFIX = "mcp-oauth-client:";

/**
 * referenceId prefix that binds an access token to a single shareable MCP App
 * connector, suffixed with the connector's canonical resource URI
 * (`https://host/api/mcp/app/<appId>`, RFC 8707). The connector accepts a token
 * only when this binding matches its own canonical URI; every other OAuth
 * resource validator rejects this prefix. Distinct from `mcp-resource:`
 * (per-profile, enterprise-managed) and `mcp-oauth-client:` (service account).
 * The `mcp` scope is coarse, so this binding is the sole per-connector
 * isolation — it is load-bearing.
 */
export const MCP_APP_RESOURCE_REFERENCE_PREFIX = "mcp-app-resource:";

/**
 * Path for deep-linking to MCP catalog install dialogs.
 * Used by backend error messages and frontend routing.
 * Append `?install={catalogId}` to auto-open the install dialog.
 */
export const MCP_CATALOG_INSTALL_PATH = "/mcp/registry";
export const MCP_CATALOG_INSTALL_QUERY_PARAM = "install";

/**
 * Optional companions to `?install={catalogId}` for pre-targeting the
 * connection: `&scope=personal|team|org` and, for team scope, `&team={teamId}`.
 * Used by the catalog item detail page's add-connection actions, which hand
 * off to the registry page's install flow.
 */
export const MCP_CATALOG_INSTALL_SCOPE_QUERY_PARAM = "scope";
export const MCP_CATALOG_INSTALL_TEAM_QUERY_PARAM = "team";

/**
 * Query params for deep-linking to the re-authentication dialog.
 * Append `?reauth={catalogId}&server={mcpServerId}` to auto-open
 * the credential dialog for in-place re-authentication.
 */
export const MCP_CATALOG_REAUTH_QUERY_PARAM = "reauth";
export const MCP_CATALOG_SERVER_QUERY_PARAM = "server";

/**
 * Query param for deep-linking to a catalog item's edit dialog.
 * Append `?edit={catalogId}` to auto-open the editor. Unlike the install/reauth
 * params, this one persists while the dialog is open so the URL stays
 * shareable. Only users who can edit the item see the editor; others get an
 * access-denied message, and unknown/invisible ids are silently ignored.
 */
export const MCP_CATALOG_EDIT_QUERY_PARAM = "edit";

/**
 * Query param for deep-linking to the catalog "Add MCP Server" dialog
 * pre-filled from an existing item. Append `?clone={catalogId}` to open the
 * create dialog with the item's configuration cloned. Used by the catalog
 * item detail page, which has no create dialog of its own.
 */
export const MCP_CATALOG_CLONE_QUERY_PARAM = "clone";

/**
 * Why a redirect URI cannot be registered for an OAuth client, as a sentence,
 * or null. It refuses what the authorization endpoint refuses for the
 * `redirect_uri` of a sign-in request, so a URI that could never be signed in
 * with is not saved: one that does not parse as a URL, uses a script-carrying
 * scheme, has a fragment or a user name or password, or is plain HTTP for a
 * host other than this machine (RFC 8252 loopback).
 *
 * Passing is not a promise that a sign-in can use the URI. Any other scheme
 * is taken as an app's own (`com.example.app:/callback`, `cursor://…`), which
 * also lets `file:`, `ftp:` and `blob:` through, as the endpoint does. A `*`
 * in a host or path is kept as typed, and the endpoint compares a
 * `redirect_uri` with the registered text exactly, so it matches nothing.
 *
 * The API applies it when a client is saved, and the form applies it per line.
 */
export function getRedirectUriProblem(value: string): string | null {
  const uri = value.trim();
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "Enter a full URL, such as https://app.example.com/callback";
  }
  if (UNSAFE_REDIRECT_URI_SCHEMES.has(url.protocol)) {
    return `A redirect URI cannot start with ${url.protocol}`;
  }
  if (uri.includes("#")) {
    return "A redirect URI cannot contain a # part";
  }
  if (url.username || url.password) {
    return "A redirect URI cannot contain a user name or password";
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    return "Use https://. Plain http:// is accepted only for localhost and 127.0.0.1";
  }
  return null;
}

/**
 * The redirect URIs typed one per line, and the problem of each line that has
 * one. Blank lines are skipped. A URI in `unchecked` (one the client already
 * has) is kept as it is: only a new or changed line is checked.
 */
export function parseRedirectUriLines(
  text: string,
  options?: { unchecked?: readonly string[] },
): { uris: string[]; problems: Array<{ line: number; message: string }> } {
  const uris: string[] = [];
  const problems: Array<{ line: number; message: string }> = [];
  text.split("\n").forEach((raw, index) => {
    const uri = raw.trim();
    if (!uri) return;
    uris.push(uri);
    if (options?.unchecked?.includes(uri)) return;
    const message = getRedirectUriProblem(uri);
    if (message) problems.push({ line: index + 1, message });
  });
  return { uris, problems };
}

const UNSAFE_REDIRECT_URI_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
]);

/** `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}
