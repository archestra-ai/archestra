import {
  CreatedByNullableSchema,
  ProviderPlanSchema,
  SubscriptionCredentialKindSchema,
  SupportedProvidersSchema,
} from "@archestra/shared";
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { LabelWithDetailsSchema } from "./label";
import { SecretStorageTypeSchema } from "./mcp-server";
import { ResourceVisibilityScopeSchema } from "./visibility";

/**
 * What kind of credential a key stores: an ordinary API key, or one of the
 * subscription credentials. Recorded when the value is written so reads can
 * tell per-user credentials apart without resolving the secret.
 */
export const LlmProviderCredentialKindSchema = z.enum([
  "api_key",
  // A GitHub App credential on `github-copilot`: organization-owned, so
  // shareable even though personal Copilot sign-ins are not.
  "github_app",
  ...SubscriptionCredentialKindSchema.options,
]);
export type LlmProviderCredentialKind = z.infer<
  typeof LlmProviderCredentialKindSchema
>;

/** A workload identity pool provider's resource name, with or without the `//iam.googleapis.com/` prefix. */
const WORKLOAD_IDENTITY_PROVIDER_PATTERN =
  /^(?:\/\/iam\.googleapis\.com\/)?projects\/[0-9]{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/;

/**
 * The Microsoft Entra identity a keyless Azure AI Foundry connection signs in
 * as, when it is not the pod's default one. Each value falls back to the
 * pod's own when left out.
 */
export const AzureIdentitySchema = z.object({
  /** Directory (tenant) ID of the Foundry resource's tenant. */
  tenantId: z.guid().optional(),
  /** Client ID of the managed identity or app registration to sign in as. */
  clientId: z.guid().optional(),
  /** Subscription that deployment discovery is limited to. */
  subscriptionId: z.guid().optional(),
});
export type AzureIdentity = z.infer<typeof AzureIdentitySchema>;

/**
 * Where a keyless Gemini connection reaches Vertex AI, when it is not the
 * deployment's own project, location or Google Cloud identity. Each value
 * falls back to the deployment's own when left out.
 */
export const VertexAiSettingsSchema = z
  .object({
    /** Google Cloud project the connection's requests run in and bill to. */
    project: z
      .string()
      .regex(
        /^(?:[a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
        "Enter a Google Cloud project ID, such as my-project-123",
      )
      .optional(),
    /** Vertex AI location, such as us-central1, europe-west4, us, eu or global. */
    location: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/,
        "Enter a Vertex AI location, such as us-central1 or global",
      )
      .optional(),
    /**
     * Full resource name of the workload identity pool provider the
     * deployment's projected token is exchanged with, for Workload Identity
     * Federation.
     */
    workloadIdentityProvider: z
      .string()
      .regex(
        WORKLOAD_IDENTITY_PROVIDER_PATTERN,
        "Enter the provider's full name: //iam.googleapis.com/projects/<project number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>",
      )
      .optional(),
    /** Service account the federated identity impersonates. */
    serviceAccount: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,62}@[a-z0-9][a-z0-9.-]*\.gserviceaccount\.com$/,
        "Enter a service account email, such as vertex@my-project.iam.gserviceaccount.com",
      )
      .optional(),
  })
  .refine(
    (settings) =>
      !settings.serviceAccount || Boolean(settings.workloadIdentityProvider),
    {
      message:
        "A service account to impersonate needs a workload identity provider",
      path: ["serviceAccount"],
    },
  );
export type VertexAiSettings = z.infer<typeof VertexAiSettingsSchema>;

export const SelectLlmProviderApiKeySchema = createSelectSchema(
  schema.llmProviderApiKeysTable,
)
  // Server-side bookkeeping; clients get the derived `subscriptionKind`.
  .omit({ credentialKind: true })
  .extend({
    provider: SupportedProvidersSchema,
    scope: ResourceVisibilityScopeSchema,
    // baseUrl is nullable in the DB schema (text without .notNull()) but
    // drizzle-zod's createSelectSchema defaults text columns to z.string().
    // Override to match the actual DB column nullability so Fastify response
    // serialization doesn't throw when baseUrl is null.
    baseUrl: z.string().nullable(),
    inferenceBaseUrl: z.string().nullable(),
    extraHeaders: z.record(z.string(), z.string()).nullable(),
    azureIdentity: AzureIdentitySchema.nullable(),
    vertexAiSettings: VertexAiSettingsSchema.nullable(),
    requiresReauthentication: z.boolean().optional(),
  });

