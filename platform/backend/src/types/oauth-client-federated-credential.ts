// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import {
  FederatedCredentialClaimConditionsSchema,
  FederatedCredentialProviderFieldsSchema,
  namesOneProvider,
} from "./service-account-federated-credential";

/*
 * An OAuth client's federated credentials take a service account's fields
 * and validation, and may instead admit any agent their provider vouches for
 * with a Workload Authorization Grant.
 */

/**
 * Who a credential admits: one workload, whose token's `sub` and `aud` must
 * equal the credential's, or any agent the provider vouches for with a
 * Workload Authorization Grant, recorded as it signs in.
 */
export const OauthClientFederatedCredentialAdmitsSchema = z.enum([
  "subject",
  "any_agent",
]);
export type OauthClientFederatedCredentialAdmits = z.infer<
  typeof OauthClientFederatedCredentialAdmitsSchema
>;

export const SelectOauthClientFederatedCredentialSchema = createSelectSchema(
  schema.oauthClientFederatedCredentialsTable,
  {
    claimConditions: FederatedCredentialClaimConditionsSchema,
    admits: OauthClientFederatedCredentialAdmitsSchema,
  },
);
export type SelectOauthClientFederatedCredential = z.infer<
  typeof SelectOauthClientFederatedCredentialSchema
>;

export const OauthClientFederatedCredentialResponseSchema =
  SelectOauthClientFederatedCredentialSchema.pick({
    id: true,
    oauthClientId: true,
    name: true,
    providerId: true,
    admits: true,
    audience: true,
    subject: true,
    claimConditions: true,
    maxAgents: true,
    lastUsedAt: true,
    createdAt: true,
    updatedAt: true,
  }).extend({
    /** The provider's issuer, the `iss` a token must carry. */
    issuer: z.string(),
    /** Agents admitted so far; always 0 for one workload. */
    agentCount: z.number().int().nonnegative(),
  });
export type OauthClientFederatedCredentialResponse = z.infer<
  typeof OauthClientFederatedCredentialResponseSchema
>;

const OauthClientFederatedCredentialFieldsSchema =
  FederatedCredentialProviderFieldsSchema.extend({
    name: z.string().trim().min(1).max(256),
    /** Defaults to `subject` on create. */
    admits: OauthClientFederatedCredentialAdmitsSchema.optional(),
    /** Required for one workload. */
    audience: z.string().trim().min(1).max(1024).nullable().optional(),
    /** Required for one workload. */
    subject: z.string().trim().min(1).max(1024).nullable().optional(),
    claimConditions: FederatedCredentialClaimConditionsSchema.optional(),
    /** For any agent: most agents it may admit, 1000 when left out. */
    maxAgents: z.number().int().min(1).max(100_000).nullable().optional(),
  }).strict();

export const CreateOauthClientFederatedCredentialBodySchema =
  OauthClientFederatedCredentialFieldsSchema.refine(namesOneProvider, {
    message: "Send providerId or issuer",
  });
export type CreateOauthClientFederatedCredentialBody = z.infer<
  typeof CreateOauthClientFederatedCredentialBodySchema
>;

export const UpdateOauthClientFederatedCredentialBodySchema =
  OauthClientFederatedCredentialFieldsSchema.partial()
    .strict()
    .refine((body) => !(body.providerId && body.issuer), {
      message: "Send providerId or issuer, not both",
    });
export type UpdateOauthClientFederatedCredentialBody = z.infer<
  typeof UpdateOauthClientFederatedCredentialBodySchema
>;

/**
 * What is wrong with a credential's fields taken together, or null. Checked
 * on the whole credential, so an update is judged by what it leaves.
 */
export function oauthClientFederatedCredentialFieldsIssue(fields: {
  admits: OauthClientFederatedCredentialAdmits;
  audience: string | null;
  subject: string | null;
  maxAgents: number | null;
}): string | null {
  if (fields.admits === "subject") {
    if (!fields.audience || !fields.subject)
      return "audience and subject are required when the credential admits one workload";
    if (fields.maxAgents !== null)
      return "maxAgents applies only when the credential admits any agent";
    return null;
  }
  if (fields.audience || fields.subject)
    return "audience and subject apply only when the credential admits one workload";
  if (fields.maxAgents === null)
    return "maxAgents is required when the credential admits any agent";
  return null;
}

/** The agent limit when a credential that admits any agent sets none. */
export const DEFAULT_MAX_WORKLOAD_AGENTS = 1000;

export const OauthClientFederatedCredentialParamsSchema = z.object({
  id: z.string(),
  credentialId: z.string().uuid(),
});

export const OauthClientWorkloadAgentParamsSchema =
  OauthClientFederatedCredentialParamsSchema.extend({
    agentId: z.string().uuid(),
  });

/** RFC 7523: a JWT presented as the client's authentication. */
export const JWT_BEARER_CLIENT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
