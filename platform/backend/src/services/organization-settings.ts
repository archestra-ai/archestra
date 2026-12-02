import {
  providerHasEndpointLocalModels,
  providerRequiresPerUserCredential,
} from "@archestra/shared";
import {
  CONNECT_PAGE_GENERIC_CLIENT_ID,
  INSTALLER_CLIENT_KEY_PROVIDERS,
  INSTALLER_CLIENT_LABELS,
  type InstallerClientId,
  isConnectPageClientId,
} from "@archestra/shared/connection-setup";
import type { z } from "zod";
import logger from "@/logging";
import {
  AgentModel,
  KnowledgeBaseConnectorModel,
  LlmProviderApiKeyModel,
  OrganizationModel,
} from "@/models";
import { knowledgeSettingsService } from "@/services/knowledge-settings";
import type {
  UpdateConnectionSettingsSchema,
  UpdateKnowledgeSettingsSchema,
  UpdateSkillsSettingsSchema,
} from "@/types";
import { ApiError, type ConnectionClientProviderKeys } from "@/types";

/**
 * Organization settings, for the organization routes and the built-in tools
 * alike: reading them, and each settings group's update with the checks and
 * side effects it runs. Callers check organizationSettings permissions first.
 */
/**
 * The clients the Connect page shows and its default must be clients the
 * page has, and the default must be one it shows. Returns the shown list
 * without repeats and the default as it is stored (an empty ID as none). The
 * order list is not checked: an ID it holds that the page does not have
 * changes nothing.
 *
 * A value saved before this rule may be sent back as it is: only an ID that
 * is new to its field, or a default and shown list that changed, is refused.
 */
async function validateConnectionClientSettings(params: {
  organizationId: string;
  body: Pick<
    z.infer<typeof UpdateConnectionSettingsSchema>,
    "connectionDefaultClientId" | "connectionShownClientIds"
  >;
}): Promise<{
  connectionShownClientIds?: string[] | null;
  connectionDefaultClientId?: string | null;
}> {
  const { body } = params;
  const sent = {
    defaultClient: body.connectionDefaultClientId !== undefined,
    shown: body.connectionShownClientIds !== undefined,
  };
  if (!sent.defaultClient && !sent.shown) return {};

  const current = await OrganizationModel.getById(params.organizationId);
  const stored = {
    defaultClient: current?.connectionDefaultClientId ?? null,
    shown: current?.connectionShownClientIds ?? null,
  };
  const assertKnown = (ids: readonly string[], alreadyStored: string[]) => {
    const unknown = ids.find(
      (id) => !isConnectPageClientId(id) && !alreadyStored.includes(id),
    );
    if (unknown !== undefined) {
      throw new ApiError(
        400,
        `"${unknown}" is not a client of the Connect page`,
      );
    }
  };

  // An empty ID is no client: it is stored as "none chosen", like null.
  const nextDefault = sent.defaultClient
    ? body.connectionDefaultClientId?.trim() || null
    : stored.defaultClient;
  const nextShown = sent.shown
    ? body.connectionShownClientIds
      ? [...new Set(body.connectionShownClientIds)]
      : null
    : stored.shown;

  if (nextDefault) {
    assertKnown(
      [nextDefault],
      stored.defaultClient ? [stored.defaultClient] : [],
    );
  }
  if (sent.shown && nextShown) assertKnown(nextShown, stored.shown ?? []);

  // Null shows every client, and the generic tile is always there.
  const defaultIsShown =
    !nextDefault ||
    !nextShown ||
    nextDefault === CONNECT_PAGE_GENERIC_CLIENT_ID ||
    nextShown.includes(nextDefault);
  const pairChanged =
    nextDefault !== stored.defaultClient ||
    JSON.stringify(nextShown) !== JSON.stringify(stored.shown);
  if (!defaultIsShown && pairChanged) {
    throw new ApiError(
      400,
      "The default client must be one of the clients shown on the Connect page",
    );
  }

  return {
    ...(sent.shown ? { connectionShownClientIds: nextShown } : {}),
    ...(sent.defaultClient ? { connectionDefaultClientId: nextDefault } : {}),
  };
}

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

  const clientSettings = await validateConnectionClientSettings({
    organizationId,
    body,
  });

  const organization = await OrganizationModel.patch(organizationId, {
    ...body,
    ...clientSettings,
  });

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
  // A stored model is a choice only together with a stored key: the
  // column holds a model name on organizations that never configured
  // embedding, and a key sent without a model must not be paired with it.
  const storedEmbeddingModel = currentOrg?.embeddingChatApiKeyId
    ? (currentOrg.embeddingModel ?? null)
    : null;
  const effectiveEmbeddingModel =
    body.embeddingModel !== undefined
      ? body.embeddingModel
      : storedEmbeddingModel;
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
