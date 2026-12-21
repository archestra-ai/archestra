import { createHash, randomBytes } from "node:crypto";
import {
  DEFAULT_APP_NAME,
  GOOGLE_DRIVE_MCP_URL,
  OFFLINE_ACCESS_OAUTH_SCOPE,
  RouteId,
  TimeInMs,
} from "@archestra/shared";
import { getRequiredOAuthAppCredentialState } from "@archestra/shared/oauth";
import { exchangeAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { CacheKey, cacheManager } from "@/cache-manager";
import config from "@/config";
import { withDbTransaction } from "@/database";
import logger from "@/logging";
import { InternalMcpCatalogModel, OrganizationModel } from "@/models";
import { DRIVE_SCOPES } from "@/openappa/drive-catalog";
import {
  bindDriveAccount,
  driveOAuthInstall,
} from "@/openappa/google-workspace";
import { secretManager } from "@/secrets-manager";
import { loadOAuthCatalogForCaller } from "@/services/mcp-oauth-access";
import {
  buildMcpOAuthClientMetadataDocument,
  getMcpOAuthClientMetadataUnavailableReason,
  getMcpOAuthClientMetadataUrl,
  McpOAuthClientMetadataDocumentSchema,
} from "@/services/mcp-oauth-client-metadata";
import {
  getMcpOAuthCallerBinding,
  issueMcpOAuthCredentialGrant,
} from "@/services/mcp-oauth-credential-grant";
import {
  createMcpOAuthFetch,
  type McpOAuthContext,
  McpOAuthOutboundError,
  prepareMcpOAuthFetch,
} from "@/services/mcp-oauth-fetch";
import {
  classifyRefreshResponse,
  classifyThrownRefreshError,
  type OAuthRefreshOutcome,
} from "@/services/oauth-refresh-classification";
import { ApiError, constructResponseSchema, UuidIdSchema } from "@/types";
import { checkPreregisteredCredentialBinding } from "./oauth-issuer-binding";
import { validateAuthorizationResponseIssuer } from "./oauth-issuer-validation";
import {
  MCP_OAUTH_CLIENT_METADATA_PATH,
  OAUTH_CALLBACK_PATH,
} from "./route-paths";

/**
 * Generate PKCE code verifier
 */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Generate PKCE code challenge from verifier
 */
export function generateCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

interface OAuthDiscoveryOverrides {
  fetchFn?: typeof fetch;
  authServerUrl?: string;
  resourceMetadataUrl?: string;
  wellKnownUrl?: string;
}

interface OAuthScopeConfig {
  server_url: string;
  supports_resource_metadata?: boolean;
  scopes?: string[];
  default_scopes?: string[];
  auth_server_url?: string;
  resource_metadata_url?: string;
  well_known_url?: string;
  additional_scopes?: string[];
}

/**
 * Discover OAuth resource metadata (for MCP servers)
 * Sends MCP-Protocol-Version header for MCP-aware servers
 */
async function discoverOAuthResourceMetadata(
  serverUrl: string,
  overrides?: OAuthDiscoveryOverrides,
) {
  // MCP SDK uses "path-aware discovery": /.well-known/{type}{pathname}
  // For https://huggingface.co/mcp -> https://huggingface.co/.well-known/oauth-protected-resource/mcp
  // Like the SDK, fall back to the root well-known document for servers that
  // publish their metadata only at /.well-known/oauth-protected-resource.
  const url = new URL(serverUrl);
  const pathname = url.pathname.endsWith("/")
    ? url.pathname.slice(0, -1)
    : url.pathname;
  const rootWellKnownUrl = `${url.origin}/.well-known/oauth-protected-resource`;
  const wellKnownUrls = overrides?.resourceMetadataUrl
    ? [overrides.resourceMetadataUrl]
    : [...new Set([`${rootWellKnownUrl}${pathname}`, rootWellKnownUrl])];

  let lastError: unknown;
  let originResourceError: OAuthMetadataValidationError | undefined;
  for (const wellKnownUrl of wellKnownUrls) {
    try {
      const response = await (overrides?.fetchFn ?? createMcpOAuthFetch())(
        wellKnownUrl,
        {
          headers: {
            "MCP-Protocol-Version": "2025-06-18",
            Accept: "application/json",
          },
        },
      );

      if (!response.ok) {
        throw new Error(
          `Failed to fetch resource metadata: ${response.status}`,
        );
      }

      const metadata = await response.json();
      // The root fallback describes the origin, while a path-aware document
      // describes the resource used to construct it. An explicit metadata URL
      // still describes the configured MCP endpoint.
      const expectedResource =
        !overrides?.resourceMetadataUrl &&
        wellKnownUrl === rootWellKnownUrl &&
        pathname !== ""
          ? url.origin
          : serverUrl;
      if (metadata?.resource !== expectedResource) {
        const error = new OAuthMetadataValidationError(
          "Protected resource metadata resource does not match the requested resource",
        );
        if (
          !overrides?.resourceMetadataUrl &&
          wellKnownUrl !== rootWellKnownUrl &&
          metadata?.resource === url.origin
        ) {
          // Some servers serve origin metadata at every well-known path.
          // Discard this document and independently validate the root document;
          // none of its scopes or authorization servers are trusted here.
          originResourceError = error;
          continue;
        }
        throw error;
      }
      return metadata;
    } catch (error) {
      if (
        error instanceof McpOAuthOutboundError ||
        error instanceof OAuthMetadataValidationError
      )
        throw error;
      lastError = error;
    }
  }

  // A failed root lookup must not turn an identity failure into a transport
  // failure that callers can bypass with legacy discovery or endpoint overrides.
  if (originResourceError) throw originResourceError;

  throw new Error(
    `Resource metadata discovery failed: ${lastError instanceof Error ? lastError.message : "Unknown error"}`,
  );
}

/**
 * Discover OAuth scopes from server metadata
 * Tries multiple discovery methods like the desktop app does
 */
export async function discoverScopes(
  serverUrl: string,
  supportsResourceMetadata: boolean,
  defaultScopes: string[],
  overrides?: OAuthDiscoveryOverrides,
): Promise<string[]> {
  let authServerUrl = overrides?.authServerUrl;
  // Try resource metadata discovery first if supported
  const shouldDiscoverResourceMetadata =
    supportsResourceMetadata &&
    (!overrides?.authServerUrl || !!overrides.resourceMetadataUrl);

  if (shouldDiscoverResourceMetadata) {
    try {
      const resourceMetadata = await discoverOAuthResourceMetadata(
        serverUrl,
        overrides,
      );
      if (
        resourceMetadata?.scopes_supported &&
        Array.isArray(resourceMetadata.scopes_supported) &&
        resourceMetadata.scopes_supported.length > 0
      ) {
        return resourceMetadata.scopes_supported;
      }
      if (
        !authServerUrl &&
        Array.isArray(resourceMetadata.authorization_servers) &&
        typeof resourceMetadata.authorization_servers[0] === "string"
      ) {
        authServerUrl = resourceMetadata.authorization_servers[0];
      }
    } catch (error) {
      if (
        error instanceof McpOAuthOutboundError ||
        error instanceof OAuthMetadataValidationError
      )
        throw error;
      logger.error(error);
    }
  }

  // Try authorization server metadata discovery
  try {
    const metadata = await discoverAuthorizationServerMetadataWithOverrides(
      serverUrl,
      { ...overrides, authServerUrl },
    );
    if (
      metadata.scopes_supported &&
      Array.isArray(metadata.scopes_supported) &&
      metadata.scopes_supported.length > 0
    ) {
      return metadata.scopes_supported;
    }
  } catch (error) {
    if (
      error instanceof McpOAuthOutboundError ||
      error instanceof OAuthMetadataValidationError
    )
      throw error;
    logger.error(error);
  }

  // Fall back to default scopes
  return defaultScopes;
}

export async function resolveOAuthScopesForAuthorization(params: {
  oauthConfig: OAuthScopeConfig;
  fetchFn?: typeof fetch;
}): Promise<{
  configuredScopes: string[];
  discoveredScopes: string[];
  scopesToUse: string[];
}> {
  // Append the catalog item's additional scopes on top of the configured or
  // discovered scopes, deduped — but only when there are any to append to; see
  // the guard below. Defaults to `["offline_access"]` when unset so
  // the provider issues a refresh token (`offline_access` is a behavioral scope
  // that providers like Microsoft Entra omit from metadata and require to be
  // requested). Clear it for providers that reject it (e.g. Google).
  const additionalScopes = params.oauthConfig.additional_scopes ?? [
    OFFLINE_ACCESS_OAUTH_SCOPE,
  ];
  const withAdditionalScopes = (scopes: string[]): string[] => {
    // Nothing configured and nothing discovered means "let the authorization
    // server apply this client's default scope set", which the caller expresses
    // by omitting `scope` entirely. Appending a lone behavioral scope like
    // `offline_access` would turn that into "grant exactly offline_access" — a
    // request with no API scopes at all, which strict servers answer with
    // `invalid_scope`. These scopes are additions to a scope set, not a set.
    if (scopes.length === 0) {
      return [];
    }
    const merged = [...scopes];
    for (const scope of additionalScopes) {
      if (!merged.includes(scope)) {
        merged.push(scope);
      }
    }
    return merged;
  };

  const configuredScopes = params.oauthConfig.scopes ?? [];
  if (configuredScopes.length > 0) {
    return {
      configuredScopes,
      discoveredScopes: [],
      scopesToUse: withAdditionalScopes(configuredScopes),
    };
  }

  const fallbackScopes = params.oauthConfig.default_scopes ?? [];

  const discoveredScopes = await discoverScopes(
    params.oauthConfig.server_url,
    params.oauthConfig.supports_resource_metadata || false,
    fallbackScopes,
    {
      fetchFn: params.fetchFn,
      authServerUrl: params.oauthConfig.auth_server_url,
      resourceMetadataUrl: params.oauthConfig.resource_metadata_url,
      wellKnownUrl: params.oauthConfig.well_known_url,
    },
  );

  return {
    configuredScopes,
    discoveredScopes,
    scopesToUse: withAdditionalScopes(discoveredScopes),
  };
}

/**
 * Build discovery URLs to try for authorization server metadata
 * Implements the same fallback strategy as MCP SDK
 */
export function buildDiscoveryUrls(
  serverUrl: string,
  wellKnownUrl?: string,
): string[] {
  if (wellKnownUrl) {
    return [wellKnownUrl];
  }

  const url = new URL(serverUrl);
  const hasPath = url.pathname !== "/" && url.pathname !== "";
  const urls: string[] = [];

  if (!hasPath) {
    // Root path: try OAuth then OIDC
    urls.push(`${url.origin}/.well-known/oauth-authorization-server`);
    urls.push(`${url.origin}/.well-known/openid-configuration`);
    return urls;
  }

  // Strip trailing slash
  let pathname = url.pathname;
  if (pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }

  // Try path-aware OAuth first, then root OAuth, then OIDC variants
  urls.push(`${url.origin}/.well-known/oauth-authorization-server${pathname}`);
  urls.push(`${url.origin}/.well-known/oauth-authorization-server`);
  urls.push(`${url.origin}/.well-known/openid-configuration${pathname}`);
  urls.push(`${url.origin}${pathname}/.well-known/openid-configuration`);

  return urls;
}

/**
 * Discover OAuth authorization server metadata with fallback support
 * Tries multiple discovery URLs like the MCP SDK does.
 *
 * Validate each document against the expected issuer before using any of its
 * fields. Legacy discovery from an MCP URL may still use the host's root
 * issuer, but an explicitly configured or advertised issuer must match exactly.
 */
async function discoverAuthorizationServerMetadataWithOverrides(
  serverUrl: string,
  overrides?: OAuthDiscoveryOverrides,
): Promise<AuthorizationServerMetadata> {
  const discoveryUrl = overrides?.authServerUrl || serverUrl;
  const urls = buildDiscoveryUrls(discoveryUrl, overrides?.wellKnownUrl);
  const discoveryOrigin = new URL(discoveryUrl).origin;
  let validationError: OAuthMetadataValidationError | undefined;
  const discoveryFailures: string[] = [];

  for (const url of urls) {
    try {
      const response = await (overrides?.fetchFn ?? createMcpOAuthFetch())(
        url,
        {
          headers: {
            "MCP-Protocol-Version": "2025-06-18",
          },
        },
      );

      // Keep failed discovery attempts for diagnostics if no valid fallback exists.
      if (!response.ok) {
        discoveryFailures.push(
          `${metadataDiagnosticUrl(url)}: HTTP ${response.status}`,
        );
        continue;
      }

      const metadata: AuthorizationServerMetadata = await response.json();

      // Validate that we got the required fields
      if (!metadata?.authorization_endpoint || !metadata.token_endpoint) {
        discoveryFailures.push(
          `${metadataDiagnosticUrl(url)}: Missing authorization or token endpoint`,
        );
        continue;
      }
      // A known issuer must survive every discovery fallback. Only legacy
      // discovery from the MCP URL itself may discover the host's root issuer.
      const expectedIssuer =
        !overrides?.authServerUrl &&
        !overrides?.wellKnownUrl &&
        url === `${discoveryOrigin}/.well-known/oauth-authorization-server` &&
        new URL(discoveryUrl).pathname !== "/"
          ? discoveryOrigin
          : discoveryUrl;
      if (metadata.issuer === expectedIssuer) {
        return metadata;
      }
      validationError ??= new OAuthMetadataValidationError(
        `Authorization server metadata issuer does not match the expected issuer at ${metadataDiagnosticUrl(url)} (expected: ${metadataDiagnosticUrl(expectedIssuer)}; received: ${metadataDiagnosticUrl(metadata.issuer)})`,
      );
    } catch (error) {
      if (
        error instanceof McpOAuthOutboundError ||
        error instanceof OAuthMetadataValidationError
      )
        throw error;
      const reason =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
          ? "Request timed out"
          : error instanceof SyntaxError
            ? "Invalid JSON response"
            : "Request failed";
      discoveryFailures.push(`${metadataDiagnosticUrl(url)}: ${reason}`);
    }
  }

  const failureDetails = discoveryFailures.length
    ? ` Discovery failures: ${discoveryFailures.join("; ")}`
    : "";
  if (validationError) {
    throw new OAuthMetadataValidationError(
      `${validationError.message}${failureDetails}`,
    );
  }

  if (discoveryFailures.length) {
    throw new Error(
      `Authorization server metadata discovery failed.${failureDetails}`,
    );
  }

  throw new Error(
    "Authorization server metadata discovery failed: No valid metadata found at any discovery endpoint",
  );
}

// Preserve issuer spelling (validation is exact), but never display credentials,
// query parameters, fragments, or arbitrary content from malformed metadata.
function metadataDiagnosticUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return "missing";
  if (!URL.canParse(value) || !/^https?:\/\//i.test(value))
    return "invalid URL";
  const parsed = new URL(value);
  const display =
    parsed.username || parsed.password
      ? `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      : value.split(/[?#]/)[0];
  return JSON.stringify(display).slice(1, -1).slice(0, 512);
}

interface AuthorizationServerMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  scopes_supported?: string[];
  /** RFC 8414 issuer identifier. */
  issuer?: string;
  /** RFC 9207 Section 2.3 advertisement. */
  authorization_response_iss_parameter_supported?: boolean;
  /** The server accepts a Client ID Metadata Document URL as `client_id`. */
  client_id_metadata_document_supported?: boolean;
}

class OAuthMetadataValidationError extends ApiError {
  constructor(message: string) {
    super(502, message);
  }
}

interface DiscoveredEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  tokenEndpointAuthMethodsSupported?: string[];
  /**
   * Issuer identifier and RFC 9207 support, carried out of discovery so the
   * authorization step can record what the callback will verify against.
   */
  issuer?: string;
  issParameterSupported?: boolean;
  clientIdMetadataDocumentSupported?: boolean;
}

interface ExplicitOAuthEndpoints {
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
}

/**
 * Discover OAuth endpoints via resource metadata → auth server metadata chain.
 * Shared by the initiate, callback, and refresh flows to avoid duplicated discovery logic.
 */
export async function discoverOAuthEndpoints(
  oauthConfig: {
    server_url: string;
    supports_resource_metadata: boolean;
    auth_server_url?: string;
    authorization_endpoint?: string;
    resource_metadata_url?: string;
    well_known_url?: string;
    token_endpoint?: string;
  },
  options?: {
    log?: {
      info: (...args: unknown[]) => void;
      warn: (...args: unknown[]) => void;
    };
    fetchFn?: typeof fetch;
  },
): Promise<DiscoveredEndpoints> {
  const log = options?.log;
  const explicitEndpoints = getExplicitOAuthEndpoints(oauthConfig);
  let discoveryServerUrl =
    oauthConfig.auth_server_url || oauthConfig.server_url;
  let expectedIssuer = oauthConfig.auth_server_url;
  const shouldDiscoverResourceMetadata =
    oauthConfig.supports_resource_metadata &&
    (!oauthConfig.auth_server_url || !!oauthConfig.resource_metadata_url);

  if (shouldDiscoverResourceMetadata) {
    try {
      log?.info(
        { serverUrl: oauthConfig.server_url },
        "Discovering resource metadata",
      );
      const resourceMetadata = await discoverOAuthResourceMetadata(
        oauthConfig.server_url,
        {
          fetchFn: options?.fetchFn,
          resourceMetadataUrl: oauthConfig.resource_metadata_url,
        },
      );
      if (
        !oauthConfig.auth_server_url &&
        resourceMetadata.authorization_servers &&
        Array.isArray(resourceMetadata.authorization_servers) &&
        typeof resourceMetadata.authorization_servers[0] === "string"
      ) {
        discoveryServerUrl = resourceMetadata.authorization_servers[0];
        expectedIssuer = discoveryServerUrl;
        log?.info(
          { authServerUrl: discoveryServerUrl },
          "Using authorization server URL from resource metadata",
        );
      }
    } catch (error) {
      if (
        error instanceof McpOAuthOutboundError ||
        error instanceof OAuthMetadataValidationError
      )
        throw error;
      log?.warn(
        { error },
        "Resource metadata discovery failed; continuing with standard discovery",
      );
    }
  }

  try {
    const metadata = await discoverAuthorizationServerMetadataWithOverrides(
      discoveryServerUrl,
      {
        fetchFn: options?.fetchFn,
        authServerUrl: expectedIssuer,
        resourceMetadataUrl: oauthConfig.resource_metadata_url,
        wellKnownUrl: oauthConfig.well_known_url,
      },
    );
    if (
      (explicitEndpoints.authorizationEndpoint &&
        explicitEndpoints.authorizationEndpoint !==
          metadata.authorization_endpoint) ||
      (explicitEndpoints.tokenEndpoint &&
        explicitEndpoints.tokenEndpoint !== metadata.token_endpoint)
    ) {
      log?.warn(
        {
          discoveredAuthorizationEndpoint: metadata.authorization_endpoint,
          discoveredTokenEndpoint: metadata.token_endpoint,
          authorizationEndpoint: explicitEndpoints.authorizationEndpoint,
          tokenEndpoint: explicitEndpoints.tokenEndpoint,
        },
        "Using explicitly configured OAuth endpoint overrides instead of discovered metadata",
      );
    }
    log?.info(
      {
        authorizationEndpoint:
          explicitEndpoints.authorizationEndpoint ??
          metadata.authorization_endpoint,
        tokenEndpoint:
          explicitEndpoints.tokenEndpoint ?? metadata.token_endpoint,
        registrationEndpoint: metadata.registration_endpoint,
      },
      "Discovery successful",
    );

    return {
      authorizationEndpoint:
        explicitEndpoints.authorizationEndpoint ??
        metadata.authorization_endpoint,
      tokenEndpoint: explicitEndpoints.tokenEndpoint ?? metadata.token_endpoint,
      registrationEndpoint: metadata.registration_endpoint,
      ...(Array.isArray(metadata.token_endpoint_auth_methods_supported) && {
        tokenEndpointAuthMethodsSupported:
          metadata.token_endpoint_auth_methods_supported,
      }),
      issuer: typeof metadata.issuer === "string" ? metadata.issuer : undefined,
      issParameterSupported:
        metadata.authorization_response_iss_parameter_supported === true,
      ...(metadata.client_id_metadata_document_supported === true && {
        clientIdMetadataDocumentSupported: true,
      }),
    };
  } catch (error) {
    if (
      error instanceof McpOAuthOutboundError ||
      error instanceof OAuthMetadataValidationError
    )
      throw error;
    if (
      explicitEndpoints.authorizationEndpoint &&
      explicitEndpoints.tokenEndpoint
    ) {
      log?.warn(
        {
          error,
          authorizationEndpoint: explicitEndpoints.authorizationEndpoint,
          tokenEndpoint: explicitEndpoints.tokenEndpoint,
        },
        "Authorization server discovery failed; using explicitly configured OAuth endpoints",
      );
      return {
        authorizationEndpoint: explicitEndpoints.authorizationEndpoint,
        tokenEndpoint: explicitEndpoints.tokenEndpoint,
      };
    }

    throw error;
  }
}

/**
 * Perform dynamic client registration (RFC 7591)
 */
async function registerOAuthClient(params: {
  registrationEndpoint: string;
  clientMetadata: {
    client_name: string;
    /** OIDC application_type; see SEP-837. */
    application_type?: "native" | "web";
    redirect_uris: string[];
    grant_types?: string[];
    response_types?: string[];
    scope?: string;
    token_endpoint_auth_method?: OAuthClientAuthMethod;
  };
  fetchFn: typeof fetch;
}) {
  const { registrationEndpoint, clientMetadata, fetchFn } = params;
  try {
    const response = await fetchFn(registrationEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(clientMetadata),
    });

    if (!response.ok) {
      const errorText = config.mcpOAuth.enforceOutboundValidation
        ? "Upstream registration rejected"
        : await response.text();
      throw new Error(
        `Client registration failed: ${response.status} ${errorText}`,
      );
    }

    const result = await response.json();
    logger.info(
      {
        hasClientId: typeof result?.client_id === "string",
        hasClientSecret: typeof result?.client_secret === "string",
        tokenEndpointAuthMethod: result?.token_endpoint_auth_method,
      },
      "registerOAuthClient: Dynamic client registration response",
    );
    return result;
  } catch (error) {
    if (error instanceof McpOAuthOutboundError) throw error;
    throw new Error(
      `Dynamic client registration failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
  }
}

