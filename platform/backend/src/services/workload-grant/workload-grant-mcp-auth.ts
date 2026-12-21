// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  OAUTH_GRANT_TYPE,
  OAUTH_TOKEN_TYPE,
  WORKLOAD_AUTHORIZATION_GRANT,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { LRUCacheManager } from "@/cache-manager";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { AgentModel } from "@/models";
import {
  platformSpiffeId,
  spiffeIdForAgent,
  spiffeIssuer,
} from "@/services/identity-providers/enterprise-managed/spiffe-issuer";
import {
  createMcpOAuthFetch,
  type McpOAuthContext,
} from "@/services/mcp-oauth-fetch";
import { discoverOAuthResourceMetadata } from "@/services/oauth-resource-metadata";
import type { WorkloadGrantMcpAuthConfig } from "@/types/workload-grant-mcp-auth";
import { workloadGrantIssuer } from "./workload-grant-issuer";

// Read by the singleton below at import time, so declared before it.
const MAX_CACHED_TOKENS = 1000;
/** An upper bound only; each token is kept until shortly before it expires. */
const MAX_TOKEN_CACHE_MS = 60 * 60 * 1000;
/** A token is replaced this long before the authorization server expires it. */
const EXPIRY_MARGIN_MS = 30 * 1000;
/** Assumed when the authorization server names no `expires_in`. */
const DEFAULT_EXPIRES_IN_SECONDS = 5 * 60;

/** The catalog item a grant is exchanged for, and whose egress rules apply. */
type GrantCatalog = McpOAuthContext["catalog"];

type SignInParams = {
  config: WorkloadGrantMcpAuthConfig;
  catalog: GrantCatalog;
  /** The agent making the call, or null for the platform itself. */
  agentId: string | null;
};

/**
 * Signs requests to MCP servers whose authorization server accepts Workload
 * Authorization Grants, as the agent making the call. Archestra signs a grant
 * naming the agent, or gets one from the workload identity provider the item
 * names, the authorization server exchanges it for an access token, and that
 * token goes on the agent's requests. There is no user and no
 * stored secret, and no refresh token: a new grant is exchanged when the
 * token runs out. Without an agent, as when the server's tools are listed,
 * the grant names the platform.
 */
class WorkloadGrantMcpAuth {
  private tokens = new LRUCacheManager<string>({
    maxSize: MAX_CACHED_TOKENS,
    defaultTtl: MAX_TOKEN_CACHE_MS,
  });

  /**
   * Gets the caller's access token now, so a refusal surfaces as a clear
   * error before any request is sent. Later requests reuse the token.
   */
  async signIn(params: SignInParams): Promise<void> {
    await this.getToken(params);
  }

  /**
   * A fetch that puts the caller's access token on each request, read per
   * request so a long-lived connection never sends an expired one. A token
   * the server answers with 401 is dropped, so the next request exchanges a
   * new grant.
   */
  authorizingFetch(params: SignInParams): typeof fetch {
    return async (input, init) => {
      const { token, cacheKey } = await this.getToken(params);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.set("Authorization", `Bearer ${token}`);
      const response = await fetch(input, { ...init, headers });
      if (response.status === 401) this.tokens.delete(cacheKey);
      return response;
    };
  }

  /** Drops cached tokens, so the next call exchanges a grant again. */
  clearCache(): void {
    this.tokens.clear();
  }

