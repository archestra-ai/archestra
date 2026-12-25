import { OAuthClientScopeSchema } from "@archestra/shared/oauth";
import { z } from "zod";
import {
  LlmOauthClientGrantTypeSchema,
  LlmOauthClientProviderKeySchema,
  LlmOauthClientSchema,
} from "./llm-oauth-client";

export const MANAGED_OAUTH_CLIENT_METADATA_TYPE = "managed_oauth_client";

/**
 * Which trace the spans of an A2A run started by this client belong to:
 * - `session`: the trace of the run's session, as for every other caller.
 * - `caller`: the trace the client names in its request's `traceparent`
 *   header. A request without a valid one is traced by session.
 */
export const A2aTraceModeSchema = z.enum(["session", "caller"]);
export type A2aTraceMode = z.infer<typeof A2aTraceModeSchema>;
/** Legacy registrations keep their identifiers and configuration on upgrade. */
export const ManagedOauthClientMetadataSchema = z.object({
  type: z.enum([
    MANAGED_OAUTH_CLIENT_METADATA_TYPE,
    "mcp_oauth_client",
    "llm_oauth_client",
  ]),
  organizationId: z.string(),
  grantType: LlmOauthClientGrantTypeSchema.default("client_credentials"),
  authorId: z.string().nullable().default(null),
  allowedGatewayIds: z.array(z.string().uuid()).default([]),
  providerApiKeys: z.array(LlmOauthClientProviderKeySchema).default([]),
  includeFutureProviders: z.boolean().default(false),
  billingTeamId: z.string().nullable().default(null),
  /** Model pools the client may call by name; see `mayUseModelPool`. */
  modelPoolIds: z.array(z.string().uuid()).default([]),
  /** Auto routers the client may call by name; see `authOnRouter`. */
  autoRouterIds: z.array(z.string().uuid()).default([]),
  a2aTraceMode: A2aTraceModeSchema.default("session"),
});
export const ManagedOauthClientSchema = LlmOauthClientSchema.extend({
  a2aTraceMode: A2aTraceModeSchema,
  /** An emoji, a logo id or an image, shown beside the name. */
  icon: z.string().nullable(),
  scopes: z.array(OAuthClientScopeSchema),
  allowedGatewayIds: z.array(z.string().uuid()),
  includeFutureProviders: z.boolean(),
  modelPoolIds: z.array(z.string().uuid()),
  autoRouterIds: z.array(z.string().uuid()),
});
export const ManagedOauthClientWithSecretSchema =
  ManagedOauthClientSchema.extend({ clientSecret: z.string() });
export type ManagedOauthClient = z.infer<typeof ManagedOauthClientSchema>;