/**
 * OAuth state data stored in cache during the OAuth flow.
 */
const OAuthStateSchema = z.object({
  version: z.literal(2),
  callerBinding: z.string().length(64),
  catalogId: UuidIdSchema,
  serverId: UuidIdSchema.optional(),
  configurationFingerprint: z.string().length(64),
  redirectUri: z.string().url(),
  tokenEndpoint: z.string().url().optional(),
  codeVerifier: z.string().min(1),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  tokenEndpointAuthMethod: z
    .enum(["client_secret_basic", "client_secret_post", "none"])
    .optional(),
  registrationResult: z.record(z.string(), z.unknown()).optional(),
  // Preserve the original issuer for RFC 9207 validation at callback.
  issuer: z.string().optional(),
  issParameterSupported: z.boolean().optional(),
});
type OAuthStateData = z.infer<typeof OAuthStateSchema>;

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Generate cache key for OAuth state
 */
function getOAuthStateCacheKey(
  state: string,
  callerBinding: string,
): `${typeof CacheKey.OAuthState}-${string}` {
  return `${CacheKey.OAuthState}-v2-${callerBinding}-${state}`;
}

/**
 * Store OAuth state in cache
 */
async function setOAuthState(
  state: string,
  data: OAuthStateData,
): Promise<void> {
  await cacheManager.set(
    getOAuthStateCacheKey(state, data.callerBinding),
    data,
    OAUTH_STATE_TTL_MS,
  );
}

