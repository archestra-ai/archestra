import { embedMany } from "ai";
import type { BedrockClient } from "@/clients/bedrock-client";
import {
  buildBedrockClient,
  buildBedrockProvider,
} from "@/clients/bedrock-credentials";
import logger from "@/logging";
import { mapWithConcurrency } from "@/utils/concurrency";
import { findBedrockEmbeddingModel } from "./bedrock-models";
import {
  base64DecodedBytes,
  chunkArray,
  collectPartialEmbeddingResults,
  PartialEmbeddingError,
  toEmbeddingApiResponse,
  truncateTextInputsToTokens,
  truncateToChars,
} from "./shared";
import type {
  EmbeddingApiResponse,
  EmbeddingInput,
  EmbeddingPurpose,
} from "./types";

export class BedrockEmbeddingError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BedrockEmbeddingError";
  }
}

/**
 * A Bedrock fan-out where some independent InvokeModel calls succeeded and
 * others failed; every failure reason is normalized to a `BedrockEmbeddingError`.
 */
export class BedrockPartialEmbeddingError extends PartialEmbeddingError {
  constructor(
    successes: Array<{ index: number; embedding: number[] }>,
    failures: Array<{ index: number; reason: unknown }>,
    tokens: number,
  ) {
    super({
      successes,
      failures,
      tokens,
      toTypedError: toBedrockEmbeddingError,
    });
    this.name = "BedrockPartialEmbeddingError";
  }
}

/**
 * Embed text and images using AWS Bedrock, reusing the same credential
 * resolution (IAM/IRSA, static SigV4, or bearer key) as Bedrock chat.
 *
 * Two request paths, dispatched on the configured model:
 *   - Multimodal models (Titan Multimodal G1, Cohere Embed v3/v4) are driven over
 *     raw InvokeModel via `BedrockClient` — the AI SDK's Bedrock embedding path
 *     only produces text-shaped request bodies.
 *   - Everything else keeps the AI SDK `embedMany` path and rejects image
 *     inputs with a typed 400 naming the model.
 *
 * Like every other embedding client, this attempts the embed and surfaces the
 * provider's own error — it does not pre-screen whether the account/region
 * offers the model.
 */
export async function callBedrockEmbedding(params: {
  inputs: EmbeddingInput[];
  model: string;
  apiKey: string | null;
  baseUrl?: string | null;
  dimensions?: number;
  purpose?: EmbeddingPurpose;
}): Promise<EmbeddingApiResponse> {
  const { inputs, model, apiKey, baseUrl, dimensions, purpose } = params;
  const entry = findBedrockEmbeddingModel(model);

  if (entry?.inputModalities.includes("image")) {
    const client = buildBedrockClient({ apiKey, baseUrl });
    try {
      const { embeddings, tokens } = entry.cohereRequest
        ? await embedWithCohere({
            client,
            model,
            inputs,
            request: entry.cohereRequest,
            dimensions,
            onRequestDimensions: entry.onRequestDimensions,
            maxInputTextChars: entry.maxInputTextChars,
            purpose,
          })
        : await embedWithTitanMultimodal({
            client,
            model,
            inputs,
            dimensions,
            onRequestDimensions: entry.onRequestDimensions,
            maxInputTextTokens: entry.maxInputTextTokens,
          });
      return toEmbeddingApiResponse({ embeddings, tokens, model });
    } catch (err: unknown) {
      // A partial result already carries typed per-input reasons — pass it
      // through so the embedder can bank the successes.
      throw err instanceof BedrockPartialEmbeddingError
        ? err
        : toBedrockEmbeddingError(err);
    }
  }

  const texts = inputs.map((input) => {
    if (typeof input === "string") return input;
    throw new BedrockEmbeddingError(
      400,
      `Model "${model}" doesn't support embedding image inputs. Use a multimodal embedding model (e.g. Amazon Titan Multimodal Embeddings G1) to embed images.`,
    );
  });

  const provider = buildBedrockProvider({ apiKey, baseUrl });

  // Titan v2 accepts an on-request output dimension (256/512/1024); Titan v1
  // (and any model with a fixed dimension) rejects the parameter. Forward the
  // dimension only when the model accepts it: a cataloged model without
  // `onRequestDimensions` declares "rejects the parameter" and forwards
  // nothing, while an unknown model falls back to the Titan v2 set so its
  // behavior is unchanged.
  const acceptedDimensions = entry
    ? (entry.onRequestDimensions ?? [])
    : DEFAULT_ON_REQUEST_DIMENSIONS;
  const providerOptions =
    dimensions !== undefined && acceptedDimensions.includes(dimensions)
      ? { bedrock: { dimensions } }
      : undefined;

  try {
    const { embeddings, usage } = await embedMany({
      model: provider.embeddingModel(model),
      values: texts,
      // Titan embeds one input per InvokeModel call, so embedMany fans out one
      // request per value — bound the concurrency.
      maxParallelCalls: BEDROCK_EMBEDDING_MAX_PARALLEL,
      // The KB embedder owns retries/backoff (see callEmbeddingApiWithRetry);
      // disable the SDK's inner retry loop so a failure isn't retried twice.
      maxRetries: 0,
      ...(providerOptions ? { providerOptions } : {}),
    });

    return toEmbeddingApiResponse({
      embeddings,
      tokens: usage?.tokens ?? 0,
      model,
    });
  } catch (err: unknown) {
    throw toBedrockEmbeddingError(err);
  }
}

