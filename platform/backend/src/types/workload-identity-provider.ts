// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

/*
 * A workload identity provider: an issuer whose signed tokens let workloads
 * and agents sign in without a stored secret. Federated credentials name one
 * to say which of its tokens sign in as a service account or OAuth client.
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
 * The issuer identifier, compared exactly with a token's `iss`. Its scheme is
 * checked against the key source when the provider is saved: only a provider
 * whose keys are pasted may name a host that the server could not fetch from.
 */
export const WorkloadIdentityProviderIssuerSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(isIssuerUrl, {
    message:
      "The issuer must be a URL without a query, fragment, or credentials",
  });

export const SelectWorkloadIdentityProviderSchema = createSelectSchema(
  schema.workloadIdentityProvidersTable,
  {
    keySource: WorkloadIdentityProviderKeySourceSchema,
    jwks: WorkloadIdentityProviderJwksSchema.nullable(),
  },
);
export type SelectWorkloadIdentityProvider = z.infer<
  typeof SelectWorkloadIdentityProviderSchema
>;

/** A service account or OAuth client with a federated credential naming it. */
export const WorkloadIdentityProviderTrusteeSchema = z.object({
  kind: z.enum(["serviceAccount", "oauthClient"]),
  id: z.string(),
  name: z.string(),
});

export const WorkloadIdentityProviderResponseSchema =
  SelectWorkloadIdentityProviderSchema.pick({
    id: true,
    name: true,
    issuer: true,
    keySource: true,
    jwksUrl: true,
    jwks: true,
    createdAt: true,
    updatedAt: true,
  }).extend({
    /** Who trusts it, each once however many credentials name it. */
    trustedBy: z.array(WorkloadIdentityProviderTrusteeSchema),
  });
export type WorkloadIdentityProviderResponse = z.infer<
  typeof WorkloadIdentityProviderResponseSchema
>;

const ProviderFieldsSchema = z
  .object({
    name: z.string().trim().min(1).max(256),
    issuer: WorkloadIdentityProviderIssuerSchema,
    keySource: WorkloadIdentityProviderKeySourceSchema,
    /** Required with `jwks_url`. */
    jwksUrl: z.string().trim().url().max(2048).nullable().optional(),
    /** Required with `inline_jwks`. */
    jwks: WorkloadIdentityProviderJwksSchema.nullable().optional(),
  })
  .strict();

export const CreateWorkloadIdentityProviderBodySchema = ProviderFieldsSchema;
export type CreateWorkloadIdentityProviderBody = z.infer<
  typeof CreateWorkloadIdentityProviderBodySchema
>;

export const UpdateWorkloadIdentityProviderBodySchema =
  ProviderFieldsSchema.partial().strict();
export type UpdateWorkloadIdentityProviderBody = z.infer<
  typeof UpdateWorkloadIdentityProviderBodySchema
>;

/**
 * What is wrong with a provider's key fields taken together, or null.
 * Checked on the whole provider, so an update is judged by what it leaves.
 */
export function workloadIdentityProviderFieldsIssue(fields: {
  keySource: WorkloadIdentityProviderKeySource;
  jwksUrl: string | null;
  jwks: WorkloadIdentityProviderJwks | null;
}): string | null {
  if (fields.keySource === "jwks_url" && !fields.jwksUrl)
    return "jwksUrl is required when the keys are read from a JWK Set URL";
  if (fields.keySource !== "jwks_url" && fields.jwksUrl)
    return "jwksUrl applies only when the keys are read from a JWK Set URL";
  if (fields.keySource === "inline_jwks" && !fields.jwks)
    return "jwks is required when the keys are pasted";
  if (fields.keySource !== "inline_jwks" && fields.jwks)
    return "jwks applies only when the keys are pasted";
  return null;
}

export const WorkloadIdentityProviderParamsSchema = z.object({
  id: z.string().uuid(),
});

// === Agents admitted through a federated credential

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

// === Internal helpers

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