/**
 * Atomically retrieve and delete OAuth state from cache.
 * Uses cacheManager.getAndDelete() to prevent race conditions where
 * the same state could be used twice if two requests arrive simultaneously.
 */
async function getAndDeleteOAuthState(
  state: string,
  callerBinding: string,
): Promise<OAuthStateData | null> {
  const key = getOAuthStateCacheKey(state, callerBinding);
  const data = await cacheManager.getAndDelete<unknown>(key);
  const parsed = OAuthStateSchema.safeParse(data);
  return parsed.success && parsed.data.callerBinding === callerBinding
    ? parsed.data
    : null;
}

const OAUTH_TOKEN_REFRESH_TIMEOUT_MS = 30_000;
const OAUTH_TOKEN_REFRESH_BUFFER_MS = 5 * TimeInMs.Minute;

/**
 * Whether stored OAuth tokens expire within the refresh buffer, so the access
 * token should be refreshed before it is used. Tokens without `expires_at` are
 * refreshed only when the server rejects them.
 */
export function shouldProactivelyRefreshOAuthToken(
  secrets: Record<string, unknown>,
): boolean {
  const expiresAt = secrets.expires_at;
  if (typeof expiresAt !== "number") {
    return false;
  }

  return expiresAt <= Date.now() + OAUTH_TOKEN_REFRESH_BUFFER_MS;
}

