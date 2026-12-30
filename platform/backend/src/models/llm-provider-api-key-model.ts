import {
  type CompleteModelSelection,
  findTierDefault,
  PROVIDER_FAST_MODEL_PATTERNS,
  type SupportedProvider,
} from "@archestra/shared";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { sanitizeOutputLimit } from "@/clients/models-dev-client";
import db, { schema, withDbTransaction } from "@/database";
import type { LinkedApiKey, LlmProviderApiKey, Model } from "@/types";
import type {
  ProviderModelPricing,
  ProviderPricedModel,
} from "@/types/provider-model-pricing";
import { azureCapabilityConfigurationHash } from "@/utils/azure-capability-scope";
import ModelModel from "./model";

/**
 * Model class for the api_key_models join table.
 * Manages the many-to-many relationship between chat_api_keys and models.
 */
class LlmProviderApiKeyModelLinkModel {
  /** Resolve the selected connection's cap without borrowing another key's metadata. */
  static async resolveOutputLength(
    model: Model | null,
    apiKeyId?: string | null,
  ): Promise<number | null> {
    if (!model) return null;
    if (!apiKeyId) return ModelModel.resolveEffectiveOutputLength(model);
    const links = schema.llmProviderApiKeyModelsTable;
    const [link] = await db
      .select({ outputLength: links.outputLength })
      .from(links)
      .where(and(eq(links.apiKeyId, apiKeyId), eq(links.modelId, model.id)))
      .limit(1);
    const endpoint = sanitizeOutputLimit(link?.outputLength);
    if (endpoint === null)
      return ModelModel.resolveEffectiveOutputLength(model);
    const custom = sanitizeOutputLimit(model.customOutputLength);
    return custom === null ? endpoint : Math.min(custom, endpoint);
  }

  static async findModelForPricing(params: {
    provider: SupportedProvider;
    modelId: string;
    apiKeyId?: string;
  }): Promise<ProviderPricedModel | null> {
    const model = await ModelModel.findByProviderAndModelId(
      params.provider,
      params.modelId,
    );
    if (!model || !params.apiKeyId) return model;
    const prices = await LlmProviderApiKeyModelLinkModel.findProviderPricing({
      apiKeyId: params.apiKeyId,
      modelIds: [model.id],
    });
    return ModelModel.withProviderPricing(model, [
      prices.get(model.id) ?? null,
    ]);
  }

  /**
   * Whether any provider key publishes its own price for this model (a
   * LiteLLM gateway prices per key). Recorded requests don't keep which key
   * served them, so their cost can only be recomputed from a custom price.
   */
  static async hasProviderPricing(modelId: string): Promise<boolean> {
    const links = schema.llmProviderApiKeyModelsTable;
    const [row] = await db
      .select({ modelId: links.modelId })
      .from(links)
      .where(and(eq(links.modelId, modelId), isNotNull(links.providerPricing)))
      .limit(1);
    return !!row;
  }

  static async findProviderPricing(params: {
    apiKeyId?: string;
    modelIds: string[];
  }): Promise<Map<string, ProviderModelPricing | null>> {
    if (!params.apiKeyId || !params.modelIds.length) return new Map();
    const links = schema.llmProviderApiKeyModelsTable;
    const rows = await db
      .select({ modelId: links.modelId, pricing: links.providerPricing })
      .from(links)
      .where(
        and(
          eq(links.apiKeyId, params.apiKeyId),
          inArray(links.modelId, params.modelIds),
        ),
      );
    return new Map(rows.map((row) => [row.modelId, row.pricing]));
  }