/**
 * How many texts one wave of InvokeModel calls carries for `model`: Cohere
 * Embed takes a batch of texts per call, every other model one text per call,
 * `BEDROCK_EMBEDDING_MAX_PARALLEL` at a time. Null for no per-text fan-out.
 */
export function bedrockTextsPerWave(model: string): number | null {
  const entry = findBedrockEmbeddingModel(model);
  const batched = entry?.inputModalities.includes("image")
    ? entry.cohereRequest !== undefined
    : // The AI SDK's embedMany batches only Cohere Embed models.
      model.includes("cohere.embed-");
  return batched ? null : BEDROCK_EMBEDDING_MAX_PARALLEL;
}

// ===== Internal helpers =====

/**
 * Embed via Amazon Titan Multimodal Embeddings G1: one InvokeModel call per
 * input (the model takes a single text and/or image per request), body
 * `{inputText}` or `{inputImage: <base64>}` plus `embeddingConfig` when the
 * requested dimension is one the model accepts on request.
 *
 * Text inputs are truncated to the model's hard token limit (Titan MM takes
 * 256 text tokens and REJECTS over-limit input with a ValidationException —
 * there is no truncate parameter). The KB's default chunk is larger than
 * that, so without this an ordinary text chunk fails the whole batch.
 */
async function embedWithTitanMultimodal(params: {
  client: BedrockClient;
  model: string;
  inputs: EmbeddingInput[];
  dimensions?: number;
  onRequestDimensions?: readonly number[];
  maxInputTextTokens?: number;
}): Promise<{ embeddings: number[][]; tokens: number }> {
  const {
    client,
    model,
    inputs,
    dimensions,
    onRequestDimensions,
    maxInputTextTokens,
  } = params;

  const embeddingConfig =
    dimensions !== undefined && onRequestDimensions?.includes(dimensions)
      ? { embeddingConfig: { outputEmbeddingLength: dimensions } }
      : {};

  const prepared = truncateTextInputsToTokens({
    inputs,
    model,
    maxInputTextTokens,
    logPrefix: "[BedrockEmbedding]",
  });

  let tokens = 0;
  const settled = await mapWithConcurrency(
    prepared,
    BEDROCK_EMBEDDING_MAX_PARALLEL,
    async (input) => {
      const body =
        typeof input === "string"
          ? { inputText: input, ...embeddingConfig }
          : { inputImage: input.data, ...embeddingConfig };
      const response = await client.invokeJson<{
        embedding?: number[];
        inputTextTokenCount?: number;
        /** Titan reports generation errors here, on an otherwise-200 response. */
        message?: string;
      }>(model, body);
      if (!Array.isArray(response.embedding)) {
        // A `message` on a 200 is Titan reporting a deterministic generation
        // error — 400 keeps the embedder's retry policy from retrying it.
        // Only a vectorless response with no message stays a 500 (unknown,
        // possibly transient).
        throw new BedrockEmbeddingError(
          response.message ? 400 : 500,
          response.message ??
            `Bedrock returned no embedding vector (model "${model}")`,
        );
      }
      tokens += response.inputTextTokenCount ?? 0;
      return response.embedding;
    },
  );

  const partial = collectPartialEmbeddingResults(settled);
  if (partial.failures.length > 0) {
    // Nothing succeeded: surface the first failure itself — a "partial" error
    // is reserved for fan-outs with vectors worth banking.
    if (partial.successes.length === 0) {
      throw toBedrockEmbeddingError(partial.failures[0].reason);
    }
    throw new BedrockPartialEmbeddingError(
      partial.successes,
      partial.failures,
      tokens,
    );
  }
  const embeddings = partial.successes.map((result) => result.embedding);

  return { embeddings, tokens };
}