type StoredOAuthTokens = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  token_type?: string;
  // When using dynamic oauth client registration (for example huggingace mcp), store the client credentials in the secret
  // to be able to refresh the token.
  client_id?: string;
  client_secret?: string;
  token_endpoint_auth_method?: OAuthClientAuthMethod;
};

type OAuthRefreshGrant = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
};

/**
 * Refresh an OAuth access token using the stored refresh token, called when an
 * access token is expired or about to expire.
 *
 * The secret and catalog identify stored credentials; runtime context resolves
 * the organization for global built-ins without changing compatibility mode.
 *
 * Refreshes of one secret run one at a time across every replica: the read of
 * the refresh token, the token request and the write-back happen in one
 * transaction that holds the secret's row lock (SELECT ... FOR UPDATE). Many
 * providers rotate refresh tokens and reject a spent one with `invalid_grant`,
 * so two replicas must never present the same refresh token, and none may
 * present one read from a stale cache. A caller that waited for the lock reads
 * the tokens the previous holder stored; with `staleAccessToken` it keeps them
 * instead of spending their refresh token again.
 *
 * The catalog, endpoint discovery and the outbound policy are read before the
 * lock is taken, so nothing but the secret row is queried while it is held.
 */
export async function refreshOAuthToken(params: {
  secretId: string;
  catalogId: string;
  context?: Omit<McpOAuthContext, "catalog">;
  /**
   * The access token the caller's failing or expiring call used. When the
   * stored access token is another one that is not about to expire, another
   * caller already refreshed it: the refresh succeeds without a new grant.
   */
  staleAccessToken?: unknown;
}): Promise<OAuthRefreshOutcome> {
  const { secretId, catalogId, context, staleAccessToken } = params;
  try {
    // Get catalog item with OAuth configuration
    const catalogItem =
      await InternalMcpCatalogModel.findByIdWithResolvedSecrets(catalogId);
    if (!catalogItem?.oauthConfig) {
      logger.warn(
        { catalogId },
        "refreshOAuthToken: Catalog item or OAuth config not found",
      );
      return {
        ok: false,
        kind: "terminal",
        category: "refresh_failed",
        message: "refresh_failed",
      };
    }

    const oauthConfig = catalogItem.oauthConfig;
    const fetchFn = await prepareMcpOAuthFetch({
      catalog: catalogItem,
      ...context,
    });

    // Discover token endpoint
    let tokenEndpoint: string;
    try {
      const endpoints = await discoverOAuthEndpoints(oauthConfig, { fetchFn });
      tokenEndpoint = endpoints.tokenEndpoint;
    } catch (error) {
      if (error instanceof McpOAuthOutboundError) throw error;
      // Fallback to config or constructed endpoint
      tokenEndpoint =
        oauthConfig.token_endpoint || `${oauthConfig.server_url}/token`;
    }

    const oauthResource = getOAuthTokenResource(oauthConfig);

    // A grant the provider already issued, kept across a retried transaction:
    // the refresh token it was issued for is spent, so a retry only stores it.
    let granted: OAuthRefreshGrant | undefined;

    // Nothing that is not a database error is thrown out of the transaction:
    // the retry wrapper classifies network errors by shape, not by source, and
    // would repeat the token request, holding the lock through its backoff.
    const result = await withDbTransaction(
      async (
        transaction,
      ): Promise<OAuthRefreshOutcome | { thrown: unknown }> => {
        const secret = await secretManager().getSecret(secretId, {
          transaction,
          forUpdate: true,
        });
        if (!secret?.secret) {
          logger.warn({ secretId }, "refreshOAuthToken: Secret not found");
          return {
            ok: false,
            kind: "terminal",
            category: "refresh_failed",
            message: "refresh_failed",
          };
        }

        const currentTokens = secret.secret as StoredOAuthTokens;

        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        if (
          secret.secret.openappaDrive &&
          (catalogItem.serverUrl !== GOOGLE_DRIVE_MCP_URL ||
            tokenEndpoint !== "https://oauth2.googleapis.com/token")
        ) {
          return {
            ok: false,
            kind: "terminal",
            category: "refresh_failed",
            message: "refresh_failed",
          };
        }
        // SPDX-SnippetEnd

        if (
          !granted &&
          staleAccessToken !== undefined &&
          currentTokens.access_token !== staleAccessToken &&
          !shouldProactivelyRefreshOAuthToken(currentTokens)
        ) {
          logger.info(
            { secretId, catalogId },
            "refreshOAuthToken: Token was already refreshed by another caller",
          );
          return { ok: true };
        }

        if (!currentTokens.refresh_token) {
          logger.warn(
            { secretId },
            "refreshOAuthToken: No refresh token available",
          );
          return {
            ok: false,
            kind: "terminal",
            category: "no_refresh_token",
            message: "no_refresh_token",
          };
        }

        // A catalog secret belongs to its configured client ID. Without that ID,
        // initiation registers a new client and refresh must use its stored secret.
        // Keep catalog precedence for explicitly configured client secret rotation.
        const clientId = oauthConfig.client_id || currentTokens.client_id;
        const clientSecret = oauthConfig.client_id
          ? oauthConfig.client_secret || currentTokens.client_secret
          : currentTokens.client_secret;

        if (!clientId) {
          logger.warn(
            { secretId, catalogId },
            "refreshOAuthToken: No client_id available for token refresh",
          );
          return {
            ok: false,
            kind: "terminal",
            category: "refresh_failed",
            message: "refresh_failed",
          };
        }

        let tokenData = granted;
        if (!tokenData) {
          let grant: Awaited<ReturnType<typeof requestOAuthRefreshGrant>>;
          try {
            grant = await requestOAuthRefreshGrant({
              secretId,
              catalogId,
              fetchFn,
              tokenEndpoint,
              refreshToken: currentTokens.refresh_token,
              oauthResource,
              clientId,
              clientSecret,
              authMethod:
                currentTokens.token_endpoint_auth_method ??
                "client_secret_post",
              hasStoredClientId: !!currentTokens.client_id,
              hasConfigClientId: !!oauthConfig.client_id,
            });
          } catch (error) {
            return { thrown: error };
          }
          if (!grant.ok) {
            return grant.outcome;
          }
          tokenData = grant.tokenData;
          granted = tokenData;
        }

        // Store entire OAuth response to preserve provider-specific fields (scope, id_token, etc.)
        const updatedSecretPayload = {
          ...currentTokens,
          ...tokenData,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          // A refresh rotates tokens. Only an interactive sign-in can bind an account.
          ...("openappaDrive" in tokenData && {
            openappaDrive: secret.secret.openappaDrive,
          }),
          // SPDX-SnippetEnd
          // Use new refresh token if provided, otherwise keep the old one
          refresh_token: tokenData.refresh_token || currentTokens.refresh_token,
          // Add computed expiration timestamp for reliable expiration checking
          ...(tokenData.expires_in && {
            expires_at: Date.now() + tokenData.expires_in * 1000,
          }),
          // Store client credentials for token refresh (config takes precedence, fallback to stored)
          ...(clientId && { client_id: clientId }),
          ...(clientSecret && { client_secret: clientSecret }),
          ...(currentTokens.token_endpoint_auth_method && {
            token_endpoint_auth_method:
              currentTokens.token_endpoint_auth_method,
          }),
        };

        // Persist the refreshed tokens. The grant already succeeded and a rotating
        // server has now spent the old refresh token, so a persistence failure is
        // terminal — re-authentication is the only recovery, and treating it as a
        // transient retry would silently lose the only valid refresh token.
        try {
          await secretManager().updateSecret(secretId, updatedSecretPayload, {
            transaction,
          });
        } catch (persistError) {
          logger.error(
            {
              secretId,
              catalogId,
              error:
                persistError instanceof Error
                  ? persistError.message
                  : String(persistError),
            },
            "refreshOAuthToken: refreshed token could not be persisted",
          );
          return {
            ok: false,
            kind: "terminal",
            category: "refresh_failed",
            message: "refresh_failed",
          };
        }

        logger.info(
          {
            secretId,
            catalogId,
            hasNewRefreshToken: !!tokenData.refresh_token,
            expiresIn: tokenData.expires_in,
          },
          "refreshOAuthToken: Token refresh successful",
        );

        return { ok: true };
      },
    );

    if ("thrown" in result) throw result.thrown;
    return result;
  } catch (error) {
    if (error instanceof McpOAuthOutboundError) throw error;
    const outcome = classifyThrownRefreshError(error);
    logger.error(
      {
        secretId,
        catalogId,
        classification: outcome.kind,
        reason: outcome.kind === "transient" ? outcome.reason : undefined,
        error: error instanceof Error ? error.message : String(error),
      },
      "refreshOAuthToken: Unexpected error during token refresh",
    );
    return outcome;
  }
}

