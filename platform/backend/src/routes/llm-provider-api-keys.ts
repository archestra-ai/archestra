import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import {
  builtInProviderLabel,
  credentialRequiresPerUserScope,
  findResourceNameConflict,
  integrationLabel,
  isAnthropicOAuthToken,
  isCredentialLevelSubscriptionProvider,
  isGithubAppCredential,
  isProviderApiKeyOptional,
  isSameResourceName,
  isSubscriptionCredential,
  MAX_BULK_IDS,
  type ProviderPlan,
  parseLabelsParam,
  perUserCredentialLabel,
  providerDisplayNames,
  providerRequiresPerUserCredential,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourcePermissionGrantSchema,
  ResourceSharedWithQuerySchema,
  RouteId,
  type SupportedProvider,
  SupportedProvidersSchema,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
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
import {
  type NameClaim,
  providerKeyBaseUrlKey,
} from "@/models/_shared/name-claim";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import { testProviderApiKey } from "@/routes/chat/model-fetchers/registry";
import {
  getSecretValueForLlmProviderApiKey,
  secretManager,
} from "@/secrets-manager";
import { CredentialResourcePermissions } from "@/services/credential-resource-permissions";
import {
  assertPersonalSubscriptionAllowed,
  assertProviderPlanAllowed,
} from "@/services/integration-overrides";
import { modelSyncService } from "@/services/model-sync";
import { ResourcePermissions } from "@/services/resource-permissions";
import { withLatestRotatedRefreshToken } from "@/services/subscription-credential-rotation";
import {
  ApiError,
  constructResponseSchema,
  LabelWithDetailsSchema,
  type LlmProviderApiKey,
  LlmProviderApiKeyWithScopeInfoSchema,
  type ResourceVisibilityScope,
  type SelectSecret,
} from "@/types";
import { describeConnectionFailure } from "@/utils/connection-failure";
import { isUniqueConstraintError } from "@/utils/db";
import {
  dockerLocalhostConnectionHint,
  isConnectionFailureMessage,
} from "@/utils/docker-localhost-hint";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
} from "@/utils/name-conflict";
import { BulkOutcomeSchema, runBulk } from "./bulk-route";
import { registerEntityLabelRoutes } from "./entity-labels";

const BulkDeleteLlmProviderApiKeysBodySchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(MAX_BULK_IDS),
});