  /**
   * Link multiple models to an API key.
   * This performs a bulk insert, ignoring duplicates.
   */
  static async linkModelsToApiKey(
    apiKeyId: string,
    modelIds: string[],
  ): Promise<void> {
    const uniqueModelIds = Array.from(new Set(modelIds));

    if (uniqueModelIds.length === 0) {
      return;
    }

    // Use batch size to avoid PostgreSQL parameter limits
    const BATCH_SIZE = 500;

    for (let i = 0; i < uniqueModelIds.length; i += BATCH_SIZE) {
      const batch = uniqueModelIds.slice(i, i + BATCH_SIZE);
      const syncedAt = new Date();
      const values = batch.map((modelId) => ({
        apiKeyId,
        modelId,
        syncedAt,
      }));

      await db
        .insert(schema.llmProviderApiKeyModelsTable)
        .values(values)
        .onConflictDoNothing();
    }
  }

  /**
   * Get all models linked to a specific API key.
   */
  static async getModelsForApiKey(apiKeyId: string): Promise<Model[]> {
    const results = await db
      .select({
        model: schema.modelsTable,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId));

    return results.map((r) => r.model);
  }

  /**
   * The provider model ids a key serves that answer decisions: model sync
   * marks them with the `decisions` output modality, and an Azure link's own
   * deployment capabilities outrank the shared model row.
   */
  static async findDecisionModelIds(apiKeyId: string): Promise<string[]> {
    const links = schema.llmProviderApiKeyModelsTable;
    const rows = await db
      .select({
        modelId: schema.modelsTable.modelId,
        outputModalities: schema.modelsTable.outputModalities,
        azureCapabilities: links.azureCapabilities,
      })
      .from(links)
      .innerJoin(schema.modelsTable, eq(links.modelId, schema.modelsTable.id))
      .where(eq(links.apiKeyId, apiKeyId));
    return rows
      .filter((row) =>
        (row.azureCapabilities
          ? row.azureCapabilities.outputModalities
          : row.outputModalities
        )?.includes("decisions"),
      )
      .map((row) => row.modelId);
  }

  /** Internal batched evidence lookup; callers must pass authorized key IDs. */
  static async findCapabilitiesForApiKeyModels(apiKeyIds: string[]) {
    if (apiKeyIds.length === 0) return [];
    const links = schema.llmProviderApiKeyModelsTable;
    const keys = schema.llmProviderApiKeysTable;
    return db
      .select({
        apiKeyId: links.apiKeyId,
        model: schema.modelsTable,
        evidence: links.azureCapabilities,
        syncedAt: links.syncedAt,
        configuration: {
          baseUrl: keys.baseUrl,
          inferenceBaseUrl: keys.inferenceBaseUrl,
          extraHeaders: keys.extraHeaders,
          azureIdentity: keys.azureIdentity,
          secretId: keys.secretId,
        },
      })
      .from(links)
      .innerJoin(schema.modelsTable, eq(links.modelId, schema.modelsTable.id))
      .innerJoin(keys, eq(links.apiKeyId, keys.id))
      .where(
        and(
          inArray(links.apiKeyId, apiKeyIds),
          eq(keys.provider, "azure"),
          eq(schema.modelsTable.provider, "azure"),
        ),
      );
  }