  private async getToken(
    params: SignInParams,
  ): Promise<{ token: string; cacheKey: string }> {
    const { config, catalog } = params;
    if (!enterpriseTier.isCoreActive())
      throw new Error(
        "Workload Authorization Grant sign-in is an enterprise feature.",
      );
    if (!catalog.serverUrl)
      throw new Error(
        "This MCP server signs in with a Workload Authorization Grant and has no URL to get a token for.",
      );
    const identity = await resolveIdentity(params);
    const scopes = [...(config.scopes ?? [])].sort();
    // Everything that decides whose token it is and what it is for, so an
    // edited URL, authorization server, provider or scope never reuses an old
    // token.
    const cacheKey = JSON.stringify([
      identity.organizationId,
      identity.agent?.id ?? null,
      catalog.serverUrl,
      config.authorizationServer ?? null,
      config.audience ?? null,
      config.workloadIdentityProvider?.tokenEndpoint ?? null,
      config.workloadIdentityProvider?.subjectTokenAudience ?? null,
      scopes,
      [...(config.accessTokenScopes ?? [])].sort(),
    ]);
    const cached = this.tokens.get(cacheKey);
    if (cached) return { token: cached, cacheKey };

    const outboundFetch = createMcpOAuthFetch({
      catalog,
      organizationId: identity.organizationId,
    });
    const server = await discoverAuthorizationServer({
      serverUrl: catalog.serverUrl,
      authorizationServer: config.authorizationServer,
      outboundFetch,
    });
    const caller = identity.agent
      ? `agent "${identity.agent.name}"`
      : "the platform";
    const audience = config.audience ?? server.issuer;
    const provider = config.workloadIdentityProvider;
    const grant = provider
      ? await requestGrantFromProvider({
          provider,
          spiffeId: identity.agent
            ? spiffeIdForAgent(identity.agent.id)
            : platformSpiffeId(),
          audience,
          scopes,
          outboundFetch,
          caller,
        })
      : await workloadGrantIssuer.mint({
          organizationId: identity.organizationId,
          agent: identity.agent,
          audience,
          scopes,
        });
    const issued = await exchangeGrant({
      tokenEndpoint: server.tokenEndpoint,
      grant,
      resource: catalog.serverUrl,
      accessTokenScopes: config.accessTokenScopes,
      outboundFetch,
      describe: () => `${caller} at ${server.issuer}`,
      grantIssuer: provider
        ? `the workload identity provider at ${provider.tokenEndpoint}`
        : `the issuer ${workloadGrantIssuer.issuerFor(identity.organizationId)}`,
    });
    const ttlMs = issued.expiresInSeconds * 1000 - EXPIRY_MARGIN_MS;
    if (ttlMs > 0)
      this.tokens.set(
        cacheKey,
        issued.accessToken,
        Math.min(ttlMs, MAX_TOKEN_CACHE_MS),
      );
    logger.info(
      {
        catalogId: catalog.id,
        agentId: identity.agent?.id ?? null,
        authorizationServer: server.issuer,
      },
      "[workload-grant] Exchanged a workload authorization grant for an MCP server token",
    );
    return { token: issued.accessToken, cacheKey };
  }
}

export const workloadGrantMcpAuth = new WorkloadGrantMcpAuth();

// === Internal helpers

/**
 * Whose grant it is: the calling agent's, under its organization's issuer, or
 * the platform's under the organization that owns the catalog item.
 */
async function resolveIdentity(params: SignInParams): Promise<{
  organizationId: string;
  agent: { id: string; name: string } | null;
}> {
  if (params.agentId) {
    const agent = await AgentModel.findById(params.agentId);
    if (!agent)
      throw new Error(
        "The agent calling this MCP server no longer exists, so no grant can name it.",
      );
    return {
      organizationId: agent.organizationId,
      agent: { id: agent.id, name: agent.name },
    };
  }
  if (!params.catalog.organizationId)
    throw new Error(
      "This MCP server belongs to no organization, so there is no issuer to sign a grant for the platform with.",
    );
  return { organizationId: params.catalog.organizationId, agent: null };
}

/**
 * The authorization server that protects an MCP server, and its token
 * endpoint. The server's protected resource metadata (RFC 9728) names it,
 * unless the catalog item does. Its metadata is read from the RFC 8414 path
 * for its issuer, then from OIDC discovery, and must name that same issuer:
 * the grant's audience is taken from it.
 */
async function discoverAuthorizationServer(params: {
  serverUrl: string;
  authorizationServer: string | undefined;
  outboundFetch: typeof fetch;
}): Promise<{ issuer: string; tokenEndpoint: string }> {
  let issuer = params.authorizationServer;
  if (!issuer) {
    const resource = await discoverOAuthResourceMetadata(params.serverUrl, {
      fetchFn: params.outboundFetch,
    });
    const advertised: unknown = resource?.authorization_servers?.[0];
    if (typeof advertised !== "string")
      throw new Error(
        "The MCP server's protected resource metadata names no authorization server. Set one on the server's Workload Authorization Grant sign-in.",
      );
    issuer = advertised;
  }

  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const metadataUrls = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  ];
  const failures: string[] = [];
  for (const metadataUrl of metadataUrls) {
    const response = await params.outboundFetch(metadataUrl, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      failures.push(`${metadataUrl}: HTTP ${response.status}`);
      continue;
    }
    const metadata: unknown = await response.json();
    if (!isRecord(metadata) || metadata.issuer !== issuer)
      throw new Error(
        `The authorization server metadata at ${metadataUrl} names a different issuer than ${issuer}.`,
      );
    if (typeof metadata.token_endpoint !== "string")
      throw new Error(
        `The authorization server metadata at ${metadataUrl} has no token endpoint.`,
      );
    const profiles = metadata.authorization_grant_profiles_supported;
    if (
      Array.isArray(profiles) &&
      !profiles.includes(WORKLOAD_AUTHORIZATION_GRANT.GrantProfile)
    )
      throw new Error(
        `The authorization server ${issuer} does not accept Workload Authorization Grants: its metadata lists other grant profiles only.`,
      );
    return { issuer, tokenEndpoint: metadata.token_endpoint };
  }
  throw new Error(
    `The authorization server ${issuer} publishes no metadata (${failures.join("; ")}).`,
  );
}

/**
 * Gets a grant from an external workload identity provider with RFC 8693
 * token exchange, sending the caller's JWT-SVID as the subject token. The
 * provider decides whether the workload gets a grant; the grant itself is
 * passed on unread, for the authorization server to verify.
 */
