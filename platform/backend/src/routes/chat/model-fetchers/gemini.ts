import { isUsableGeminiCatalogModel } from "@archestra/shared";
import type { GoogleGenAI } from "@google/genai";
import {
  createVertexClientForLocation,
  isVertexModelReachable,
  resolveVertexConfiguredLocation,
  resolveVertexLocation,
  VERTEX_GLOBAL_LOCATION,
} from "@/clients/gemini-client";
import { isVertexAiEnabled } from "@/clients/gemini-vertex-ai";
import config from "@/config";
import { VERTEX_MULTIMODAL_EMBEDDING_MODELS } from "@/knowledge-base/embedding-clients/vertex-models";
import logger from "@/logging";
import type { Gemini, VertexAiSettings } from "@/types";
import { joinBaseUrl } from "@/utils/base-url";
import {
  type ModelFetchOptions,
  type ModelInfo,
  modelFetchError,
} from "./types";

export async function fetchGeminiModels(
  apiKey: string,
  baseUrlOverride?: string | null,
  extraHeaders?: Record<string, string> | null,
  options?: ModelFetchOptions,
): Promise<ModelInfo[]> {
  // On Vertex AI a connection has no API key: it lists what its own project
  // and location serve, signed in with its own (or the deployment's) identity.
  if (isVertexAiEnabled() && !apiKey) {
    return fetchGeminiModelsViaVertexAi(options?.vertexAiSettings);
  }
  const baseUrl = baseUrlOverride || config.llm.gemini.baseUrl;

  // The catalog is paginated. Read every page, or models past the first page
  // silently drop out of the selector once Google's list outgrows it.
  const catalog: Gemini.Types.Model[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < GEMINI_CATALOG_MAX_PAGES; page++) {
    const url = joinBaseUrl(
      baseUrl,
      `/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=${GEMINI_CATALOG_PAGE_SIZE}${
        pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""
      }`,
    );

    const response = await fetch(url, {
      headers: extraHeaders ?? undefined,
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error(
        { status: response.status, error: errorText },
        "Failed to fetch Gemini models",
      );
      throw modelFetchError("Gemini models", response.status);
    }

    const data = (await response.json()) as {
      models?: Gemini.Types.Model[];
      nextPageToken?: string;
    };
    catalog.push(...(data.models ?? []));

    pageToken = data.nextPageToken || undefined;
    if (!pageToken || seenPageTokens.has(pageToken)) {
      break;
    }
    seenPageTokens.add(pageToken);
  }

  const chatAndEmbedding = catalog
    .filter(
      (model) =>
        model.supportedGenerationMethods?.includes("generateContent") ||
        model.supportedGenerationMethods?.includes("embedContent") ||
        model.supportedGenerationMethods?.includes("batchEmbedContents") ||
        false,
    )
    .map((model) => {
      const modelId = model.name.replace("models/", "");
      return {
        id: modelId,
        displayName: model.displayName ?? modelId,
        provider: "gemini" as const,
      };
    })
    .filter((model) => isUsableGeminiCatalogModel(model.id));
  // Decision models (`createDecision`, e.g. gemini-decision-1) answer the
  // Decisions API only: no text, so chat pickers skip them while the
  // auto-routing decision-model picker offers them.
  const decisions: ModelInfo[] = catalog
    .filter(
      (model) =>
        model.supportedGenerationMethods?.includes("createDecision") &&
        !model.supportedGenerationMethods.includes("generateContent"),
    )
    .map((model) => {
      const modelId = model.name.replace("models/", "");
      return {
        id: modelId,
        displayName: model.displayName ?? modelId,
        provider: "gemini" as const,
        capabilities: { outputModalities: ["decisions"], authoritative: true },
      };
    });
  return [...chatAndEmbedding, ...decisions];
}

/**
 * Every Gemini model a Vertex AI project can invoke: the deployment's, or the
 * project, location and identity a connection names in `vertexAiSettings`.
 */
export async function fetchGeminiModelsViaVertexAi(
  vertexAiSettings?: VertexAiSettings | null,
): Promise<ModelInfo[]> {
  const { allowGlobalEndpoint } = config.llm.gemini.vertexAi;

  logger.debug(
    {
      project: vertexAiSettings?.project || config.llm.gemini.vertexAi.project,
      location: resolveVertexConfiguredLocation(vertexAiSettings),
      allowGlobalEndpoint,
      workloadIdentityProvider:
        vertexAiSettings?.workloadIdentityProvider ?? null,
    },
    "Fetching Gemini models via Vertex AI SDK",
  );

  const clientForModel = createVertexClientResolver(vertexAiSettings);
  const { models: discoveredModels, listingError } =
    await listVertexGeminiModels(vertexAiSettings);

  logger.debug(
    { modelCount: discoveredModels.length },
    "Fetched Gemini models via Vertex AI SDK",
  );

  const fallbackModels = await fetchVertexGeminiFallbackModels({
    clientForModel,
    existingModelIds: new Set(discoveredModels.map((model) => model.id)),
    shouldRunFallback:
      discoveredModels.length === 0 ||
      !discoveredModels.some((model) =>
        model.id.startsWith("gemini-embedding"),
      ) ||
      !discoveredModels.some((model) => isPrimaryVertexGeminiModel(model.id)),
  });

  const multimodalEmbeddingModels = await fetchVertexMultimodalEmbeddingModels({
    clientForModel,
    existingModelIds: new Set(
      [...discoveredModels, ...fallbackModels].map((model) => model.id),
    ),
  });

  const candidateModels = dedupeModelsById([
    ...discoveredModels,
    ...fallbackModels,
    ...multimodalEmbeddingModels,
  ]);
  // No location could be listed and no probe found a model: Vertex AI refused
  // every call (a billing or permission denial answers each one with 403).
  // That says nothing about the catalog, so fail the sync and keep the models
  // already linked to the key instead of unlinking every one of them.
  if (listingError !== undefined && candidateModels.length === 0) {
    throw listingError;
  }
  const reachableModels = filterToConfiguredVertexLocations(
    candidateModels,
    vertexAiSettings,
  );
  const { models: accessibleModels, deniedError } =
    await filterToAccessibleVertexModels({
      clientForModel,
      models: reachableModels,
      vertexAiSettings,
    });
  // The catalog is public, so listing succeeds for any signed-in identity.
  // When no model answered and the project denied at least one call, the
  // identity cannot use Vertex AI there: fail instead of listing models that
  // every request would be refused.
  if (deniedError !== undefined) {
    throw deniedError;
  }

  logger.info(
    {
      candidateCount: candidateModels.length,
      reachableCount: reachableModels.length,
      accessibleCount: accessibleModels.length,
    },
    "Filtered Vertex AI Gemini models to those the project can access",
  );

  return accessibleModels;
}

/** The Gemini API's largest accepted `models.list` page size. */
const GEMINI_CATALOG_PAGE_SIZE = 1000;
/** Stops a catalog whose page tokens never end from looping forever. */
const GEMINI_CATALOG_MAX_PAGES = 20;

const VERTEX_GEMINI_FALLBACK_MODEL_IDS = [
  "gemini-embedding-001",
  "gemini-embedding-2",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
];

type VertexClientResolver = (modelId: string) => GoogleGenAI;

/** One location's catalog; `error` is set when its listing failed. */
type LocationListing = {
  models: ModelInfo[];
  failed: boolean;
  error?: unknown;
};

/**
 * One client per Vertex location, built on first use and reused for every model
 * that resolves to it. Two at most — the configured location and `global` — so
 * a refresh does not rebuild an authenticated client per model.
 */
function createVertexClientResolver(
  vertexAiSettings?: VertexAiSettings | null,
): VertexClientResolver {
  const clientsByLocation = new Map<string, GoogleGenAI>();

  return (modelId: string) => {
    const location = resolveVertexLocation(modelId, vertexAiSettings);
    const existing = clientsByLocation.get(location);
    if (existing) {
      return existing;
    }

    const client = createVertexClientForLocation(
      location,
      "[ChatModels]",
      modelId,
      undefined,
      vertexAiSettings,
    );
    clientsByLocation.set(location, client);
    return client;
  };
}

/**
 * Every Gemini-family model the configured locations publish. The regional and
 * global catalogs are not nested — Gemma MaaS and `gemini-embedding-001` appear
 * only regionally, and a global-only generation may be listed only globally —
 * so both are read and merged when the global endpoint is in play.
 *
 * `listingError` is the first location's error, set only when every location
 * failed to list.
 */
async function listVertexGeminiModels(
  vertexAiSettings?: VertexAiSettings | null,
): Promise<{
  models: ModelInfo[];
  listingError?: unknown;
}> {
  const location = resolveVertexConfiguredLocation(vertexAiSettings);
  const { allowGlobalEndpoint } = config.llm.gemini.vertexAi;
  const locations = new Set([location]);
  if (allowGlobalEndpoint) {
    locations.add(VERTEX_GLOBAL_LOCATION);
  }

  const perLocation = await Promise.all(
    [...locations].map(async (vertexLocation): Promise<LocationListing> => {
      const client = createVertexClientForLocation(
        vertexLocation,
        "[ChatModels]",
        undefined,
        undefined,
        vertexAiSettings,
      );
      const models: ModelInfo[] = [];
      try {
        const pager = await client.models.list({ config: { pageSize: 100 } });
        for await (const model of pager) {
          const modelInfo = extractVertexGeminiModel(model);
          if (modelInfo) {
            models.push(modelInfo);
          }
        }
        return { models, failed: false };
      } catch (error) {
        // One unreachable location must not empty the catalog: the other still
        // has models, and the accessibility probe vets whatever comes back.
        logger.warn(
          {
            location: vertexLocation,
            errorMessage:
              error instanceof Error ? error.message : String(error),
          },
          "Failed to list Vertex AI Gemini models for location",
        );
        return { models, failed: true, error };
      }
    }),
  );

  return {
    models: dedupeModelsById(perLocation.flatMap((result) => result.models)),
    listingError: perLocation.every((result) => result.failed)
      ? perLocation[0].error
      : undefined,
  };
}

/**
 * Drops models no configured location can serve. Without the global endpoint
 * enabled, that is every Gemini 3+ generation — they are listed in the regional
 * Model Garden catalog but 404 on use, which is precisely the trap this filter
 * exists to avoid. Logged by name, because "the new Gemini models are missing"
 * is otherwise indistinguishable from a broken key.
 */
function filterToConfiguredVertexLocations(
  models: ModelInfo[],
  vertexAiSettings?: VertexAiSettings | null,
): ModelInfo[] {
  const reachable: ModelInfo[] = [];
  const globalOnly: string[] = [];

  for (const model of models) {
    if (isVertexModelReachable(model.id, vertexAiSettings)) {
      reachable.push(model);
    } else {
      globalOnly.push(model.id);
    }
  }

  if (globalOnly.length > 0) {
    logger.info(
      {
        modelIds: globalOnly,
        configuredLocation: resolveVertexConfiguredLocation(vertexAiSettings),
      },
      "Skipping Vertex AI Gemini models that only the global endpoint serves; " +
        "set ARCHESTRA_GEMINI_VERTEX_AI_ALLOW_GLOBAL_ENDPOINT=true to use them",
    );
  }

  return reachable;
}

function extractVertexGeminiModel(model: {
  name?: string | null;
  displayName?: string | null;
}): ModelInfo | null {
  const modelId = (model.name ?? "").replace("publishers/google/models/", "");
  if (!isUsableGeminiCatalogModel(modelId)) {
    return null;
  }

  return {
    id: modelId,
    displayName: model.displayName ?? formatVertexGeminiDisplayName(modelId),
    provider: "gemini",
  };
}

async function fetchVertexGeminiFallbackModels(params: {
  clientForModel: VertexClientResolver;
  existingModelIds: Set<string>;
  shouldRunFallback: boolean;
}): Promise<ModelInfo[]> {
  const { clientForModel, existingModelIds, shouldRunFallback } = params;
  if (!shouldRunFallback) {
    return [];
  }

  const candidateModelIds = VERTEX_GEMINI_FALLBACK_MODEL_IDS.filter(
    (modelId) => !existingModelIds.has(modelId),
  );

  logger.info(
    { candidateCount: candidateModelIds.length },
    "Vertex AI model list returned incomplete Gemini results, probing fallback model IDs",
  );

  const results = await Promise.allSettled(
    candidateModelIds.map(async (modelId) => {
      const model = await clientForModel(modelId).models.get({
        model: modelId,
      });
      return extractVertexGeminiModel({
        name: model.name,
        displayName: model.displayName,
      });
    }),
  );

  const validatedModels: ModelInfo[] = [];
  for (const [index, result] of results.entries()) {
    const modelId = candidateModelIds[index];

    if (result.status === "fulfilled") {
      if (result.value) {
        validatedModels.push(result.value);
      }
      continue;
    }

    logger.debug(
      {
        modelId,
        errorMessage:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      },
      "Vertex AI Gemini fallback candidate unavailable",
    );
  }

  logger.info(
    { validatedCount: validatedModels.length },
    "Validated Vertex AI Gemini fallback models",
  );

  return validatedModels;
}

/**
 * Probe the KB-supported Vertex multimodal embedding models
 * (`multimodalembedding@001`, …) into the catalog. They are publisher models
 * every Vertex project can invoke, but the Gemini catalog filter drops their
 * unbranded ids (no `gemini-` prefix, no numeric generation), so discovery
 * injects them by id — the same static-injection pattern Bedrock uses for its
 * profile-less embedding models. The shared accessibility filter still applies
 * afterward, so a project without access never sees them.
 */
async function fetchVertexMultimodalEmbeddingModels(params: {
  clientForModel: VertexClientResolver;
  existingModelIds: Set<string>;
}): Promise<ModelInfo[]> {
  const { clientForModel, existingModelIds } = params;
  const candidates = VERTEX_MULTIMODAL_EMBEDDING_MODELS.filter(
    (entry) => !existingModelIds.has(entry.modelId),
  );

  const results = await Promise.allSettled(
    candidates.map(async (entry) => {
      const model = await clientForModel(entry.modelId).models.get({
        model: entry.modelId,
      });
      return model.name
        ? {
            id: entry.modelId,
            displayName: model.displayName ?? entry.displayName,
            provider: "gemini" as const,
          }
        : null;
    }),
  );

  const validatedModels: ModelInfo[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled" && result.value) {
      validatedModels.push(result.value);
      continue;
    }
    if (result.status === "rejected") {
      logger.debug(
        {
          modelId: candidates[index].modelId,
          errorMessage:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        },
        "Vertex AI multimodal embedding model unavailable",
      );
    }
  }
  return validatedModels;
}

