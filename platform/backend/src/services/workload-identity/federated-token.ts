// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  type JSONWebKeySet,
  type JWTPayload,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import { ApiError } from "@/types";
import type { AuditOutcome } from "@/types/audit-log";
import type { FederatedCredentialClaimConditions } from "@/types/service-account-federated-credential";
import type { SelectWorkloadIdentityProvider } from "@/types/workload-identity-provider";
import { isPrivateOrLoopbackHostname } from "@/utils/network";
import {
  type IssuerKeySource,
  OidcIssuerKeysError,
  oidcIssuerKeys,
} from "./oidc-issuer-keys";

/*
 * The checks every workload OIDC token passes before it acts as a service
 * account, whether it is traded at the token exchange or sent as a bearer
 * token: signature, lifetime, and a federated credential that matches it.
 */

/** Where an audited federation attempt came from; null fields are unknown. */
export type FederationRequestContext = {
  method: string | null;
  path: string | null;
  route: string | null;
  requestId: string | null;
  sourceIp: string | null;
  userAgent: string | null;
};

export type VerifiedClaims = JWTPayload & {
  sub: string;
  exp: number;
  iat: number;
};

export const ALLOWED_ALGORITHMS = ["RS256", "ES256"];

/**
 * The part of a federated credential a token is matched against, whatever it
 * belongs to (a service account or an OAuth client). The issuer is matched
 * first, when the candidates are read.
 */
export type FederatedTrustPolicy = {
  audience: string | null;
  subject: string | null;
  claimConditions: FederatedCredentialClaimConditions;
};

/**
 * The server fetches the issuer's discovery document and keys, so an issuer
 * on a private or loopback address is refused when a provider is made for it
 * as well as at fetch time.
 */
export function assertPublicIssuer(issuer: string): void {
  if (isPrivateOrLoopbackHostname(new URL(issuer).hostname))
    throw new ApiError(
      400,
      "The issuer must be publicly reachable: private and loopback addresses are refused",
    );
}

/** The token's algorithm and issuer, read before any verification. */
export function readUnverified(
  token: string,
): { alg: string; issuer: string } | null {
  try {
    const header = decodeProtectedHeader(token);
    const payload = decodeJwt(token);
    if (typeof header.alg !== "string" || typeof payload.iss !== "string")
      return null;
    return { alg: header.alg, issuer: payload.iss };
  } catch {
    return null;
  }
}

/** Verify a workload's token with the keys of the provider it names. */
export async function verifyIssuerToken(params: {
  token: string;
  provider: SelectWorkloadIdentityProvider;
}): Promise<
  | { ok: true; claims: VerifiedClaims }
  | { ok: false; reason: string; message: string }
> {
  const { provider } = params;
  const attempt = async (refresh: boolean) => {
    const keys = await providerKeySet(provider, refresh);
    return jwtVerify(params.token, createLocalJWKSet(keys), {
      algorithms: ALLOWED_ALGORITHMS,
      issuer: provider.issuer,
      clockTolerance: CLOCK_SKEW_SECONDS,
      requiredClaims: ["exp", "iat", "sub", "aud"],
    });
  };

  let payload: JWTPayload;
  try {
    try {
      ({ payload } = await attempt(false));
    } catch (error) {
      // A key we have not seen: the issuer may have rotated since we cached.
      // Pasted keys have nothing to refresh.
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
        message: "The issuer's signing keys could not be read. Try again.",
      };
    if (error instanceof joseErrors.JOSEError)
      return {
        ok: false,
        reason: error.code,
        message:
          error instanceof joseErrors.JWTExpired
            ? "subject_token has expired. Request a new one."
            : "subject_token failed verification.",
      };
    throw error;
  }

  const now = Math.floor(Date.now() / 1000);
  const { exp, iat, sub } = payload;
  if (
    typeof exp !== "number" ||
    typeof iat !== "number" ||
    typeof sub !== "string"
  )
    return {
      ok: false,
      reason: "claims_malformed",
      message: "subject_token failed verification.",
    };
  if (iat > now + CLOCK_SKEW_SECONDS)
    return {
      ok: false,
      reason: "issued_in_the_future",
      message: "subject_token is issued in the future.",
    };
  if (exp - iat > MAX_TOKEN_LIFETIME_SECONDS)
    return {
      ok: false,
      reason: "lifetime_too_long",
      message: `subject_token is valid for more than ${MAX_TOKEN_LIFETIME_SECONDS / 3600} hours. Use a short-lived token.`,
    };
  return { ok: true, claims: { ...payload, exp, iat, sub } };
}