/**
 * Embed via Cohere Embed v3 or v4 on Bedrock. Texts are batched (the API takes
 * up to 96 per call); each image is its own call, as a data URI. Results are
 * reassembled in input order. Token usage comes from the
 * `X-Amzn-Bedrock-Input-Token-Count` response header (the response body
 * carries none).
 *
 * The two generations differ in three request fields: v3 truncates with
 * "END" and embeds images under `input_type: "image"`; v4 truncates with
 * "RIGHT", has no image input type (an image takes the same purpose as text),
 * and accepts `output_dimension`.
 */
async function embedWithCohere(params: {
  client: BedrockClient;
  model: string;
  inputs: EmbeddingInput[];
  request: "v3" | "v4";
  dimensions?: number;
  onRequestDimensions?: readonly number[];
  maxInputTextChars?: number;
  purpose?: EmbeddingPurpose;
}): Promise<{ embeddings: number[][]; tokens: number }> {
  const {
    client,
    model,
    inputs,
    request,
    dimensions,
    onRequestDimensions,
    maxInputTextChars,
    purpose,
  } = params;
  const embeddings = new Array<number[]>(inputs.length);
  const inputType = purpose ?? "search_document";
  const outputDimension =
    dimensions !== undefined && onRequestDimensions?.includes(dimensions)
      ? { output_dimension: dimensions }
      : {};

  const textEntries: Array<{ index: number; text: string }> = [];
  const imageEntries: Array<{ index: number; dataUri: string }> = [];
  let truncatedCount = 0;
  inputs.forEach((input, index) => {
    if (typeof input === "string") {
      // Bedrock's Cohere request schema REJECTS any `texts` entry over the
      // character cap ("Malformed input request: expected maxLength: 2048")
      // before the token-level `truncate` parameter applies — the KB's
      // default chunk plus contextual header already crosses it, so clamp
      // client-side. Warned with a count below, like the Titan path.
      const text =
        maxInputTextChars === undefined
          ? input
          : truncateToChars(input, maxInputTextChars);
      if (text !== input) {
        truncatedCount++;
      }
      textEntries.push({ index, text });
      return;
    }
    assertCohereImageSize(input, model);
    imageEntries.push({
      index,
      dataUri: `data:${input.mimeType};base64,${input.data}`,
    });
  });
  if (truncatedCount > 0) {
    logger.warn(
      { model, truncatedCount, maxInputTextChars },
      "[BedrockEmbedding] Truncated text inputs over the model's character cap",
    );
  }

  const textBatches = chunkArray(textEntries, COHERE_MAX_TEXTS_PER_CALL);

  let tokens = 0;
  const calls: Array<{ indices: number[]; run: () => Promise<void> }> = [
    ...textBatches.map((batch) => ({
      indices: batch.map((entry) => entry.index),
      run: async () => {
        const { body: response, inputTokenCount } =
          await client.invokeJsonWithHeaders<CohereEmbeddingResponse>(model, {
            texts: batch.map((entry) => entry.text),
            input_type: inputType,
            // Texts are already clamped to the request schema's character cap
            // above; truncation remains as the token-level backstop (v3 embeds
            // at most 512 tokens per text) so a cap-fitting chunk that still
            // exceeds the token limit degrades to a truncated vector instead of
            // failing the whole document.
            truncate: request === "v4" ? "RIGHT" : "END",
            ...outputDimension,
          });
        const vectors = cohereVectors(response, model, batch.length);
        batch.forEach((entry, i) => {
          embeddings[entry.index] = vectors[i];
        });
        tokens += inputTokenCount ?? 0;
      },
    })),
    ...imageEntries.map((entry) => ({
      indices: [entry.index],
      run: async () => {
        const { body: response, inputTokenCount } =
          await client.invokeJsonWithHeaders<CohereEmbeddingResponse>(model, {
            images: [entry.dataUri],
            input_type: request === "v4" ? inputType : "image",
            ...outputDimension,
          });
        embeddings[entry.index] = cohereVectors(response, model, 1)[0];
        tokens += inputTokenCount ?? 0;
      },
    })),
  ];

  const settled = await mapWithConcurrency(
    calls,
    BEDROCK_EMBEDDING_MAX_PARALLEL,
    (call) => call.run(),
  );
  const failures = settled.flatMap((result, callIndex) =>
    result.status === "rejected"
      ? calls[callIndex].indices.map((index) => ({
          index,
          reason: result.reason,
        }))
      : [],
  );
  if (failures.length > 0) {
    const failedIndices = new Set(failures.map((failure) => failure.index));
    const successes = embeddings.flatMap((embedding, index) =>
      embedding && !failedIndices.has(index) ? [{ index, embedding }] : [],
    );
    if (successes.length === 0) {
      throw toBedrockEmbeddingError(
        failures.sort((a, b) => a.index - b.index)[0].reason,
      );
    }
    throw new BedrockPartialEmbeddingError(successes, failures, tokens);
  }

  return { embeddings, tokens };
}

