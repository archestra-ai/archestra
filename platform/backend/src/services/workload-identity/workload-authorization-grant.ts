// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHash } from "node:crypto";
import {
  MCP_GATEWAY_OAUTH_SCOPE,
  WORKLOAD_AUTHORIZATION_GRANT,
} from "@archestra/shared";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  type JSONWebKeySet,
  type JWTPayload,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import { CacheKey, cacheManager } from "@/cache-manager";
import { getMCPGatewayOauthPublicHostSchemes } from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { AgentModel } from "@/models";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientWorkloadIdentityProviderModel from "@/models/oauth-client-workload-identity-provider";
import { MCP_GATEWAY_PREFIX } from "@/routes/route-paths";
import { buildOAuthIssuer } from "@/services/identity-providers/enterprise-managed/authorization";
import { issueManagedOauthClientAccessToken } from "@/services/oauth-client-credentials";
import type { AuditOutcome } from "@/types/audit-log";
import {
  ALLOWED_ALGORITHMS,
  type FederationRequestContext,
  recordFederationAudit,
} from "./federated-token";
import {
  type IssuerKeySource,
  OidcIssuerKeysError,
  oidcIssuerKeys,
} from "./oidc-issuer-keys";

/** Clock skew allowed on `exp` and `iat`. */
const CLOCK_SKEW_SECONDS = 30;
/**
 * A grant valid for longer than this is refused: the draft asks for
 * short-lived assertions, and it bounds how long a used `jti` is remembered.
 */
const MAX_GRANT_LIFETIME_SECONDS = 60 * 60;
/** How long an access token may outlive the grant it was issued for. */
const ACCESS_TOKEN_GRACE_SECONDS = 5 * 60;
const MAX_NICKNAME_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 1024;
const MAX_JTI_LENGTH = 512;

type ProviderRow = Awaited<
  ReturnType<typeof OauthClientWorkloadIdentityProviderModel.findForIssuer>
>[number];

type GrantResult = {
  ok: boolean;
  statusCode: number;
  body: Record<string, unknown>;
};

/**
 * Whether a JWT bearer grant's assertion is a Workload Authorization Grant,
 * read from its `typ` header before anything else is decided: it sends the
 * request down this path or the ID-JAG one, never both.
 */
export function isWorkloadAuthorizationGrant(assertion: unknown): boolean {
  if (typeof assertion !== "string") return false;
  try {
    return (
      decodeProtectedHeader(assertion).typ ===
      WORKLOAD_AUTHORIZATION_GRANT.JwtType
    );
  } catch {
    return false;
  }
}

/**
 * Exchange a Workload Authorization Grant for an access token to one MCP
 * gateway (draft-carleton-workload-authz-grant).
 *
 * The request carries no client: the grant is matched against the Workload
 * Identity Providers trusted by the organization that owns the gateway named
 * in `resource`, and must match exactly one. Its signature is then verified
 * with that provider's keys only. The token it gets is the provider's OAuth
 * client's, limited to the `mcp` scope and to that one gateway, so an agent
 * never gets more than the administrator gave the client. No refresh token is
 * issued. Every outcome for a matched provider is audited; the grant never is.
 */
