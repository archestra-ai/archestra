import type { z } from "zod";
/**
 * Changing and removing LLM model entries, for the model routes and the
 * built-in tools alike. Model rows are global; who may edit one is decided
 * per model, and removing one needs organization-wide llmModel:update.
 */
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { userHasPermission } from "@/auth/utils";
import { getEmbeddingClientInputModalities } from "@/knowledge-base/embedding-clients";
import { ModelModel, modelLabelsFor, OrganizationModel } from "@/models";
import { resolveDefaultReasoningEffortLevels } from "@/services/azure-model-capabilities";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, type Model, type PatchModelBodySchema } from "@/types";

/**
 * The model, if the caller may edit it. Recomputing past costs is part of
 * editing a model's prices, so the cost backfill routes share this gate with
 * the PATCH that sets them.
 */
export async function requireEditableModel(params: {
  id: string;
  userId: string;
  organizationId: string;
}): Promise<Model> {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "llmModel",
    scope: params.id,
    action: "update",
  });
  // SPDX-SnippetEnd
  const model = await ModelModel.findById(params.id);
  if (!model) {
    throw new ApiError(404, "Model not found");
  }
  return model;
}

/** Change a model's prices, limits, modalities, parameters or labels. */
export async function updateLlmModel(params: {
  id: string;
  body: z.infer<typeof PatchModelBodySchema>;
  organizationId: string;
  userId: string;
}): Promise<Model> {
  const { id, body, organizationId, userId } = params;
  const existing = await requireEditableModel({
    id,
    userId: userId,
    organizationId,
  });
  await assertLabelsWritable({
    organizationId,
    kind: "model",
    currentIds: [id],
    nextLabels: body.labels,
  });
  await assertNotManaged({ organizationId, kind: "model", ids: [id] });

  // Validated here rather than in the body schema, which carries neither the
  // provider nor the context length. The route gate (`llmModel:update`) is
  // the only permission check: model rows are global, but so are the pricing
  // and `ignored` fields an editor can already write, so singling out
  // generation parameters bought a 403 class without a matching guarantee.
  //
  // A default reasoning effort is the one parameter every provider takes, at
  // the levels the model accepts.
  const { reasoning_effort: reasoningEffort, ...ollamaOnlyParameters } =
    body.configuredParameters ?? {};
  if (
    existing.provider !== "ollama-native" &&
    Object.keys(ollamaOnlyParameters).length > 0
  ) {
    throw new ApiError(
      400,
      `Generation parameters other than reasoning_effort are only supported for Ollama (Native) models, not "${existing.provider}"`,
    );
  }
  const hiddenEfforts = body.hiddenReasoningEfforts ?? [];
  if (reasoningEffort !== undefined || hiddenEfforts.length > 0) {
    const levels = await resolveDefaultReasoningEffortLevels(existing);
    if (reasoningEffort !== undefined && !levels.includes(reasoningEffort)) {
      throw new ApiError(
        400,
        levels.length === 0
          ? `"${existing.modelId}" takes no reasoning effort, so it cannot have a default one`
          : `The default reasoning effort for "${existing.modelId}" must be one of: ${levels.join(", ")}`,
      );
    }
    const unknownEfforts = hiddenEfforts.filter(
      (level) => !levels.includes(level),
    );
    if (unknownEfforts.length > 0) {
      throw new ApiError(
        400,
        levels.length === 0
          ? `"${existing.modelId}" takes no reasoning effort, so it has no levels to hide`
          : `"${existing.modelId}" does not take the reasoning effort ${unknownEfforts.join(", ")}. Levels that can be hidden: ${levels.join(", ")}`,
      );
    }
  }

  // Checked against the post-patch state: hiding the level that is already
  // the default is the same contradiction as making a hidden level the
  // default, and only one of the two arrives in a given request.
  if (
    body.configuredParameters !== undefined ||
    body.hiddenReasoningEfforts !== undefined
  ) {
    const defaultEffort =
      body.configuredParameters !== undefined
        ? reasoningEffort
        : existing.configuredParameters?.reasoning_effort;
    const hidden =
      body.hiddenReasoningEfforts !== undefined
        ? hiddenEfforts
        : (existing.hiddenReasoningEfforts ?? []);
    if (defaultEffort !== undefined && hidden.includes(defaultEffort)) {
      throw new ApiError(
        400,
        `The default reasoning effort for "${existing.modelId}" is ${defaultEffort}, which is hidden. Show that level or choose another default.`,
      );
    }
  }

  // Checked against the post-patch state, and on either field changing:
  // lowering the custom context window below an already-configured num_ctx
  // is the same inconsistency as raising num_ctx above the window, and only
  // one of the two arrives in any given request.
  const numCtx =
    body.configuredParameters !== undefined
      ? body.configuredParameters?.num_ctx
      : existing.configuredParameters?.num_ctx;
  const contextCeiling = ModelModel.resolveArchitecturalContextLength({
    contextLength: existing.contextLength,
    customContextLength:
      body.customContextLength !== undefined
        ? body.customContextLength
        : existing.customContextLength,
  });
  if (
    (body.configuredParameters !== undefined ||
      body.customContextLength !== undefined) &&
    numCtx !== undefined &&
    contextCeiling !== null &&
    numCtx > contextCeiling
  ) {
    throw new ApiError(
      400,
      `num_ctx (${numCtx}) exceeds the model's context length of ${contextCeiling}`,
    );
  }

  // The knowledge base reads embedding dimensions from this row at embed
  // time, so changing them — or clearing them, which turns the model back
  // into a chat model — while an organization's embedding config points
  // here would silently corrupt the existing index. Mirror the
  // knowledge-settings lock: force changes through the drop-embedding flow.
  const existingInputModalities = new Set(existing.inputModalities ?? []);
  const requestedInputModalities = new Set(body.inputModalities ?? []);
  const inputModalitiesChanged =
    body.inputModalities !== undefined &&
    ((body.inputModalities === null) !== (existing.inputModalities === null) ||
      requestedInputModalities.size !== existingInputModalities.size ||
      [...requestedInputModalities].some(
        (modality) => !existingInputModalities.has(modality),
      ));
  const embeddingConfigurationChanged =
    (body.embeddingDimensions !== undefined &&
      body.embeddingDimensions !== existing.embeddingDimensions) ||
    inputModalitiesChanged;
  if (
    embeddingConfigurationChanged &&
    (await OrganizationModel.isKnowledgeEmbeddingModel({
      provider: existing.provider,
      modelId: existing.modelId,
    }))
  ) {
    throw new ApiError(
      400,
      "This model is used as the knowledge base embedding model, so its dimensions and input modalities cannot be changed. Drop the embedding configuration in Knowledge settings first — all documents will need to be re-embedded.",
      "embedding_validation_failed",
    );
  }

  // An embedding model can only be marked image-capable when the embedding
  // client can actually send images to it — otherwise connectors would
  // ingest images that fail at embed time. Checked on the post-patch state
  // so setting embedding dimensions on an image-capable chat model is
  // caught too.
  const effectiveEmbeddingDimensions =
    body.embeddingDimensions !== undefined
      ? body.embeddingDimensions
      : existing.embeddingDimensions;
  const effectiveInputModalities =
    body.inputModalities !== undefined
      ? body.inputModalities
      : existing.inputModalities;
  if (
    effectiveEmbeddingDimensions !== null &&
    effectiveInputModalities?.includes("image")
  ) {
    const clientModalities = getEmbeddingClientInputModalities(
      existing.provider,
      existing.modelId,
    );
    if (clientModalities !== null && !clientModalities.includes("image")) {
      throw new ApiError(
        400,
        `Embedding for "${existing.modelId}" is text-only: the ${existing.provider} embedding client cannot send images to this model, so it cannot accept the image input modality while configured as an embedding model.`,
        "embedding_validation_failed",
      );
    }
  }

  const { labels, ...modelUpdates } = body;
  const updated = await ModelModel.update(id, modelUpdates);
  if (!updated) {
    throw new ApiError(500, "Failed to update model");
  }

  // Only touch labels when the caller sent them, so an update that omits
  // the field leaves existing labels alone.
  if (labels !== undefined) {
    await modelLabelsFor(organizationId).syncLabels(id, labels);
  }

  return updated;
}

/**
 * Remove an unconfigured model entry observed in proxy requests. Entries with
 * saved pricing, provider links, sharing or retained references stay.
 */
export async function deleteLlmModel(params: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  const { id, organizationId, userId } = params;
  // Object-scoped edit grants must not authorize global catalog deletion.
  if (
    !(await userHasPermission(userId, organizationId, "llmModel", "update"))
  ) {
    throw new ApiError(
      403,
      "Deleting models requires organization-wide model management permission",
    );
  }
  const result = await ModelModel.deleteUnused(id);
  if (result.status === "not_found") throw new ApiError(404, "Model not found");
  if (result.status === "ineligible") {
    throw new ApiError(
      409,
      "Only unconfigured entries observed in requests can be removed. Models with saved pricing, provider links, settings or sharing changes are protected.",
    );
  }
  if (result.status === "in_use") {
    throw new ApiError(
      409,
      `This model is used by ${result.reason} and cannot be removed.`,
    );
  }
}