/**
 * Exchange a refresh token at the token endpoint. Returns the classified
 * outcome of a response the provider gave; throws when no response arrived.
 */
async function requestOAuthRefreshGrant(params: {
  secretId: string;
  catalogId: string;
  fetchFn: typeof fetch;
  tokenEndpoint: string;
  refreshToken: string;
  oauthResource: string | undefined;
  clientId: string;
  clientSecret: string | undefined;
  authMethod: OAuthClientAuthMethod;
  hasStoredClientId: boolean;
  hasConfigClientId: boolean;
}): Promise<
  | { ok: true; tokenData: OAuthRefreshGrant }
  | { ok: false; outcome: OAuthRefreshOutcome }
> {
  const { secretId, catalogId, tokenEndpoint, clientId } = params;
  logger.info(
    {
      secretId,
      catalogId,
      tokenEndpoint,
      hasStoredClientId: params.hasStoredClientId,
      hasConfigClientId: params.hasConfigClientId,
      usingClientId: clientId ? `${clientId.substring(0, 8)}...` : "(empty)",
    },
    "refreshOAuthToken: Attempting token refresh",
  );

  // Exchange refresh token for new access token
  const tokenRequestHeaders = new Headers({
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  });
  const tokenRequestBody = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    ...(params.oauthResource && {
      resource: params.oauthResource,
    }),
  });
  applyOAuthClientAuthentication({
    headers: tokenRequestHeaders,
    body: tokenRequestBody,
    clientId,
    clientSecret: params.clientSecret,
    authMethod: params.authMethod,
  });

  const tokenResponse = await params.fetchFn(tokenEndpoint, {
    method: "POST",
    headers: tokenRequestHeaders,
    body: tokenRequestBody,
    signal: AbortSignal.timeout(OAUTH_TOKEN_REFRESH_TIMEOUT_MS),
  });

  // Parse the body once. A non-JSON body (proxy/WAF/captive-portal HTML)
  // leaves `body` null, which classifyRefreshResponse treats as transient.
  const rawBody = await tokenResponse.text();
  let body: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  } | null = null;
  try {
    body = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    body = null;
  }

  const outcome = classifyRefreshResponse({
    status: tokenResponse.status,
    body:
      config.mcpOAuth.enforceOutboundValidation && body
        ? { ...body, error_description: undefined }
        : body,
  });

  if (!outcome.ok) {
    // Never log the raw body — it may carry token material.
    logger.error(
      {
        secretId,
        catalogId,
        status: tokenResponse.status,
        classification: outcome.kind,
        reason: outcome.kind === "terminal" ? outcome.message : outcome.reason,
      },
      "refreshOAuthToken: Token refresh did not succeed",
    );
    return { ok: false, outcome };
  }

  // classifyRefreshResponse only returns ok for a 2xx body with an access token.
  return { ok: true, tokenData: body as OAuthRefreshGrant };
}

