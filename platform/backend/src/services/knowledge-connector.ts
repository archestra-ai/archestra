// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import { randomUUID } from "node:crypto";
import {
  MAX_PERMISSION_SYNC_INTERVAL_SECONDS,
  MIN_PERMISSION_SYNC_INTERVAL_SECONDS,
  PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE,
  ResourcePermissionGrantSchema,
  TextSearchLanguageSchema,
} from "@archestra/shared";
import { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { enterpriseTier } from "@/enterprise-tier";
import { supersedePermissionSyncAfterSettingsChange } from "@/knowledge-base/connector-settings-change";
import {
  githubRepositorySettingsWriteError,
  githubSyncConfigurationChanged,
} from "@/knowledge-base/github-settings-compatibility";
import logger from "@/logging";
import { RuntimeCredentialDefinitionModel, TaskModel } from "@/models";
import { findAccessibleKnowledgeBase } from "@/services/knowledge-base-access";
import { ResourcePermissions } from "@/services/resource-permissions";

import { userHasPermission } from "@/auth/utils";
import {
  checkAutoSyncPermissionSyncSupported,
  checkCanSetAutoSyncPermissionsVisibility,
  didKnowledgeSourceAclInputsChange,
  isTeamScopedWithoutTeams,
  knowledgeSourceAccessControlService,
} from "@/knowledge-base";
import { getGoogleDriveOAuthClient } from "@/knowledge-base/connectors/gdrive/gdrive-oauth";
import { reconcileP4ShimForConnector } from "@/knowledge-base/connectors/perforce/p4-shim-service";
import { getConnector } from "@/knowledge-base/connectors/registry";
import {
  mfilesAuthMethodGateViolation,
  mfilesConnectorGateViolation,
} from "@/knowledge-base/mfiles-gates";
import { salesforceAuthPolicyViolation } from "@/knowledge-base/salesforce-auth-policy";
import {
  CreatedByModel,
  GithubAppConfigModel,
  KnowledgeBaseConnectorLabelModel,
  KnowledgeBaseConnectorModel,
} from "@/models";
import { secretManager } from "@/secrets-manager";
import {
  assertCanAssignEnvironment,
  resolveDefaultEnvironmentForNewResource,
} from "@/services/environments/environment";
import { hiddenKnowledgeConnectorViolation } from "@/services/integration-overrides";
import { taskQueueService } from "@/task-queue";
import {
  ApiError,
  type ConnectorConfig,
  ConnectorConfigSchema,
  type ConnectorCredentials,
  ConnectorCredentialsSchema,
  KnowledgeSourceVisibilitySchema,
  LabelWithDetailsSchema,
  UserSelectableConnectorTypeSchema,
} from "@/types";

/**
 * Knowledge connector writes shared by the connector routes and the Archestra
 * knowledge tools.
 */

// 0 = follow the documents sync schedule (no interval-scheduled passes);
// anything else must clear the interval floor.
const PermissionSyncIntervalSchema = z
  .number()
  .int()
  .min(PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE)
  .refine(
    (value) =>
      value === PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE ||
      (value >= MIN_PERMISSION_SYNC_INTERVAL_SECONDS &&
        value <= MAX_PERMISSION_SYNC_INTERVAL_SECONDS),
    {
      message: `Permission sync interval must be ${PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE} (follow the documents sync schedule) or between ${MIN_PERMISSION_SYNC_INTERVAL_SECONDS} and ${MAX_PERMISSION_SYNC_INTERVAL_SECONDS} seconds`,
    },
  );

export const CreateConnectorBodySchema = z
  .object({
    name: z.string().min(1),
    description: z.string().nullable().optional(),
    syncPermissionsFromSource: z
      .boolean()
      .optional()
      .describe(
        "Mirror each document's access control from the source, so a " +
          "query only returns what the caller could open there. Needs " +
          "an enterprise license and a connector type that supports it.",
      ),
    connectorType: UserSelectableConnectorTypeSchema,
    config: ConnectorConfigSchema,
    // optional: GitHub App connectors authenticate via a referenced
    // github_app_configs row instead of an inline secret
    credentials: ConnectorCredentialsSchema.optional(),
    schedule: z.string().optional(),
    ftsLanguage: TextSearchLanguageSchema.optional(),
    permissionSyncIntervalSeconds: PermissionSyncIntervalSchema.optional(),
    enabled: z.boolean().optional(),
    knowledgeBaseIds: z.array(z.string()).optional(),
    environmentId: z.string().uuid().nullable().optional(),
    labels: z
      .array(LabelWithDetailsSchema)
      .optional()
      .describe(
        "Key/value labels. Omit to leave existing labels untouched; pass [] " +
          "to clear them.",
      ),
    initialGrants: z.array(ResourcePermissionGrantSchema).max(200).optional(),
  })
  // Strict: the retired visibility/teamIds fields are refused, not
  // silently dropped. Access is set with initialGrants, permission
  // sync with syncPermissionsFromSource.
  .strict();

/**
 * The Web Crawler's optional HTTP Basic credentials, stored in the shared
 * credential fields: the username in `email`, the password in `apiToken`.
 * Only those two fields are kept.
 */
function webCrawlerBasicAuthCredentials(credentials: {
  email?: string;
  apiToken?: string;
}): ConnectorCredentials {
  const username = credentials.email?.trim() ?? "";
  if (!username) {
    throw new ApiError(400, "Basic authentication requires a username");
  }
  // RFC 7617: the first colon separates the user-id from the password.
  if (username.includes(":")) {
    throw new ApiError(
      400,
      "The basic authentication username cannot contain ':'",
    );
  }
  return { email: username, apiToken: credentials.apiToken ?? "" };
}

/**
 * Create a connector as POST /api/connectors does: environment, licence, type
 * and config gates, GitHub credential references, the connector's secret,
 * labels, knowledge base links, and the first sync.
 *
 * `credentialsLater` (the Archestra tools, which never take secret values)
 * creates a connector that needs credentials without them: it has no secret
 * and no first sync until a person adds them in its settings, reported as
 * `awaitsCredentials`.
 */
export async function createConnector(params: {
  body: z.infer<typeof CreateConnectorBodySchema>;
  organizationId: string;
  userId: string;
  credentialsLater?: boolean;
}) {
  const { body, organizationId, userId, credentialsLater = false } = params;
  await assertLabelsWritable({
    organizationId,
    kind: "knowledgeConnector",
    currentIds: [],
    nextLabels: body.labels,
  });
  await assertNotManaged({
    organizationId,
    kind: "knowledgeBase",
    ids: body.knowledgeBaseIds ?? [],
  });
  const environmentId = await resolveNewConnectorEnvironmentId({
    userId: userId,
    organizationId,
    requested: body.environmentId,
  });
  await assertEnvironmentAssignable({
    userId: userId,
    organizationId,
    environmentId,
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (body.syncPermissionsFromSource) {
    // Enterprise license and connector-type support. The route already
    // requires the ordinary connector create permission.
    const violation = await checkCanSetAutoSyncPermissionsVisibility({
      connectorType: body.connectorType,
    });
    if (violation) {
      throw violation;
    }
  }
  // SPDX-SnippetEnd

  const mfilesViolation =
    mfilesConnectorGateViolation(body.connectorType) ??
    mfilesAuthMethodGateViolation({ nextConfig: body.config });
  if (mfilesViolation) {
    throw new ApiError(403, mfilesViolation);
  }

  const hiddenTypeViolation = await hiddenKnowledgeConnectorViolation({
    organizationId,
    connectorType: body.connectorType,
  });
  if (hiddenTypeViolation) {
    throw new ApiError(403, hiddenTypeViolation);
  }

  if (body.initialGrants?.length) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.validateInitialGrants({
      organizationId,
      userId: userId,
      resource: "knowledgeConnector",
      grants: body.initialGrants,
      target: {
        id: randomUUID(),
        name: body.name,
        authorId: null,
      },
    });
    // SPDX-SnippetEnd
  }

  const salesforceViolation = salesforceAuthPolicyViolation({
    connectorType: body.connectorType,
    nextConfig: body.config,
  });
  if (salesforceViolation) throw new ApiError(400, salesforceViolation);
  // Validate connector config
  const connectorImpl = await getConnector(body.connectorType);
  const validation = await connectorImpl.validateConfig(body.config);
  if (!validation.valid) {
    throw new ApiError(
      400,
      `Invalid connector configuration: ${validation.error}`,
    );
  }

  if (
    body.connectorType === "salesforce" &&
    !credentialsLater &&
    !body.credentials?.apiToken.trim()
  ) {
    throw new ApiError(400, "Salesforce OAuth consumer secret is required");
  }

  // Validate knowledge base IDs if provided
  if (body.knowledgeBaseIds && body.knowledgeBaseIds.length > 0) {
    for (const kbId of body.knowledgeBaseIds) {
      await findAccessibleKnowledgeBase({
        id: kbId,
        organizationId,
        userId: userId,
      });
    }
  }

  // GitHub App connectors reference a github_app_configs row for their
  // credentials; everything else stores an inline secret.
  const appConfigRef = await resolveGithubAppConfigReference({
    config: body.config,
    organizationId,
    userId: userId,
  });
  const usesGithubAppConfig = appConfigRef !== null;
  const requiresCredentials = body.connectorType !== "web_crawler";
  if (appConfigRef && body.config.type === "github") {
    // the App config owns the host the installation token is minted against,
    // so it is the single source of truth for the connector's API host
    body.config.githubUrl = appConfigRef.githubUrl;
  }

  // A Google Drive connector in individual mode is authorized through
  // Google after it exists — there is nothing to paste, and the refresh
  // token arrives on the OAuth callback.
  const awaitsGoogleDriveOAuth =
    body.config.type === "gdrive" && body.config.authMode === "oauth";

  let secretId: string | null = null;
  if (usesGithubAppConfig) {
    if (body.credentials) {
      throw new ApiError(
        400,
        "GitHub App connectors must not include inline credentials",
      );
    }
  } else if (!requiresCredentials) {
    // Web Crawler: credentials are optional HTTP Basic auth for the site.
    if (body.credentials) {
      const secret = await secretManager().createSecret(
        webCrawlerBasicAuthCredentials(body.credentials),
        `connector-${body.name}`,
      );
      secretId = secret.id;
    }
  } else if (awaitsGoogleDriveOAuth) {
    if (body.credentials) {
      throw new ApiError(
        400,
        "Google Drive connectors in individual mode are authorized through Google, not with a pasted credential",
      );
    }
    const oauthClient = getGoogleDriveOAuthClient();
    if (!oauthClient) {
      throw new ApiError(
        400,
        "This deployment has no Google OAuth client configured. Set ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_ID and ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_SECRET.",
      );
    }
    // The secret exists from the start, holding only the client the
    // connector will be authorized against; the callback adds the token.
    const secret = await secretManager().createSecret(
      { apiToken: "", googleOAuth: { clientId: oauthClient.clientId } },
      `connector-${body.name}`,
    );
    secretId = secret.id;
  } else if (!body.credentials && credentialsLater) {
    // Created without a secret; a person adds it in the connector's settings.
  } else {
    if (!body.credentials) {
      throw new ApiError(400, "Credentials are required for this connector");
    }
    const secret = await secretManager().createSecret(
      body.credentials,
      `connector-${body.name}`,
    );
    secretId = secret.id;
  }

  // Create the connector
  const connector = await KnowledgeBaseConnectorModel.create(
    {
      organizationId,
      createdBy: userId,
      name: body.name,
      description: body.description ?? null,
      syncPermissionsFromSource: body.syncPermissionsFromSource ?? false,
      connectorType: body.connectorType,
      config: body.config,
      secretId,
      environmentId,
      schedule: body.schedule,
      ftsLanguage: body.ftsLanguage,
      permissionSyncIntervalSeconds: body.permissionSyncIntervalSeconds,
      enabled: body.enabled,
    },
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    {
      initialPermissionGrants: body.initialGrants ?? [],
    },
    // SPDX-SnippetEnd
  );

  if (body.labels?.length) {
    await KnowledgeBaseConnectorLabelModel.syncLabels(
      connector.id,
      body.labels,
    );
  }

  // Assign to knowledge bases if provided. The ids were validated above;
  // a false here means one was deleted in between.
  if (body.knowledgeBaseIds && body.knowledgeBaseIds.length > 0) {
    for (const kbId of body.knowledgeBaseIds) {
      const assigned = await KnowledgeBaseConnectorModel.assignToKnowledgeBase(
        connector.id,
        kbId,
      );
      if (!assigned) {
        throw new ApiError(404, "Knowledge base not found");
      }
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // A Perforce connector created to sync permissions gets its shim now
  // rather than on its first pass, so the pod is scheduled and its image
  // pulled before anything needs it.
  await reconcileP4ShimForConnector(connector.id);
  // SPDX-SnippetEnd

  // A connector still waiting on its Google authorization has no
  // credential to sync with, so the first run would only produce a
  // failure to explain something the UI already says. The OAuth callback
  // enqueues it the moment there is a token.
  const awaitsCredentials =
    secretId === null && requiresCredentials && !usesGithubAppConfig;
  if (awaitsGoogleDriveOAuth || awaitsCredentials) {
    return {
      connector: await withConnectorDetails(connector),
      awaitsCredentials,
    };
  }

  // Auto-trigger initial sync. "queued" (not "running"): the worker
  // stamps "running" when it actually claims the task.
  await taskQueueService.enqueue({
    taskType: "connector_sync",
    payload: { connectorId: connector.id },
  });
  const updatedConnector = await KnowledgeBaseConnectorModel.update(
    connector.id,
    { lastSyncStatus: "queued" },
  );

  return {
    connector: await withConnectorDetails(updatedConnector ?? connector),
    awaitsCredentials: false,
  };
}

/**
 * Gate assigning a knowledge base / connector to an environment. Mirrors the
 * agent + MCP-catalog write paths: a restricted environment (or a restricted
 * org default when environmentId is null/omitted) requires
 * knowledgeSource:deploy-to-restricted. Also validates the environment belongs
 * to the org, preventing cross-tenant binding.
 */
export async function assertEnvironmentAssignable(params: {
  userId: string;
  organizationId: string;
  environmentId: string | null;
}): Promise<void> {
  const { userId, organizationId, environmentId } = params;
  await assertCanAssignEnvironment({
    environmentId,
    organizationId,
    userId,
    resource: "knowledgeSource",
  });
}

/**
 * The environment a new connector binds to. An explicit value in the body wins
 * (including a deliberate null, which means the default environment); omitting
 * the field defers to the org's configured landing environment for new
 * knowledge connectors.
 */
async function resolveNewConnectorEnvironmentId(params: {
  userId: string;
  organizationId: string;
  requested: string | null | undefined;
}): Promise<string | null> {
  const { userId, organizationId, requested } = params;
  if (requested !== undefined) return requested;
  return resolveDefaultEnvironmentForNewResource({
    organizationId,
    resource: "knowledgeSource",
    userId,
  });
}

/**
 * Validate a connector's GitHub App reference. Returns the referenced
 * github_app_configs id when the connector uses GitHub App auth (after
 * confirming it belongs to the organization), or null otherwise.
 */
async function resolveGithubAppConfigReference(params: {
  config: ConnectorConfig;
  organizationId: string;
  userId: string;
}): Promise<{ id: string; githubUrl: string } | null> {
  const { config, organizationId, userId } = params;
  if (config.type === "github" && config.credentialId) {
    if (
      !(await userHasPermission(userId, organizationId, "credential", "read"))
    )
      throw new ApiError(403, "You do not have permission to use credentials");
    const credential = await RuntimeCredentialDefinitionModel.find({
      organizationId,
      key: config.credentialId,
    });
    if (
      !credential ||
      !credential.allowOrganization ||
      !["secret", "github_app"].includes(credential.kind)
    )
      throw new ApiError(400, "Select an organization GitHub credential");
    if (credential.kind === "github_app") {
      config.authMethod = "github_app";
      config.githubAppConfigId = credential.id;
    } else {
      config.authMethod = "credential";
      config.githubAppConfigId = undefined;
    }
    return {
      id: credential.id,
      githubUrl: credential.githubUrl ?? config.githubUrl,
    };
  }
  if (config.type === "github" && config.authMethod === "credential")
    throw new ApiError(400, "Select a credential");
  if (config.type !== "github" || config.authMethod !== "github_app") {
    return null;
  }
  if (!config.githubAppConfigId) {
    throw new ApiError(
      400,
      "GitHub App authentication requires githubAppConfigId",
    );
  }
  // referencing a stored App credential lets the connector mint installation
  // tokens, so it requires the dedicated githubAppConfig:read permission on top
  // of the connector permission the route already enforces
  const canUseAppConfig = await userHasPermission(
    userId,
    organizationId,
    "credential",
    "read",
  );
  if (!canUseAppConfig) {
    throw new ApiError(
      403,
      "You do not have permission to use GitHub App configurations",
    );
  }
  const appConfig = await GithubAppConfigModel.findByIdForOrganization({
    id: config.githubAppConfigId,
    organizationId,
  });
  if (!appConfig) {
    throw new ApiError(
      400,
      "Referenced GitHub App configuration was not found",
    );
  }
  return { id: appConfig.id, githubUrl: appConfig.githubUrl };
}

/**
 * Attach a connector's labels and resolved creator to a single-connector
 * response. The list endpoint batches both instead; these are the one-row
 * paths.
 */
export async function withConnectorDetails<
  T extends { id: string; createdBy?: string | null },
>(connector: T) {
  const [labels, createdBy] = await Promise.all([
    KnowledgeBaseConnectorLabelModel.getLabelsFor(connector.id),
    CreatedByModel.resolveOne(
      CreatedByModel.id(connector, connector.createdBy),
    ),
  ]);
  return { ...connector, labels, createdBy };
}

export const UpdateConnectorBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  visibility: KnowledgeSourceVisibilitySchema.optional(),
  teamIds: z.array(z.string()).optional(),
  config: ConnectorConfigSchema.optional(),
  // Partial on purpose: the edit dialog sends only the credential
  // fields the admin re-entered, and they merge over the stored
  // secret — so an admin API key can be added without retyping the
  // API token.
  // `null` removes the stored credentials; only Web Crawler connectors,
  // whose basic auth is optional, accept it.
  credentials: ConnectorCredentialsSchema.partial({
    apiToken: true,
  })
    .nullable()
    .optional(),
  schedule: z.string().optional(),
  ftsLanguage: TextSearchLanguageSchema.optional(),
  permissionSyncIntervalSeconds: PermissionSyncIntervalSchema.optional(),
  enabled: z.boolean().optional(),
  environmentId: z.string().uuid().nullable().optional(),
  labels: z
    .array(LabelWithDetailsSchema)
    .optional()
    .describe(
      "Key/value labels. Omit to leave existing labels untouched; pass [] " +
        "to clear them.",
    ),
});

/**
 * Update a connector as PUT /api/connectors/:id does: the caller's update
 * access, environment, licence and config gates, GitHub credential
 * references, the connector's secret, the ACL epoch and permission passes,
 * and its labels.
 */
export async function updateConnector(params: {
  id: string;
  body: z.infer<typeof UpdateConnectorBodySchema>;
  organizationId: string;
  userId: string;
}) {
  const { id, body, organizationId, userId } = params;
  const connector = await findConnectorOrThrow({
    id,
    organizationId,
    userId: userId,
    action: "update",
  });
  await assertNotManaged({
    organizationId,
    kind: "knowledgeConnector",
    ids: [connector.id],
  });
  await assertLabelsWritable({
    organizationId,
    kind: "knowledgeConnector",
    currentIds: [connector.id],
    nextLabels: body.labels,
  });

  if (body.environmentId !== undefined) {
    await assertEnvironmentAssignable({
      userId: userId,
      organizationId,
      environmentId: body.environmentId,
    });
  }

  const mfilesAuthViolation = mfilesAuthMethodGateViolation({
    nextConfig: body.config,
    existingConfig: connector.config,
  });
  if (mfilesAuthViolation) {
    throw new ApiError(403, mfilesAuthViolation);
  }

  // resolve the connector's auth shape after this update so credential
  // storage stays consistent across App <-> inline-secret transitions
  const nextConfig = body.config ?? connector.config;
  if (connector.config.type === "github" && body.config?.type === "github") {
    const compatibilityError = githubRepositorySettingsWriteError(
      connector.config,
      body.config,
    );
    if (compatibilityError) throw new ApiError(409, compatibilityError);
  }
  const salesforceViolation = salesforceAuthPolicyViolation({
    connectorType: connector.connectorType,
    nextConfig: body.config,
    existingConfig: connector.config,
    hasNewSecret: Boolean(body.credentials?.apiToken?.trim()),
  });
  if (salesforceViolation) throw new ApiError(400, salesforceViolation);
  if (
    (connector.connectorType === "salesforce" ||
      connector.connectorType === "github") &&
    body.config
  ) {
    const connectorImpl = await getConnector(connector.connectorType);
    const validation = await connectorImpl.validateConfig(body.config);
    if (!validation.valid)
      throw new ApiError(
        400,
        `Invalid connector configuration: ${validation.error}`,
      );
  }
  const appConfigRef = await resolveGithubAppConfigReference({
    config: nextConfig,
    organizationId,
    userId: userId,
  });
  const usesGithubAppConfig = appConfigRef !== null;
  const requiresCredentials = connector.connectorType !== "web_crawler";
  if (appConfigRef && body.config?.type === "github") {
    // the App config owns the host the installation token is minted against
    body.config.githubUrl = appConfigRef.githubUrl;
  }

  // `labels` lives in its own junction table, so it must not reach the
  // connector column update below.
  const { credentials: _, labels: bodyLabels, ...updateData } = body;
  const nextVisibility = updateData.visibility ?? connector.visibility;
  // The permission-sync switch after this update. The request still names it
  // through the visibility input; the stored switch is the column.
  const nextSync =
    updateData.visibility !== undefined
      ? updateData.visibility === "auto-sync-permissions"
      : connector.syncPermissionsFromSource;
  const nextTeamIds = updateData.teamIds ?? connector.teamIds;

  // validate everything that can reject the request BEFORE touching any
  // secret, so a rejected update never leaves the connector with a
  // deleted or replaced credential
  if (
    isTeamScopedWithoutTeams({
      visibility: nextVisibility,
      teamIds: nextTeamIds,
    })
  ) {
    throw new ApiError(
      400,
      "At least one team must be selected for team-scoped connectors",
    );
  }
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (
    connector.visibility !== "team-scoped" &&
    nextVisibility === "team-scoped" &&
    !enterpriseTier.isKnowledgeBaseActive()
  ) {
    throw new ApiError(
      403,
      "Team-scoped connectors require an enterprise license",
    );
  }
  if (!connector.syncPermissionsFromSource && nextSync) {
    // Transition into permission sync requires the enterprise license and
    // connector support. The route already requires connector update.
    const violation = await checkCanSetAutoSyncPermissionsVisibility({
      connectorType: connector.connectorType,
    });
    if (violation) {
      throw violation;
    }
  } else if (connector.syncPermissionsFromSource) {
    if (nextSync) {
      const unsupported = checkAutoSyncPermissionSyncSupported(
        connector.connectorType,
      );
      if (unsupported) {
        throw unsupported;
      }
    }
  }
  // SPDX-SnippetEnd
  if (usesGithubAppConfig && body.credentials) {
    throw new ApiError(
      400,
      "GitHub App connectors must not include inline credentials",
    );
  }
  if (body.credentials === null && requiresCredentials) {
    throw new ApiError(
      400,
      "Only Web Crawler connectors can remove their credentials",
    );
  }
  const wasGithubApp =
    connector.config.type === "github" &&
    ["github_app", "credential"].includes(connector.config.authMethod ?? "");
  if (
    wasGithubApp &&
    !usesGithubAppConfig &&
    !body.credentials &&
    !connector.secretId
  ) {
    // leaving App auth means the connector has no inline secret yet, so a
    // new credential must be supplied with the switch
    throw new ApiError(
      400,
      "Credentials are required when switching this connector to token authentication",
    );
  }

  let nextSecretId = connector.secretId;
  let secretToDeleteAfterUpdate: string | null = null;
  if (
    usesGithubAppConfig ||
    (!requiresCredentials && body.credentials === null)
  ) {
    // defer dropping the connector's own inline secret until the update has
    // been persisted, so a later failure can't orphan the connector
    if (connector.secretId) {
      secretToDeleteAfterUpdate = connector.secretId;
      nextSecretId = null;
    }
  } else if (!requiresCredentials && body.credentials) {
    // Web Crawler basic auth: merge the re-entered fields over the stored
    // ones, so changing only the password keeps the username.
    const stored = connector.secretId
      ? (((await secretManager().getSecret(connector.secretId))?.secret ??
          {}) as Partial<ConnectorCredentials>)
      : {};
    const next = webCrawlerBasicAuthCredentials({
      email: body.credentials.email ?? stored.email,
      apiToken: body.credentials.apiToken ?? stored.apiToken,
    });
    if (connector.secretId) {
      await secretManager().updateSecret(connector.secretId, next);
    } else {
      const secret = await secretManager().createSecret(
        next,
        `connector-${body.name ?? connector.name}`,
      );
      nextSecretId = secret.id;
    }
  } else if (body.credentials) {
    if (connector.secretId) {
      // The edit dialog promises "leave empty to keep existing
      // credentials" per field and omits blank fields, but updateSecret
      // replaces the whole value — merge over the stored secret so
      // rotating only the token keeps the email, and adding only the
      // admin API key keeps the token.
      const existing = await secretManager().getSecret(connector.secretId);
      const stored = (existing?.secret ?? {}) as Record<string, unknown>;
      const merged = ConnectorCredentialsSchema.safeParse({
        ...stored,
        ...body.credentials,
      });
      if (!merged.success) {
        throw new ApiError(
          400,
          "The stored credentials are incomplete — re-enter the API token",
        );
      }
      await secretManager().updateSecret(connector.secretId, merged.data);
    } else {
      const created = ConnectorCredentialsSchema.safeParse(body.credentials);
      if (!created.success) {
        // no stored secret to merge over (e.g. leaving GitHub App auth)
        throw new ApiError(
          400,
          "An API token is required when setting credentials for the first time",
        );
      }
      const secret = await secretManager().createSecret(
        created.data,
        `connector-${body.name ?? connector.name}`,
      );
      nextSecretId = secret.id;
    }
  }

  const configAffectsSync =
    updateData.config !== undefined &&
    (connector.config.type !== "github" ||
      updateData.config.type !== "github" ||
      githubSyncConfigurationChanged(connector.config, updateData.config));
  // GitHub representation-only changes retain their cursor and corpus.
  // Other connector types keep their existing full-resync behavior.
  const updated = await KnowledgeBaseConnectorModel.update(id, {
    ...updateData,
    secretId: nextSecretId,
    ...(configAffectsSync ? { checkpoint: null } : {}),
  });
  if (!updated) {
    throw new ApiError(404, "Connector not found");
  }

  if (secretToDeleteAfterUpdate) {
    await secretManager().deleteSecret(secretToDeleteAfterUpdate);
  }

  if (
    didKnowledgeSourceAclInputsChange({
      current: connector,
      updates: {
        visibility: updateData.visibility,
        teamIds: updateData.teamIds,
      },
    })
  ) {
    // Bump the ACL fencing epoch so any in-flight ACL write computed against
    // the old visibility/teamIds no-ops (the newest config change wins). For
    // org-wide/team-scoped this then runs the authoritative bulk refresh; for
    // auto-sync-permissions the refresh is a no-op and the (epoch-fenced)
    // permission pass enqueued below is the authoritative writer — existing
    // docs stay fail-closed until it runs.
    await KnowledgeBaseConnectorModel.bumpAclConfigEpoch(id);
    await knowledgeSourceAccessControlService.refreshConnectorDocumentAccessControlLists(
      id,
    );

    if (nextSync && !connector.syncPermissionsFromSource) {
      // Switching TO auto-sync fail-closes the whole corpus; run the first
      // pass now instead of leaving everything invisible until the next
      // content ingest or interval tick. De-duplicated like every other
      // permission-sync trigger.
      const alreadyQueued = await TaskModel.hasPendingOrProcessing(
        "permission_sync",
        id,
      );
      if (!alreadyQueued) {
        await taskQueueService.enqueue({
          taskType: "permission_sync",
          payload: { connectorId: id },
        });
        logger.info(
          { connectorId: id },
          "Enqueued permission sync after visibility switch to auto-sync-permissions",
        );
      }
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Last, so the replacement pass reads a connector whose ACL epoch has
  // already been bumped — enqueued before that, its own writes would be
  // fenced out by the bump it raced.
  const nextEnabled = updateData.enabled ?? connector.enabled;
  if (
    connector.syncPermissionsFromSource &&
    (configAffectsSync ||
      body.credentials !== undefined ||
      !nextSync ||
      nextEnabled !== connector.enabled)
  ) {
    // A format-only GitHub save needs no replacement permission pass.
    await supersedePermissionSyncAfterSettingsChange({
      connectorId: id,
      syncPermissionsFromSource: nextSync,
      enabled: nextEnabled,
    });
  }
  // After the supersede, so the pass is stopped before the pod it was
  // talking to goes away — and unconditional, because the connector row
  // this update just wrote is the only thing that decides whether a
  // Perforce shim exists. Every field above can change the answer: the
  // server or admin user (roll the pod), the credentials (rotate its
  // token), the visibility or the enabled flag (create it, or remove it
  // along with its token and its reach into the customer's network).
  await reconcileP4ShimForConnector(id);
  // SPDX-SnippetEnd

  // Only touch labels when the caller sent them, so an update that omits
  // the field leaves existing labels alone.
  if (bodyLabels !== undefined) {
    await KnowledgeBaseConnectorLabelModel.syncLabels(id, bodyLabels);
  }

  return withConnectorDetails(updated);
}

export async function findConnectorOrThrow(params: {
  id: string;
  organizationId: string;
  userId: string;
  action?: "read" | "update" | "delete";
}) {
  const connector = await KnowledgeBaseConnectorModel.findById(params.id);
  if (!connector || connector.organizationId !== params.organizationId) {
    throw new ApiError(404, "Connector not found");
  }
  const access =
    await knowledgeSourceAccessControlService.buildAccessControlContext({
      userId: params.userId,
      organizationId: params.organizationId,
    });
  const permitted =
    params.action === "update"
      ? knowledgeSourceAccessControlService.canUpdateConnector(
          access,
          connector,
        )
      : params.action === "delete"
        ? knowledgeSourceAccessControlService.canDeleteConnector(
            access,
            connector,
          )
        : knowledgeSourceAccessControlService.canAccessConnector(
            access,
            connector,
          );
  if (!permitted) {
    throw new ApiError(404, "Connector not found");
  }
  return connector;
}
