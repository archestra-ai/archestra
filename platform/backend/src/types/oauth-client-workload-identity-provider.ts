// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

/*
 * Workload Authorization Grant (draft-carleton-workload-authz-grant): a
 * platform's Workload Identity Provider signs a JWT that names one of its
 * agents, and the agent presents it at the token endpoint as an RFC 7523 JWT
 * authorization grant, with no client of its own.
 */

/** Where a provider's signing keys are read from. */
export const WorkloadIdentityProviderKeySourceSchema = z.enum([
  // The issuer's OIDC discovery or RFC 8414 metadata names its `jwks_uri`.
  "issuer_metadata",
  // A JWK Set URL the administrator entered.
  "jwks_url",
  // A JWK Set the administrator pasted; nothing is fetched.
  "inline_jwks",
]);
export type WorkloadIdentityProviderKeySource = z.infer<
  typeof WorkloadIdentityProviderKeySourceSchema
>;

const MAX_INLINE_KEYS = 20;
/** Members that only a private or symmetric JWK carries (RFC 7518). */
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];

const PublicJwkSchema = z
  .record(z.string(), z.unknown())
  .refine((jwk) => jwk.kty === "RSA" || jwk.kty === "EC", {
    message: "Each key must be an RSA or EC public key",
  })
  .refine((jwk) => PRIVATE_JWK_MEMBERS.every((member) => !(member in jwk)), {
    message: "Paste public keys only: a key carries private key material",
  });

/** A JWK Set of public signing keys (RFC 7517). */
export const WorkloadIdentityProviderJwksSchema = z
  .object({ keys: z.array(PublicJwkSchema).min(1).max(MAX_INLINE_KEYS) })
  .strict();
export type WorkloadIdentityProviderJwks = z.infer<
  typeof WorkloadIdentityProviderJwksSchema
>;

/**
 * The issuer identifier, compared exactly with a grant's `iss`. Its scheme is
 * checked against the key source when the provider is saved: only a provider
 * whose keys are pasted may name a host that the server could not fetch from.
 */
const IssuerSchema = z.string().trim().max(2048).refine(isIssuerUrl, {
  message: "The issuer must be a URL without a query, fragment, or credentials",
});

const ClaimNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_.:-]{1,128}$/,
    "Claim names use letters, digits, and _ . : -",
  )
  .refine((claim) => !RESERVED_CLAIMS.has(claim), {
    message:
      "iss, aud, sub, exp, nbf, iat, jti, scope and nickname cannot be the claim",
  });

export const SelectOauthClientWorkloadIdentityProviderSchema =
  createSelectSchema(schema.oauthClientWorkloadIdentityProvidersTable, {
    keySource: WorkloadIdentityProviderKeySourceSchema,
    jwks: WorkloadIdentityProviderJwksSchema.nullable(),
  });
export type SelectOauthClientWorkloadIdentityProvider = z.infer<
  typeof SelectOauthClientWorkloadIdentityProviderSchema
>;

export const OauthClientWorkloadIdentityProviderResponseSchema =
  SelectOauthClientWorkloadIdentityProviderSchema.pick({
    id: true,
    oauthClientId: true,
    name: true,
    issuer: true,
    keySource: true,
    jwksUrl: true,
    jwks: true,
    maxAgents: true,
    lastUsedAt: true,
    createdAt: true,
    updatedAt: true,
  }).extend({
    /** The claim that tells this provider apart on a shared issuer. */
    claimName: z.string().nullable(),
    claimValue: z.string().nullable(),
    /** Agents that have exchanged a grant through this provider. */
    agentCount: z.number().int().nonnegative(),
  });
export type OauthClientWorkloadIdentityProviderResponse = z.infer<
  typeof OauthClientWorkloadIdentityProviderResponseSchema
>;

const ProviderFieldsSchema = z
  .object({
    name: z.string().trim().min(1).max(256),
    issuer: IssuerSchema,
    keySource: WorkloadIdentityProviderKeySourceSchema,
    /** Required with `jwks_url`. */
    jwksUrl: z.string().trim().url().max(2048).nullable().optional(),
    /** Required with `inline_jwks`. */
    jwks: WorkloadIdentityProviderJwksSchema.nullable().optional(),
    /**
     * For an issuer several customers share: a grant must carry this claim
     * with exactly this value. Set both or neither.
     */
    claimName: ClaimNameSchema.nullable().optional(),
    claimValue: z.string().min(1).max(1024).nullable().optional(),
    /** Most agents this provider may introduce. */
    maxAgents: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

export const CreateOauthClientWorkloadIdentityProviderBodySchema =
  ProviderFieldsSchema;
export type CreateOauthClientWorkloadIdentityProviderBody = z.infer<
  typeof CreateOauthClientWorkloadIdentityProviderBodySchema
>;

export const UpdateOauthClientWorkloadIdentityProviderBodySchema =
  ProviderFieldsSchema.partial().strict();
export type UpdateOauthClientWorkloadIdentityProviderBody = z.infer<
  typeof UpdateOauthClientWorkloadIdentityProviderBodySchema
>;

/**
 * What is wrong with a provider's fields taken together, or null. Checked on
 * the whole provider, so an update is judged by what it leaves behind.
 */
export function workloadIdentityProviderFieldsIssue(fields: {
  keySource: WorkloadIdentityProviderKeySource;
  jwksUrl: string | null;
  jwks: WorkloadIdentityProviderJwks | null;
  claimName: string | null;
  claimValue: string | null;
}): string | null {
  if (fields.keySource === "jwks_url" && !fields.jwksUrl)
    return "jwksUrl is required when the keys are read from a JWK Set URL";
  if (fields.keySource !== "jwks_url" && fields.jwksUrl)
    return "jwksUrl applies only when the keys are read from a JWK Set URL";
  if (fields.keySource === "inline_jwks" && !fields.jwks)
    return "jwks is required when the keys are pasted";
  if (fields.keySource !== "inline_jwks" && fields.jwks)
    return "jwks applies only when the keys are pasted";
  if (Boolean(fields.claimName) !== Boolean(fields.claimValue))
    return "Set both claimName and claimValue, or neither";
  return null;
}

export const OauthClientWorkloadIdentityProviderParamsSchema = z.object({
  id: z.string(),
  providerId: z.string().uuid(),
});

export const OauthClientWorkloadAgentResponseSchema = createSelectSchema(
  schema.oauthClientWorkloadAgentsTable,
).pick({
  id: true,
  subject: true,
  nickname: true,
  firstSeenAt: true,
  lastSeenAt: true,
});
export type OauthClientWorkloadAgentResponse = z.infer<
  typeof OauthClientWorkloadAgentResponseSchema
>;

export const OauthClientWorkloadAgentParamsSchema =
  OauthClientWorkloadIdentityProviderParamsSchema.extend({
    agentId: z.string().uuid(),
  });

// === Internal helpers

/**
 * Claims a provider cannot be told apart by: the registered claims are
 * checked for every grant, and `scope` and `nickname` have their own meaning.
 */
const RESERVED_CLAIMS = new Set([
  "iss",
  "aud",
  "sub",
  "exp",
  "nbf",
  "iat",
  "jti",
  "scope",
  "nickname",
]);

function isIssuerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    // `new URL` accepts "https://host?" with an empty search; the raw string
    // must not carry one either, or it would never equal a grant's `iss`.
    !value.includes("?") &&
    !value.includes("#")
  );
}
