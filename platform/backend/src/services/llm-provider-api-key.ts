import type {
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourceSharedWithQuerySchema,
} from "@archestra/shared";
import {
  builtInProviderLabel,
  credentialRequiresPerUserScope,
  integrationLabel,
  isAnthropicOAuthToken,
  isGithubAppCredential,
  isProviderApiKeyOptional,
  isSubscriptionCredential,
  type ProviderPlan,
  parseLabelsParam,
  perUserCredentialLabel,
  providerDisplayNames,
  providerRequiresPerUserCredential,
  type SupportedProvider,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { isAnthropicKeylessAuthEnabled } from "@/clients/anthropic-keyless-auth";
import { isAzureOpenAiEntraIdEnabled } from "@/clients/azure-openai-credentials";
import {
  type BedrockSigV4Credentials,
  encodeBedrockSigV4Marker,
} from "@/clients/bedrock-credentials";
import { isVertexAiEnabled } from "@/clients/gemini-vertex-ai";
import { getProviderConfiguredBaseUrl } from "@/config";
import db, { schema } from "@/database";
import logger from "@/logging";
import {
  CreatedByModel,
  LlmOauthClientModel,
  LlmProviderApiKeyLabelModel,
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
  TeamModel,
  VirtualApiKeyModel,
} from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import { testProviderApiKey } from "@/routes/chat/model-fetchers/registry";
import {
  getSecretValueForLlmProviderApiKey,
  secretManager,
} from "@/secrets-manager";
import { CredentialResourcePermissions } from "@/services/credential-resource-permissions";
import { assertProviderPlanAllowed } from "@/services/integration-overrides";
import { ResourcePermissions } from "@/services/resource-permissions";
import { withLatestRotatedRefreshToken } from "@/services/subscription-credential-rotation";
import {
  ApiError,
  type AzureIdentity,
  AzureIdentitySchema,
  type VertexAiSettings,
  VertexAiSettingsSchema,
  LabelWithDetailsSchema,
  type LlmProviderApiKey,
  type LlmProviderApiKeyWithScopeInfo,
  type ResourceVisibilityScope,
} from "@/types";
import { isUniqueConstraintError } from "@/utils/db";
import {
  dockerLocalhostConnectionHint,
  isConnectionFailureMessage,
} from "@/utils/docker-localhost-hint";

/**
 * LLM provider API keys, for the provider key routes and the built-in tools
 * alike: who sees which keys, who may change or delete one, and what a
 * change or delete does to the virtual keys, OAuth clients and knowledge
 * base settings that use it. No function here returns a key's secret value.
 */

export const AZURE_IDENTITY_FIELD_DESCRIPTION =
  "Azure AI Foundry only, for a connection without an API key: the " +
  "Microsoft Entra tenant and managed identity client ID it signs in as, " +
  "and the subscription its deployment discovery is limited to. A value " +
  "left out comes from the deployment's own identity.";

/**
 * Refuses an identity on a connection that cannot use one: only a keyless
 * Azure AI Foundry connection signs in with Microsoft Entra ID.
 */
export function assertAzureIdentityAllowed(params: {
  provider: SupportedProvider;
  azureIdentity: AzureIdentity | null | undefined;
  hasApiKey: boolean;
}): void {
  if (!hasAzureIdentity(params.azureIdentity)) return;
  if (params.provider !== "azure") {
    throw new ApiError(
      400,
      "A Microsoft Entra identity can only be set on an Azure AI Foundry connection",
    );
  }
  if (params.hasApiKey) {
    throw new ApiError(
      400,
      "A Microsoft Entra identity cannot be combined with an API key. Remove the API key to sign in with Microsoft Entra ID.",
    );
  }
  if (!isAzureOpenAiEntraIdEnabled()) {
    throw new ApiError(
      400,
      "Microsoft Entra ID authentication is not enabled for Azure AI Foundry on this deployment",
    );
  }
}

export const VERTEX_AI_SETTINGS_FIELD_DESCRIPTION =
  "Gemini on Vertex AI only, for a connection without an API key: the " +
  "Google Cloud project and Vertex AI location it uses, and the workload " +
  "identity pool provider (and service account to impersonate) it signs in " +
  "through with Workload Identity Federation. A value left out comes from " +
  "the deployment's own Vertex AI settings.";

/**
 * Refuses Vertex AI settings on a connection that cannot use them: only a
 * keyless Gemini connection on a deployment that runs Gemini on Vertex AI.
 */
export function assertVertexAiSettingsAllowed(params: {
  provider: SupportedProvider;
  vertexAiSettings: VertexAiSettings | null | undefined;
  hasApiKey: boolean;
}): void {
  if (!hasVertexAiSettings(params.vertexAiSettings)) return;
  if (params.provider !== "gemini") {
    throw new ApiError(
      400,
      "Vertex AI settings can only be set on a Gemini connection",
    );
  }
  if (!isVertexAiEnabled()) {
    throw new ApiError(
      400,
      "Gemini does not run on Vertex AI on this deployment, so a connection cannot set Vertex AI settings",
    );
  }
  if (params.hasApiKey) {
    throw new ApiError(
      400,
      "Vertex AI settings cannot be combined with an API key. Remove the API key to sign in with Google Cloud credentials.",
    );
  }
}

/** Null when the settings name nothing, so an emptied form clears the column. */
export function normalizeVertexAiSettings(
  settings: VertexAiSettings | null | undefined,
): VertexAiSettings | null {
  return settings && hasVertexAiSettings(settings) ? settings : null;
}

function hasVertexAiSettings(
  settings: VertexAiSettings | null | undefined,
): settings is VertexAiSettings {
  return Boolean(
    settings?.project ||
    settings?.location ||
    settings?.workloadIdentityProvider ||
    settings?.serviceAccount,
  );
}

/** Null when the identity names nothing, so an emptied form clears the column. */
export function normalizeAzureIdentity(
  identity: AzureIdentity | null | undefined,
): AzureIdentity | null {
  return identity && hasAzureIdentity(identity) ? identity : null;
}

function hasAzureIdentity(
  identity: AzureIdentity | null | undefined,
): identity is AzureIdentity {
  return Boolean(
    identity?.tenantId || identity?.clientId || identity?.subscriptionId,
  );
}

export const UpdateLlmProviderApiKeyBodySchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().nullable().optional(),
    inferenceBaseUrl: z.string().url().nullable().optional(),
    extraHeaders: z.record(z.string(), z.string()).nullable().optional(),
    azureIdentity: AzureIdentitySchema.nullable()
      .optional()
      .describe(AZURE_IDENTITY_FIELD_DESCRIPTION),
    vertexAiSettings: VertexAiSettingsSchema.nullable()
      .optional()
      .describe(VERTEX_AI_SETTINGS_FIELD_DESCRIPTION),
    isPrimary: z.boolean().optional(),

    /** Bedrock-only: AWS access key ID for SigV4 auth */
    awsAccessKeyId: z.string().min(1).optional(),
    /** Bedrock-only: AWS secret access key for SigV4 auth */
    awsSecretAccessKey: z.string().min(1).optional(),
    /** Bedrock-only: optional AWS session token for STS/temporary creds */
    awsSessionToken: z.string().min(1).optional(),
    labels: z
      .array(LabelWithDetailsSchema)
      .optional()
      .describe(
        "Key/value labels. Omit to leave existing labels untouched; " +
          "pass [] to clear them.",
      ),
  })
  .refine(
    (data) => {
      const hasSigV4 = data.awsAccessKeyId && data.awsSecretAccessKey;
      if (hasSigV4) return true;
      // If no key-related fields are provided, that's fine (updating other fields)
      if (!data.apiKey) {
        return true;
      }
      // If apiKey is provided, that's always valid
      if (data.apiKey) {
        return true;
      }

      return false;
    },
    {
      message: "Either apiKey or AWS SigV4 credentials must be provided",
    },
  );