export async function exchangeWorkloadAuthorizationGrant(params: {
  assertion: string;
  resource: string | undefined;
  /** The token request's `scope` parameter, if it sent one. */
  scope: string | undefined;
  request: FederationRequestContext | null;
}): Promise<GrantResult> {
  if (!enterpriseTier.isCoreActive())
    return refuse(
      "invalid_grant",
      "Workload Authorization Grants need workload identity federation, an enterprise feature. The administrator of this authorization server must enable it.",
    );

  const unverified = readUnverifiedGrant(params.assertion);
  if (!unverified) return refuse("invalid_grant", MALFORMED_MESSAGE);

  if (!params.resource)
    return refuse(
      "invalid_target",
      "resource is required: name the MCP gateway URL the token is for.",
    );
  const gateway = await resolveGatewayResource(params.resource);
  if (!gateway)
    return refuse(
      "invalid_target",
      "resource is not the URL of an MCP gateway of this deployment. Use the resource value from the gateway's protected resource metadata.",
    );

  const providers = (
    await OauthClientWorkloadIdentityProviderModel.findForIssuer({
      organizationId: gateway.organizationId,
      issuer: unverified.issuer,
    })
  ).filter(
    (provider) =>
      !provider.claimName ||
      unverified.payload[provider.claimName] === provider.claimValue,
  );
  // Zero: nobody trusts this issuer for the gateway. More than one cannot be
  // saved, and is refused rather than resolved by picking one.
  if (providers.length !== 1) {
    logger.info(
      {
        issuer: unverified.issuer,
        gatewayId: gateway.id,
        matches: providers.length,
      },
      "[workload-identity] Refused a workload authorization grant no provider matches",
    );
    return refuse("invalid_grant", UNTRUSTED_MESSAGE);
  }
  const provider = providers[0];

  const client = await ManagedOauthClientModel.findById({
    id: provider.oauthClientId,
    organizationId: provider.organizationId,
  });
  if (!client || client.grantType !== "client_credentials")
    return refuse("invalid_grant", UNTRUSTED_MESSAGE);

  const audit = (entry: {
    outcome: AuditOutcome;
    details: Record<string, unknown>;
  }) =>
    recordFederationAudit({
      kind: "oauthClient",
      account: {
        id: client.id,
        name: client.name,
        organizationId: client.organizationId,
      },
      request: params.request,
      statusCode: entry.outcome === "success" ? 200 : 400,
      outcome: entry.outcome,
      details: {
        grant: "workload_authorization_grant",
        workloadIdentityProviderId: provider.id,
        workloadIdentityProviderName: provider.name,
        issuer: unverified.issuer,
        gatewayId: gateway.id,
        ...entry.details,
      },
    });

  const verified = await verifyGrant({ assertion: params.assertion, provider });
  if (!verified.ok) {
    await audit({ outcome: "failure", details: { reason: verified.reason } });
    return refuse("invalid_grant", verified.message);
  }
  const { claims } = verified;
  const evidence = { subject: claims.sub };

  if (!(await claimGrantId({ issuer: provider.issuer, claims }))) {
    await audit({
      outcome: "denied",
      details: { reason: "grant_replayed", ...evidence },
    });
    return refuse(
      "invalid_grant",
      "This grant was already used. The platform must issue a new one for each token request.",
    );
  }

  if (client.disabled) {
    await audit({
      outcome: "denied",
      details: { reason: "oauth_client_disabled", ...evidence },
    });
    return refuse("invalid_grant", UNTRUSTED_MESSAGE);
  }
  if (!client.allowedGatewayIds.includes(gateway.id)) {
    await audit({
      outcome: "denied",
      details: { reason: "gateway_not_allowed", ...evidence },
    });
    return refuse(
      "invalid_target",
      "Agents of this workload identity provider are not allowed on this MCP gateway. The administrator of this authorization server must allow the gateway.",
    );
  }

  // A scope claim that is not a string asserts nothing this server reads.
  const assertedScopes =
    claims.scope === undefined
      ? null
      : typeof claims.scope === "string"
        ? claims.scope.split(" ").filter(Boolean)
        : [];
  if (
    (assertedScopes && !assertedScopes.includes(MCP_GATEWAY_OAUTH_SCOPE)) ||
    !client.scopes.includes(MCP_GATEWAY_OAUTH_SCOPE)
  ) {
    await audit({
      outcome: "denied",
      details: { reason: "scope_not_allowed", ...evidence },
    });
    return refuse(
      "invalid_scope",
      assertedScopes && !assertedScopes.includes(MCP_GATEWAY_OAUTH_SCOPE)
        ? `This grant yields only the ${MCP_GATEWAY_OAUTH_SCOPE} scope. The platform must include it in the grant's scope claim, or leave the claim out.`
        : `Agents of this workload identity provider are not allowed the ${MCP_GATEWAY_OAUTH_SCOPE} scope. The administrator of this authorization server must grant it.`,
    );
  }
  // A requested scope can only narrow the token (WAG section 5.1). This
  // server issues `mcp` alone, which the grant was just checked to assert.
  const beyondGrant = (params.scope?.split(" ") ?? []).filter(
    (scope) => scope && scope !== MCP_GATEWAY_OAUTH_SCOPE,
  );
  if (beyondGrant.length > 0) {
    await audit({
      outcome: "denied",
      details: {
        reason: "scope_not_allowed",
        requestedScopes: beyondGrant,
        ...evidence,
      },
    });
    return refuse(
      "invalid_scope",
      `This grant yields only the ${MCP_GATEWAY_OAUTH_SCOPE} scope, not ${beyondGrant.join(" ")}. Request ${MCP_GATEWAY_OAUTH_SCOPE}, or leave scope out.`,
    );
  }

  const recorded = await OauthClientWorkloadIdentityProviderModel.recordAgent({
    provider,
    subject: claims.sub,
    nickname:
      typeof claims.nickname === "string"
        ? claims.nickname.slice(0, MAX_NICKNAME_LENGTH)
        : null,
  });
  if (recorded === "trust_changed") {
    await audit({
      outcome: "denied",
      details: { reason: "provider_changed", ...evidence },
    });
    return refuse("invalid_grant", UNTRUSTED_MESSAGE);
  }
  if (recorded === "limit_reached") {
    await audit({
      outcome: "denied",
      details: { reason: "agent_limit_reached", ...evidence },
    });
    return refuse(
      "invalid_grant",
      "This workload identity provider has introduced as many agents as it is allowed. The administrator of this authorization server must raise the limit or remove agents.",
    );
  }
  const workloadAgentId = recorded;

  const issued = await issueManagedOauthClientAccessToken({
    scope: MCP_GATEWAY_OAUTH_SCOPE,
    workloadGrant: {
      client,
      workloadAgentId,
      boundGatewayId: gateway.id,
      maxLifetimeSeconds: Math.max(
        claims.exp - Math.floor(Date.now() / 1000) + ACCESS_TOKEN_GRACE_SECONDS,
        1,
      ),
    },
  });
  if (!issued.ok) {
    await audit({
      outcome: "failure",
      details: { reason: "token_not_issued", ...evidence },
    });
    return issued;
  }

  await OauthClientWorkloadIdentityProviderModel.markUsed(provider.id);
  await audit({
    outcome: "success",
    details: { workloadAgentId, ...evidence },
  });
  logger.info(
    {
      organizationId: client.organizationId,
      oauthClientId: client.id,
      workloadIdentityProviderId: provider.id,
      workloadAgentId,
      gatewayId: gateway.id,
      issuer: unverified.issuer,
      subject: claims.sub,
    },
    "[workload-identity] Exchanged a workload authorization grant",
  );
  return issued;
}