/** A provider's keys, from the one place the provider names. */
export async function providerKeySet(
  provider: SelectWorkloadIdentityProvider,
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

export function toAudienceList(aud: JWTPayload["aud"]): string[] {
  if (typeof aud === "string") return [aud];
  if (Array.isArray(aud)) return aud.filter((v) => typeof v === "string");
  return [];
}

export function mismatchReason(params: {
  credential: FederatedTrustPolicy;
  claims: VerifiedClaims;
  audiences: string[];
}): string | null {
  const { credential, claims, audiences } = params;
  if (!credential.audience || !audiences.includes(credential.audience))
    return "audience_mismatch";
  if (claims.sub !== credential.subject) return "subject_mismatch";
  const claim = unmetClaimCondition(credential.claimConditions, claims);
  return claim === null ? null : `claim_mismatch:${claim}`;
}

/** The first claim condition a token's claims do not meet, or null. */
export function unmetClaimCondition(
  conditions: FederatedCredentialClaimConditions,
  claims: JWTPayload,
): string | null {
  for (const [claim, expected] of Object.entries(conditions)) {
    const actual = claims[claim];
    if (!isScalar(actual) || String(actual) !== expected) return claim;
  }
  return null;
}

/** The token's values for the claims any of the credentials constrain. */
export function pickConditionClaims(
  claims: JWTPayload,
  credentials: FederatedTrustPolicy[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const credential of credentials) {
    for (const claim of Object.keys(credential.claimConditions)) {
      const value = claims[claim];
      if (isScalar(value)) picked[claim] = value;
    }
  }
  return picked;
}

export async function recordFederationAudit(params: {
  /** What the token signs in as; defaults to a service account. */
  kind?: "serviceAccount" | "oauthClient";
  account: { id: string; name: string; organizationId: string };
  request: FederationRequestContext | null;
  outcome: AuditOutcome;
  statusCode: number;
  details: Record<string, unknown>;
}): Promise<boolean> {
  const { account } = params;
  const kind = params.kind ?? "serviceAccount";
  const request = params.request ?? NO_REQUEST;
  try {
    await AuditLogModel.create({
      organizationId: account.organizationId,
      actorId: null,
      // An OAuth client is no principal of its own in the audit log; its
      // name says which client authenticated.
      actorType: kind === "serviceAccount" ? "service_account" : "system",
      actorName: account.name,
      actorEmail: null,
      action:
        kind === "serviceAccount"
          ? "serviceAccount.token_exchanged"
          : "oauthClient.token_exchanged",
      outcome: params.outcome,
      resourceType: kind,
      resourceId: account.id,
      resourceName: account.name,
      before: null,
      after: params.details,
      httpMethod: request.method,
      httpPath: request.path,
      httpRoute: request.route,
      httpStatus: params.statusCode,
      requestId: request.requestId,
      sourceIp: request.sourceIp,
      userAgent: request.userAgent,
      occurredAt: new Date(),
    });
    return true;
  } catch (err) {
    // A failed audit write must not decide the exchange; it is logged so it
    // can be noticed.
    logger.error(
      { err, kind, id: account.id, outcome: params.outcome },
      "[workload-identity] Failed to write the token exchange audit row",
    );
    return false;
  }
}

// === Internal helpers

/** Clock skew allowed on exp, nbf and iat. */
const CLOCK_SKEW_SECONDS = 30;
/**
 * A token valid for longer than this is refused outright, whatever its
 * remaining time: a long-lived OIDC token is a standing credential, the thing
 * federation exists to remove. GCP's STS draws the same line.
 */
const MAX_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

const NO_REQUEST: FederationRequestContext = {
  method: null,
  path: null,
  route: null,
  requestId: null,
  sourceIp: null,
  userAgent: null,
};
