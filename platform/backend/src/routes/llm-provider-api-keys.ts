import { randomUUID } from "node:crypto";
import {
  credentialRequiresPerUserScope,
  isCredentialLevelSubscriptionProvider,
  isProviderApiKeyOptional,
  isSubscriptionCredential,
  MAX_BULK_IDS,
  perUserCredentialLabel,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourcePermissionGrantSchema,
  ResourceSharedWithQuerySchema,
  RouteId,
  SupportedProvidersSchema,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { userHasPermission } from "@/auth";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import { isAnthropicKeylessAuthEnabled } from "@/clients/anthropic-keyless-auth";
import { isAzureOpenAiEntraIdEnabled } from "@/clients/azure-openai-credentials";
import {
  type BedrockSigV4Credentials,
  encodeBedrockSigV4Marker,
} from "@/clients/bedrock-credentials";
import { isVertexAiEnabled } from "@/clients/gemini-vertex-ai";
import logger from "@/logging";
import {
  CreatedByModel,
  LlmProviderApiKeyLabelModel,
  LlmProviderApiKeyModel,
  TeamModel,
} from "@/models";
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
  AzureIdentitySchema,
  constructResponseSchema,
  LabelWithDetailsSchema,
  LlmProviderApiKeyWithScopeInfoSchema,
  type ResourceVisibilityScope,
  type SelectSecret,
  VertexAiSettingsSchema,
} from "@/types";
import { isUniqueConstraintError } from "@/utils/db";
import { BulkOutcomeSchema, runBulk } from "./bulk-route";
import { registerEntityLabelRoutes } from "./entity-labels";

import {
  AZURE_IDENTITY_FIELD_DESCRIPTION,
  assertApiKeyIsNotSystem,
  assertAzureIdentityAllowed,
  assertVertexAiSettingsAllowed,
  assertNoGithubAppReference,
  assertPerUserCredentialOwnership,
  authorizeApiKeyAccess,
  buildBulkApiKeyAuditSnapshot,
  cleanupOrphanedModels,
  credentialPlan,
  deleteLlmProviderApiKey,
  deleteProviderApiKeyAtomically,
  getAvailableLlmProviderApiKeys,
  getChatApiKeySecretName,
  getLlmProviderApiKey,
  getVisibleLlmProviderApiKeys,
  normalizeAzureIdentity,
  normalizeVertexAiSettings,
  resolveRuntimeTestBaseUrl,
  testApiKeyOrThrow,
  testKeylessAzureEntraOrThrow,
  testKeylessVertexAiOrThrow,
  testKeylessConnectivityOrThrow,
  updateLlmProviderApiKey,
  UpdateLlmProviderApiKeyBodySchema,
  validateProviderAllowed,
  VERTEX_AI_SETTINGS_FIELD_DESCRIPTION,
  writeKeyWithStoredSecret,
} from "@/services/llm-provider-api-key";

const BulkDeleteLlmProviderApiKeysBodySchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(MAX_BULK_IDS),
});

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
            azureIdentity: AzureIdentitySchema.nullable()
              .optional()
              .describe(AZURE_IDENTITY_FIELD_DESCRIPTION),
            vertexAiSettings: VertexAiSettingsSchema.nullable()
              .optional()
              .describe(VERTEX_AI_SETTINGS_FIELD_DESCRIPTION),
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
                  geminiVertexAiEnabled: isVertexAiEnabled(),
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
      await assertLabelsWritable({
        organizationId,
        kind: "llmProviderApiKey",
        currentIds: [],
        nextLabels: body.labels,
      });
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
      if (body.isPrimary) {
        // A new primary demotes the current one, which code may own.
        await assertNotManaged({
          organizationId,
          kind: "llmProviderApiKey",
          ids: await LlmProviderApiKeyModel.findPrimaryIds({
            organizationId,
            provider: body.provider,
            userId: ownerId,
          }),
          refusedBecause: (label) =>
            `The current primary key for this provider is managed as code (label ${label}), so only a service account can choose another primary.`,
        });
      }
      CredentialResourcePermissions.validateProvider({
        provider: body.provider,
        apiKey: body.apiKey,
        ownerId,
        grants: body.initialGrants ?? [],
      });
      // Prevent creating Gemini API keys when Vertex AI is enabled
      validateProviderAllowed(body.provider, Boolean(body.apiKey));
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

      assertAzureIdentityAllowed({
        provider: body.provider,
        azureIdentity: body.azureIdentity,
        hasApiKey: Boolean(body.apiKey),
      });
      assertVertexAiSettingsAllowed({
        provider: body.provider,
        vertexAiSettings: body.vertexAiSettings,
        hasApiKey: Boolean(body.apiKey),
      });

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
          body.azureIdentity,
        );
        if (body.inferenceBaseUrl && body.inferenceBaseUrl !== body.baseUrl) {
          await testKeylessAzureEntraOrThrow(
            "runtime",
            body.inferenceBaseUrl,
            body.extraHeaders,
            body.azureIdentity,
          );
        }
      } else if (
        body.provider === "gemini" &&
        !actualApiKeyValue &&
        isVertexAiEnabled()
      ) {
        // Sign in with the connection's (or the deployment's) Google Cloud
        // identity and list its project's models before saving it.
        await testKeylessVertexAiOrThrow(body.vertexAiSettings);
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
          geminiVertexAiEnabled: isVertexAiEnabled(),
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
        createdApiKey = await writeKeyWithStoredSecret(secret?.id, () =>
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
              azureIdentity: normalizeAzureIdentity(body.azureIdentity),
              vertexAiSettings: normalizeVertexAiSettings(
                body.vertexAiSettings,
              ),
              scope,
              userId: ownerId,
              teamId: null,
              isPrimary: body.isPrimary ?? false,
            },
            // SPDX-SnippetBegin
            // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
            {
              initialPermissionGrants: body.initialGrants ?? [],
              apiKeyValue: actualApiKeyValue ?? null,
            },
            // SPDX-SnippetEnd
          ),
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
          geminiVertexAiEnabled: isVertexAiEnabled(),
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
      return reply.send(
        await getLlmProviderApiKey({
          id: params.id,
          organizationId,
          userId: user.id,
        }),
      );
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
        body: UpdateLlmProviderApiKeyBodySchema,
        response: constructResponseSchema(LlmProviderApiKeyWithScopeInfoSchema),
      },
    },
    async ({ params, body, organizationId, user }, reply) => {
      return reply.send(
        await updateLlmProviderApiKey({
          id: params.id,
          body,
          organizationId,
          userId: user.id,
        }),
      );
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
        uuidIds: true,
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
    async ({ params, organizationId, user }, reply) => {
      return reply.send(
        await deleteLlmProviderApiKey({
          id: params.id,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );
};

export default llmProviderApiKeyRoutes;