  /**
   * Get all API keys linked to a specific model.
   */
  static async getApiKeysForModel(
    modelId: string,
  ): Promise<LlmProviderApiKey[]> {
    const results = await db
      .select({
        apiKey: schema.llmProviderApiKeysTable,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.llmProviderApiKeysTable,
        eq(
          schema.llmProviderApiKeyModelsTable.apiKeyId,
          schema.llmProviderApiKeysTable.id,
        ),
      )
      .where(eq(schema.llmProviderApiKeyModelsTable.modelId, modelId));

    return results.map((r) => r.apiKey);
  }

  /**
   * Where a provider-facing model id is served, for providers whose keys are
   * endpoints. Answers with the linked key ids, or null when the model is not
   * in the catalog at all.
   *
   * The distinction matters to callers deciding whether an endpoint can run a
   * model: an empty array is "synced and served nowhere", while null is "never
   * seen" — for instance a model an operator has just deployed. Only the first
   * justifies treating the endpoint as unable to serve it.
   */
  static async findApiKeyIdsServingModelId(params: {
    provider: SupportedProvider;
    modelId: string;
  }): Promise<string[] | null> {
    const model = await ModelModel.findByProviderAndModelId(
      params.provider,
      params.modelId,
    );
    if (!model) {
      return null;
    }

    const rows = await db
      .select({ apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId })
      .from(schema.llmProviderApiKeyModelsTable)
      .where(eq(schema.llmProviderApiKeyModelsTable.modelId, model.id));

    return rows.map((row) => row.apiKeyId);
  }

  /**
   * Sync models for an API key.
   * This replaces the set of model links with the new set (stale links are
   * deleted, current ones updated in place). Also detects and marks the
   * "best" model for the provider.
   *
   * `recommendedForAgents` is the endpoint-scoped agent-suitability verdict.
   * By default a null verdict keeps the link's last known one (Ollama's
   * `/api/show` is time-boxed and degrades to null per model, and a transient
   * miss must not silently un-flag a 4B model). `overwriteRecommendedForAgents`
   * writes the verdict verbatim: an Ollama tag is mutable (`ollama create` can
   * repoint it), so a full refresh has to stay the way to correct a stale one.
   *
   * @param apiKeyId - The database ID of the API key
   * @param models - Array of models with their database ID, modelId string, and verdict
   * @param provider - The provider for pattern matching
   * @param options - `overwriteRecommendedForAgents` for the full-refresh path
   */
  static async syncModelsForApiKey(
    apiKeyId: string,
    models: Array<{
      id: string;
      modelId: string;
      outputLength?: number | null;
      recommendedForAgents?: boolean | null;
      providerPricing?: ProviderModelPricing | null;
      azureCapabilities?: typeof schema.llmProviderApiKeyModelsTable.$inferInsert.azureCapabilities;
    }>,
    provider: SupportedProvider,
    options: {
      overwriteRecommendedForAgents?: boolean;
      azureConfiguration?: { hash: string; defaultBaseUrl: string };
    } = {},
  ): Promise<void> {
    const uniqueModels = Array.from(
      new Map(models.map((model) => [model.id, model])).values(),
    );

    await withDbTransaction(async (tx) => {
      // A discovery request may finish after the operator changes its endpoint.
      // Lock the key through this write so stale evidence cannot overwrite a new configuration.
      if (provider === "azure" && options.azureConfiguration) {
        const [key] = await tx
          .select()
          .from(schema.llmProviderApiKeysTable)
          .where(eq(schema.llmProviderApiKeysTable.id, apiKeyId))
          .for("update");
        if (
          !key ||
          azureCapabilityConfigurationHash({
            ...key,
            baseUrl: key.baseUrl || options.azureConfiguration.defaultBaseUrl,
          }) !== options.azureConfiguration.hash
        )
          return;
      }
      // Delete links to models the provider no longer serves. Kept links are
      // updated in place below so their last known verdict can survive a
      // sync that learned nothing.
      await tx.delete(schema.llmProviderApiKeyModelsTable).where(
        uniqueModels.length > 0
          ? and(
              eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId),
              notInArray(
                schema.llmProviderApiKeyModelsTable.modelId,
                uniqueModels.map((model) => model.id),
              ),
            )
          : eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId),
      );

      // Insert new links
      if (uniqueModels.length > 0) {
        // `is_best` marks the provider's default-trio `normal` model.
        const bestModel = findTierDefault(uniqueModels, provider, "normal");

        // Build values with markers
        const syncedAt = new Date();
        const values = uniqueModels.map((model) => ({
          apiKeyId,
          modelId: model.id,
          outputLength: model.outputLength ?? null,
          isBest: model.id === bestModel?.id,
          recommendedForAgents: model.recommendedForAgents ?? null,
          syncedAt,
          providerPricing: model.providerPricing ?? null,
          azureCapabilities: model.azureCapabilities ?? null,
        }));

        // Batch insert
        const BATCH_SIZE = 500;
        for (let i = 0; i < values.length; i += BATCH_SIZE) {
          const batch = values.slice(i, i + BATCH_SIZE);
          await tx
            .insert(schema.llmProviderApiKeyModelsTable)
            .values(batch)
            .onConflictDoUpdate({
              target: [
                schema.llmProviderApiKeyModelsTable.apiKeyId,
                schema.llmProviderApiKeyModelsTable.modelId,
              ],
              set: {
                isBest: sql`excluded.is_best`,
                syncedAt: sql`excluded.synced_at`,
                outputLength: sql`excluded.output_length`,
                providerPricing: sql`excluded.provider_pricing`,
                azureCapabilities: sql`excluded.azure_capabilities`,
                recommendedForAgents: options.overwriteRecommendedForAgents
                  ? sql`excluded.recommended_for_agents`
                  : sql`COALESCE(excluded.recommended_for_agents, ${schema.llmProviderApiKeyModelsTable.recommendedForAgents})`,
              },
            });
        }
      }
    });
  }

  /**
   * Models linked to at least one provider key, with the visible keys that
   * serve each one (a model with only hidden keys is listed with none).
   * `isBest` counts every linked key. One statement.
   */
  static async findLinkedModels(params: {
    visibleKeyIds: string[];
    /** Only models linked to one of these keys; keys not visible are ignored. */
    apiKeyIds?: string[];
    /** Only embedding models (those with known dimensions). */
    embeddingOnly?: boolean;
  }): Promise<
    Array<{ model: Model; isBest: boolean; apiKeys: LinkedApiKey[] }>
  > {
    const visibleKeyIds = new Set(params.visibleKeyIds);
    const keyFilter = params.apiKeyIds?.filter((id) => visibleKeyIds.has(id));
    if (keyFilter?.length === 0) return [];
    const links = schema.llmProviderApiKeyModelsTable;
    const keys = schema.llmProviderApiKeysTable;

    const results = await db
      .select({
        model: schema.modelsTable,
        pricing: sql<
          Array<ProviderModelPricing | null>
        >`coalesce(json_agg(${links.providerPricing}) FILTER (WHERE ${keys.id} IS NOT NULL ${keyFilter ? sql`AND ${inArray(keys.id, keyFilter)}` : sql``}), '[]'::json)`,
        isBest: sql<boolean>`bool_or(${links.isBest})`,
        apiKeys: sql<LinkedApiKey[]>`coalesce(
          json_agg(
            json_build_object(
              'id', ${keys.id},
              'name', ${keys.name},
              'provider', ${keys.provider},
              'scope', ${keys.scope},
              'isSystem', ${keys.isSystem}
            ) ORDER BY ${keys.createdAt}, ${keys.id}
          ) FILTER (WHERE ${keys.id} IS NOT NULL),
          '[]'::json
        )`,
      })
      .from(links)
      .innerJoin(schema.modelsTable, eq(links.modelId, schema.modelsTable.id))
      .leftJoin(
        keys,
        and(eq(links.apiKeyId, keys.id), inArray(keys.id, [...visibleKeyIds])),
      )
      .where(
        and(
          keyFilter
            ? inArray(
                schema.modelsTable.id,
                db
                  .select({ id: links.modelId })
                  .from(links)
                  .where(inArray(links.apiKeyId, keyFilter)),
              )
            : undefined,
          params.embeddingOnly
            ? isNotNull(schema.modelsTable.embeddingDimensions)
            : undefined,
        ),
      )
      .groupBy(schema.modelsTable.id)
      .orderBy(
        asc(schema.modelsTable.provider),
        asc(schema.modelsTable.modelId),
      );
    return results.map(({ pricing, ...row }) => ({
      ...row,
      model: ModelModel.withProviderPricing(row.model, pricing),
    }));
  }

  /** Which of `modelIds` are linked to at least one of `apiKeyIds`. */
  static async filterLinkedModelIds(params: {
    apiKeyIds: string[];
    modelIds: string[];
  }): Promise<Set<string>> {
    if (params.apiKeyIds.length === 0 || params.modelIds.length === 0)
      return new Set();
    const links = schema.llmProviderApiKeyModelsTable;
    const rows = await db
      .selectDistinct({ modelId: links.modelId })
      .from(links)
      .where(
        and(
          inArray(links.apiKeyId, params.apiKeyIds),
          inArray(links.modelId, params.modelIds),
        ),
      );
    return new Set(rows.map((row) => row.modelId));
  }

  /**
   * Which of the given model ids each of the given keys lists, ignored models
   * included. A key that lists no model at all has no entry; one that lists
   * models, none of them asked about, has an empty one.
   */
  static async findListedModelIds(params: {
    apiKeyIds: string[];
    modelIds: string[];
  }): Promise<Map<string, Set<string>>> {
    const listed = new Map<string, Set<string>>();
    if (params.apiKeyIds.length === 0) return listed;
    const links = schema.llmProviderApiKeyModelsTable;
    const ofKeys = inArray(links.apiKeyId, params.apiKeyIds);
    const [keys, rows] = await Promise.all([
      db.selectDistinct({ apiKeyId: links.apiKeyId }).from(links).where(ofKeys),
      params.modelIds.length === 0
        ? []
        : db
            .select({
              apiKeyId: links.apiKeyId,
              modelId: schema.modelsTable.modelId,
            })
            .from(links)
            .innerJoin(
              schema.modelsTable,
              eq(links.modelId, schema.modelsTable.id),
            )
            .where(
              and(ofKeys, inArray(schema.modelsTable.modelId, params.modelIds)),
            ),
    ]);
    for (const { apiKeyId } of keys) listed.set(apiKeyId, new Set());
    for (const row of rows) listed.get(row.apiKeyId)?.add(row.modelId);
    return listed;
  }

  /** The non-ignored models each of the given keys serves. */
  static async findModelsByKey(
    apiKeyIds: string[],
  ): Promise<Array<{ apiKeyId: string; id: string; modelId: string }>> {
    if (apiKeyIds.length === 0) return [];
    const links = schema.llmProviderApiKeyModelsTable;
    return await db
      .select({
        apiKeyId: links.apiKeyId,
        id: schema.modelsTable.id,
        modelId: schema.modelsTable.modelId,
      })
      .from(links)
      .innerJoin(schema.modelsTable, eq(links.modelId, schema.modelsTable.id))
      .where(
        and(
          inArray(links.apiKeyId, apiKeyIds),
          eq(schema.modelsTable.ignored, false),
        ),
      )
      .orderBy(asc(schema.modelsTable.modelId));
  }

  /**
   * Get models for multiple API keys in a single query.
   * Returns a map of API key ID to model IDs.
   */
  static async getModelsForApiKeys(
    apiKeyIds: string[],
  ): Promise<Map<string, string[]>> {
    if (apiKeyIds.length === 0) {
      return new Map();
    }

    const results = await db
      .select({
        apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId,
        modelId: schema.llmProviderApiKeyModelsTable.modelId,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .where(inArray(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyIds));

    const map = new Map<string, string[]>();
    for (const result of results) {
      if (!map.has(result.apiKeyId)) {
        map.set(result.apiKeyId, []);
      }
      map.get(result.apiKeyId)?.push(result.modelId);
    }

    return map;
  }

  /**
   * Delete all model links for an API key.
   */
  static async deleteLinksForApiKey(apiKeyId: string): Promise<void> {
    await db
      .delete(schema.llmProviderApiKeyModelsTable)
      .where(eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId));
  }

  /**
   * Remove one model from an API key's synced list, e.g. after the provider
   * rejected it for this credential. Returns whether a link was removed.
   */
  static async unlinkModelFromApiKey(params: {
    apiKeyId: string;
    provider: SupportedProvider;
    modelId: string;
  }): Promise<boolean> {
    const model = await ModelModel.findByProviderAndModelId(
      params.provider,
      params.modelId,
    );
    if (!model) {
      return false;
    }
    const removed = await db
      .delete(schema.llmProviderApiKeyModelsTable)
      .where(
        and(
          eq(schema.llmProviderApiKeyModelsTable.apiKeyId, params.apiKeyId),
          eq(schema.llmProviderApiKeyModelsTable.modelId, model.id),
        ),
      )
      .returning({ id: schema.llmProviderApiKeyModelsTable.id });
    return removed.length > 0;
  }

  /**
   * Get count of linked models for an API key.
   */
  static async getModelCountForApiKey(apiKeyId: string): Promise<number> {
    const [result] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.llmProviderApiKeyModelsTable)
      .where(eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId));

    return result?.count ?? 0;
  }

  static async getLinkedModelSelectionKeys(
    selections: CompleteModelSelection[],
  ): Promise<Set<string>> {
    if (selections.length === 0) {
      return new Set();
    }

    const uniqueSelections = Array.from(
      new Map(
        selections.map((selection) => [selectionKey(selection), selection]),
      ).values(),
    );

    const conditions = uniqueSelections.map((selection) =>
      and(
        eq(schema.llmProviderApiKeyModelsTable.modelId, selection.modelId),
        eq(schema.llmProviderApiKeyModelsTable.apiKeyId, selection.apiKeyId),
      ),
    );
    const whereClause = or(...conditions);
    if (!whereClause) {
      return new Set();
    }

    const rows = await db
      .select({
        modelId: schema.llmProviderApiKeyModelsTable.modelId,
        apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .where(whereClause);

    return new Set(rows.map(selectionKey));
  }

  /**
   * Get unique models for a list of API key IDs.
   * Returns models with their data and isBest marker,
   * ordered by provider and modelId.
   * A model is marked as best if ANY of the provided API keys marks it so.
   *
   * `recommendedForAgents` aggregates pessimistically: the listing collapses
   * the given keys' links into one row per model, so if ANY key's endpoint
   * serves a build judged unfit, the merged row carries `false` — over-warning
   * beats a key hiding another key's evidence. Keys with no evidence (null)
   * don't vote; all-null stays null.
   */
  static async getModelsForApiKeyIds(apiKeyIds: string[]): Promise<
    Array<{
      model: Model;
      isBest: boolean;
      recommendedForAgents: boolean | null;
      apiKeyIds: string[];
    }>
  > {
    if (apiKeyIds.length === 0) {
      return [];
    }

    // Get models with aggregated best marker (true if ANY linked key has the marker)
    const results = await db
      .select({
        model: schema.modelsTable,
        pricing: sql<
          Array<ProviderModelPricing | null>
        >`json_agg(${schema.llmProviderApiKeyModelsTable.providerPricing})`,
        isBest:
          sql<boolean>`bool_or(${schema.llmProviderApiKeyModelsTable.isBest})`.as(
            "is_best_agg",
          ),
        // bool_and skips NULLs: false if any key says false, true if every
        // key with evidence says true, null when no key has evidence.
        apiKeyIds: sql<
          string[]
        >`array_agg(${schema.llmProviderApiKeyModelsTable.apiKeyId})`,
        recommendedForAgents: sql<
          boolean | null
        >`bool_and(${schema.llmProviderApiKeyModelsTable.recommendedForAgents})`.as(
          "recommended_for_agents_agg",
        ),
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(inArray(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyIds))
      .groupBy(schema.modelsTable.id)
      .orderBy(
        asc(schema.modelsTable.provider),
        asc(schema.modelsTable.modelId),
      );

    return results.map((r) => ({
      model: ModelModel.withProviderPricing(r.model, r.pricing),
      isBest: r.isBest,
      recommendedForAgents: r.recommendedForAgents,
      apiKeyIds: r.apiKeyIds,
    }));
  }
  /**
   * Get a per-user provider's models that have been synced by ANY member of the
   * org (across every member's personal key for that provider).
   *
   * Per-user providers (GitHub Copilot) catalogue the same models for everyone —
   * only the credential is resolved per-user at request time — so the picker for
   * a member who hasn't connected should still list the provider's models
   * (flagged "connect your account") rather than show an empty list. Scoping to
   * org keys keeps it to models that have actually been connected in this org.
   * A model is `isBest` if any linked key in the org marks it so.
   */
  static async getOrgModelsForPerUserProvider(
    organizationId: string,
    provider: SupportedProvider,
  ): Promise<Array<{ model: Model; isBest: boolean }>> {
    const results = await db
      .select({
        model: schema.modelsTable,
        isBest:
          sql<boolean>`bool_or(${schema.llmProviderApiKeyModelsTable.isBest})`.as(
            "is_best_agg",
          ),
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .innerJoin(
        schema.llmProviderApiKeysTable,
        eq(
          schema.llmProviderApiKeyModelsTable.apiKeyId,
          schema.llmProviderApiKeysTable.id,
        ),
      )
      .where(
        and(
          eq(schema.llmProviderApiKeysTable.organizationId, organizationId),
          eq(schema.llmProviderApiKeysTable.provider, provider),
          eq(schema.modelsTable.provider, provider),
          // Personal sign-ins only: a shared key on this provider (a GitHub
          // App key) lists its models as that key's own, not here.
          isNotNull(schema.llmProviderApiKeysTable.userId),
        ),
      )
      .groupBy(schema.modelsTable.id)
      .orderBy(
        asc(schema.modelsTable.provider),
        asc(schema.modelsTable.modelId),
      );

    return results.map((r) => ({
      model: r.model,
      isBest: r.isBest,
    }));
  }

  /**
   * Get the "best" model for a specific API key.
   * Returns the model marked with is_best=true, or falls back to the first model.
   */
  /**
   * Ranked (model, key) pairs across the given API keys — the "best available
   * model" fallback for resolution. Rows are ordered is_best first, then by
   * provider and model id, so the first row is a deterministic best pick.
   * `modelId` is the models.id UUID (matches the model_id FK columns).
   *
   * Only chat-capable, non-ignored models are returned, matching the model
   * picker (`supportsTextChat`), so resolution never auto-selects a model the
   * UI hides or that cannot serve chat.
   */
  static async getRankedModelsForApiKeys(
    apiKeyIds: string[],
  ): Promise<Array<{ modelId: string; apiKeyId: string; isBest: boolean }>> {
    if (apiKeyIds.length === 0) {
      return [];
    }
    const rows = await db
      .select({
        model: schema.modelsTable,
        apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId,
        isBest: schema.llmProviderApiKeyModelsTable.isBest,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(inArray(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyIds))
      .orderBy(
        desc(schema.llmProviderApiKeyModelsTable.isBest),
        asc(schema.modelsTable.provider),
        asc(schema.modelsTable.modelId),
      );

    return rows
      .filter((row) => ModelModel.supportsTextChat(row.model))
      .map((row) => ({
        modelId: row.model.id,
        apiKeyId: row.apiKeyId,
        isBest: row.isBest,
      }));
  }

  /**
   * The key's preferred fast-tier chat model (`PROVIDER_FAST_MODEL_PATTERNS`),
   * or null when its provider has no fast tier or the key serves none of it.
   */
  static async getFastModel(params: {
    apiKeyId: string;
    provider: SupportedProvider;
  }): Promise<Model | null> {
    const patterns = PROVIDER_FAST_MODEL_PATTERNS[params.provider];
    if (!patterns) return null;
    const models = (
      await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(params.apiKeyId)
    )
      .filter(
        (model) =>
          ModelModel.supportsTextChat(model) &&
          !PRO_TIER_MODEL_ID.test(model.modelId),
      )
      .sort((a, b) => a.modelId.localeCompare(b.modelId));
    return findFirstMatchByPatternPriority(models, patterns) ?? null;
  }

  static async getBestModel(apiKeyId: string): Promise<Model | null> {
    const [result] = await db
      .select({ model: schema.modelsTable })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(
        and(
          eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId),
          eq(schema.llmProviderApiKeyModelsTable.isBest, true),
        ),
      )
      .limit(1);

    if (result?.model && ModelModel.supportsTextChat(result.model)) {
      return result.model;
    }

    return LlmProviderApiKeyModelLinkModel.getFirstModelForApiKey(apiKeyId);
  }

  /**
   * Get the "best" model for multiple API keys in two batched queries.
   * Returns the model marked with is_best=true, or falls back to the first
   * model. Both candidates are filtered through `supportsTextChat`, so a hidden
   * or non-chat model is never returned as a key's best.
   */
  static async getBestModelsForApiKeys(
    apiKeyIds: string[],
  ): Promise<Map<string, Model>> {
    if (apiKeyIds.length === 0) {
      return new Map();
    }

    const bestModels = await db
      .select({
        apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId,
        model: schema.modelsTable,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(
        and(
          inArray(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyIds),
          eq(schema.llmProviderApiKeyModelsTable.isBest, true),
        ),
      )
      .orderBy(
        asc(schema.llmProviderApiKeyModelsTable.apiKeyId),
        asc(schema.modelsTable.modelId),
      );

    const modelsByApiKeyId = new Map<string, Model>();
    for (const result of bestModels) {
      if (ModelModel.supportsTextChat(result.model)) {
        modelsByApiKeyId.set(result.apiKeyId, result.model);
      }
    }

    const missingApiKeyIds = apiKeyIds.filter(
      (apiKeyId) => !modelsByApiKeyId.has(apiKeyId),
    );

    if (missingApiKeyIds.length === 0) {
      return modelsByApiKeyId;
    }

    const fallbackModels = await db
      .select({
        apiKeyId: schema.llmProviderApiKeyModelsTable.apiKeyId,
        model: schema.modelsTable,
      })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(
        inArray(schema.llmProviderApiKeyModelsTable.apiKeyId, missingApiKeyIds),
      )
      .orderBy(
        asc(schema.llmProviderApiKeyModelsTable.apiKeyId),
        asc(schema.modelsTable.modelId),
      );

    for (const result of fallbackModels) {
      if (
        !modelsByApiKeyId.has(result.apiKeyId) &&
        ModelModel.supportsTextChat(result.model)
      ) {
        modelsByApiKeyId.set(result.apiKeyId, result.model);
      }
    }

    return modelsByApiKeyId;
  }

  /**
   * Get the first chat-capable, non-ignored model linked to an API key (used as
   * fallback). Honors `supportsTextChat` so a hidden or non-chat model — e.g. a
   * legacy completions-only model that sorts first alphabetically — is skipped.
   */
  static async getFirstModelForApiKey(apiKeyId: string): Promise<Model | null> {
    const rows = await db
      .select({ model: schema.modelsTable })
      .from(schema.llmProviderApiKeyModelsTable)
      .innerJoin(
        schema.modelsTable,
        eq(schema.llmProviderApiKeyModelsTable.modelId, schema.modelsTable.id),
      )
      .where(eq(schema.llmProviderApiKeyModelsTable.apiKeyId, apiKeyId))
      .orderBy(asc(schema.modelsTable.modelId));

    return (
      rows.find((row) => ModelModel.supportsTextChat(row.model))?.model ?? null
    );
  }
}

export default LlmProviderApiKeyModelLinkModel;

// ============================================================================
// Helper functions
// ============================================================================

export function selectionKey(selection: CompleteModelSelection): string {
  return `${selection.apiKeyId}:${selection.modelId}`;
}

/** A `pro` token: the reasoning tier above a fast model of the same name. */
const PRO_TIER_MODEL_ID = /(?:^|[-/])pro(?:[-/:]|$)/i;

/**
 * Find the first model matching patterns, respecting pattern priority order.
 * Patterns are checked in order (first pattern = highest priority).
 * For each pattern, returns the first alphabetically sorted match.
 */
function findFirstMatchByPatternPriority<T extends { modelId: string }>(
  sortedModels: T[],
  patterns: string[],
): T | undefined {
  for (const pattern of patterns) {
    const match = sortedModels.find((m) =>
      m.modelId.toLowerCase().includes(pattern.toLowerCase()),
    );
    if (match) {
      return match;
    }
  }
  return undefined;
}