/**
 * Cohere's embeddings arrive either as a bare array of vectors or keyed by
 * embedding type (`{float: [...]}`) depending on whether `embedding_types` was
 * sent — parse both defensively.
 */
interface CohereEmbeddingResponse {
  embeddings?: number[][] | { float?: number[][] };
}

function cohereVectors(
  response: CohereEmbeddingResponse,
  model: string,
  expectedCount: number,
): number[][] {
  const raw = response.embeddings;
  const vectors = Array.isArray(raw) ? raw : raw?.float;
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new BedrockEmbeddingError(
      500,
      `Bedrock returned ${Array.isArray(vectors) ? vectors.length : 0} embedding(s) for ${expectedCount} input(s) (model "${model}")`,
    );
  }
  return vectors;
}

/**
 * Reject an image over Cohere's per-image size limit up front — the provider's
 * own error for an oversized payload is an opaque 400, and the base64 size is
 * known before spending the request.
 */
function assertCohereImageSize(
  input: { mimeType: string; data: string },
  model: string,
): void {
  const decodedBytes = base64DecodedBytes(input.data);
  if (decodedBytes > COHERE_MAX_IMAGE_BYTES) {
    throw new BedrockEmbeddingError(
      400,
      `Image of ${Math.round(decodedBytes / (1024 * 1024))}MB exceeds the ${Math.round(COHERE_MAX_IMAGE_BYTES / (1024 * 1024))}MB limit of model "${model}"`,
    );
  }
}

function toBedrockEmbeddingError(err: unknown): BedrockEmbeddingError {
  if (err instanceof BedrockEmbeddingError) {
    return err;
  }
  const status =
    (err as { statusCode?: number; status?: number }).statusCode ??
    (err as { statusCode?: number; status?: number }).status ??
    500;
  // The AI SDK formats every Bedrock error as `${error.type}: ${error.message}`;
  // Bedrock validation errors carry no `type`, so the message arrives prefixed
  // with a literal "undefined: ". Drop that artifact so the raw provider message
  // reads cleanly.
  const message = (err instanceof Error ? err.message : String(err)).replace(
    /^undefined:\s*/,
    "",
  );
  return new BedrockEmbeddingError(status, message);
}

// ===== Internal constants =====

/**
 * Output dimensions assumed accepted on-request for a Bedrock model not in
 * `BEDROCK_EMBEDDING_MODELS` (the Titan v2 set — the historical behavior).
 */
const DEFAULT_ON_REQUEST_DIMENSIONS: readonly number[] = [256, 512, 1024];

/** Bound the per-input fan-out (one InvokeModel call per value). */
const BEDROCK_EMBEDDING_MAX_PARALLEL = 8;

/** Cohere Embed on Bedrock takes at most 96 texts per InvokeModel call. */
const COHERE_MAX_TEXTS_PER_CALL = 96;

/** Cohere's documented per-image limit (base64-decoded size). */
const COHERE_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