const oauthRoutes: FastifyPluginAsyncZod = async (fastify) => {
  /**
   * This instance's Client ID Metadata Document as an OAuth client of remote
   * MCP servers. Public: their authorization servers fetch it, without
   * credentials, when Archestra presents its URL as the client_id.
   */
  fastify.get(
    MCP_OAUTH_CLIENT_METADATA_PATH,
    {
      schema: {
        operationId: RouteId.GetMcpOAuthClientMetadataDocument,
        description:
          "OAuth Client ID Metadata Document of this instance as a client of remote MCP servers. Authorization servers that support Client ID Metadata Documents fetch it when this URL is presented as the client_id.",
        tags: ["OAuth"],
        response: constructResponseSchema(McpOAuthClientMetadataDocumentSchema),
      },
    },
    async (_request, reply) =>
      reply
        // Authorization servers cache the document; an hour lets a changed
        // name or redirect URI reach them the same day.
        .header("Cache-Control", "public, max-age=3600")
        .send(await buildMcpOAuthClientMetadataDocument()),
  );

  /**
   * Initiate OAuth flow for an MCP server
   * Returns the authorization URL to redirect the user to
   */
  fastify.post(
    "/api/oauth/initiate",
    {
      schema: {
        operationId: RouteId.InitiateOAuth,
        description: "Initiate OAuth flow for MCP server installation",
        tags: ["OAuth"],
        body: z.object({
          catalogId: UuidIdSchema,
          serverId: UuidIdSchema.optional(), // Optional: if server already exists
        }),
        response: constructResponseSchema(
          z.object({
            authorizationUrl: z.string().url(),
            state: z.string(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { catalogId, serverId } = request.body;
      const { organizationId } = request;
      try {
        const callerBinding = getMcpOAuthCallerBinding(request);
        const { catalogItem, configurationFingerprint } =
          await loadOAuthCatalogForCaller({ request, catalogId, serverId });

        const oauthConfig = catalogItem.oauthConfig;
        const drive =
          catalogItem.serverUrl === GOOGLE_DRIVE_MCP_URL &&
          (await driveOAuthInstall(organizationId, catalogId));
        const { missingClientId, missingClientSecret } =
          getRequiredOAuthAppCredentialState({
            serverType: catalogItem.serverType,
            oauthConfig:
              catalogItem.awsIamConfig || catalogItem.enterpriseManagedConfig
                ? undefined
                : oauthConfig,
          });
        if (missingClientId || missingClientSecret) {
          throw new ApiError(
            400,
            "In Configuration, add the Client ID and Client Secret before installing.",
          );
        }
        const fetchFn = createMcpOAuthFetch({
          catalog: catalogItem,
          organizationId,
        });

        // Use the redirect URI stored in the catalog (set by frontend based on window.location.origin)
        // This ensures the redirect URI matches where the user initiated the OAuth flow from
        const redirectUri = oauthConfig.redirect_uris[0];
        if (isSsoCallbackRedirectUri(redirectUri)) {
          throw new ApiError(
            400,
            "MCP OAuth redirect URI must use /oauth-callback, not the SSO callback URL.",
          );
        }

        let clientId = oauthConfig.client_id;
        let clientSecret = oauthConfig.client_secret;

        logger.info(
          {
            catalogId: catalogItem.id,
            hasClientSecret: !!clientSecret,
          },
          "OAuth init - using client_secret",
        );

        // Discover actual scopes from the OAuth server (like desktop app does)
        const resolvedScopes = await resolveOAuthScopesForAuthorization({
          oauthConfig,
          fetchFn,
        });
        const { configuredScopes, discoveredScopes } = resolvedScopes;
        // Mutable: a successful dynamic registration may narrow this to the
        // scope set the server actually granted the client (RFC 7591).
        let scopesToUse = drive ? DRIVE_SCOPES : resolvedScopes.scopesToUse;

        fastify.log.info(
          {
            configured: configuredScopes,
            discovered: discoveredScopes,
            used: scopesToUse,
          },
          "Resolved OAuth scopes",
        );

        // Check if dynamic registration is needed
        if (!clientId) {
          fastify.log.info(
            "Client ID is empty, checking for cached credentials or performing dynamic registration",
          );
        }

        // Discover authorization server metadata to get the correct authorization endpoint
        let authorizationEndpoint: string;
        let registrationEndpoint: string | undefined;
        let tokenEndpointAuthMethodsSupported: string[] = [];
        let discoveredIssuer: string | undefined;
        let discoveredIssSupported: boolean | undefined;
        let discoveredTokenEndpoint: string | undefined;
        let clientIdMetadataDocumentSupported = false;

        // For proxy servers, skip discovery and use the MCP server URL directly
        if (oauthConfig.requires_proxy) {
          fastify.log.info(
            { serverUrl: oauthConfig.server_url },
            "Server requires proxy, using MCP server URL as OAuth server",
          );
          // GitHub Copilot MCP uses /mcp/oauth/authorize
          authorizationEndpoint = `${oauthConfig.server_url}/oauth/authorize`;
          // Proxy servers typically don't support dynamic registration
          registrationEndpoint = undefined;
        } else {
          try {
            const endpoints = await discoverOAuthEndpoints(oauthConfig, {
              log: fastify.log,
              fetchFn,
            });
            authorizationEndpoint = endpoints.authorizationEndpoint;
            discoveredTokenEndpoint = endpoints.tokenEndpoint;
            registrationEndpoint = endpoints.registrationEndpoint;
            tokenEndpointAuthMethodsSupported =
              endpoints.tokenEndpointAuthMethodsSupported ?? [];
            discoveredIssuer = endpoints.issuer;
            discoveredIssSupported = endpoints.issParameterSupported;
            clientIdMetadataDocumentSupported =
              endpoints.clientIdMetadataDocumentSupported === true;
          } catch (error) {
            if (error instanceof McpOAuthOutboundError) throw error;
            fastify.log.error(
              { error },
              "Authorization server discovery failed",
            );
            // 502, not 500: discovery failed against the user-configured
            // external server, so surface its failure (with the cause, so the
            // user can act on it) rather than reporting a crash of ours.
            throw new ApiError(
              502,
              `Failed to discover OAuth endpoints: ${error instanceof Error ? error.message : String(error)}. Verify the server's OAuth metadata (.well-known) endpoints are reachable.`,
            );
          }
        }

        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        if (
          drive &&
          (authorizationEndpoint !==
            "https://accounts.google.com/o/oauth2/v2/auth" ||
            discoveredTokenEndpoint !== "https://oauth2.googleapis.com/token")
        ) {
          throw new ApiError(
            400,
            "This Drive catalog must use Google's OAuth endpoints.",
          );
        }
        // SPDX-SnippetEnd

        // SEP-2352: operator-configured credentials belong to the authorization
        // server they were registered with. Dynamically registered ones are not
        // persisted — a fresh registration happens every flow — so only the
        // configured case can go stale, and we cannot mint a replacement for
        // it. Surface the mismatch rather than presenting one server's client
        // identity to another.
        if (clientId) {
          const binding = checkPreregisteredCredentialBinding({
            configuredAuthServer: oauthConfig.auth_server_url,
            discoveredIssuer,
            clientId,
          });
          if (!binding.ok) {
            throw new ApiError(
              400,
              "The configured OAuth client belongs to a different authorization server than this resource now uses. Update the configured credentials or clear them to register with the new server.",
            );
          }
        }

        // If we don't have client credentials and registration endpoint is available, try dynamic registration
        let registrationResult: Record<string, unknown> | undefined;
        let tokenEndpointAuthMethod: OAuthClientAuthMethod | undefined;
        let registrationError: string | undefined;
        if (!clientId && registrationEndpoint) {
          tokenEndpointAuthMethod = selectDynamicClientAuthMethod(
            tokenEndpointAuthMethodsSupported,
          );
          const registrationMetadata = {
            client_name: `${await resolveOAuthClientBrandName(organizationId)} - ${catalogItem.name}`,
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            // SEP-837: OIDC servers default an omitted application_type to
            // "web", which then rejects the localhost-style redirect URIs a
            // self-hosted deployment uses. Non-OIDC servers ignore it.
            application_type: "native" as const,
            token_endpoint_auth_method: tokenEndpointAuthMethod,
          };
          try {
            fastify.log.info(
              { registrationEndpoint },
              "Attempting dynamic client registration",
            );
            let registeredWithoutScope = scopesToUse.length === 0;
            try {
              registrationResult = await registerOAuthClient({
                registrationEndpoint,
                // RFC 7591 makes `scope` optional. With no scopes to request,
                // omit the key rather than registering with `scope: ""`.
                clientMetadata: registeredWithoutScope
                  ? registrationMetadata
                  : {
                      ...registrationMetadata,
                      scope: scopesToUse.join(" "),
                    },
                fetchFn,
              });
            } catch (error) {
              if (error instanceof McpOAuthOutboundError) throw error;
              if (registeredWithoutScope) {
                // The first attempt already omitted `scope`, so every fallback
                // below is the same request again. Let the outer handler
                // report the failure instead of replaying it.
                throw error;
              }
              // Servers that restrict which scopes dynamically registered
              // clients may request reject the whole registration when the
              // requested list has gone stale (e.g. an auth server that
              // migrated to a granular scope scheme). Retry with the scopes
              // the server currently advertises, so the resulting token
              // carries real API scopes.
              fastify.log.warn(
                {
                  error: error instanceof Error ? error.message : String(error),
                  scopes: scopesToUse,
                },
                "Dynamic registration with configured scopes failed, retrying with advertised scopes",
              );
              const advertisedScopes =
                configuredScopes.length > 0
                  ? await discoverScopes(
                      oauthConfig.server_url,
                      oauthConfig.supports_resource_metadata || false,
                      [],
                      {
                        fetchFn,
                        authServerUrl: oauthConfig.auth_server_url,
                        resourceMetadataUrl: oauthConfig.resource_metadata_url,
                        wellKnownUrl: oauthConfig.well_known_url,
                      },
                    )
                  : []; // scopes already came from discovery; nothing new to try
              if (
                advertisedScopes.length > 0 &&
                advertisedScopes.join(" ") !== scopesToUse.join(" ")
              ) {
                try {
                  registrationResult = await registerOAuthClient({
                    registrationEndpoint,
                    clientMetadata: {
                      ...registrationMetadata,
                      scope: advertisedScopes.join(" "),
                    },
                    fetchFn,
                  });
                  scopesToUse = advertisedScopes;
                } catch (retryError) {
                  if (retryError instanceof McpOAuthOutboundError)
                    throw retryError;
                  fastify.log.warn(
                    {
                      error:
                        retryError instanceof Error
                          ? retryError.message
                          : String(retryError),
                    },
                    "Dynamic registration with advertised scopes failed, retrying without scope",
                  );
                }
              }
              if (!registrationResult) {
                // Last resort: RFC 7591 makes `scope` optional — let the
                // server assign its default scope set instead of dead-ending
                // the install.
                registrationResult = await registerOAuthClient({
                  registrationEndpoint,
                  clientMetadata: registrationMetadata,
                  fetchFn,
                });
                registeredWithoutScope = true;
              }
            }

            clientId = registrationResult?.client_id as string;
            clientSecret = registrationResult?.client_secret as
              | string
              | undefined;
            tokenEndpointAuthMethod =
              parseOAuthClientAuthMethod(
                registrationResult?.token_endpoint_auth_method,
              ) ?? tokenEndpointAuthMethod;

            // RFC 7591: a `scope` in the registration response is the scope
            // set the client is allowed to use. Prefer it for the
            // authorization request so we don't ask for scopes the server
            // just told us this client cannot have.
            const grantedScope = registrationResult?.scope;
            if (typeof grantedScope === "string" && grantedScope.trim()) {
              scopesToUse = grantedScope.split(/\s+/).filter(Boolean);
            } else if (registeredWithoutScope) {
              // The explicit scope list was rejected and the server did not
              // report what it granted: send no scope at all and let the
              // server apply the client's default scope set.
              scopesToUse = [];
            }

            fastify.log.info(
              { client_id: clientId, scopes: scopesToUse },
              "Dynamic registration successful",
            );
          } catch (error) {
            if (error instanceof McpOAuthOutboundError) throw error;
            registrationError =
              error instanceof Error ? error.message : String(error);
            fastify.log.warn(
              {
                error: registrationError,
                stack: error instanceof Error ? error.stack : undefined,
              },
              "Dynamic registration failed, continuing with default client_id",
            );
            // Continue with default client_id if registration fails
          }
        }

        // Client ID Metadata Document: when the server accepts one and dynamic
        // registration is unavailable or failed, this instance's document URL
        // is the client_id. The server fetches the document to learn the
        // client's name and redirect URIs; nothing is registered or stored.
        let clientIdMetadataDocumentError: string | undefined;
        if (!clientId && clientIdMetadataDocumentSupported) {
          const unavailableReason =
            getMcpOAuthClientMetadataUnavailableReason(redirectUri);
          if (unavailableReason) {
            clientIdMetadataDocumentError = `this server accepts a Client ID Metadata Document, but this instance's cannot be used: ${unavailableReason}`;
          } else {
            clientId = getMcpOAuthClientMetadataUrl();
            clientSecret = undefined;
            tokenEndpointAuthMethod = "none";
            fastify.log.info(
              {
                client_id: clientId,
                afterRegistrationError: !!registrationError,
              },
              "Using Client ID Metadata Document as client_id",
            );
          }
        }

        // Ensure we have a usable client ID (configured, dynamically
        // registered, or this instance's Client ID Metadata Document)
        if (!clientId) {
          throw new ApiError(
            400,
            buildMissingClientIdMessage({
              registrationError,
              clientIdMetadataDocumentError,
            }),
          );
        }

        // Generate PKCE parameters
        const codeVerifier = generateCodeVerifier();
        const codeChallenge = generateCodeChallenge(codeVerifier);
        const state = randomBytes(16).toString("base64url");

        // Store state temporarily (will be used in callback)
        await setOAuthState(state, {
          version: 2,
          callerBinding,
          catalogId,
          serverId,
          configurationFingerprint,
          redirectUri,
          tokenEndpoint: discoveredTokenEndpoint,
          codeVerifier,
          clientId,
          // Configured credentials are resolved again at callback so rotation
          // works without caching another copy of the static client secret.
          clientSecret: oauthConfig.client_id ? undefined : clientSecret,
          tokenEndpointAuthMethod,
          registrationResult,
          issuer: discoveredIssuer,
          issParameterSupported: discoveredIssSupported,
        });

        // Build authorization URL using the discovered authorization endpoint
        const authUrl = new URL(authorizationEndpoint);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", clientId);
        authUrl.searchParams.set("code_challenge", codeChallenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("state", state);
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        if (drive) {
          // Google issues a refresh token on consent and rejects offline_access as a scope.
          authUrl.searchParams.set("access_type", "offline");
          authUrl.searchParams.set("prompt", "consent");
        }
        // SPDX-SnippetEnd
        // An empty scope list means "let the server apply the client's
        // default scope set" — omit the parameter rather than sending scope=""
        if (scopesToUse.length > 0) {
          authUrl.searchParams.set("scope", scopesToUse.join(" "));
        }
        authUrl.searchParams.set("redirect_uri", redirectUri);

        // RFC 8707: Include resource parameter for audience binding
        // Required by MCP servers like Windmill that need to know which
        // protected resource the token is intended for
        const oauthResource = getOAuthResource(oauthConfig);
        if (oauthResource) {
          authUrl.searchParams.set("resource", oauthResource);
        }

        return reply.send({
          authorizationUrl: authUrl.toString(),
          state,
        });
      } catch (error) {
        if (error instanceof McpOAuthOutboundError) throw error;
        // Handled client errors (bad/missing catalog config, no client id, etc.)
        // are formatted by the centralized error handler but filtered from Sentry,
        // so surface them here with the catalogId for triage.
        if (
          error instanceof ApiError &&
          error.statusCode >= 400 &&
          error.statusCode < 500
        ) {
          logger.warn(
            { catalogId, statusCode: error.statusCode, reason: error.message },
            "OAuth initiate rejected (client error)",
          );
        }
        throw error;
      }
    },
  );

  /**
   * Handle OAuth callback
   * Exchanges authorization code for access token
   */
  fastify.post(
    OAUTH_CALLBACK_PATH,
    {
      schema: {
        operationId: RouteId.HandleOAuthCallback,
        description: "Handle OAuth callback and exchange code for tokens",
        tags: ["OAuth"],
        body: z.object({
          code: z.string(),
          /** RFC 9207 issuer identifier, when the authorization server sends it. */
          iss: z.string().optional(),
          state: z.string(),
        }),
        response: constructResponseSchema(
          z.object({
            success: z.boolean(),
            catalogId: UuidIdSchema,
            name: z.string(),
            accessToken: z.string(),
            refreshToken: z.string().optional(),
            expiresIn: z.number().optional(),
            secretId: UuidIdSchema,
          }),
        ),
      },
    },
    async (request, reply) => {
      const { code, state, iss } = request.body;
      // Retrieve OAuth state (also deletes it to prevent replay attacks)
      const oauthState = await getAndDeleteOAuthState(
        state,
        getMcpOAuthCallerBinding(request),
      );
      if (!oauthState) {
        throw new ApiError(400, "Invalid or expired OAuth state");
      }

      // RFC 9207 (SEP-2468): confirm this response came from the authorization
      // server the flow started against, BEFORE the code is transmitted
      // anywhere. Once the code has been sent to the wrong token endpoint the
      // mix-up has already succeeded, so ordering is the mitigation.
      const issuerCheck = validateAuthorizationResponseIssuer({
        responseIssuer: iss,
        recordedIssuer: oauthState.issuer,
        issParameterSupported: oauthState.issParameterSupported,
      });
      if (!issuerCheck.ok) {
        fastify.log.warn(
          {
            catalogId: oauthState.catalogId,
            reason: issuerCheck.reason,
          },
          "Rejected OAuth authorization response failing issuer validation",
        );
        throw new ApiError(
          400,
          issuerCheck.reason === "issuer_missing"
            ? "Authorization response is missing the required iss parameter."
            : "Authorization response issuer does not match the authorization server this flow started against.",
        );
      }

      const { catalogItem } = await loadOAuthCatalogForCaller({
        request,
        catalogId: oauthState.catalogId,
        serverId: oauthState.serverId,
        configurationFingerprint: oauthState.configurationFingerprint,
      });
      const oauthConfig = catalogItem.oauthConfig;
      const fetchFn = createMcpOAuthFetch({
        catalog: catalogItem,
        organizationId: request.organizationId,
      });

      // Use client credentials from state (dynamically registered) or fall back to config
      const clientId = oauthState.clientId || oauthConfig.client_id;
      const clientSecret = oauthState.clientSecret || oauthConfig.client_secret;
      const tokenEndpointAuthMethod =
        oauthState.tokenEndpointAuthMethod ??
        parseOAuthClientAuthMethod(
          oauthState.registrationResult?.token_endpoint_auth_method,
        );

      // Use the same redirect URI that was registered during initiation
      // This must match exactly what was used in the authorization request
      const redirectUri = oauthState.redirectUri;
      let tokenData: {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
      };

      // For proxy servers, use MCP SDK's exchangeAuthorization function
      if (oauthConfig.requires_proxy) {
        fastify.log.info(
          { serverUrl: oauthConfig.server_url },
          "Server requires proxy, using MCP SDK exchangeAuthorization",
        );

        try {
          // Use MCP SDK's exchangeAuthorization - it handles all discovery and authentication
          const oauthResourceUrl = getOAuthResourceUrl(oauthConfig);
          const tokens = await exchangeAuthorization(oauthConfig.server_url, {
            clientInformation: {
              client_id: clientId,
              client_secret: clientSecret,
              ...(tokenEndpointAuthMethod && {
                token_endpoint_auth_method: tokenEndpointAuthMethod,
              }),
            },
            authorizationCode: code,
            codeVerifier: oauthState.codeVerifier,
            redirectUri,
            resource: oauthResourceUrl,
            fetchFn,
          });

          fastify.log.info("MCP SDK token exchange successful");
          tokenData = tokens;
        } catch (error) {
          if (error instanceof McpOAuthOutboundError) throw error;
          if (config.mcpOAuth.enforceOutboundValidation) {
            throw new ApiError(400, "MCP OAuth token exchange failed");
          }
          fastify.log.error({ error }, "MCP SDK token exchange failed");

          throw new ApiError(
            400,
            `Failed to exchange authorization code: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
        }
      } else {
        // For non-proxy servers, use standard OAuth token exchange
        const tokenEndpoint = oauthState.tokenEndpoint;
        if (!tokenEndpoint) {
          throw new ApiError(400, "Invalid or expired OAuth state");
        }

        const oauthResource = getOAuthTokenResource(oauthConfig);
        const tokenRequestHeaders = new Headers({
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        });
        const tokenRequestBody = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: oauthState.codeVerifier,
          ...(oauthResource && {
            resource: oauthResource,
          }),
        });
        applyOAuthClientAuthentication({
          headers: tokenRequestHeaders,
          body: tokenRequestBody,
          clientId,
          clientSecret,
          authMethod: tokenEndpointAuthMethod ?? "client_secret_post",
        });
        const tokenResponse = await fetchFn(tokenEndpoint, {
          method: "POST",
          headers: tokenRequestHeaders,
          body: tokenRequestBody,
        });

        if (!tokenResponse.ok) {
          const errorText = config.mcpOAuth.enforceOutboundValidation
            ? "Upstream token exchange rejected"
            : await tokenResponse.text();
          fastify.log.error(
            `Token exchange failed: ${tokenResponse.status} ${errorText}`,
          );

          throw new ApiError(
            400,
            `Failed to exchange authorization code: ${errorText}`,
          );
        }

        tokenData = await tokenResponse.json();
      }

      // Log the token data to help debug issues
      logger.info(
        {
          hasAccessToken: !!tokenData.access_token,
          hasRefreshToken: !!tokenData.refresh_token,
          hasExpiresIn: !!tokenData.expires_in,
          tokenDataKeys: Object.keys(tokenData),
        },
        "OAuth callback: received token data",
      );

      // Validate that we actually received an access token
      // Some OAuth providers return 200 with error in body, or MCP SDK might return error object
      if (!tokenData.access_token) {
        // Cast to unknown first to access potential error fields
        if (config.mcpOAuth.enforceOutboundValidation) {
          throw new ApiError(
            400,
            "MCP OAuth token response did not include an access token",
          );
        }
        const errorData = tokenData as unknown as {
          error?: string;
          error_description?: string;
        };
        const errorMsg =
          errorData.error_description ||
          errorData.error ||
          "No access token received";
        logger.error(
          {
            tokenDataKeys: Object.keys(tokenData),
            error: errorData.error,
            errorDescription: errorData.error_description,
          },
          "OAuth callback: token exchange did not return access_token",
        );
        throw new ApiError(400, `OAuth token exchange failed: ${errorMsg}`);
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const openappaDrive =
        catalogItem.serverUrl === GOOGLE_DRIVE_MCP_URL
          ? await bindDriveAccount({
              organizationId: request.organizationId,
              catalogId: catalogItem.id,
              serverId: oauthState.serverId,
              userId: request.user.id,
              tokens: tokenData,
            })
          : undefined;
      if ("openappaDrive" in tokenData) delete tokenData.openappaDrive;
      // SPDX-SnippetEnd

      // Create secret entry with the OAuth tokens
      // Store entire OAuth response to preserve provider-specific fields (scope, id_token, etc.)
      const secretPayload = {
        ...tokenData,
        ...(openappaDrive && { openappaDrive }),
        // Add computed expiration timestamp for reliable expiration checking
        ...(tokenData.expires_in && {
          expires_at: Date.now() + tokenData.expires_in * 1000,
        }),
        // Store client credentials for token refresh (may come from dynamic registration)
        ...(clientId && { client_id: clientId }),
        ...(clientSecret && { client_secret: clientSecret }),
        ...(tokenEndpointAuthMethod && {
          token_endpoint_auth_method: tokenEndpointAuthMethod,
        }),
      };

      logger.info(
        {
          secretPayloadKeys: Object.keys(secretPayload),
        },
        "OAuth callback: creating secret with payload",
      );

      const secret = await secretManager().createSecret(
        secretPayload,
        `${catalogItem.name}-oauth`,
      );

      try {
        await issueMcpOAuthCredentialGrant({
          secretId: secret.id,
          catalogId: oauthState.catalogId,
          serverId: oauthState.serverId,
          callerBinding: oauthState.callerBinding,
        });
      } catch (error) {
        await secretManager().deleteSecret(secret.id);
        throw error;
      }

      return reply.send({
        success: true,
        catalogId: oauthState.catalogId,
        name: catalogItem.name,
        accessToken: tokenData.access_token,
        // Only include optional fields if they have truthy values (avoid null which fails schema validation)
        ...(tokenData.refresh_token && {
          refreshToken: tokenData.refresh_token,
        }),
        ...(tokenData.expires_in && { expiresIn: tokenData.expires_in }),
        secretId: secret.id,
      });
    },
  );
};

function buildMissingClientIdMessage(params: {
  registrationError?: string;
  clientIdMetadataDocumentError?: string;
}): string {
  const reasons = [
    params.registrationError &&
      `dynamic client registration failed (${params.registrationError})`,
    params.clientIdMetadataDocumentError,
  ].filter(Boolean);
  if (reasons.length === 0) {
    return "No client ID available. Configure a client_id in the catalog item or ensure the OAuth server supports dynamic client registration or Client ID Metadata Documents.";
  }
  return `No client ID available: ${reasons.join("; ")}. Configure a client_id in the catalog item${params.registrationError ? " or fix the OAuth scope configuration" : ""}.`;
}

function getExplicitOAuthEndpoints(oauthConfig: {
  authorization_endpoint?: string;
  token_endpoint?: string;
}): ExplicitOAuthEndpoints {
  return {
    authorizationEndpoint: oauthConfig.authorization_endpoint,
    tokenEndpoint: oauthConfig.token_endpoint,
  };
}

function isSsoCallbackRedirectUri(redirectUri: string | undefined): boolean {
  if (!redirectUri) {
    return false;
  }

  try {
    return new URL(redirectUri).pathname.startsWith("/api/auth/sso/callback");
  } catch {
    return redirectUri.includes("/api/auth/sso/callback");
  }
}

export function getOAuthResource(oauthConfig: {
  audience?: string;
  resource?: string;
  server_url?: string;
}): string | undefined {
  // Prefer the explicit RFC 8707 resource, then legacy audience configs.
  // Do not fall back to server_url for authorization-code flows: some providers
  // reject unexpected resource indicators when exchanging the authorization code.
  return oauthConfig.resource || oauthConfig.audience;
}

export function getOAuthTokenResource(oauthConfig: {
  audience?: string;
  resource?: string;
}): string | undefined {
  return getOAuthResource(oauthConfig);
}

export function getOAuthResourceUrl(oauthConfig: {
  audience?: string;
  resource?: string;
  server_url?: string;
}): URL {
  if (oauthConfig.resource) {
    return parseOAuthResourceUrl(oauthConfig.resource);
  }

  if (oauthConfig.audience) {
    const audienceUrl = tryParseOAuthResourceUrl(oauthConfig.audience);
    if (audienceUrl) {
      return audienceUrl;
    }
  }

  if (oauthConfig.server_url) {
    return parseOAuthResourceUrl(oauthConfig.server_url);
  }

  throw new ApiError(400, "OAuth resource is not configured");
}

function parseOAuthResourceUrl(oauthResource: string): URL {
  const resourceUrl = tryParseOAuthResourceUrl(oauthResource);
  if (!resourceUrl) {
    throw new ApiError(
      400,
      `Invalid OAuth resource URL: ${oauthResource}. Use a full URI such as https://api.example.com or api://client-id.`,
    );
  }

  return resourceUrl;
}

function tryParseOAuthResourceUrl(oauthResource: string): URL | null {
  try {
    return new URL(oauthResource);
  } catch {
    return null;
  }
}

/**
 * Resolve the brand name used as the OAuth client name during dynamic client
 * registration. This is the name remote MCP servers surface in their consent
 * screens (e.g. "Archestra Platform - Atlassian Cloud MCP"). When enterprise
 * full white-labeling is active and the organization has configured an app
 * name, that name is used instead so the consent flow reflects the deployment's
 * own branding. Falls back to the default product name otherwise.
 */
async function resolveOAuthClientBrandName(
  organizationId: string,
): Promise<string> {
  const defaultBrandName = `${DEFAULT_APP_NAME} Platform`;

  if (!config.enterpriseFeatures.fullWhiteLabeling) {
    return defaultBrandName;
  }

  const organization = await OrganizationModel.getById(organizationId);
  const appName = organization?.appName?.trim();
  return appName || defaultBrandName;
}

type OAuthClientAuthMethod =
  | "client_secret_basic"
  | "client_secret_post"
  | "none";

function selectDynamicClientAuthMethod(
  supportedMethods: string[],
): OAuthClientAuthMethod {
  // Some servers advertise Basic but only accept form-body credentials.
  // Prefer POST when supported, retaining Basic for Basic-only servers.
  if (supportedMethods.includes("client_secret_post")) {
    return "client_secret_post";
  }
  if (supportedMethods.includes("client_secret_basic")) {
    return "client_secret_basic";
  }
  if (supportedMethods.includes("none")) {
    return "none";
  }

  // Preserve compatibility with authorization servers that omit this optional
  // metadata: this is the method the direct OAuth flow historically used.
  return "client_secret_post";
}

function parseOAuthClientAuthMethod(
  value: unknown,
): OAuthClientAuthMethod | undefined {
  if (
    value === "client_secret_basic" ||
    value === "client_secret_post" ||
    value === "none"
  ) {
    return value;
  }
  return undefined;
}

function applyOAuthClientAuthentication(params: {
  headers: Headers;
  body: URLSearchParams;
  clientId: string;
  clientSecret?: string;
  authMethod: OAuthClientAuthMethod;
}): void {
  if (params.authMethod === "client_secret_basic") {
    if (!params.clientSecret) {
      throw new Error(
        "client_secret_basic authentication requires a client secret",
      );
    }
    const encodedClientId = formEncode(params.clientId);
    const encodedClientSecret = formEncode(params.clientSecret);
    params.headers.set(
      "Authorization",
      `Basic ${Buffer.from(`${encodedClientId}:${encodedClientSecret}`).toString("base64")}`,
    );
    return;
  }

  params.body.set("client_id", params.clientId);
  if (params.authMethod === "client_secret_post" && params.clientSecret) {
    params.body.set("client_secret", params.clientSecret);
  }
}

function formEncode(value: string): string {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

export default oauthRoutes;