async function requestGrantFromProvider(params: {
  provider: NonNullable<WorkloadGrantMcpAuthConfig["workloadIdentityProvider"]>;
  spiffeId: string;
  audience: string;
  scopes: string[];
  outboundFetch: typeof fetch;
  /** Who was refused, for the error a model reads. */
  caller: string;
}): Promise<string> {
  const { tokenEndpoint } = params.provider;
  const requestBody = new URLSearchParams({
    grant_type: OAUTH_GRANT_TYPE.TokenExchange,
    subject_token: await spiffeIssuer.mintJwtSvid({
      spiffeId: params.spiffeId,
      audience:
        params.provider.subjectTokenAudience ?? new URL(tokenEndpoint).origin,
    }),
    subject_token_type: OAUTH_TOKEN_TYPE.Jwt,
    requested_token_type: WORKLOAD_AUTHORIZATION_GRANT.TokenType,
    audience: params.audience,
  });
  if (params.scopes.length > 0)
    requestBody.set("scope", params.scopes.join(" "));
  const { body } = await postTokenRequest({
    tokenEndpoint,
    requestBody,
    outboundFetch: params.outboundFetch,
    refusal: (reason) =>
      `The workload identity provider at ${tokenEndpoint} refused to issue a Workload Authorization Grant for ${params.caller}: ${reason}. Its administrator must trust ${archestraMcpBranding.appName}'s SPIFFE issuer ${spiffeIssuer.issuer} for ${params.spiffeId}.`,
  });
  // RFC 8693 section 2.2.1: a grant is not an access token, so it comes as
  // token type N_A, and the issued type says what it is.
  if (
    !isRecord(body) ||
    typeof body.access_token !== "string" ||
    body.issued_token_type !== WORKLOAD_AUTHORIZATION_GRANT.TokenType ||
    body.token_type !== "N_A"
  )
    throw new Error(
      `The workload identity provider at ${tokenEndpoint} answered without a Workload Authorization Grant for ${params.caller}: it must return issued_token_type ${WORKLOAD_AUTHORIZATION_GRANT.TokenType} and token_type N_A.`,
    );
  return body.access_token;
}

/**
 * Presents the grant as an RFC 7523 JWT bearer grant, with no client
 * authentication: the grant is the credential.
 */
async function exchangeGrant(params: {
  tokenEndpoint: string;
  grant: string;
  resource: string;
  accessTokenScopes: string[] | undefined;
  outboundFetch: typeof fetch;
  /** Who was refused and where, for the error a model reads. */
  describe: () => string;
  /** Who signed the grant, for the authorization server to trust. */
  grantIssuer: string;
}): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const requestBody = new URLSearchParams({
    grant_type: OAUTH_GRANT_TYPE.JwtBearer,
    assertion: params.grant,
    resource: params.resource,
  });
  if (params.accessTokenScopes?.length)
    requestBody.set("scope", params.accessTokenScopes.join(" "));
  const { body } = await postTokenRequest({
    tokenEndpoint: params.tokenEndpoint,
    requestBody,
    outboundFetch: params.outboundFetch,
    refusal: (reason) =>
      `The authorization server refused the Workload Authorization Grant for ${params.describe()}: ${reason}. If it does not trust this organization's agents yet, its administrator must trust ${params.grantIssuer}.`,
  });
  if (
    !isRecord(body) ||
    typeof body.access_token !== "string" ||
    (typeof body.token_type === "string" &&
      body.token_type.toLowerCase() !== "bearer")
  )
    throw new Error(
      `The authorization server answered the Workload Authorization Grant for ${params.describe()} without a bearer access token.`,
    );
  return {
    accessToken: body.access_token,
    expiresInSeconds:
      typeof body.expires_in === "number" && body.expires_in > 0
        ? body.expires_in
        : DEFAULT_EXPIRES_IN_SECONDS,
  };
}

/**
 * Posts a form-encoded token request. A refusal becomes an error naming the
 * OAuth error and its description, worded by `refusal`.
 */
async function postTokenRequest(params: {
  tokenEndpoint: string;
  requestBody: URLSearchParams;
  outboundFetch: typeof fetch;
  refusal: (reason: string) => string;
}): Promise<{ body: unknown }> {
  const response = await params.outboundFetch(params.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.requestBody.toString(),
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return { body };
  const error =
    isRecord(body) && typeof body.error === "string" ? body.error : null;
  const description =
    isRecord(body) && typeof body.error_description === "string"
      ? body.error_description
      : null;
  logger.warn(
    {
      tokenEndpoint: params.tokenEndpoint,
      grantType: params.requestBody.get("grant_type"),
      status: response.status,
      error,
    },
    "[workload-grant] A token endpoint refused a workload authorization grant request",
  );
  throw new Error(
    params.refusal(
      [error ?? `HTTP ${response.status}`, description]
        .filter(Boolean)
        .join(": "),
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