async function testApiKeyOrThrow(params: {
  provider: SupportedProvider;
  apiKey: string;
  baseUrl?: string | null;
  extraHeaders?: Record<string, string> | null;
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
        `Could not reach ${providerLabel} to validate the API key: ${describeConnectionFailure(error) ?? message}. Check the server's outbound network connectivity.${hint ? ` ${hint}` : ""}`,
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
async function testKeylessConnectivityOrThrow(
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
    // The cause in plain words and as a sentence of its own: the hint that
    // may follow is a second sentence, not a continuation of the first.
    const cause = describeConnectionFailure(error) ?? message;
    throw new ApiError(
      400,
      `Failed to connect to ${providerDisplayNames[provider]}: ${/[.!?]$/.test(cause) ? cause : `${cause}.`}${hint ? ` ${hint}` : ""}`,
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

async function testKeylessAzureEntraOrThrow(
  context: "discovery" | "runtime",
  baseUrl?: string | null,
  extraHeaders?: Record<string, string> | null,
): Promise<void> {
  try {
    await testProviderApiKey({
      provider: "azure",
      apiKey: "",
      baseUrl,
      extraHeaders,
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

function resolveRuntimeTestBaseUrl(params: {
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

const llmProviderApiKeyRoutes: FastifyPluginAsyncZod = async (fastify) => {
  registerEntityLabelRoutes(fastify, {
    basePath: "/api/llm-provider-api-keys",
    tag: "LLM Provider API Keys",
    entityNamePlural: "model provider API keys",
    model: LlmProviderApiKeyLabelModel,
    keysOperationId: RouteId.GetLlmProviderApiKeyLabelKeys,
    valuesOperationId: RouteId.GetLlmProviderApiKeyLabelValues,
  });

  // List all visible LLM provider API keys for the user
  fastify.get(
    "/api/llm-provider-api-keys",
    {
      schema: {
        operationId: RouteId.GetLlmProviderApiKeys,
        description:
          "Get all LLM provider API keys visible to the current user based on scope access",
        tags: ["LLM Provider API Keys"],
        querystring: z.object({
          search: z.string().trim().min(1).optional(),
          provider: SupportedProvidersSchema.optional(),
          labels: z
            .string()
            .optional()
            .describe(
              "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
            ),
          access: ResourceAccessQuerySchema,
          sharedWith: ResourceSharedWithQuerySchema,
          owner: ResourceOwnerQuerySchema,
        }),
        response: constructResponseSchema(
          z.array(LlmProviderApiKeyWithScopeInfoSchema),
        ),
      },
    },
    async ({ organizationId, user, query }, reply) => {
      return reply.send(
        await getVisibleLlmProviderApiKeys({
          query,
          userId: user.id,
          organizationId,
        }),
      );
    },
  );

  // Get available API keys for LLM-powered features
  fastify.get(
    "/api/llm-provider-api-keys/available",
    {
      schema: {
        operationId: RouteId.GetAvailableLlmProviderApiKeys,
        description:
          "Get LLM provider API keys available for the current user to use",
        tags: ["LLM Provider API Keys"],
        querystring: z.object({
          provider: SupportedProvidersSchema.optional(),
          /** Include a specific key by ID even if user doesn't have direct access (e.g. agent's configured key) */
          includeKeyId: z.string().uuid().optional(),
        }),
        response: constructResponseSchema(
          z.array(LlmProviderApiKeyWithScopeInfoSchema),
        ),
      },
    },
    async ({ organizationId, user, query }, reply) => {
      return reply.send(
        await getAvailableLlmProviderApiKeys({
          query,
          userId: user.id,
          organizationId,
        }),
      );
    },
  );

  // Create a new LLM provider API key
  fastify.post(
    "/api/llm-provider-api-keys",
    {
      schema: {
        operationId: RouteId.CreateLlmProviderApiKey,
        description:
          "Create a new LLM provider API key with specified visibility",
        tags: ["LLM Provider API Keys"],
        body: z
          .object({
            name: z.string().trim().min(1, "Name is required"),
            provider: SupportedProvidersSchema,
            apiKey: z.string().min(1).optional(),
            baseUrl: z.string().url().nullable().optional(),
            inferenceBaseUrl: z.string().url().nullable().optional(),
            extraHeaders: z
              .record(z.string(), z.string())
              .nullable()
              .optional(),
            shared: z
              .boolean()
              .default(false)
              .describe(
                "Omitted or false: the key is yours alone (you own it and " +
                  "only you use it). True: a shared key with no owner, used " +
                  "by whoever its initialGrants reach. A service account " +
                  "cannot own a key, so it must send true.",
              ),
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
            initialGrants: z
              .array(ResourcePermissionGrantSchema)
              .max(200)
              .optional(),
          })
          // Strict: the retired scope/teamId fields are refused, not silently
          // dropped. Ownership is `shared`, the audience initialGrants.
          .strict()
          .refine(
            (data) => {
              const hasSigV4 = data.awsAccessKeyId && data.awsSecretAccessKey;
              if (hasSigV4) return data.provider === "bedrock";

              return (
                isProviderApiKeyOptional({
                  provider: data.provider,
                  azureEntraIdEnabled: isAzureOpenAiEntraIdEnabled(),
                  anthropicKeylessAuthEnabled: isAnthropicKeylessAuthEnabled(),
                }) || data.apiKey
              );
            },
            {
              message:
                "Either apiKey or AWS SigV4 credentials (Bedrock only) must be provided",
            },
          ),
        response: constructResponseSchema(LlmProviderApiKeyWithScopeInfoSchema),
      },
    },
    async ({ body, organizationId, user }, reply) => {
      assertNoGithubAppReference(body.apiKey);
      // A service account acts under a synthetic user id with no `users` row,
      // so it cannot be the owner (`user_id`) of a key. Refuse before the key
      // is tested or its secret is stored.
      if (!body.shared && isServiceAccountUserId(user.id)) {
        // Without an apiKey (a keyless provider) only the
        // provider decides whether the credential is per-user.
        const credential = { provider: body.provider, apiKey: body.apiKey };
        throw new ApiError(
          400,
          // A per-user credential cannot be shared either, so do not suggest it.
          credentialRequiresPerUserScope(credential)
            ? `${perUserCredentialLabel(credential)} keys are per-user, so a service account cannot hold one.`
            : "A service account cannot own a key. Set shared to true to create a shared key.",
        );
      }
      // Decision: a key is either the caller's own ("just for me": they own
      // it and only they use it) or shared (no owner; its grants are its
      // audience). The retired column mirrors that until it is dropped.
      const ownerId = body.shared ? null : user.id;
      const scope: ResourceVisibilityScope = body.shared ? "org" : "personal";
      CredentialResourcePermissions.validateProvider({
        provider: body.provider,
        apiKey: body.apiKey,
        ownerId,
        grants: body.initialGrants ?? [],
      });
      // Prevent creating Gemini API keys when Vertex AI is enabled
      validateProviderAllowed(body.provider);
      // …and providers, or a provider's API keys or personal subscriptions,
      // the organization's admins switched off. A GitHub Copilot key made
      // here is always a personal sign-in: the organization's plan comes only
      // from the GitHub App setup.
      await assertProviderPlanAllowed({
        organizationId,
        provider: body.provider,
        plan: credentialPlan({
          provider: body.provider,
          apiKey: body.apiKey,
        }),
      });

      assertPerUserCredentialOwnership({
        provider: body.provider,
        apiKey: body.apiKey,
        shared: body.shared,
      });
      if (!body.shared && body.initialGrants?.length) {
        throw new ApiError(
          400,
          "A key just for you is used by you alone, so it takes no grants. Create a shared key to give others access.",
        );
      }

      // Own keys are self-service: any authenticated user can connect their
      // own account / create a key only they can use (this is what lets
      // "basic users" link GitHub Copilot without elevated rights). Shared
      // keys require the create permission; who they reach is bounded by
      // what the creator may delegate (validateInitialGrants below).
      if (body.shared) {
        const canCreateSharedKeys = await userHasPermission(
          user.id,
          organizationId,
          "llmProviderApiKey",
          "create",
        );
        if (!canCreateSharedKeys) {
          throw new ApiError(
            403,
            "You need the llmProviderApiKey:create permission to create shared keys.",
          );
        }
      }

      const checkName = () =>
        assertProviderKeyNameIsFree({
          organizationId,
          provider: body.provider,
          scope,
          ownerId,
          name: body.name,
          baseUrl: body.baseUrl ?? null,
        });
      const nameClaim = await checkName();

      if (body.initialGrants?.length) {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissions.validateInitialGrants({
          organizationId,
          userId: user.id,
          resource: "llmProviderApiKey",
          grants: body.initialGrants,
          target: {
            id: randomUUID(),
            name: body.name,
            authorId: ownerId,
          },
        });
        // SPDX-SnippetEnd
      }

      let secret: SelectSecret | null = null;
      let actualApiKeyValue: string | null = null;
      const runtimeTestBaseUrl = body.inferenceBaseUrl ?? body.baseUrl;

      // Bedrock SigV4: store credentials as JSON in the secret payload, then
      // test using the marker-encoded form.
      if (body.awsAccessKeyId && body.awsSecretAccessKey) {
        if (body.provider !== "bedrock") {
          throw new ApiError(
            400,
            "AWS SigV4 credentials are only supported for the Bedrock provider",
          );
        }
        const sigV4: BedrockSigV4Credentials = {
          accessKeyId: body.awsAccessKeyId,
          secretAccessKey: body.awsSecretAccessKey,
          sessionToken: body.awsSessionToken,
        };
        actualApiKeyValue = encodeBedrockSigV4Marker(sigV4);
        await testApiKeyOrThrow({
          organizationId,
          provider: body.provider,
          apiKey: actualApiKeyValue,
          baseUrl: runtimeTestBaseUrl,
          extraHeaders: body.extraHeaders,
        });
        secret = await secretManager().createSecret(
          {
            accessKeyId: sigV4.accessKeyId,
            secretAccessKey: sigV4.secretAccessKey,
            ...(sigV4.sessionToken ? { sessionToken: sigV4.sessionToken } : {}),
          },
          getChatApiKeySecretName({ scope, teamId: null, userId: user.id }),
        );
      } else if (body.apiKey) {
        actualApiKeyValue = body.apiKey;
        // Test the API key before saving
        await testApiKeyOrThrow({
          organizationId,
          provider: body.provider,
          apiKey: actualApiKeyValue,
          baseUrl: runtimeTestBaseUrl,
          extraHeaders: body.extraHeaders,
        });

        // Validating a subscription credential redeems its refresh token, and
        // the issuer may rotate it — invalidating the submitted one. Persist
        // the newest token or the stored credential is dead on arrival and the
        // first chat request demands a reconnect.
        actualApiKeyValue = withLatestRotatedRefreshToken(actualApiKeyValue);

        secret = await secretManager().createSecret(
          { apiKey: actualApiKeyValue },
          getChatApiKeySecretName({ scope, teamId: null, userId: user.id }),
        );
      }

      if (
        body.provider === "azure" &&
        !actualApiKeyValue &&
        isAzureOpenAiEntraIdEnabled()
      ) {
        await testKeylessAzureEntraOrThrow(
          "discovery",
          body.baseUrl,
          body.extraHeaders,
        );
        if (body.inferenceBaseUrl && body.inferenceBaseUrl !== body.baseUrl) {
          await testKeylessAzureEntraOrThrow(
            "runtime",
            body.inferenceBaseUrl,
            body.extraHeaders,
          );
        }
      } else if (
        body.provider === "anthropic" &&
        !actualApiKeyValue &&
        isAnthropicKeylessAuthEnabled()
      ) {
        // Exercise the configured keyless credential and model listing end to
        // end, whether it comes from Vertex AI, WIF, or Azure Foundry.
        await testApiKeyOrThrow({
          organizationId,
          provider: body.provider,
          apiKey: "",
          baseUrl: runtimeTestBaseUrl,
          extraHeaders: body.extraHeaders,
        });
      } else if (
        !actualApiKeyValue &&
        isProviderApiKeyOptional({
          provider: body.provider,
          // azure is handled by the keyless Entra branch above; only the
          // always-optional self-hosted providers (Ollama, vLLM) fall here.
          azureEntraIdEnabled: false,
        })
      ) {
        // No API key for a self-hosted provider — still verify connectivity so
        // connection errors (e.g. the Docker localhost trap) surface with a
        // helpful hint instead of silently creating an unusable key.
        await testKeylessConnectivityOrThrow(
          body.provider,
          runtimeTestBaseUrl,
          body.extraHeaders,
        );
      }

      if (
        !secret &&
        !isProviderApiKeyOptional({
          provider: body.provider,
          azureEntraIdEnabled: isAzureOpenAiEntraIdEnabled(),
          anthropicKeylessAuthEnabled: isAnthropicKeylessAuthEnabled(),
        })
      ) {
        throw new ApiError(
          400,
          "Secret creation failed, cannot create API key",
        );
      }

      // Create the API key record. The model demotes the current primary in
      // the same transaction; a unique violation here means a concurrent
      // writer won the race — surface it as a conflict, not a 500.
      let createdApiKey: Awaited<
        ReturnType<typeof LlmProviderApiKeyModel.create>
      >;
      try {
        // The name is settled inside, so the secret is deleted only when the
        // key is not saved, and the catch below sees no name violation.
        createdApiKey = await writeKeyWithStoredSecret(secret?.id, () =>
          saveWithNameCheck({
            checked: nameClaim,
            recheck: checkName,
            write: (nameClaim) =>
              LlmProviderApiKeyModel.create(
                {
                  organizationId,
                  createdBy: user.id,
                  name: body.name,
                  provider: body.provider,
                  secretId: secret?.id ?? null,
                  baseUrl: body.baseUrl ?? null,
                  inferenceBaseUrl: body.inferenceBaseUrl ?? null,
                  extraHeaders: body.extraHeaders ?? null,
                  scope,
                  userId: ownerId,
                  teamId: null,
                  isPrimary: body.isPrimary ?? false,
                },
                {
                  // SPDX-SnippetBegin
                  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
                  initialPermissionGrants: body.initialGrants ?? [],
                  apiKeyValue: actualApiKeyValue ?? null,
                  // SPDX-SnippetEnd
                  nameClaim,
                },
              ),
            isNameViolation: isProviderKeyNameViolation,
            taken: () =>
              providerKeyNameTaken({
                name: body.name,
                baseUrl: body.baseUrl ?? null,
              }),
          }),
        );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          await checkName();
          throw new ApiError(
            409,
            "Another primary key for this provider and scope was set concurrently. Please retry.",
          );
        }
        throw error;
      }

      if (body.labels?.length) {
        await LlmProviderApiKeyLabelModel.syncLabels(
          createdApiKey.id,
          body.labels,
        );
      }

      // Sync models for the new API key before returning so the frontend
      // can immediately show available models after creation.
      // For optional-key providers (Ollama, vLLM), sync even without an API key value.
      const canSync =
        actualApiKeyValue ||
        isProviderApiKeyOptional({
          provider: body.provider,
          azureEntraIdEnabled: isAzureOpenAiEntraIdEnabled(),
          anthropicKeylessAuthEnabled: isAnthropicKeylessAuthEnabled(),
        });
      if (canSync) {
        try {
          await modelSyncService.syncModelsForApiKey({
            apiKeyId: createdApiKey.id,
            provider: body.provider,
            apiKeyValue: actualApiKeyValue ?? "",
            // Model sync uses the discovery endpoint; runtime calls use inferenceBaseUrl.
            baseUrl: body.baseUrl,
            extraHeaders: body.extraHeaders ?? null,
          });
        } catch (error) {
          // Model sync failure shouldn't block API key creation
          logger.error(
            {
              apiKeyId: createdApiKey.id,
              provider: body.provider,
              errorMessage:
                error instanceof Error ? error.message : String(error),
            },
            "Failed to sync models for new API key",
          );
        }

        try {
          await modelSyncService.maybeAutoSetOrgDefaultModel({
            organizationId,
            apiKeyId: createdApiKey.id,
            provider: body.provider,
          });
        } catch (error) {
          // Auto-default selection is best-effort; never block key creation.
          logger.error(
            {
              apiKeyId: createdApiKey.id,
              provider: body.provider,
              errorMessage:
                error instanceof Error ? error.message : String(error),
            },
            "Failed to auto-select org default model for new API key",
          );
        }
      }

      return reply.send({
        ...createdApiKey,
        labels: await LlmProviderApiKeyLabelModel.getLabelsFor(
          createdApiKey.id,
        ),
        createdBy: await CreatedByModel.resolveOne(
          CreatedByModel.id(createdApiKey, createdApiKey.createdBy),
        ),
      });
    },
  );

  // Get a single LLM provider API key
  fastify.get(
    "/api/llm-provider-api-keys/:id",
    {
      schema: {
        operationId: RouteId.GetLlmProviderApiKey,
        description: "Get a specific LLM provider API key",
        tags: ["LLM Provider API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(LlmProviderApiKeyWithScopeInfoSchema),
      },
    },
    async ({ params, organizationId, user }, reply) => {
      // Subscription metadata included: the edit dialog's URL-param path
      // resolves a single key through this route and needs the derived kind to
      // reopen a subscription key on its connected card rather than the
      // API-key tab.
      const storedApiKey = await LlmProviderApiKeyModel.findById(params.id);

      if (!storedApiKey || storedApiKey.organizationId !== organizationId) {
        throw new ApiError(404, "LLM provider API key not found");
      }

      // Check visibility based on scope
      const userTeamIds = await TeamModel.getUserTeamIds(user.id);
      const isLlmProviderApiKeyAdmin = await ResourcePermissions.allows({
        userId: user.id,
        organizationId,
        resource: "llmProviderApiKey",
        scope: "*",
        action: "update",
      });

      const visible = await LlmProviderApiKeyModel.getVisibleKeys(
        organizationId,
        user.id,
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

      return reply.send({
        ...apiKey,
        labels: await LlmProviderApiKeyLabelModel.getLabelsFor(apiKey.id),
        createdBy: await CreatedByModel.resolveOne(
          CreatedByModel.id(apiKey, apiKey.createdBy),
        ),
      });
    },
  );

  // Update an LLM provider API key
  fastify.patch(
    "/api/llm-provider-api-keys/:id",
    {
      schema: {
        operationId: RouteId.UpdateLlmProviderApiKey,
        description:
          "Update an LLM provider API key (name, API key value, or runtime connection settings)",
        tags: ["LLM Provider API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        body: z
          .object({
            name: z.string().trim().min(1, "Name is required").optional(),
            apiKey: z.string().min(1).optional(),
            baseUrl: z.string().url().nullable().optional(),
            inferenceBaseUrl: z.string().url().nullable().optional(),
            extraHeaders: z
              .record(z.string(), z.string())
              .nullable()
              .optional(),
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
              message:
                "Either apiKey or AWS SigV4 credentials must be provided",
            },
          ),
        response: constructResponseSchema(LlmProviderApiKeyWithScopeInfoSchema),
      },
    },
    async ({ params, body, organizationId, user }, reply) => {
      assertNoGithubAppReference(body.apiKey);
      const apiKeyFromDB = await LlmProviderApiKeyModel.findById(params.id);

      if (!apiKeyFromDB || apiKeyFromDB.organizationId !== organizationId) {
        throw new ApiError(404, "LLM provider API key not found");
      }

      // Check authorization based on current scope
      await authorizeApiKeyAccess({
        apiKey: apiKeyFromDB,
        userId: user.id,
        organizationId,
      });

      assertSystemKeyCredentialsUnchanged({ apiKey: apiKeyFromDB, body });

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

      const checkName = async () => {
        if (body.name === undefined && body.baseUrl === undefined)
          return undefined;
        const keys = await LlmProviderApiKeyModel.listNamesForProvider({
          organizationId,
          provider: apiKeyFromDB.provider,
        });
        const current = keys.find((key) => key.id === params.id);
        if (!current) throw new ApiError(404, "LLM provider API key not found");
        const name = body.name ?? current.name;
        const baseUrl =
          body.baseUrl === undefined ? current.baseUrl : body.baseUrl;
        const claim = await assertProviderKeyNameIsFree(
          {
            organizationId,
            provider: apiKeyFromDB.provider,
            scope: current.scope,
            ownerId: current.userId,
            name,
            baseUrl,
            editingId: current.id,
          },
          keys,
        );
        return {
          claim,
          name,
          baseUrl,
          expectedName: current.name,
          expectedBaseUrl: current.baseUrl,
        };
      };
      const nameClaim = await checkName();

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
          await secretManager().updateSecret(
            apiKeyFromDB.secretId,
            secretPayload,
          );
        } else {
          const secret = await secretManager().createSecret(
            secretPayload,
            getChatApiKeySecretName({
              scope: newScope,
              teamId: newTeamId,
              userId: user.id,
            }),
          );
          newSecretId = secret.id;
        }
        storedCredentialValue = testValue;
      } else if (
        body.baseUrl !== undefined ||
        body.inferenceBaseUrl !== undefined ||
        body.extraHeaders !== undefined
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
          );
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

      if (body.isPrimary !== undefined) {
        updateData.isPrimary = body.isPrimary;
      }

      if (newSecretId) {
        updateData.secretId = newSecretId;
      }

      if (Object.keys(updateData).length > 0) {
        try {
          // The name is settled inside, so the secret is deleted only when the
          // key is not saved, and the catch below sees no name violation.
          await writeKeyWithStoredSecret(newSecretId, () =>
            saveWithNameCheck({
              checked: nameClaim,
              recheck: checkName,
              write: (nameClaim) =>
                LlmProviderApiKeyModel.update(params.id, updateData, {
                  nameClaim,
                }),
              isNameViolation: isProviderKeyNameViolation,
              taken: () => providerKeyNameTaken(nameClaim ?? apiKeyFromDB),
            }),
          );
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            await checkName();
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
      return reply.send({
        ...updated,
        labels: await LlmProviderApiKeyLabelModel.getLabelsFor(updated.id),
        createdBy: await CreatedByModel.resolveOne(
          CreatedByModel.id(updated, updated.createdBy),
        ),
      });
    },
  );

  // Reconnect (re-authenticate) the caller's own personal subscription key.
  // Self-service on purpose: connecting a subscription is self-service (the
  // create route + device flows carry no permission requirement), so RECONNECTING
  // the same credential after it expires must not suddenly demand
  // llmProviderApiKey:update — that stranded default members in a loop where
  // the sign-in completed but the rotated credential could never be saved.
  fastify.post(
    "/api/llm-provider-api-keys/:id/reconnect",
    {
      schema: {
        operationId: RouteId.ReconnectLlmProviderApiKey,
        description:
          "Re-authenticate the caller's own personal subscription key in place, rotating its stored credential",
        tags: ["LLM Provider API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        body: z.object({
          /** The fresh device-flow credential for the same subscription. */
          apiKey: z.string().min(1),
        }),
        response: constructResponseSchema(LlmProviderApiKeyWithScopeInfoSchema),
      },
    },
    async ({ params, body, organizationId, user }, reply) => {
      const keyRow = await LlmProviderApiKeyModel.findById(params.id);
      if (!keyRow || keyRow.organizationId !== organizationId) {
        throw new ApiError(404, "LLM provider API key not found");
      }
      // Another user's own key is invisible (404, matching the GET route);
      // a key nobody owns goes through the regular permission-gated edit flow.
      if (keyRow.userId !== null && keyRow.userId !== user.id) {
        throw new ApiError(404, "LLM provider API key not found");
      }
      if (keyRow.userId === null) {
        throw new ApiError(
          400,
          "Only personal subscription keys can be reconnected — shared keys use the regular edit flow.",
        );
      }
      // A reconnect puts a sign-in back into service, so a personal
      // subscription the admins turned off stays as it is.
      await assertPersonalSubscriptionAllowed({
        organizationId,
        provider: keyRow.provider,
      });
      // The new credential must be subscription material for this key's
      // provider: a per-user provider's own token (GitHub/Microsoft Copilot) or
      // a marker-encoded subscription credential (ChatGPT, X Premium). A plain
      // API key must go through the permission-gated edit flow instead.
      if (
        !credentialRequiresPerUserScope({
          provider: keyRow.provider,
          apiKey: body.apiKey,
        })
      ) {
        throw new ApiError(
          400,
          "Reconnect only accepts a subscription sign-in credential — to change an API key, use the regular edit flow.",
        );
      }
      // For providers that also take plain API keys, the ROW must already hold
      // a subscription credential — reconnect refreshes a sign-in, it does not
      // convert an API key into one. An unreadable stored secret (e.g. rotated
      // encryption key) still qualifies: recovery is exactly the point.
      if (
        isCredentialLevelSubscriptionProvider(keyRow.provider) &&
        keyRow.secretId
      ) {
        const storedValue = await getSecretValueForLlmProviderApiKey(
          keyRow.secretId,
        );
        if (
          storedValue !== undefined &&
          !isSubscriptionCredential(storedValue)
        ) {
          throw new ApiError(
            400,
            "This key stores a plain API key, not a subscription sign-in — use the regular edit flow.",
          );
        }
      }

      // Validate by redeeming. The manager stashes any rotation so the
      // persisted credential carries the newest refresh token.
      await testApiKeyOrThrow({
        organizationId,
        provider: keyRow.provider,
        apiKey: body.apiKey,
        baseUrl: resolveRuntimeTestBaseUrl({ body: {}, apiKey: keyRow }),
        extraHeaders: keyRow.extraHeaders,
      });
      const latestValue = withLatestRotatedRefreshToken(body.apiKey);

      if (keyRow.secretId) {
        await secretManager().updateSecret(keyRow.secretId, {
          apiKey: latestValue,
        });
      } else {
        const secret = await secretManager().createSecret(
          { apiKey: latestValue },
          getChatApiKeySecretName({
            scope: "personal",
            teamId: null,
            userId: user.id,
          }),
        );
        await writeKeyWithStoredSecret(secret.id, () =>
          LlmProviderApiKeyModel.update(keyRow.id, { secretId: secret.id }),
        );
      }
      await LlmProviderApiKeyModel.recordCredentialKind({
        id: keyRow.id,
        apiKeyValue: latestValue,
      });

      await LlmProviderApiKeyModel.setRequiresReauthentication({
        id: keyRow.id,
        requiresReauthentication: false,
      });
      const updated = await LlmProviderApiKeyModel.findById(keyRow.id);
      if (!updated) {
        throw new ApiError(404, "LLM provider API key not found");
      }
      return reply.send({
        ...updated,
        labels: await LlmProviderApiKeyLabelModel.getLabelsFor(updated.id),
        createdBy: await CreatedByModel.resolveOne(
          CreatedByModel.id(updated, updated.createdBy),
        ),
      });
    },
  );

  // Delete several LLM provider API keys in one request.
  fastify.delete(
    "/api/llm-provider-api-keys/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteLlmProviderApiKeys,
        description:
          "Delete several LLM provider API keys in one request. Keys outside " +
          "the caller's organization and protected system keys are reported " +
          "in `failed` while the remaining keys are deleted. Virtual API keys " +
          "and OAuth clients that mapped only a deleted key are deleted with " +
          "it; those that also map other provider keys keep those. Knowledge " +
          "base settings that used a deleted key are cleared.",
        tags: ["LLM Provider API Keys"],
        body: BulkDeleteLlmProviderApiKeysBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, user } = request;
      const [userTeamIds, isLlmProviderApiKeyAdmin] = await Promise.all([
        TeamModel.getUserTeamIds(user.id),
        ResourcePermissions.allows({
          userId: user.id,
          organizationId,
          resource: "llmProviderApiKey",
          scope: "*",
          action: "update",
        }),
      ]);

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "LLM provider API keys bulk delete",
        notFoundMessage: "LLM provider API key not found",
        unexpectedMessage: "Could not delete this LLM provider API key",
        // The organization condition is part of the query, so foreign ids never
        // resolve to a row in memory or disclose their names in the outcome.
        load: async (ids) =>
          new Map(
            (
              await LlmProviderApiKeyModel.getVisibleKeys(
                organizationId,
                user.id,
                userTeamIds,
                isLlmProviderApiKeyAdmin,
                { ids },
              )
            ).map((apiKey) => [apiKey.id, apiKey]),
          ),
        describe: (apiKey) => apiKey.name,
        authorize: async (apiKey) => {
          assertApiKeyIsNotSystem(apiKey);
          await authorizeApiKeyAccess({
            action: "delete",
            apiKey,
            userId: user.id,
            organizationId,
          });
        },
        applyEach: (apiKey) =>
          deleteProviderApiKeyAtomically({
            apiKeyId: apiKey.id,
            organizationId,
            userId: user.id,
            headers: request.headers,
          }),
        audit: {
          target: request,
          snapshot: (ids) =>
            buildBulkApiKeyAuditSnapshot({
              ids,
              organizationId,
              userId: user.id,
              userTeamIds,
              isLlmProviderApiKeyAdmin,
            }),
        },
      });

      // Model links cascade with the keys. Sweep once after the whole batch,
      // rather than re-scanning global models after each successful row.
      if (outcome.succeeded.length > 0) await cleanupOrphanedModels("bulk");
      if (outcome.succeeded.length === 0) request.auditSkip = true;

      return reply.send(outcome);
    },
  );

  // Delete an LLM provider API key
  fastify.delete(
    "/api/llm-provider-api-keys/:id",
    {
      schema: {
        operationId: RouteId.DeleteLlmProviderApiKey,
        description:
          "Delete an LLM provider API key. Virtual API keys and OAuth clients " +
          "that mapped only this key are deleted with it; those that also map " +
          "other provider keys keep those. Knowledge base settings that used " +
          "the key are cleared.",
        tags: ["LLM Provider API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, organizationId, user, headers }, reply) => {
      const apiKey = await LlmProviderApiKeyModel.findById(params.id);

      if (!apiKey || apiKey.organizationId !== organizationId) {
        throw new ApiError(404, "LLM provider API key not found");
      }

      assertApiKeyIsNotSystem(apiKey);

      // Check authorization based on scope
      await authorizeApiKeyAccess({
        action: "delete",
        apiKey,
        userId: user.id,
        organizationId,
      });

      await deleteProviderApiKeyAtomically({
        apiKeyId: apiKey.id,
        organizationId,
        userId: user.id,
        headers,
      });
      await cleanupOrphanedModels("single");

      return reply.send({ success: true });
    },
  );
};

/**
 * Per-user credentials — GitHub/Microsoft Copilot, and a ChatGPT-subscription
 * (Codex) key on `openai` — hold an individual's token, so a shared key would
 * share one person's credential with everyone. Only own keys may hold them;
 * each user links their own account.
 */
function assertPerUserCredentialOwnership(params: {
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
function credentialPlan(params: {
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
async function authorizeApiKeyAccess(params: {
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

function assertApiKeyIsNotSystem(apiKey: { isSystem: boolean }): void {
  if (apiKey.isSystem) {
    throw new ApiError(400, "System API keys cannot be deleted");
  }
}

/**
 * Write a key row that refers to a secret stored just before it. If the write
 * fails, or finds no row because the key was deleted meanwhile, delete that
 * secret so it is not left behind with no key referring to it.
 */
async function writeKeyWithStoredSecret<T>(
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

async function deleteProviderApiKeyAtomically(params: {
  apiKeyId: string;
  organizationId: string;
  userId: string;
  headers: IncomingHttpHeaders;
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
  headers: IncomingHttpHeaders;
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
async function cleanupOrphanedModels(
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

async function buildBulkApiKeyAuditSnapshot(params: {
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

function getChatApiKeySecretName({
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
 * Throws ApiError if Gemini provider is requested while Vertex AI is enabled.
 */
export function validateProviderAllowed(provider: SupportedProvider): void {
  if (provider === "gemini" && isVertexAiEnabled()) {
    throw new ApiError(
      400,
      "Cannot create Gemini API key: Vertex AI is configured. Gemini uses Application Default Credentials instead of API keys.",
    );
  }
}

export default llmProviderApiKeyRoutes;

// =============================================================================
// Reads shared with the new-chat bootstrap (routes/bootstrap.ts). Each returns
// exactly what its endpoint above sends.
// =============================================================================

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

  return LlmProviderApiKeyModel.getVisibleKeys(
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

  const bestModelsByApiKeyId =
    await LlmProviderApiKeyModelLinkModel.getBestModelsForApiKeys(
      apiKeys.map((key) => key.id),
    );

  const apiKeysWithBestModel = apiKeys.map((key) => ({
    ...key,
    bestModelId: bestModelsByApiKeyId.get(key.id)?.id ?? null,
  }));
  return apiKeysWithBestModel;
}

/**
 * Lists and pickers tell the keys of a provider apart by name and Base URL,
 * so two keys of the same owner (or two shared keys) cannot have both in
 * common; case and spacing do not make a new name. A key saved before this
 * rule keeps its name and Base URL until one of them changes.
 */
async function assertProviderKeyNameIsFree(
  params: {
    organizationId: string;
    provider: SupportedProvider;
    scope?: string | null;
    /** Null for a shared key or an ownerless personal key. */
    ownerId: string | null;
    name: string;
    baseUrl: string | null;
    editingId?: string;
  },
  checkedKeys?: Awaited<
    ReturnType<typeof LlmProviderApiKeyModel.listNamesForProvider>
  >,
): Promise<NameClaim> {
  const keys =
    checkedKeys ?? (await LlmProviderApiKeyModel.listNamesForProvider(params));
  const current = keys.find((key) => key.id === params.editingId);
  if (
    current &&
    isSameResourceName(current.name, params.name) &&
    sameBaseUrl(current.baseUrl, params.baseUrl)
  ) {
    return { keep: current.name };
  }
  if (params.ownerId === null && params.scope === "personal") {
    return "take";
  }
  const conflict = findResourceNameConflict(
    keys.filter(
      (key) =>
        key.id !== params.editingId &&
        key.userId === params.ownerId &&
        (params.ownerId !== null || key.scope !== "personal") &&
        sameBaseUrl(key.baseUrl, params.baseUrl),
    ),
    params.name,
  );
  if (conflict) {
    throw providerKeyNameTaken({
      name: conflict.name,
      baseUrl: params.baseUrl,
    });
  }
  return "take";
}

/** The answer of the name check, also given when a save loses a race for a name. */
function providerKeyNameTaken(params: {
  name: string;
  baseUrl: string | null;
}): ApiError {
  return new ApiError(
    409,
    `A key named "${params.name}" already exists for this provider${params.baseUrl ? " and Base URL" : ""}. Give this key a different name.`,
  );
}

/** A save that lost a race for a key name at the database. */
const isProviderKeyNameViolation = isResourceNameClaimViolation;

/** Base URLs that differ only by a trailing slash reach the same server. */
function sameBaseUrl(left: string | null, right: string | null): boolean {
  return providerKeyBaseUrlKey(left) === providerKeyBaseUrlKey(right);
}

/**
 * Only the GitHub Copilot plan setup stores a GitHub App reference, after
 * checking the App and its organization. A key value that looks like one is
 * refused here, before anything reads or stores it.
 */
function assertNoGithubAppReference(apiKey: string | null | undefined) {
  if (isGithubAppCredential(apiKey))
    throw new ApiError(
      400,
      "Connect a GitHub Copilot enterprise plan from its own setup, not as an API key.",
    );
}