export const InsertLlmProviderApiKeySchema = createInsertSchema(
  schema.llmProviderApiKeysTable,
)
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
    createdByServiceAccountId: true,
    requiresReauthentication: true,
    credentialKind: true,
  })
  .extend({
    provider: SupportedProvidersSchema,
    scope: ResourceVisibilityScopeSchema,
    inferenceBaseUrl: z.string().nullable().optional(),
    extraHeaders: z.record(z.string(), z.string()).nullable().optional(),
    azureIdentity: AzureIdentitySchema.nullable().optional(),
    vertexAiSettings: VertexAiSettingsSchema.nullable().optional(),
  });

export const UpdateLlmProviderApiKeySchema = createUpdateSchema(
  schema.llmProviderApiKeysTable,
)
  .omit({
    id: true,
    organizationId: true,
    createdByServiceAccountId: true,
    requiresReauthentication: true,
    credentialKind: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    provider: SupportedProvidersSchema.optional(),
    scope: ResourceVisibilityScopeSchema.optional(),
    isPrimary: z.boolean().optional(),
    inferenceBaseUrl: z.string().nullable().optional(),
    extraHeaders: z.record(z.string(), z.string()).nullable().optional(),
    azureIdentity: AzureIdentitySchema.nullable().optional(),
    vertexAiSettings: VertexAiSettingsSchema.nullable().optional(),
  });

export type LlmProviderApiKey = z.infer<typeof SelectLlmProviderApiKeySchema>;
/** What the scheduled model sync reads off a key. */
export type LlmProviderApiKeyForModelSync = Pick<
  LlmProviderApiKey,
  | "id"
  | "organizationId"
  | "name"
  | "provider"
  | "secretId"
  | "baseUrl"
  | "extraHeaders"
  | "azureIdentity"
  | "vertexAiSettings"
  | "isSystem"
>;
export type InsertLlmProviderApiKey = z.infer<
  typeof InsertLlmProviderApiKeySchema
>;
export type UpdateLlmProviderApiKey = z.infer<
  typeof UpdateLlmProviderApiKeySchema
>;

export const LlmProviderApiKeyWithScopeInfoSchema =
  SelectLlmProviderApiKeySchema.omit({ createdBy: true }).extend({
    /**
     * Who added the key, resolved. Distinct from `userName`, which names the
     * *audience* of a personal-scoped key and is null on org- and team-scoped
     * ones — the rows most likely to need an owner tracked down.
     */
    createdBy: CreatedByNullableSchema,
    teamName: z.string().nullable().optional(),
    userName: z.string().nullable().optional(),

    secretStorageType: SecretStorageTypeSchema.optional(),
    bestModelId: z.string().nullable().optional(),
    isAgentKey: z.boolean().optional(),
    /**
     * Which vendor subscription the stored credential encodes, or null for an
     * ordinary API key. Computed from the secret marker server-side (the secret
     * itself is never returned), so the edit form can open on the matching
     * auth-mode tab and the Model Providers page can pair a connected
     * subscription with its row.
     */
    subscriptionKind: SubscriptionCredentialKindSchema.nullable().optional(),
    /**
     * True for a GitHub Copilot key that stores an organization's GitHub App
     * credential: shareable, unlike a personal Copilot sign-in. Derived from
     * the recorded credential kind; no secret is read or returned.
     */
    isGithubAppKey: z.boolean().optional(),
    /**
     * Which plan the stored credential belongs to (`apiKey`, `personal`, or
     * `enterprise`), resolved server-side so the UI classifies Anthropic
     * `sk-ant-oat…` OAuth tokens under Claude Code just like the backend.
     */
    plan: ProviderPlanSchema.optional(),
    /**
     * The login of the GitHub organization a GitHub App key is installed on,
     * and billed to.
     */
    githubOrganization: z.string().nullable().optional(),
    /**
     * The name GitHub shows for that organization ("Archestra" for
     * `archestra-ai`). Null when it has none or GitHub didn't answer in time.
     */
    githubOrganizationName: z.string().nullable().optional(),
    labels: z.array(LabelWithDetailsSchema).optional(),
  });

export type LlmProviderApiKeyWithScopeInfo = z.infer<
  typeof LlmProviderApiKeyWithScopeInfoSchema
>;
