// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import {
  providerHasEndpointLocalModels,
  providerRequiresPerUserCredential,
} from "@archestra/shared";
import {
  INSTALLER_CLIENT_KEY_PROVIDERS,
  INSTALLER_CLIENT_LABELS,
  type InstallerClientId,
} from "@archestra/shared/connection-setup";
import type { z } from "zod";
import { mutationCaller } from "@/auth/mutation-caller";
import {
  getPermissionsForUserContext,
  isGlobalAdmin,
  userHasPermission,
} from "@/auth/utils";
import config from "@/config";
import {
  assertOrchestratorHibernates,
  assertOrchestratorSupportsEnvironment,
} from "@/docker/settings-check";
import {
  enterpriseTier,
  MCP_IDLE_HIBERNATION_ENTERPRISE_MESSAGE,
} from "@/enterprise-tier";
import { codeSandboxManager } from "@/k8s/code-sandbox/manager";
import {
  assertNodePlacementDeclared,
  findNodePlacement,
} from "@/k8s/environment-node-placement";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { assertWorkloadNamespaceListed } from "@/k8s/workload-namespaces";
import logger from "@/logging";
import {
  AgentModel,
  KnowledgeBaseConnectorModel,
  LlmProviderApiKeyModel,
  OrganizationModel,
  InternalMcpCatalogModel,
  McpServerModel,
  OrganizationRoleModel,
  SessionModel,
} from "@/models";
import BlobProviderModel from "@/models/blob-provider";
import { reconcileCatalogDeployments } from "@/services/environments/deployment-reconciliation";
import { knowledgeSettingsService } from "@/services/knowledge-settings";
import { assertEligibleNewOwner } from "@/services/owned-resource-handoff";
import { reconcileManagedPlaywrightSetting } from "@/services/playwright-runtime";
import { ResourcePermissions } from "@/services/resource-permissions";
import type {
  Organization,
  UpdateConnectionSettingsSchema,
  UpdateKnowledgeSettingsSchema,
  UpdateSkillsSettingsSchema,
  UpdateDefaultEnvironmentSchema,
  UpdateWorkloadPlacement,
  UpdateMcpSettingsSchema,
  UpdateAuthSettingsSchema,
  UpdateSecuritySettingsSchema,
} from "@/types";
import {
  ApiError,
  type ConnectionClientProviderKeys,
  type NetworkPolicy,
  type TrustedImageRegistries,
  type OrganizationRole,
} from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";

/**
 * Organization settings, for the organization routes and the built-in tools
 * alike: reading them, and each settings group's update with the checks and
 * side effects it runs. Callers check organizationSettings permissions first.
 */
/**
 * Every mapped key must belong to the organization, match its provider, and
 * be a provider the client can route — one key per provider, except where a
 * provider's keys are separate endpoints. Per-user providers (GitHub Copilot)
 * can't be mapped: each user connects their own account at setup time, and
 * the connection flow refuses to wrap someone else's personal key.
 */
async function validateConnectionClientProviderKeys(params: {
  organizationId: string;
  mapping: ConnectionClientProviderKeys;
}) {
  const entries = Object.entries(params.mapping).flatMap(([clientId, keys]) =>
    (keys ?? []).map((key) => ({
      ...key,
      clientId: clientId as InstallerClientId,
    })),
  );
  const keys = await LlmProviderApiKeyModel.findByIds([
    ...new Set(entries.map((entry) => entry.providerApiKeyId)),
  ]);
  const keysById = new Map(keys.map((key) => [key.id, key]));
  const seen = new Set<string>();
  for (const { clientId, provider, providerApiKeyId } of entries) {
    const key = keysById.get(providerApiKeyId);
    if (!key || key.organizationId !== params.organizationId) {
      throw new ApiError(404, "Provider API key not found");
    }
    if (key.provider !== provider) {
      throw new ApiError(
        400,
        `Key "${key.name}" is for provider "${key.provider}", not "${provider}"`,
      );
    }
    if (providerRequiresPerUserCredential(provider)) {
      throw new ApiError(
        400,
        `${provider} is per-user — each user connects their own account, so it can't be mapped to a setup command's virtual key.`,
      );
    }
    if (!INSTALLER_CLIENT_KEY_PROVIDERS[clientId].includes(provider)) {
      throw new ApiError(
        400,
        `${INSTALLER_CLIENT_LABELS[clientId]} can't route ${provider} requests.`,
      );
    }
    const slot = `${clientId}:${provider}`;
    if (seen.has(slot) && !providerHasEndpointLocalModels(provider)) {
      throw new ApiError(
        400,
        `${INSTALLER_CLIENT_LABELS[clientId]} can map only one ${provider} key.`,
      );
    }
    seen.add(slot);
  }
}