/**
 * The Vertex AI model list is the Model Garden publisher catalog, not the set
 * of models the project can invoke: gated previews (allowlist-only) and models
 * unavailable in the configured region are listed too, and `models.get` also
 * succeeds for them — only an inference-family call reveals real access. Probe
 * each candidate with `countTokens` (free — it bills nothing and generates no
 * tokens) and drop the ones the project cannot use, so the catalog never
 * advertises a model that would 404 on the first chat request.
 *
 * Only a 404 ("Publisher Model was not found or your project does not have
 * access to it") means inaccessible. Accessible embedding models answer
 * 400/501 to countTokens, and transient failures (429/5xx) must not empty the
 * catalog — every non-404 outcome keeps the model.
 */
async function filterToAccessibleVertexModels(params: {
  clientForModel: VertexClientResolver;
  models: ModelInfo[];
  vertexAiSettings?: VertexAiSettings | null;
}): Promise<{ models: ModelInfo[]; deniedError?: unknown }> {
  const { clientForModel, models, vertexAiSettings } = params;
  let answered = false;
  let deniedError: unknown;

  const probed = await Promise.all(
    models.map(async (model) => {
      try {
        await clientForModel(model.id).models.countTokens({
          model: model.id,
          contents: "access probe",
        });
        answered = true;
        return model;
      } catch (error) {
        if (isVertexAccessDeniedError(error)) {
          deniedError ??= error;
        }
        if (isVertexModelInaccessibleError(error)) {
          logger.info(
            {
              modelId: model.id,
              location: resolveVertexLocation(model.id, vertexAiSettings),
            },
            "Dropping Vertex AI Gemini model the project cannot access",
          );
          return null;
        }
        return model;
      }
    }),
  );

  return {
    models: probed.filter((model): model is ModelInfo => model !== null),
    deniedError: answered ? undefined : deniedError,
  };
}

/** The project refused the identity: not signed in, or no permission. */
function isVertexAccessDeniedError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    return status === 401 || status === 403;
  }
  return error instanceof Error && /"code"\s*:\s*40[13]/.test(error.message);
}

function isVertexModelInaccessibleError(error: unknown): boolean {
  // The @google/genai ApiError carries the HTTP status on `.status`; fall back
  // to the serialized response body for other error shapes.
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    return status === 404;
  }
  return error instanceof Error && /"code"\s*:\s*404/.test(error.message);
}

function dedupeModelsById(models: ModelInfo[]): ModelInfo[] {
  const deduped = new Map<string, ModelInfo>();
  for (const model of models) {
    deduped.set(model.id, model);
  }
  return [...deduped.values()];
}

function formatVertexGeminiDisplayName(modelId: string): string {
  return modelId
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isPrimaryVertexGeminiModel(modelId: string): boolean {
  return VERTEX_GEMINI_FALLBACK_MODEL_IDS.includes(modelId);
}