export async function testApiKeyOrThrow(params: {
  provider: SupportedProvider;
  apiKey: string;
  baseUrl?: string | null;
  extraHeaders?: Record<string, string> | null;
  azureIdentity?: AzureIdentity | null;
  /** Existing key row the credential belongs to, when re-testing a stored key. */
  providerApiKeyId?: string;
  /** Resolves the organization's own name for the provider, on failure only. */
  organizationId: string;
}): Promise<void> {
  const {
    provider,
    apiKey,
    baseUrl,
    extraHeaders,
    providerApiKeyId,
    organizationId,
  } = params;
  try {
    await testProviderApiKey({
      provider,
      apiKey,
      baseUrl,
      extraHeaders,
      providerApiKeyId,
      azureIdentity: params.azureIdentity,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    // The model fetchers name the provider as it ships ("Failed to fetch
    // OpenAI models: 401") — right for the log they also write, wrong for a
    // user in an organization that renamed it. Drop their noun here and let
    // this message carry exactly one name: the organization's own.
    //
    // Classification stays on the raw text: it keys off the fetchers' own
    // `: <status>` ending, which the rewrite deliberately removes.
    const message = stripFetcherProviderNoun(rawMessage);
    // Name the URL actually tested: a base-URL override (user- or
    // env-configured, e.g. the e2e WireMock) silently redirects validation
    // away from the real provider, and the message is the only place that
    // misconfiguration can surface.
    const testedUrl = effectiveBaseUrlForHint(provider, baseUrl);
    const providerName = await resolveProviderLabel({
      organizationId,
      provider,
    });
    const providerLabel = testedUrl
      ? `${providerName} (${testedUrl})`
      : providerName;
    // A connection failure means the key was never checked — surface it as a
    // network problem, not a credentials problem.
    if (isConnectionFailureMessage(rawMessage)) {
      const hint = dockerLocalhostConnectionHint({
        baseUrl: testedUrl,
        errorMessage: message,
      });
      throw new ApiError(
        400,
        `Could not reach ${providerLabel} to validate the API key: ${message}. Check the server's outbound network connectivity.${hint ? ` ${hint}` : ""}`,
      );
    }
    const providerSideSuffix = providerSideErrorSuffix(rawMessage);
    if (providerSideSuffix) {
      throw new ApiError(
        400,
        `${providerLabel} returned an error while validating the API key: ${message}. ${providerSideSuffix}`,
      );
    }
    throw new ApiError(400, `Invalid API key: ${message}`);
  }
}

/**
 * The organization's own name for a provider, for a message a user reads.
 * Resolved lazily on the failure path, so the happy path pays nothing.
 */
async function resolveProviderLabel(params: {
  organizationId: string;
  provider: SupportedProvider;
}): Promise<string> {
  const { modelProviderOverrides } =
    await OrganizationModel.getIntegrationOverrides(params.organizationId);
  return integrationLabel(
    modelProviderOverrides,
    params.provider,
    builtInProviderLabel(params.provider),
  );
}

/**
 * Drops the provider noun the model fetchers put in their message, leaving the
 * status behind: `Failed to fetch OpenAI models: 401` → `HTTP 401`. The
 * fetchers share that string with the log line they write, where the shipped
 * name is the right one; only the user-facing copy needs it gone.
 */
function stripFetcherProviderNoun(message: string): string {
  return message.replace(/^Failed to fetch .*?: (\d{3})$/, "HTTP $1");
}

/**
 * Classifies a failure where the tested endpoint responded but the credential
 * wasn't the problem, returning the guidance to append (null = treat as a
 * rejected credential). Model fetchers throw `Failed to fetch <provider>
 * models: <status>` for non-2xx responses; 400/401/403 on a plain models-list
 * read means the credential was rejected (Gemini uses 400 for invalid keys).
 * A 404 or a non-JSON body means the URL isn't the provider's API; other
 * statuses — 429, 5xx — are provider-side trouble.
 */
function providerSideErrorSuffix(message: string): string | null {
  const status = message.match(/: (\d{3})$/)?.[1];
  if (status === "404" || /not valid JSON|Unexpected token/i.test(message)) {
    return "The endpoint does not look like the provider's API — if a custom base URL is configured, verify it.";
  }
  if (status && !["400", "401", "403"].includes(status)) {
    return "This may be a temporary provider issue (e.g. rate limiting or an outage).";
  }
  return null;
}

/**
 * Verifies connectivity for optional-key providers (Ollama, vLLM) when no API
 * key was supplied. Unlike {@link testApiKeyOrThrow}, an empty model list is
 * treated as success: the server is reachable, the user simply hasn't pulled
 * any models yet, so we shouldn't block key creation. Genuine connection
 * failures still throw — with a Docker localhost hint when applicable.
 */
export async function testKeylessConnectivityOrThrow(
  provider: SupportedProvider,
  baseUrl?: string | null,
  extraHeaders?: Record<string, string> | null,
): Promise<void> {
  try {
    await testProviderApiKey({ provider, apiKey: "", baseUrl, extraHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Models list is empty")) return;
    const hint = dockerLocalhostConnectionHint({
      baseUrl: effectiveBaseUrlForHint(provider, baseUrl),
      errorMessage: message,
    });
    throw new ApiError(
      400,
      `Failed to connect to ${providerDisplayNames[provider]}: ${message}${hint ? ` ${hint}` : ""}`,
    );
  }
}

/**
 * The base URL connectivity is actually tested against: an explicit override if
 * present, otherwise the provider's configured default. Needed so validation
 * errors name the URL they hit and so the Docker hint fires when a key is
 * created with no Base URL but a loopback default (e.g. Ollama).
 */
function effectiveBaseUrlForHint(
  provider: SupportedProvider,
  baseUrl: string | null | undefined,
): string | null {
  if (baseUrl) return baseUrl;
  return getProviderConfiguredBaseUrl(provider) ?? null;
}

export async function testKeylessAzureEntraOrThrow(
  context: "discovery" | "runtime",
  baseUrl?: string | null,
  extraHeaders?: Record<string, string> | null,
  azureIdentity?: AzureIdentity | null,
): Promise<void> {
  try {
    await testProviderApiKey({
      provider: "azure",
      apiKey: "",
      baseUrl,
      extraHeaders,
      azureIdentity,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const contextMessage =
      context === "discovery"
        ? `${archestraMcpBranding.appName} could not discover any Azure model deployments. Confirm the Base URL points to an Azure OpenAI resource or Foundry v1 endpoint, and that the Azure identity has permission to read deployments on that resource.`
        : `${archestraMcpBranding.appName} could not connect to the Azure inference endpoint. Confirm the Inference URL is reachable and the Azure identity can use models on that endpoint.`;
    const validationLabel =
      context === "discovery"
        ? "Azure Entra ID validation"
        : "Azure Entra ID runtime validation";
    throw new ApiError(
      400,
      `${validationLabel} failed: ${contextMessage} Provider error: ${errorMessage}`,
    );
  }
}

/**
 * Signs in to Vertex AI as a keyless Gemini connection would and lists the
 * models its project serves, so a wrong project, location or identity is
 * refused before the connection is saved.
 */
export async function testKeylessVertexAiOrThrow(
  vertexAiSettings?: VertexAiSettings | null,
): Promise<void> {
  try {
    await testProviderApiKey({
      provider: "gemini",
      apiKey: "",
      vertexAiSettings,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new ApiError(
      400,
      `Vertex AI validation failed: ${archestraMcpBranding.appName} could not list Gemini models on Vertex AI. Confirm the project and location, and that the Google Cloud identity may use Vertex AI in that project. Provider error: ${errorMessage}`,
    );
  }
}

export function resolveRuntimeTestBaseUrl(params: {
  body: {
    baseUrl?: string | null;
    inferenceBaseUrl?: string | null;
  };
  apiKey: Pick<LlmProviderApiKey, "baseUrl" | "inferenceBaseUrl">;
}): string | null {
  const { body, apiKey } = params;
  const effectiveInferenceBaseUrl =
    body.inferenceBaseUrl !== undefined
      ? body.inferenceBaseUrl
      : apiKey.inferenceBaseUrl;
  const effectiveBaseUrl =
    body.baseUrl !== undefined ? body.baseUrl : apiKey.baseUrl;
  return effectiveInferenceBaseUrl ?? effectiveBaseUrl;
}

/**
 * Per-user credentials — GitHub/Microsoft Copilot, and a ChatGPT-subscription
 * (Codex) key on `openai` — hold an individual's token, so a shared key would
 * share one person's credential with everyone. Only own keys may hold them;
 * each user links their own account.
 */
export function assertPerUserCredentialOwnership(params: {
  provider: SupportedProvider;
  apiKey: string | null | undefined;
  shared: boolean;
}): void {
  const { provider, apiKey, shared } = params;
  if (credentialRequiresPerUserScope({ provider, apiKey }) && shared) {
    throw new ApiError(
      400,
      `${perUserCredentialLabel({ provider, apiKey })} keys are per-user — each user connects their own account, so they cannot be shared.`,
    );
  }
}

/**
 * The plan a credential set up through this API belongs to: a personal
 * subscription (a sign-in on a per-user provider, a ChatGPT or SuperGrok
 * sign-in, or an Anthropic `sk-ant-oat…` OAuth token) or an ordinary API key.
 * GitHub App credentials never come through here: the enterprise plan has its
 * own setup.
 */
export function credentialPlan(params: {
  provider: SupportedProvider;
  apiKey: string | null | undefined;
}): ProviderPlan {
  return providerRequiresPerUserCredential(params.provider) ||
    isSubscriptionCredential(params.apiKey) ||
    (params.provider === "anthropic" && isAnthropicOAuthToken(params.apiKey))
    ? "personal"
    : "apiKey";
}

/**
 * Authorize modifying an API key: the caller needs the action on the key
 * through a grant (on the key itself or at `*`).
 */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function authorizeApiKeyAccess(params: {
  action?: "update" | "delete";
  apiKey: { id: string; userId: string | null };
  userId: string;
  organizationId: string;
}): Promise<void> {
  // Only the owner changes their own key, whatever grants others hold.
  if (params.apiKey.userId && params.apiKey.userId !== params.userId) {
    throw new ApiError(403, "You can only modify your own personal API keys");
  }
  await ResourcePermissions.require({
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "llmProviderApiKey",
    scope: params.apiKey.id,
    action: params.action ?? "update",
  });
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "llmProviderApiKey",
    ids: [params.apiKey.id],
  });
}
// SPDX-SnippetEnd

/**
 * A system key's credentials and connection settings come from environment
 * variables, so an update may change only what the platform stores itself:
 * its name, labels, and primary flag. Who can reach it is edited through its
 * permission policy.
 */
function assertSystemKeyCredentialsUnchanged(params: {
  apiKey: { isSystem: boolean };
  body: {
    apiKey?: string;
    baseUrl?: string | null;
    inferenceBaseUrl?: string | null;
    extraHeaders?: Record<string, string> | null;
    azureIdentity?: AzureIdentity | null;
    vertexAiSettings?: VertexAiSettings | null;
    awsAccessKeyId?: string;
    awsSecretAccessKey?: string;
    awsSessionToken?: string;
  };
}): void {
  const { apiKey, body } = params;
  if (!apiKey.isSystem) return;
  const changesCredentials =
    body.apiKey !== undefined ||
    body.baseUrl !== undefined ||
    body.inferenceBaseUrl !== undefined ||
    body.extraHeaders !== undefined ||
    body.azureIdentity !== undefined ||
    body.vertexAiSettings !== undefined ||
    body.awsAccessKeyId !== undefined ||
    body.awsSecretAccessKey !== undefined ||
    body.awsSessionToken !== undefined;
  if (changesCredentials) {
    throw new ApiError(
      400,
      "System API keys are configured through environment variables; their credentials and connection settings cannot be changed",
    );
  }
}

export function assertApiKeyIsNotSystem(apiKey: { isSystem: boolean }): void {
  if (apiKey.isSystem) {
    throw new ApiError(400, "System API keys cannot be deleted");
  }
}

/**
 * Write a key row that refers to a secret stored just before it. If the write
 * fails, or finds no row because the key was deleted meanwhile, delete that
 * secret so it is not left behind with no key referring to it.
 */
export async function writeKeyWithStoredSecret<T>(
  secretId: string | null | undefined,
  write: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await write();
  } catch (error) {
    if (secretId) await deleteUnusedSecret(secretId);
    throw error;
  }
  if (result == null && secretId) await deleteUnusedSecret(secretId);
  return result;
}

async function deleteUnusedSecret(secretId: string): Promise<void> {
  try {
    await secretManager().deleteSecret(secretId);
  } catch (error) {
    // Keep the write's own error for the caller; this one is only logged.
    logger.error(
      { error, secretId },
      "Failed to delete the secret of a provider API key that was not saved",
    );
  }
}

export async function deleteProviderApiKeyAtomically(params: {
  apiKeyId: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  // Read the mapped credentials first: the virtual-key mapping rows cascade
  // with the key, so after the delete there is nothing left to find them by.
  const [mappedVirtualKeys, mappedOauthClients] = await Promise.all([
    VirtualApiKeyModel.findByProviderApiKeyId(params.apiKeyId),
    LlmOauthClientModel.findByProviderApiKeyId({
      providerApiKeyId: params.apiKeyId,
      organizationId: params.organizationId,
    }),
  ]);
  const deleted =
    process.env.NODE_ENV === "test"
      ? await deleteProviderApiKeyInPglite(params)
      : await db.transaction(async (tx) => {
          const [apiKey] = await tx
            .select()
            .from(schema.llmProviderApiKeysTable)
            .where(eq(schema.llmProviderApiKeysTable.id, params.apiKeyId))
            .for("update");
          if (!apiKey || apiKey.organizationId !== params.organizationId) {
            throw new ApiError(404, "LLM provider API key not found");
          }
          assertApiKeyIsNotSystem(apiKey);
          await authorizeApiKeyAccess({
            action: "delete",
            apiKey,
            userId: params.userId,
            organizationId: params.organizationId,
          });
          const [row] = await tx
            .delete(schema.llmProviderApiKeysTable)
            .where(eq(schema.llmProviderApiKeysTable.id, apiKey.id))
            .returning({ id: schema.llmProviderApiKeysTable.id });
          if (!row) throw new ApiError(404, "LLM provider API key not found");
          return apiKey;
        });

  try {
    await deleteVirtualKeysLeftWithoutProviders(mappedVirtualKeys);
  } catch (error) {
    logger.error(
      { error, apiKeyId: params.apiKeyId },
      "Failed to delete the virtual keys left without a provider after deleting a provider API key",
    );
  }
  try {
    await unmapOauthClients({
      clients: mappedOauthClients,
      apiKeyId: params.apiKeyId,
      organizationId: params.organizationId,
    });
  } catch (error) {
    logger.error(
      { error, apiKeyId: params.apiKeyId },
      "Failed to remove a deleted provider API key from the OAuth clients that mapped it",
    );
  }
  try {
    await clearKnowledgeBaseSettings({
      apiKeyId: params.apiKeyId,
      organizationId: params.organizationId,
    });
  } catch (error) {
    logger.error(
      { error, apiKeyId: params.apiKeyId },
      "Failed to clear the knowledge base settings that used a deleted provider API key",
    );
  }

  if (!deleted.secretId) return;

  try {
    await secretManager().deleteSecret(deleted.secretId);
  } catch (error) {
    // The key row is already gone. Report the deletion honestly and leave the
    // orphaned secret for operational cleanup rather than returning a false
    // failure for a mutation that completed.
    logger.error(
      { error, providerApiKeyId: deleted.id },
      "Failed to delete secret after LLM provider API key deletion",
    );
  }
}

/**
 * A virtual key that mapped only the deleted provider key has nothing left to
 * route to, so it goes with the key. Keys that still map another provider key,
 * and keys that follow current and future providers, stay.
 */
async function deleteVirtualKeysLeftWithoutProviders(
  mappedVirtualKeys: Awaited<
    ReturnType<typeof VirtualApiKeyModel.findByProviderApiKeyId>
  >,
): Promise<void> {
  const candidateIds = mappedVirtualKeys
    .filter((virtualKey) => !virtualKey.includeFutureProviders)
    .map((virtualKey) => virtualKey.id);
  if (candidateIds.length === 0) return;
  const remainingMappings =
    await VirtualApiKeyModel.getProviderApiKeysForVirtualKeys(candidateIds);
  const orphanedIds = candidateIds.filter(
    (id) => (remainingMappings.get(id) ?? []).length === 0,
  );
  await Promise.all(orphanedIds.map((id) => VirtualApiKeyModel.delete(id)));
  if (orphanedIds.length > 0) {
    logger.info(
      { virtualKeyIds: orphanedIds },
      "Deleted virtual keys left without a provider after their provider key was deleted",
    );
  }
}

/**
 * OAuth-client mappings are JSON rather than a foreign key, so the deleted
 * key is removed from each client by hand. A client left with no provider
 * key goes with it, unless it follows current and future providers.
 */
async function unmapOauthClients(params: {
  clients: Awaited<
    ReturnType<typeof LlmOauthClientModel.findByProviderApiKeyId>
  >;
  apiKeyId: string;
  organizationId: string;
}): Promise<void> {
  await Promise.all(
    params.clients.map(async (client) => {
      const remaining = client.providerApiKeys
        .filter((mapping) => mapping.providerApiKeyId !== params.apiKeyId)
        .map(({ provider, providerApiKeyId }) => ({
          provider,
          providerApiKeyId,
        }));
      // Only clients that map the key are passed in, so something is always
      // removed; the guard keeps a no-op write out of the path regardless.
      if (remaining.length === client.providerApiKeys.length) return;
      if (remaining.length === 0 && !client.includeFutureProviders) {
        await LlmOauthClientModel.delete({
          id: client.id,
          organizationId: params.organizationId,
        });
        logger.info(
          { oauthClientId: client.id },
          "Deleted an OAuth client left without a provider after its provider key was deleted",
        );
        return;
      }
      await LlmOauthClientModel.update({
        id: client.id,
        organizationId: params.organizationId,
        name: client.name,
        providerApiKeys: remaining,
      });
    }),
  );
}

/** Knowledge base jobs configured with the key stop until another is chosen. */
async function clearKnowledgeBaseSettings(params: {
  apiKeyId: string;
  organizationId: string;
}): Promise<void> {
  const organization = await OrganizationModel.getById(params.organizationId);
  if (!organization) return;
  const cleared: Partial<
    Pick<
      typeof organization,
      "embeddingChatApiKeyId" | "rerankerChatApiKeyId" | "ocrChatApiKeyId"
    >
  > = {};
  if (organization.embeddingChatApiKeyId === params.apiKeyId) {
    cleared.embeddingChatApiKeyId = null;
  }
  if (organization.rerankerChatApiKeyId === params.apiKeyId) {
    cleared.rerankerChatApiKeyId = null;
  }
  if (organization.ocrChatApiKeyId === params.apiKeyId) {
    cleared.ocrChatApiKeyId = null;
  }
  if (Object.keys(cleared).length === 0) return;
  await OrganizationModel.patch(params.organizationId, cleared);
  logger.info(
    { providerApiKeyId: params.apiKeyId, cleared: Object.keys(cleared) },
    "Cleared knowledge base settings that used a deleted provider API key",
  );
}

async function deleteProviderApiKeyInPglite(params: {
  apiKeyId: string;
  organizationId: string;
  userId: string;
}) {
  const apiKey = await LlmProviderApiKeyModel.findById(params.apiKeyId);
  if (!apiKey || apiKey.organizationId !== params.organizationId) {
    throw new ApiError(404, "LLM provider API key not found");
  }
  assertApiKeyIsNotSystem(apiKey);
  await authorizeApiKeyAccess({
    action: "delete",
    apiKey,
    userId: params.userId,
    organizationId: params.organizationId,
  });
  if (!(await LlmProviderApiKeyModel.delete(apiKey.id))) {
    throw new ApiError(404, "LLM provider API key not found");
  }
  return apiKey;
}

/**
 * Runs after the key deletion has committed. A failure here must not turn
 * that completed deletion into an error response: the client would keep
 * showing the key, and its retry would find nothing to delete.
 */
export async function cleanupOrphanedModels(
  // Which delete triggered the sweep, so its log lines can be told apart.
  route: "single" | "bulk",
): Promise<void> {
  try {
    const deletedCount = await ModelModel.deleteOrphanedModels();
    if (deletedCount > 0) {
      logger.info(
        { deletedCount, route },
        "Cleaned up orphaned models after API key deletion",
      );
    }
  } catch (error) {
    logger.error(
      { error, route },
      "Failed to clean up orphaned models after API key deletion",
    );
  }
}

export async function buildBulkApiKeyAuditSnapshot(params: {
  ids: string[];
  organizationId: string;
  userId: string;
  userTeamIds: string[];
  isLlmProviderApiKeyAdmin: boolean;
}): Promise<Record<string, unknown>> {
  const wanted = new Set(params.ids);
  const apiKeys = await LlmProviderApiKeyModel.getVisibleKeys(
    params.organizationId,
    params.userId,
    params.userTeamIds,
    params.isLlmProviderApiKeyAdmin,
    { ids: params.ids },
  );
  return {
    llmProviderApiKeys: apiKeys
      .filter((apiKey) => wanted.has(apiKey.id))
      // Deliberately excludes secretId, header values, and every credential field.
      .map(({ id, name, provider, scope, isSystem }) => ({
        id,
        name,
        provider,
        scope,
        isSystem,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function getChatApiKeySecretName({
  scope,
  teamId,
  userId,
}: {
  scope: ResourceVisibilityScope;
  teamId: string | null;
  userId: string | null;
}): string {
  if (scope === "personal") {
    return `chatapikey-personal-${userId}`;
  }
  if (scope === "team") {
    return `chatapikey-team-${teamId}`;
  }
  return `chatapikey-org`;
}

/**
 * Validates that the provider is allowed based on current configuration.
 * Throws ApiError for a Gemini API key while Vertex AI is enabled: Gemini then
 * signs in with Google Cloud credentials, so a key would never be used. A
 * keyless Gemini connection is allowed.
 */
export function validateProviderAllowed(
  provider: SupportedProvider,
  hasApiKey: boolean,
): void {
  if (provider === "gemini" && hasApiKey && isVertexAiEnabled()) {
    throw new ApiError(
      400,
      "Cannot create Gemini API key: Vertex AI is configured. Gemini uses Google Cloud credentials instead of API keys: leave the API key empty.",
    );
  }
}

// Reads shared with the new-chat bootstrap (routes/bootstrap.ts). Each returns
// exactly what its endpoint sends.

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/** Apply the same personal ownership and update grants as authorizeApiKeyAccess. */
async function filterProviderKeySettings(
  keys: LlmProviderApiKeyWithScopeInfo[],
  caller: { organizationId: string; userId: string },
) {
  const editable = await ResourcePermissions.getPermittedIds({
    organizationId: caller.organizationId,
    userId: caller.userId,
    resource: "llmProviderApiKey",
    action: "update",
    scopes: keys
      .filter((key) => key.userId === null || key.userId === caller.userId)
      .map((key) => key.id),
  });
  return keys.map((key) =>
    editable.has(key.id)
      ? key
      : {
          ...key,
          secretId: null,
          extraHeaders: null,
          baseUrl: null,
          inferenceBaseUrl: null,
          azureIdentity: null,
          vertexAiSettings: null,
        },
  );
}
// SPDX-SnippetEnd

/** `GET /api/llm-provider-api-keys` */
export async function getVisibleLlmProviderApiKeys(params: {
  query: {
    search?: string;
    provider?: SupportedProvider;
    labels?: string;
    access?: z.infer<typeof ResourceAccessQuerySchema>;
    sharedWith?: z.infer<typeof ResourceSharedWithQuerySchema>;
    owner?: z.infer<typeof ResourceOwnerQuerySchema>;
  };
  userId: string;
  organizationId: string;
}) {
  const { query, userId, organizationId } = params;
  // Get user's team IDs
  const userTeamIds = await TeamModel.getUserTeamIds(userId);

  const isLlmProviderApiKeyAdmin = await ResourcePermissions.allows({
    userId,
    organizationId,
    resource: "llmProviderApiKey",
    scope: "*",
    action: "update",
  });

  const keys = await LlmProviderApiKeyModel.getVisibleKeys(
    organizationId,
    userId,
    userTeamIds,
    isLlmProviderApiKeyAdmin,
    {
      search: query.search,
      provider: query.provider,
      labels: parseLabelsParam(query.labels),
      access: await ResourcePermissionSubjectModel.resolveAccessFilter({
        userId,
        organizationId,
        relations: query.access,
        sharedWith: query.sharedWith,
        ownerIds: query.owner,
      }),
    },
    { includeSubscriptionInfo: true },
  );
  return filterProviderKeySettings(keys, params);
}

/** `GET /api/llm-provider-api-keys/available` */
export async function getAvailableLlmProviderApiKeys(params: {
  query: { provider?: SupportedProvider; includeKeyId?: string };
  userId: string;
  organizationId: string;
}) {
  const { query, userId, organizationId } = params;
  const userTeamIds = await TeamModel.getUserTeamIds(userId);

  const apiKeys = await LlmProviderApiKeyModel.getAvailableKeysForUser(
    organizationId,
    userId,
    userTeamIds,
    query.provider,
    { includeSubscriptionInfo: true },
  );

  // If includeKeyId is provided and not already in results, fetch it separately.
  // Subscription metadata rides along so the chat/agent preflight can tell
  // that the pinned key is somebody's personal subscription (and which one)
  // even though the viewer can't list the key itself.
  if (query.includeKeyId && !apiKeys.some((k) => k.id === query.includeKeyId)) {
    // Check organization membership before resolving secret-derived
    // subscription metadata for an agent-pinned key.
    const storedAgentKey = await LlmProviderApiKeyModel.findById(
      query.includeKeyId,
    );
    const agentKey =
      storedAgentKey?.organizationId === organizationId
        ? await LlmProviderApiKeyModel.findByIdWithSubscriptionInfo(
            storedAgentKey.id,
          )
        : null;
    if (agentKey) {
      apiKeys.push({
        ...agentKey,
        // The viewer authenticates with their own subscription, never this owner's.
        requiresReauthentication:
          agentKey.userId !== null && agentKey.userId !== userId
            ? undefined
            : agentKey.requiresReauthentication,
        createdBy: await CreatedByModel.resolveOne(
          CreatedByModel.id(agentKey, agentKey.createdBy),
        ),
        teamName: null,
        userName: null,
        isAgentKey: true,
      });
    }
  }

  const [keys, bestModelsByApiKeyId] = await Promise.all([
    filterProviderKeySettings(apiKeys, params),
    LlmProviderApiKeyModelLinkModel.getBestModelsForApiKeys(
      apiKeys.map((key) => key.id),
    ),
  ]);
  return keys.map((key) => ({
    ...key,
    bestModelId: bestModelsByApiKeyId.get(key.id)?.id ?? null,
  }));
}

/**
 * Only the GitHub Copilot plan setup stores a GitHub App reference, after
 * checking the App and its organization. A key value that looks like one is
 * refused here, before anything reads or stores it.
 */
export function assertNoGithubAppReference(apiKey: string | null | undefined) {
  if (isGithubAppCredential(apiKey))
    throw new ApiError(
      400,
      "Connect a GitHub Copilot enterprise plan from its own setup, not as an API key.",
    );
}

export async function getLlmProviderApiKey(params: {
  id: string;
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  // Subscription metadata included: the edit dialog's URL-param path
  // resolves a single key through this route and needs the derived kind to
  // reopen a subscription key on its connected card rather than the
  // API-key tab.
  const storedApiKey = await LlmProviderApiKeyModel.findById(params.id);

  if (!storedApiKey || storedApiKey.organizationId !== organizationId) {
    throw new ApiError(404, "LLM provider API key not found");
  }

  // Check visibility based on scope
  const userTeamIds = await TeamModel.getUserTeamIds(userId);
  const isLlmProviderApiKeyAdmin = await ResourcePermissions.allows({
    userId,
    organizationId,
    resource: "llmProviderApiKey",
    scope: "*",
    action: "update",
  });

  const visible = await LlmProviderApiKeyModel.getVisibleKeys(
    organizationId,
    userId,
    userTeamIds,
    isLlmProviderApiKeyAdmin,
    { ids: [storedApiKey.id] },
  );
  if (!visible.length)
    throw new ApiError(404, "LLM provider API key not found");

  // Resolve Vault-backed subscription metadata only after organization and
  // scope authorization. The edit dialog needs it, but an unauthorized ID
  // must never trigger a privileged external secret-store read.
  const apiKey = await LlmProviderApiKeyModel.findByIdWithSubscriptionInfo(
    storedApiKey.id,
  );
  if (!apiKey) {
    throw new ApiError(404, "LLM provider API key not found");
  }

  const key = {
    ...apiKey,
    labels: await LlmProviderApiKeyLabelModel.getLabelsFor(apiKey.id),
    createdBy: await CreatedByModel.resolveOne(
      CreatedByModel.id(apiKey, apiKey.createdBy),
    ),
  };
  const [result] = await filterProviderKeySettings([key], params);
  return result;
}

export async function updateLlmProviderApiKey(params: {
  id: string;
  body: z.infer<typeof UpdateLlmProviderApiKeyBodySchema>;
  organizationId: string;
  userId: string;
}) {
  const { body, organizationId, userId } = params;
  assertNoGithubAppReference(body.apiKey);
  const apiKeyFromDB = await LlmProviderApiKeyModel.findById(params.id);

  if (!apiKeyFromDB || apiKeyFromDB.organizationId !== organizationId) {
    throw new ApiError(404, "LLM provider API key not found");
  }

  // Check authorization based on current scope
  await authorizeApiKeyAccess({
    apiKey: apiKeyFromDB,
    userId,
    organizationId,
  });
  await assertLabelsWritable({
    organizationId,
    kind: "llmProviderApiKey",
    currentIds: [apiKeyFromDB.id],
    nextLabels: body.labels,
  });
  if (body.isPrimary) {
    // Promoting this key demotes the current primary, which code may own.
    await assertNotManaged({
      organizationId,
      kind: "llmProviderApiKey",
      ids: await LlmProviderApiKeyModel.findPrimaryIds({
        organizationId,
        provider: apiKeyFromDB.provider as SupportedProvider,
        userId: apiKeyFromDB.userId,
        excludeId: apiKeyFromDB.id,
      }),
      refusedBecause: (label) =>
        `The current primary key for this provider is managed as code (label ${label}), so only a service account can choose another primary.`,
    });
  }

  assertSystemKeyCredentialsUnchanged({ apiKey: apiKeyFromDB, body });
  assertAzureIdentityAllowed({
    provider: apiKeyFromDB.provider,
    azureIdentity:
      body.azureIdentity !== undefined
        ? body.azureIdentity
        : apiKeyFromDB.azureIdentity,
    hasApiKey: Boolean(body.apiKey || apiKeyFromDB.secretId),
  });
  if (body.apiKey) {
    validateProviderAllowed(apiKeyFromDB.provider, true);
  }
  const effectiveVertexAiSettings =
    body.vertexAiSettings !== undefined
      ? body.vertexAiSettings
      : apiKeyFromDB.vertexAiSettings;
  assertVertexAiSettingsAllowed({
    provider: apiKeyFromDB.provider,
    vertexAiSettings: effectiveVertexAiSettings,
    hasApiKey: Boolean(body.apiKey || apiKeyFromDB.secretId),
  });

  // A key for a provider or plan the admins switched off is frozen for
  // metadata edits: it can be deleted, but not renamed or rescoped. When
  // the caller supplies a new secret, judge by the plan that new secret
  // moves the key into so a frozen subscription key can be rotated in
  // place onto an enabled API-key plan without losing its mappings.
  const targetPlan = body.apiKey
    ? credentialPlan({
        provider: apiKeyFromDB.provider,
        apiKey: body.apiKey,
      })
    : await LlmProviderApiKeyModel.findPlan(apiKeyFromDB);
  await assertProviderPlanAllowed({
    organizationId,
    provider: apiKeyFromDB.provider,
    plan: targetPlan,
  });

  // Who can reach the key is not editable here: access lives in the key's
  // permission policy, which the permissions API writes on its own. The
  // stored visibility columns are carried through untouched.
  const newScope = apiKeyFromDB.scope;
  const newTeamId = apiKeyFromDB.teamId;

  let newSecretId: string | null = null;
  // The value this request stores, to record its credential kind once the
  // key row points at it.
  let storedCredentialValue: string | undefined;

  if (body.apiKey) {
    // A new secret value alone can flip an existing shared key into a
    // per-user credential (pasting an encoded ChatGPT-subscription
    // credential into a team/org key would share one person's account
    // with everyone), so classify the new value.
    assertPerUserCredentialOwnership({
      provider: apiKeyFromDB.provider,
      apiKey: body.apiKey,
      shared: apiKeyFromDB.userId === null,
    });
  }

  const sigV4FromBody =
    body.awsAccessKeyId && body.awsSecretAccessKey
      ? {
          accessKeyId: body.awsAccessKeyId,
          secretAccessKey: body.awsSecretAccessKey,
          sessionToken: body.awsSessionToken,
        }
      : null;
  const hasSigV4Update = sigV4FromBody !== null;
  if (hasSigV4Update && apiKeyFromDB.provider !== "bedrock") {
    throw new ApiError(
      400,
      "AWS SigV4 credentials are only supported for the Bedrock provider",
    );
  }

  if (body.apiKey) {
    CredentialResourcePermissions.validateProvider({
      provider: apiKeyFromDB.provider,
      apiKey: body.apiKey,
      ownerId: apiKeyFromDB.userId,
      grants: await CredentialResourcePermissions.currentGrants({
        organizationId,
        resource: "llmProviderApiKey",
        scope: apiKeyFromDB.id,
      }),
    });
  }
  // Update the secret if a new API key is provided (via direct value or SigV4 credentials)
  if (body.apiKey || hasSigV4Update) {
    let secretPayload: Record<string, string>;
    let testValue: string;

    if (sigV4FromBody) {
      const sigV4: BedrockSigV4Credentials = sigV4FromBody;
      secretPayload = {
        accessKeyId: sigV4.accessKeyId,
        secretAccessKey: sigV4.secretAccessKey,
        ...(sigV4.sessionToken ? { sessionToken: sigV4.sessionToken } : {}),
      };
      testValue = encodeBedrockSigV4Marker(sigV4);
    } else if (body.apiKey) {
      // Use direct API key value
      secretPayload = { apiKey: body.apiKey };
      testValue = body.apiKey;
    } else {
      // This shouldn't happen due to refine, but TypeScript needs this
      throw new ApiError(400, "API key is required");
    }

    assertPerUserCredentialOwnership({
      provider: apiKeyFromDB.provider,
      apiKey: testValue,
      shared: apiKeyFromDB.userId === null,
    });
    CredentialResourcePermissions.validateProvider({
      provider: apiKeyFromDB.provider,
      apiKey: testValue,
      ownerId: apiKeyFromDB.userId,
      grants: await CredentialResourcePermissions.currentGrants({
        organizationId,
        resource: "llmProviderApiKey",
        scope: apiKeyFromDB.id,
      }),
    });
    // Test the API key before saving
    // Use user-provided baseUrl/extraHeaders if present, otherwise fall
    // back to what's stored on the API key record.
    const testBaseUrl = resolveRuntimeTestBaseUrl({
      body,
      apiKey: apiKeyFromDB,
    });
    const testExtraHeaders =
      body.extraHeaders !== undefined
        ? body.extraHeaders
        : apiKeyFromDB.extraHeaders;
    await testApiKeyOrThrow({
      organizationId,
      provider: apiKeyFromDB.provider,
      apiKey: testValue,
      baseUrl: testBaseUrl,
      extraHeaders: testExtraHeaders,
    });

    // Validating a subscription credential redeems its refresh token, and
    // the issuer may rotate it — invalidating the submitted one. Persist
    // the newest token or the stored credential is dead on arrival. Only
    // the direct-value path applies: SigV4 payloads
    // are not subscription credentials.
    if (body.apiKey && secretPayload.apiKey === body.apiKey) {
      secretPayload = {
        apiKey: withLatestRotatedRefreshToken(body.apiKey),
      };
    }

    // Update or create the secret
    if (apiKeyFromDB.secretId) {
      await secretManager().updateSecret(apiKeyFromDB.secretId, secretPayload);
    } else {
      const secret = await secretManager().createSecret(
        secretPayload,
        getChatApiKeySecretName({
          scope: newScope,
          teamId: newTeamId,
          userId,
        }),
      );
      newSecretId = secret.id;
    }
    storedCredentialValue = testValue;
  } else if (
    body.baseUrl !== undefined ||
    body.inferenceBaseUrl !== undefined ||
    body.extraHeaders !== undefined ||
    body.azureIdentity !== undefined ||
    body.vertexAiSettings !== undefined
  ) {
    // If runtime connection settings are being updated without a new API key,
    // re-test using the existing API key.
    let apiKeyValue: string | undefined;

    if (apiKeyFromDB.secretId) {
      apiKeyValue = await getSecretValueForLlmProviderApiKey(
        apiKeyFromDB.secretId,
      );
    }
    const testBaseUrl = resolveRuntimeTestBaseUrl({
      body,
      apiKey: apiKeyFromDB,
    });
    const testExtraHeaders =
      body.extraHeaders !== undefined
        ? body.extraHeaders
        : apiKeyFromDB.extraHeaders;
    if (apiKeyValue) {
      // Re-testing the STORED credential: pass the row id so a rotated
      // subscription refresh token is persisted back to this key instead
      // of discarded (which would leave the stored token dead).
      await testApiKeyOrThrow({
        organizationId,
        provider: apiKeyFromDB.provider,
        apiKey: apiKeyValue,
        baseUrl: testBaseUrl,
        extraHeaders: testExtraHeaders,
        providerApiKeyId: apiKeyFromDB.id,
      });
    } else if (
      apiKeyFromDB.provider === "azure" &&
      isAzureOpenAiEntraIdEnabled()
    ) {
      await testKeylessAzureEntraOrThrow(
        "runtime",
        testBaseUrl,
        testExtraHeaders,
        body.azureIdentity !== undefined
          ? body.azureIdentity
          : apiKeyFromDB.azureIdentity,
      );
    } else if (apiKeyFromDB.provider === "gemini" && isVertexAiEnabled()) {
      await testKeylessVertexAiOrThrow(effectiveVertexAiSettings);
    } else if (
      apiKeyFromDB.provider === "anthropic" &&
      isAnthropicKeylessAuthEnabled()
    ) {
      // Re-test the configured keyless Anthropic runtime settings.
      await testApiKeyOrThrow({
        organizationId,
        provider: apiKeyFromDB.provider,
        apiKey: "",
        baseUrl: testBaseUrl,
        extraHeaders: testExtraHeaders,
      });
    } else if (
      isProviderApiKeyOptional({
        provider: apiKeyFromDB.provider,
        // azure is handled above; only self-hosted Ollama/vLLM fall here.
        azureEntraIdEnabled: false,
      })
    ) {
      // Self-hosted provider with no stored key — re-test connectivity so a
      // newly-set Base URL that can't be reached (e.g. Docker localhost)
      // surfaces with a helpful hint.
      await testKeylessConnectivityOrThrow(
        apiKeyFromDB.provider,
        testBaseUrl,
        testExtraHeaders,
      );
    } else {
      throw new ApiError(
        400,
        "Cannot update Base URL, Inference URL, or extra headers without existing API key",
      );
    }
  }

  // Build update object
  const updateData: Partial<{
    name: string;
    baseUrl: string | null;
    inferenceBaseUrl: string | null;
    extraHeaders: Record<string, string> | null;
    azureIdentity: AzureIdentity | null;
    vertexAiSettings: VertexAiSettings | null;
    secretId: string | null;
    isPrimary: boolean;
  }> = {};

  if (body.name) {
    updateData.name = body.name;
  }

  if (body.baseUrl !== undefined) {
    updateData.baseUrl = body.baseUrl;
  }

  if (body.inferenceBaseUrl !== undefined) {
    updateData.inferenceBaseUrl = body.inferenceBaseUrl;
  }

  if (body.extraHeaders !== undefined) {
    updateData.extraHeaders = body.extraHeaders;
  }

  if (body.azureIdentity !== undefined) {
    updateData.azureIdentity = normalizeAzureIdentity(body.azureIdentity);
  }

  if (body.vertexAiSettings !== undefined) {
    updateData.vertexAiSettings = normalizeVertexAiSettings(
      body.vertexAiSettings,
    );
  }

  if (body.isPrimary !== undefined) {
    updateData.isPrimary = body.isPrimary;
  }

  if (newSecretId) {
    updateData.secretId = newSecretId;
  }

  if (Object.keys(updateData).length > 0) {
    try {
      await writeKeyWithStoredSecret(newSecretId, () =>
        LlmProviderApiKeyModel.update(params.id, updateData),
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ApiError(
          409,
          "Another primary key for this provider and scope was set concurrently. Please retry.",
        );
      }
      throw error;
    }
  }

  if (storedCredentialValue !== undefined) {
    await LlmProviderApiKeyModel.recordCredentialKind({
      id: params.id,
      apiKeyValue: storedCredentialValue,
    });
  }

  if (body.apiKey) {
    await LlmProviderApiKeyModel.setRequiresReauthentication({
      id: params.id,
      requiresReauthentication: false,
    });
  }

  // Only touch labels when the caller sent them, so an update that omits
  // the field leaves existing labels alone.
  if (body.labels !== undefined) {
    await LlmProviderApiKeyLabelModel.syncLabels(params.id, body.labels);
  }

  const updated = await LlmProviderApiKeyModel.findById(params.id);
  if (!updated) {
    throw new ApiError(404, "LLM provider API key not found");
  }
  return {
    ...updated,
    labels: await LlmProviderApiKeyLabelModel.getLabelsFor(updated.id),
    createdBy: await CreatedByModel.resolveOne(
      CreatedByModel.id(updated, updated.createdBy),
    ),
  };
}

export async function deleteLlmProviderApiKey(params: {
  id: string;
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  const apiKey = await LlmProviderApiKeyModel.findById(params.id);

  if (!apiKey || apiKey.organizationId !== organizationId) {
    throw new ApiError(404, "LLM provider API key not found");
  }

  assertApiKeyIsNotSystem(apiKey);

  // Check authorization based on scope
  await authorizeApiKeyAccess({
    action: "delete",
    apiKey,
    userId,
    organizationId,
  });

  await deleteProviderApiKeyAtomically({
    apiKeyId: apiKey.id,
    organizationId,
    userId,
  });
  await cleanupOrphanedModels("single");

  return { success: true };
}