/** The organization row; `omit` leaves out the logos and favicon. */
export async function getOrganizationSettings(params: {
  organizationId: string;
  images: "include" | "omit";
}) {
  const { organizationId } = params;
  const query = { images: params.images };
  const organization =
    query.images === "omit"
      ? await OrganizationModel.getByIdWithoutImages(organizationId)
      : await OrganizationModel.getById(organizationId);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

/** The Skills settings group (online catalog availability). */
export async function updateSkillsSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateSkillsSettingsSchema>;
}) {
  const { organizationId, body } = params;
  const organization = await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

/** The /connection settings group: default gateway, clients, availability. */
export async function updateConnectionSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateConnectionSettingsSchema>;
}) {
  const { organizationId, body } = params;
  if (body.connectionDefaultMcpGatewayId) {
    const agent = await AgentModel.findById(body.connectionDefaultMcpGatewayId);
    if (!agent || agent.organizationId !== organizationId) {
      throw new ApiError(404, "MCP gateway not found");
    }
    if (agent.agentType !== "mcp_gateway" && agent.agentType !== "profile") {
      throw new ApiError(400, "Agent is not an MCP gateway");
    }
    // One member's personal gateway is no default for everyone. A value
    // saved before this rule may be resubmitted unchanged.
    if (agent.isPersonalGateway) {
      const current = await OrganizationModel.getById(organizationId);
      if (current?.connectionDefaultMcpGatewayId !== agent.id) {
        throw new ApiError(400, "A personal MCP gateway cannot be the default");
      }
    }
  }

  if (body.connectionClientProviderKeys) {
    await validateConnectionClientProviderKeys({
      organizationId,
      mapping: body.connectionClientProviderKeys,
    });
  }

  const organization = await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

/** The knowledge settings group: embedding, reranker and OCR models, sync schedules. */
export async function updateKnowledgeSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateKnowledgeSettingsSchema>;
}) {
  const { organizationId, body } = params;
  const currentOrg = await OrganizationModel.getById(organizationId);

  // Effective (post-save) embedding + reranker pairs. Distinguish "not
  // changing" (undefined) from "clearing" (null) so a cleared field is seen
  // as cleared, not masked back to its current value.
  const effectiveEmbeddingKeyId =
    body.embeddingChatApiKeyId !== undefined
      ? body.embeddingChatApiKeyId
      : (currentOrg?.embeddingChatApiKeyId ?? null);
  const effectiveEmbeddingModel =
    body.embeddingModel !== undefined
      ? body.embeddingModel
      : (currentOrg?.embeddingModel ?? null);
  const effectiveRerankerKeyId =
    body.rerankerChatApiKeyId !== undefined
      ? body.rerankerChatApiKeyId
      : (currentOrg?.rerankerChatApiKeyId ?? null);
  const effectiveRerankerModel =
    body.rerankerModel !== undefined
      ? body.rerankerModel
      : (currentOrg?.rerankerModel ?? null);
  const effectiveOcrKeyId =
    body.ocrChatApiKeyId !== undefined
      ? body.ocrChatApiKeyId
      : (currentOrg?.ocrChatApiKeyId ?? null);
  const effectiveOcrModel =
    body.ocrModel !== undefined
      ? body.ocrModel
      : (currentOrg?.ocrModel ?? null);

  // Embedding is locked once fully configured: changing OR clearing it (any
  // difference from the current pair, incl. a null clear) must go through the
  // drop-embedding route, which also deletes the now-stale vectors and resets
  // connector checkpoints.
  const isEmbeddingConfigLocked =
    !!currentOrg?.embeddingChatApiKeyId && !!currentOrg?.embeddingModel;
  if (
    isEmbeddingConfigLocked &&
    (effectiveEmbeddingKeyId !== currentOrg?.embeddingChatApiKeyId ||
      effectiveEmbeddingModel !== currentOrg?.embeddingModel)
  ) {
    throw new ApiError(
      400,
      "Embedding configuration cannot be changed once set. Drop the existing configuration to reconfigure — all documents will need to be re-embedded.",
      "embedding_validation_failed",
    );
  }

  // Only validate the embedding/reranker pairs when the patch actually
  // touches them: a patch to an unrelated knowledge setting (e.g.
  // permissionSyncSchedule) must not be blocked by — or fire a live probe
  // for — pre-existing embedding state it doesn't change.
  const patchTouchesEmbedding =
    body.embeddingChatApiKeyId !== undefined ||
    body.embeddingModel !== undefined;
  const patchTouchesReranker =
    body.rerankerChatApiKeyId !== undefined || body.rerankerModel !== undefined;
  const patchTouchesOcr =
    body.ocrChatApiKeyId !== undefined || body.ocrModel !== undefined;

  // Embedding is mandatory: a half-configured pair (a key with no model, or a
  // model with no key) is invalid and blocks save. To clear the embedding
  // entirely, use the drop-embedding route.
  if (
    patchTouchesEmbedding &&
    Boolean(effectiveEmbeddingKeyId) !== Boolean(effectiveEmbeddingModel)
  ) {
    throw new ApiError(
      400,
      "Both an embedding API key and model are required. To clear the embedding configuration, use Drop.",
      "embedding_validation_failed",
    );
  }

  // Validate BOTH configurations by actually exercising them (a real embedding
  // call, a real structured-output reranker call) — not just checking fields
  // are filled. Embedding is validated when set; the reranker is optional but
  // must be valid when set, and a half-configured reranker blocks save. The
  // failing field is carried in the ApiError's internal_code so the UI can
  // show it per-field.
  if (
    patchTouchesEmbedding &&
    effectiveEmbeddingKeyId &&
    effectiveEmbeddingModel
  ) {
    const result = await knowledgeSettingsService.validateEmbeddingConfig({
      keyId: effectiveEmbeddingKeyId,
      model: effectiveEmbeddingModel,
      organizationId,
    });
    if (!result.ok) {
      throw new ApiError(
        400,
        result.error ?? "Embedding validation failed.",
        "embedding_validation_failed",
      );
    }
  }

  if (
    patchTouchesReranker &&
    Boolean(effectiveRerankerKeyId) !== Boolean(effectiveRerankerModel)
  ) {
    throw new ApiError(
      400,
      "Both a reranker API key and model are required, or clear both.",
      "reranker_validation_failed",
    );
  }
  if (
    patchTouchesReranker &&
    effectiveRerankerKeyId &&
    effectiveRerankerModel
  ) {
    const result = await knowledgeSettingsService.validateRerankerConfig({
      keyId: effectiveRerankerKeyId,
      model: effectiveRerankerModel,
      organizationId,
    });
    if (!result.ok) {
      throw new ApiError(
        400,
        result.error ?? "Reranker validation failed.",
        "reranker_validation_failed",
      );
    }
  }

  if (
    patchTouchesOcr &&
    Boolean(effectiveOcrKeyId) !== Boolean(effectiveOcrModel)
  ) {
    throw new ApiError(
      400,
      "Both an OCR API key and model are required, or clear both.",
      "ocr_validation_failed",
    );
  }
  if (patchTouchesOcr && effectiveOcrKeyId && effectiveOcrModel) {
    const result = await knowledgeSettingsService.validateOcrConfig({
      keyId: effectiveOcrKeyId,
      model: effectiveOcrModel,
      organizationId,
    });
    if (!result.ok) {
      throw new ApiError(
        400,
        result.error ?? "OCR validation failed.",
        "ocr_validation_failed",
      );
    }
  }

  // Turning OCR on (unset -> configured) resets connector checkpoints so
  // the next sync re-presents documents that were previously skipped as
  // having no extractable text — a delta sync would otherwise never show
  // them again and enabling OCR would appear to do nothing. Key/model
  // swaps and clears deliberately do not trigger this. The reset runs
  // BEFORE the organization write: resetting is idempotent and benign on
  // its own, while the reverse order could persist an enabled OCR whose
  // reset failed — and a retry would then see OCR as "already configured"
  // and never reset at all.
  const ocrWasConfigured =
    !!currentOrg?.ocrChatApiKeyId && !!currentOrg?.ocrModel;
  const ocrBecomesConfigured =
    patchTouchesOcr &&
    !ocrWasConfigured &&
    !!effectiveOcrKeyId &&
    !!effectiveOcrModel;
  if (ocrBecomesConfigured) {
    await KnowledgeBaseConnectorModel.resetCheckpointsByOrganization(
      organizationId,
    );
    logger.info(
      { organizationId },
      "OCR enabled — connector checkpoints reset for a full re-sync",
    );
  }

  const organization = await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

function sameNetworkPolicy(
  a: NetworkPolicy | null,
  b: NetworkPolicy | null,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The MCP settings group: online catalog availability, idle hibernation. */
export async function updateMcpSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateMcpSettingsSchema>;
}) {
  const { organizationId, body } = params;
  if (body.mcpIdleHibernationEnabled) assertOrchestratorHibernates();
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Scaling idle MCP servers to zero is enterprise-licensed. Refuse the
  // field outright rather than silently dropping it, so an unlicensed
  // deployment can't believe it turned the feature off either.
  if ("mcpIdleHibernationEnabled" in body && !enterpriseTier.isCoreActive()) {
    throw new ApiError(403, MCP_IDLE_HIBERNATION_ENTERPRISE_MESSAGE);
  }
  // Stamp before committing the toggle. Another replica may observe the
  // enabled setting immediately after that commit; every deployment must
  // already have a full idle window when its first sweep starts.
  if (body.mcpIdleHibernationEnabled === true) {
    await McpServerModel.grantIdleWindowToAll();
  }
  // SPDX-SnippetEnd

  const organization = await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

/** The implicit default environment; a namespace or network policy change reconciles its MCP servers. */
export async function updateDefaultEnvironment(params: {
  organizationId: string;
  body: z.infer<typeof UpdateDefaultEnvironmentSchema>;
}) {
  const { organizationId, body } = params;
  const namespaceChanging = "namespace" in body;
  const networkPolicyChanging = "networkPolicy" in body;

  const currentOrganization =
    namespaceChanging || networkPolicyChanging
      ? await OrganizationModel.getById(organizationId)
      : null;
  assertOrchestratorSupportsEnvironment({
    next: { namespace: body.namespace, networkPolicy: body.networkPolicy },
    previous: {
      namespace: currentOrganization?.defaultEnvironmentNamespace,
      networkPolicy: currentOrganization?.defaultNetworkPolicy,
    },
  });

  // Validate that the new namespace actually exists in the cluster before
  // touching the DB — mirrors the environment PATCH route, avoiding a
  // state where the DB names a namespace pods can never start in.
  if (
    namespaceChanging &&
    body.namespace != null &&
    mcpServerRuntimeManager.isEnabled
  ) {
    try {
      await mcpServerRuntimeManager.validateNamespace(body.namespace);
    } catch (err) {
      throw new ApiError(
        400,
        err instanceof Error ? err.message : "Namespace validation failed",
      );
    }
  }

  const namespaceActuallyChanging =
    namespaceChanging &&
    currentOrganization !== null &&
    (body.namespace ?? null) !==
      (currentOrganization?.defaultEnvironmentNamespace ?? null);
  const networkPolicyActuallyChanging =
    networkPolicyChanging &&
    currentOrganization !== null &&
    !sameNetworkPolicy(
      body.networkPolicy ?? null,
      currentOrganization?.defaultNetworkPolicy ?? null,
    );

  // Pre-load deployments while the OLD namespace is still in the DB, so
  // the in-memory K8sDeployment objects point at the old namespace and
  // the restart's teardown targets the right place (mirrors the
  // environment PATCH route).
  let catalogsToReconcile: { id: string; multitenant: boolean }[] = [];
  if (namespaceActuallyChanging && mcpServerRuntimeManager.isEnabled) {
    catalogsToReconcile =
      await InternalMcpCatalogModel.findDefaultEnvironmentLocalCatalogs(
        organizationId,
      );
    const servers = await McpServerModel.findByCatalogIds(
      catalogsToReconcile.map((catalog) => catalog.id),
    );
    await Promise.all(
      servers.map((server) =>
        mcpServerRuntimeManager.getOrLoadDeployment(server.id),
      ),
    );
  }

  // Map the clean API shape to DB columns, including only keys that are
  // present in the body so omitting a field leaves it unchanged (an
  // explicit null clears the column).
  const data: Partial<{
    defaultEnvironmentName: string | null;
    defaultEnvironmentDescription: string | null;
    defaultEnvironmentNamespace: string | null;
    defaultNetworkPolicy: typeof body.networkPolicy;
    defaultEnvironmentValidationRegex: string | null;
    defaultEnvironmentTrustedImageRegistries: TrustedImageRegistries | null;
  }> = {};
  if ("name" in body) {
    data.defaultEnvironmentName = body.name ?? null;
  }
  if ("description" in body) {
    data.defaultEnvironmentDescription = body.description ?? null;
  }
  if ("namespace" in body) {
    data.defaultEnvironmentNamespace = body.namespace ?? null;
  }
  if ("networkPolicy" in body) {
    data.defaultNetworkPolicy = body.networkPolicy ?? null;
  }
  if ("validationRegex" in body) {
    data.defaultEnvironmentValidationRegex = body.validationRegex ?? null;
  }
  if ("trustedImageRegistries" in body) {
    data.defaultEnvironmentTrustedImageRegistries =
      body.trustedImageRegistries ?? null;
  }

  const organization = await OrganizationModel.patch(organizationId, data);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  // Docker has no namespaces: one that is removed there moves nothing.
  const affectsServers =
    networkPolicyActuallyChanging ||
    (namespaceActuallyChanging && !config.orchestrator.dockerEnabled);
  if (affectsServers && mcpServerRuntimeManager.isEnabled) {
    // On Docker, environments without a policy of their own follow this one.
    // They include the Default environment's catalogs.
    const catalogs = config.orchestrator.dockerEnabled
      ? await InternalMcpCatalogModel.findLocalCatalogsOnDefaultNetworkPolicy(
          organizationId,
        )
      : catalogsToReconcile.length > 0
        ? catalogsToReconcile
        : await InternalMcpCatalogModel.findDefaultEnvironmentLocalCatalogs(
            organizationId,
          );
    await reconcileCatalogDeployments({
      catalogs,
      reason: namespaceActuallyChanging
        ? "default environment namespace change"
        : "default environment network policy change",
    });
  }

  // The default engine carries the org's default egress policy and lives in
  // the org's default namespace, so re-provision it when either changes.
  // Awaited (like the MCP reconcile above) so the response reflects the
  // applied egress policy rather than returning 200 while the engine still
  // runs the old, looser policy; the manager no-ops when code-runtime/k8s is
  // off. Runs after the DB patch, so a failure surfaces a retryable error.
  if ("networkPolicy" in body || "namespace" in body) {
    await codeSandboxManager.reconcileOrganizationDefault(organization);
  }

  // A namespace change provisions the engine in the new namespace above but
  // leaves the old one running with its retained cache PVC; tear it down.
  // currentOrganization holds the pre-patch namespace (loaded before the
  // patch when the namespace was changing).
  if (namespaceActuallyChanging) {
    await codeSandboxManager.teardownOrganizationDefaultEngine(
      organization,
      currentOrganization?.defaultEnvironmentNamespace ?? null,
    );
    // Unbound agents with their own network policy run their engine in
    // the default namespace too; move them along in the background, as a
    // move waits for each old engine to stop.
    trackBackgroundWork(
      codeSandboxManager.reconcileAgentEngines({
        organizationId,
      }),
    );
  }

  return organization;
}

/**
 * Where the organization's pods run when neither an Agent nor an environment
 * says. A changed value must be one the deployment declares; an unchanged
 * one is kept as it is, so the other fields still save after the operator
 * removes a node pool. A new MCP server namespace or node pool restarts the
 * servers that follow it; agent runs pick the new values up on their next
 * launch.
 *
 * The MCP server namespace is stored as the organization's default
 * environment namespace, which the default-environment route also writes:
 * one value, so moving it goes through the same teardown and restart.
 */
export async function updateWorkloadPlacement(params: {
  organizationId: string;
  body: UpdateWorkloadPlacement;
}) {
  const { organizationId, body } = params;
  const current = await OrganizationModel.getById(organizationId);
  if (!current) throw new ApiError(404, "Organization not found");

  const data: Partial<
    Pick<Organization, (typeof WORKLOAD_PLACEMENT_FIELDS)[number]>
  > = {};
  for (const field of WORKLOAD_PLACEMENT_FIELDS) {
    const value = body[field];
    if (value === undefined || value === current[field]) continue;
    data[field] = value;
  }

  const mcpServerNamespace =
    body.mcpServerNamespace !== undefined &&
    body.mcpServerNamespace !== (current.defaultEnvironmentNamespace ?? null)
      ? { value: body.mcpServerNamespace }
      : null;
  assertOrchestratorSupportsEnvironment({
    next: {
      namespace: mcpServerNamespace?.value,
      nodePool: data.mcpServerPlacement,
    },
  });
  if (mcpServerNamespace?.value)
    assertWorkloadNamespaceListed(mcpServerNamespace.value);
  if (data.agentRuntimeNamespace) {
    assertWorkloadNamespaceListed(data.agentRuntimeNamespace);
    await assertNamespaceDeployable(data.agentRuntimeNamespace);
  }
  assertNodePlacementDeclared(data.agentRuntimePlacement);
  assertNodePlacementDeclared(data.agentRuntimePrivilegedPlacement);
  assertNodePlacementDeclared(data.mcpServerPlacement);
  if (
    data.agentRuntimePrivilegedPlacement &&
    !findNodePlacement(data.agentRuntimePrivilegedPlacement)?.allowPrivileged
  ) {
    throw new ApiError(
      400,
      `The node pool "${data.agentRuntimePrivilegedPlacement}" does not take privileged runs. Choose one that does, or ask the deployment operator to allow them on it.`,
    );
  }

  // After every check above, so a refused field leaves nothing half saved.
  const moved = mcpServerNamespace
    ? await updateDefaultEnvironment({
        organizationId,
        body: { namespace: mcpServerNamespace.value },
      })
    : current;
  if (Object.keys(data).length === 0) return moved;
  const organization = await OrganizationModel.patch(organizationId, data);
  if (!organization) throw new ApiError(404, "Organization not found");

  if ("mcpServerPlacement" in data && mcpServerRuntimeManager.isEnabled) {
    await reconcileCatalogDeployments({
      catalogs:
        await InternalMcpCatalogModel.findLocalCatalogsOnDefaultPlacement(
          organizationId,
        ),
      reason: "default MCP server node pool change",
    });
  }
  return organization;
}

const WORKLOAD_PLACEMENT_FIELDS = [
  "agentRuntimeNamespace",
  "agentRuntimePlacement",
  "agentRuntimePrivilegedPlacement",
  "mcpServerPlacement",
] as const;

/** A namespace the platform cannot deploy into would leave every run stuck. */
async function assertNamespaceDeployable(namespace: string): Promise<void> {
  if (!mcpServerRuntimeManager.isEnabled) return;
  try {
    await mcpServerRuntimeManager.validateNamespace(namespace);
  } catch (err) {
    throw new ApiError(
      400,
      err instanceof Error ? err.message : "Namespace validation failed",
    );
  }
}

async function assertCallerCanGrantRole(params: {
  role: OrganizationRole;
  userId: string;
  organizationId: string;
}) {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.validateSubjectAssignment({
    organizationId: params.organizationId,
    userId: params.userId,
    subjects: [{ type: "role", id: params.role.id }],
  });
  // SPDX-SnippetEnd
  const callerPermissions = await getPermissionsForUserContext({
    userId: params.userId,
    organizationId: params.organizationId,
  });
  const { valid, missingPermissions } =
    OrganizationRoleModel.validateRolePermissions(
      callerPermissions,
      params.role.permission,
    );
  if (!valid) {
    throw new ApiError(
      403,
      `You cannot grant permissions you don't have: ${missingPermissions.join(", ")}`,
    );
  }
}

/** The security settings group; the built-in browser toggle needs a built-in admin. */
export async function updateSecuritySettings(params: {
  organizationId: string;
  userId: string;
  body: z.infer<typeof UpdateSecuritySettingsSchema>;
}) {
  const { organizationId, userId, body } = params;
  // Keep the existing permission gate for security settings; the browser
  // lifecycle control additionally requires a built-in administrator role.
  if (
    body.playwrightMcpEnabled !== undefined &&
    !(await isGlobalAdmin(userId, organizationId))
  ) {
    throw new ApiError(
      403,
      "Only administrators can change the built-in browser setting",
    );
  }
  if (body.fileStorageBlobProviderId) {
    const provider = await BlobProviderModel.findById({
      id: body.fileStorageBlobProviderId,
      organizationId,
    });
    if (!provider) throw new ApiError(404, "Blob provider not found");
  }
  const organization =
    body.playwrightMcpEnabled !== undefined
      ? await reconcileManagedPlaywrightSetting({
          organizationId,
          settings: body,
        })
      : await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  return organization;
}

/**
 * The auth settings group. The default role for new members needs
 * member:create and may grant no more than the caller holds; the departing
 * members' heir needs member:delete; requiring 2FA signs out members who have
 * not enrolled.
 */
export async function updateAuthSettings(params: {
  organizationId: string;
  userId: string;
  body: z.infer<typeof UpdateAuthSettingsSchema>;
}) {
  const { organizationId, userId, body } = params;
  // The default role is stamped onto every account provisioned without an
  // explicit role (self-signup, ChatOps auto-provisioning, role-less
  // invitation acceptance), so choosing it is member administration rather
  // than a general organization setting. Gate it on member:create so the
  // broader organizationSettings:update — which roles like editor hold to
  // manage appearance and auth options — is not by itself enough to decide
  // what new accounts are granted.
  if ("defaultMemberRole" in body) {
    const canProvisionMembers = await userHasPermission(
      userId,
      organizationId,
      "member",
      "create",
    );
    if (!canProvisionMembers) {
      throw new ApiError(
        403,
        "You are not authorized to change the default role for new members",
      );
    }
  }

  // Clearing the label unlocks every object that carries it, so it takes more
  // than the settings permission a non-admin role may hold: an administrator,
  // or the service account that manages those objects as code.
  if (
    body.iacManagedLabel !== undefined &&
    mutationCaller.current() !== "service_account" &&
    !(await isGlobalAdmin(userId, organizationId))
  ) {
    throw new ApiError(
      403,
      "Only administrators can change the IaC-managed label",
    );
  }

  // Who inherits departing members' shared items is member administration
  // too: gate it on the permission that removes members.
  if ("departingMemberOwnerId" in body) {
    const canRemoveMembers = await userHasPermission(
      userId,
      organizationId,
      "member",
      "delete",
    );
    if (!canRemoveMembers) {
      throw new ApiError(
        403,
        "You are not authorized to choose who receives a departing member's items",
      );
    }
    if (body.departingMemberOwnerId)
      await assertEligibleNewOwner({
        candidateId: body.departingMemberOwnerId,
        organizationId,
      });
  }

  // A non-null default role must resolve to a real role in this org
  // (predefined or custom) — otherwise new members would be provisioned
  // with a role that grants no permissions.
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  for (const roleIdentifier of body.defaultMemberRole?.split(",") ?? []) {
    const role = await OrganizationRoleModel.getByIdentifier(
      roleIdentifier,
      organizationId,
    );
    if (!role) {
      throw new ApiError(400, "Default role not found");
    }

    // Existence alone is not enough: predefined roles resolve here too, so
    // without this the field could name a role more privileged than the
    // caller and have future accounts provisioned into it. Hold the caller
    // to the same "only grant what you have" rule custom-role authoring
    // uses.
    await assertCallerCanGrantRole({
      role,
      userId: userId,
      organizationId,
    });
  }
  // SPDX-SnippetEnd

  // Requiring 2FA is enterprise-licensed enforcement (see enterprise-tier
  // for the small-team allowance). Session caps ride the same gate.
  if (
    (body.requireTwoFactor === true ||
      typeof body.sessionMaxAgeSeconds === "number") &&
    !enterpriseTier.isCoreActive()
  ) {
    throw new ApiError(
      403,
      "Requiring two-factor authentication and session lifetime caps " +
        "are enterprise features. Please contact sales@archestra.ai to " +
        "enable them.",
    );
  }

  // Enrolling in 2FA requires confirming a password (better-auth's
  // /two-factor/enable mandates it), so on a password-less deployment the
  // requirement would lock every member out with no way to satisfy it.
  // SSO deployments enforce MFA at the identity provider instead.
  if (body.requireTwoFactor === true && config.auth.disableBasicAuth) {
    throw new ApiError(
      400,
      "Two-factor authentication cannot be required while email/password " +
        "sign-in is disabled: enrolling requires confirming a password. " +
        "Enforce multi-factor authentication at your identity provider " +
        "instead.",
    );
  }

  const before = await OrganizationModel.getById(organizationId);
  const organization = await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  // Flipping require-2FA ON revokes every session belonging to a member
  // who has not enrolled — their next sign-in lands in mandatory setup.
  // Enrolled members keep their sessions. (The signed session cookie
  // cache means revocation can lag by up to its 60s TTL.)
  if (body.requireTwoFactor === true && !before?.requireTwoFactor) {
    const revoked =
      await SessionModel.deleteAllForOrganizationMembersWithoutTwoFactor(
        organizationId,
      );
    logger.info(
      { organizationId, revoked },
      "require-2FA enabled — revoked sessions of non-enrolled members",
    );
  }

  return organization;
}