/**
 * The gateway a `resource` value names, or null.
 *
 * Only origins the operator configured are accepted (ARCHESTRA_FRONTEND_URL,
 * ARCHESTRA_API_BASE_URL): never one that merely appeared in a request's Host
 * header. The value must be exactly a gateway URL on such an origin, by id or
 * slug, resolved the way the gateway route resolves it, so a token is never
 * issued for a gateway other than the one the URL reaches.
 */
async function resolveGatewayResource(
  resource: string,
): Promise<{ id: string; organizationId: string } | null> {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }
  const scheme = getMCPGatewayOauthPublicHostSchemes().get(
    url.host.toLowerCase(),
  );
  if (!scheme || url.protocol !== `${scheme}:`) return null;
  const prefix = `${MCP_GATEWAY_PREFIX}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const segment = url.pathname.slice(prefix.length);
  // One path segment and nothing else: no query, fragment, credentials,
  // trailing slash or encoded detour. Rebuilding the URL from its parts and
  // comparing catches every form of extra.
  if (
    !/^[A-Za-z0-9._~-]+$/.test(segment) ||
    resource !== `${url.origin}${prefix}${segment}`
  )
    return null;
  const gatewayId = await AgentModel.resolveIdFromIdOrSlug(segment);
  if (!gatewayId) return null;
  const gateway = await AgentModel.findById(gatewayId);
  return gateway
    ? { id: gateway.id, organizationId: gateway.organizationId }
    : null;
}

// === Internal helpers

type VerifiedGrantClaims = JWTPayload & {
  sub: string;
  exp: number;
  iat: number;
  jti: string;
};

/**
 * The one answer for a grant that no provider vouches for, whatever the
 * reason, so a caller cannot map out which issuers an organization trusts
 * beyond "not this one". The audit log records the actual reason.
 */
// Also what a caller reads until the grant's signature is verified: a forged
// grant must not learn which issuers a gateway trusts. The audit log has the
// reason.
const UNTRUSTED_MESSAGE =
  "The grant's issuer is not a workload identity provider trusted for this MCP gateway. The administrator of this authorization server must add it.";
const MALFORMED_MESSAGE = `The assertion is not a Workload Authorization Grant this server can read: a JWT of type ${WORKLOAD_AUTHORIZATION_GRANT.JwtType} signed with ${ALLOWED_ALGORITHMS.join(" or ")}. The platform must issue a valid grant.`;
const INVALID_MESSAGE =
  "The grant failed verification. The platform must issue a valid grant.";

function refuse(
  error: "invalid_grant" | "invalid_scope" | "invalid_target",
  description: string,
): GrantResult {
  return {
    ok: false,
    statusCode: 400,
    body: { error, error_description: description },
  };
}

/** The grant's issuer and claims, read before any verification. */
function readUnverifiedGrant(
  assertion: string,
): { issuer: string; payload: JWTPayload } | null {
  try {
    const header = decodeProtectedHeader(assertion);
    const payload = decodeJwt(assertion);
    if (
      header.typ !== WORKLOAD_AUTHORIZATION_GRANT.JwtType ||
      typeof header.alg !== "string" ||
      !ALLOWED_ALGORITHMS.includes(header.alg) ||
      typeof payload.iss !== "string"
    )
      return null;
    return { issuer: payload.iss, payload };
  } catch {
    return null;
  }
}

async function verifyGrant(params: {
  assertion: string;
  provider: ProviderRow;
}): Promise<
  | { ok: true; claims: VerifiedGrantClaims }
  | { ok: false; reason: string; message: string }
> {
  const { provider } = params;
  const issuer = buildOAuthIssuer();
  const attempt = async (refresh: boolean) =>
    jwtVerify(
      params.assertion,
      createLocalJWKSet(await providerKeys(provider, refresh)),
      {
        algorithms: ALLOWED_ALGORITHMS,
        typ: WORKLOAD_AUTHORIZATION_GRANT.JwtType,
        issuer: provider.issuer,
        // The issuer identifier, also in the trailing-slash form it was once
        // advertised with. Never the token endpoint URL: that is advertised
        // per request origin, and the grant must not depend on one.
        audience: [issuer, `${issuer}/`],
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["exp", "iat", "sub", "aud", "jti"],
      },
    );

  let payload: JWTPayload;
  try {
    try {
      ({ payload } = await attempt(false));
    } catch (error) {
      // A key we have not seen: the provider may have rotated since we
      // cached. Pasted keys have nothing to refresh.
      if (
        !(error instanceof joseErrors.JWKSNoMatchingKey) ||
        provider.keySource === "inline_jwks"
      )
        throw error;
      ({ payload } = await attempt(true));
    }
  } catch (error) {
    if (error instanceof OidcIssuerKeysError)
      return {
        ok: false,
        reason: `issuer_keys_unavailable: ${error.reason}`,
        message: UNTRUSTED_MESSAGE,
      };
    if (error instanceof joseErrors.JOSEError)
      return {
        ok: false,
        reason: error.code,
        message:
          error instanceof joseErrors.JWTExpired
            ? "The grant has expired. The platform must issue a new one."
            : error instanceof joseErrors.JWSSignatureVerificationFailed ||
                error instanceof joseErrors.JWKSNoMatchingKey
              ? UNTRUSTED_MESSAGE
              : INVALID_MESSAGE,
      };
    throw error;
  }

  const now = Math.floor(Date.now() / 1000);
  const { exp, iat, sub, jti } = payload;
  if (
    typeof exp !== "number" ||
    typeof iat !== "number" ||
    typeof sub !== "string" ||
    typeof jti !== "string" ||
    sub.length === 0 ||
    sub.length > MAX_SUBJECT_LENGTH ||
    jti.length === 0 ||
    jti.length > MAX_JTI_LENGTH
  )
    return { ok: false, reason: "claims_malformed", message: INVALID_MESSAGE };
  if (iat > now + CLOCK_SKEW_SECONDS)
    return {
      ok: false,
      reason: "issued_in_the_future",
      message:
        "The grant is issued in the future. The platform must check its clock.",
    };
  if (exp - iat > MAX_GRANT_LIFETIME_SECONDS)
    return {
      ok: false,
      reason: "lifetime_too_long",
      message: `The grant is valid for more than ${MAX_GRANT_LIFETIME_SECONDS / 60} minutes. The platform must issue short-lived grants.`,
    };
  return { ok: true, claims: { ...payload, exp, iat, sub, jti } };
}

/** The provider's keys, from the one place the provider names. */
async function providerKeys(
  provider: ProviderRow,
  refresh: boolean,
): Promise<JSONWebKeySet> {
  if (provider.keySource === "inline_jwks") {
    if (!provider.jwks)
      throw new Error("A provider with pasted keys has no keys stored");
    return provider.jwks as JSONWebKeySet;
  }
  let source: IssuerKeySource;
  if (provider.keySource === "jwks_url") {
    if (!provider.jwksUrl)
      throw new Error("A provider with a JWK Set URL has no URL stored");
    source = { kind: "jwks_url", url: provider.jwksUrl };
  } else {
    source = { kind: "issuer_metadata", issuer: provider.issuer };
  }
  return oidcIssuerKeys.getKeySetFrom(source, { refresh });
}

/**
 * Record the grant's `jti` for as long as the grant can still pass
 * verification; false when it is already there. Scoped to the provider: a
 * `jti` means something only within its issuer. The entry outlives `exp` by
 * the clock skew on both sides, with no shorter cap, so a grant cannot be
 * replayed in the window after the entry would otherwise have gone.
 */
async function claimGrantId(params: {
  issuer: string;
  claims: VerifiedGrantClaims;
}): Promise<boolean> {
  // By issuer, not by provider: a grant is spent for every organization and
  // provider that trusts its issuer.
  const digest = createHash("sha256")
    .update(`${params.issuer}\n${params.claims.jti}`)
    .digest("hex");
  const key = `${CacheKey.WorkloadAuthorizationGrantJti}-${digest}` as const;
  const ttl =
    Math.max(params.claims.exp * 1000 - Date.now(), 0) +
    2 * CLOCK_SKEW_SECONDS * 1000;
  return cacheManager.withLock(key, async (cache) => {
    if (await cache.get<boolean>(key)) return false;
    await cache.set(key, true, ttl);
    return true;
  });
}
