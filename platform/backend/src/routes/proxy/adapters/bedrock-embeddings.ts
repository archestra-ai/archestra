/**
 * Amazon Bedrock embeddings adapters.
 *
 * Bedrock serves embedding models only through InvokeModel, each family with
 * its own body: Titan (`inputText`), Cohere Embed (`texts`) and Nova
 * multimodal embeddings (`singleEmbeddingParams`). Two entry points use them:
 *
 * - `bedrockEmbeddingsAdapterFactory`: an OpenAI-shaped `/embeddings` request,
 *   translated to the model family's InvokeModel body and back.
 * - `bedrockNativeEmbeddingsAdapterFactory`: a native InvokeModel body sent to
 *   an embedding model, forwarded as it is, with the native response returned.
 *
 * Both log in the OpenAI embedding shape (`bedrock:embeddings`), the shape the
 * knowledge base's Bedrock embeddings already use, with Bedrock's input token
 * count as usage.
 */
import type { ArchestraInternalErrorCode } from "@archestra/shared";
import type { BedrockClient } from "@/clients/bedrock-client";
import type {
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  OpenAi,
} from "@/types";
import { ApiError } from "@/types";
import { mapWithConcurrency } from "@/utils/concurrency";
import { bedrockAdapterFactory } from "./bedrock";
import {
  OpenAIEmbeddingRequestAdapter,
  OpenAIEmbeddingResponseAdapter,
  OpenAIEmbeddingStreamAdapter,
} from "./openai";

type EmbeddingRequest = OpenAi.Types.EmbeddingRequest;
type EmbeddingResponse = OpenAi.Types.EmbeddingResponse;
type OpenAiMessages = OpenAi.Types.ChatCompletionsRequest["messages"];
type OpenAiHeaders = OpenAi.Types.ChatCompletionsHeaders;

/** A native InvokeModel body for an embedding model, with the model it names. */
export type NativeEmbeddingRequest = EmbeddingRequest & {
  _native: Record<string, unknown>;
};
type NativeEmbeddingResponse = EmbeddingResponse & { _native: unknown };

type Family = "titan" | "cohere" | "nova" | "marengo";

/** Geography prefixes of cross-region inference profiles. */
const PROFILE_PREFIX = /^(?:us|us-gov|eu|apac|ap|jp|au|ca|global)\./;

const FAMILIES: [RegExp, Family][] = [
  [/^amazon\.titan-embed-/, "titan"],
  [/^cohere\.embed-/, "cohere"],
  [/^amazon\.nova-[\w-]*embed/, "nova"],
  [/^twelvelabs\.marengo-embed/, "marengo"],
];

function familyOf(modelId: string): Family | null {
  const id = modelId.replace(PROFILE_PREFIX, "");
  return FAMILIES.find(([pattern]) => pattern.test(id))?.[1] ?? null;
}

/** Whether InvokeModel on this model returns embeddings. */
export function isBedrockEmbeddingModel(modelId: string): boolean {
  return familyOf(decodeURIComponent(modelId)) !== null;
}

/** Inputs embedded at once by models that take one input per call. */
const SINGLE_INPUT_CONCURRENCY = 8;
/** Cohere Embed takes at most 96 texts per call. */
const COHERE_BATCH = 96;

const shared = {
  provider: "bedrock" as const,
  interactionType: "bedrock:embeddings" as const,
  spanName: "embedding" as const,
  extractApiKey(headers: OpenAiHeaders): string | undefined {
    return bedrockAdapterFactory.extractApiKey(
      headers as Parameters<typeof bedrockAdapterFactory.extractApiKey>[0],
    );
  },
  getBaseUrl: () => bedrockAdapterFactory.getBaseUrl(),
  createClient: (
    ...args: Parameters<typeof bedrockAdapterFactory.createClient>
  ) => bedrockAdapterFactory.createClient(...args),
  async executeStream(): Promise<AsyncIterable<never>> {
    throw new ApiError(400, "Bedrock embeddings do not support streaming.");
  },
  extractInternalCode(): ArchestraInternalErrorCode | undefined {
    return undefined;
  },
  extractErrorMessage: (error: unknown) =>
    bedrockAdapterFactory.extractErrorMessage(error),
};

export const bedrockEmbeddingsAdapterFactory: LLMProvider<
  EmbeddingRequest,
  EmbeddingResponse,
  OpenAiMessages,
  never,
  OpenAiHeaders
> = {
  ...shared,
  createRequestAdapter: (request) =>
    new OpenAIEmbeddingRequestAdapter(request, "bedrock"),
  createResponseAdapter: (response) =>
    new OpenAIEmbeddingResponseAdapter(response, "bedrock"),
  createStreamAdapter: () => new OpenAIEmbeddingStreamAdapter("bedrock"),

  async execute(client, request): Promise<EmbeddingResponse> {
    const bedrock = client as BedrockClient;
    const inputs = Array.isArray(request.input)
      ? request.input
      : [request.input];
    const family = familyOf(request.model);
    if (!family || family === "marengo") {
      throw new ApiError(
        400,
        `${request.model} is not a Bedrock text embedding model. The /embeddings route serves Titan, Cohere Embed and Nova embedding models.`,
      );
    }
    const embedded =
      family === "cohere"
        ? await embedWithCohere(bedrock, request, inputs)
        : await embedOneByOne(bedrock, request, inputs, family);
    return {
      object: "list",
      data: embedded.vectors.map((embedding, index) => ({
        object: "embedding",
        embedding,
        index,
      })),
      model: request.model,
      usage: {
        prompt_tokens: embedded.inputTokens,
        total_tokens: embedded.inputTokens,
      },
    };
  },
};

export const bedrockNativeEmbeddingsAdapterFactory: LLMProvider<
  NativeEmbeddingRequest,
  NativeEmbeddingResponse,
  OpenAiMessages,
  never,
  OpenAiHeaders
> = {
  ...shared,
  createRequestAdapter: (request) => new NativeRequestAdapter(request),
  createResponseAdapter: (response) => new NativeResponseAdapter(response),
  createStreamAdapter: () =>
    new OpenAIEmbeddingStreamAdapter("bedrock") as never,
  toLoggedRequest: ({ _native: _, ...request }) =>
    request as NativeEmbeddingRequest,

  async execute(client, request): Promise<NativeEmbeddingResponse> {
    const { body, inputTokenCount } = await (
      client as BedrockClient
    ).invokeJsonWithHeaders<unknown>(request.model, request._native);
    const vectors = nativeVectors(body);
    const inputTokens =
      numberAt(body, "inputTextTokenCount") ?? inputTokenCount ?? 0;
    return {
      object: "list",
      data: vectors.map((embedding, index) => ({
        object: "embedding",
        embedding,
        index,
      })),
      model: request.model,
      usage: { prompt_tokens: inputTokens, total_tokens: inputTokens },
      _native: body,
    };
  },
};

/**
 * The OpenAI embedding request a native body stands for, kept for the log:
 * the texts it embeds, whatever the model family calls them.
 */
export function toNativeEmbeddingRequest(
  modelId: string,
  body: Record<string, unknown>,
): NativeEmbeddingRequest {
  const { model: _model, ...native } = body;
  return { model: modelId, input: nativeInputs(native), _native: native };
}

// ===== Families =====

async function embedOneByOne(
  client: BedrockClient,
  request: EmbeddingRequest,
  inputs: string[],
  family: "titan" | "nova",
) {
  const results = await mapWithConcurrency(
    inputs,
    SINGLE_INPUT_CONCURRENCY,
    async (text) => {
      const { body, inputTokenCount } =
        await client.invokeJsonWithHeaders<unknown>(
          request.model,
          family === "titan"
            ? titanBody(request, text)
            : novaBody(request, text),
        );
      const vector = nativeVectors(body)[0];
      if (!vector?.length) {
        throw new ApiError(502, "Bedrock returned no embedding for an input.");
      }
      return {
        vector,
        tokens: numberAt(body, "inputTextTokenCount") ?? inputTokenCount ?? 0,
      };
    },
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  const values = results.map(
    (result) =>
      (result as PromiseFulfilledResult<{ vector: number[]; tokens: number }>)
        .value,
  );
  return {
    vectors: values.map((value) => value.vector),
    inputTokens: values.reduce((sum, value) => sum + value.tokens, 0),
  };
}

function titanBody(request: EmbeddingRequest, text: string) {
  // Titan Multimodal names its output size differently from Titan Text v2;
  // Titan Text v1 takes neither.
  if (/titan-embed-image/.test(request.model)) {
    return {
      inputText: text,
      ...(request.dimensions
        ? { embeddingConfig: { outputEmbeddingLength: request.dimensions } }
        : {}),
    };
  }
  return {
    inputText: text,
    ...(request.dimensions ? { dimensions: request.dimensions } : {}),
  };
}

function novaBody(request: EmbeddingRequest, text: string) {
  return {
    taskType: "SINGLE_EMBEDDING",
    singleEmbeddingParams: {
      embeddingPurpose: "GENERIC_INDEX",
      ...(request.dimensions ? { embeddingDimension: request.dimensions } : {}),
      text: { truncationMode: "END", value: text },
    },
  };
}

async function embedWithCohere(
  client: BedrockClient,
  request: EmbeddingRequest,
  inputs: string[],
) {
  const vectors: number[][] = [];
  let inputTokens = 0;
  for (let start = 0; start < inputs.length; start += COHERE_BATCH) {
    const texts = inputs.slice(start, start + COHERE_BATCH);
    const { body, inputTokenCount } =
      await client.invokeJsonWithHeaders<unknown>(request.model, {
        texts,
        // An OpenAI request has no input type. Documents are the common case
        // (indexing); a query embedded as a document still ranks well.
        input_type: "search_document",
        embedding_types: ["float"],
        ...(request.dimensions && /embed-v4/.test(request.model)
          ? { output_dimension: request.dimensions }
          : {}),
      });
    const batch = nativeVectors(body);
    if (batch.length !== texts.length) {
      throw new ApiError(
        502,
        "Bedrock returned a different number of embeddings than inputs.",
      );
    }
    vectors.push(...batch);
    inputTokens += inputTokenCount ?? 0;
  }
  return { vectors, inputTokens };
}

// ===== Native bodies =====

/** The vectors in a native embedding response, whatever the family. */
function nativeVectors(body: unknown): number[][] {
  const value = body as {
    embedding?: unknown;
    embeddings?: unknown;
    data?: unknown;
  } | null;
  const isVector = (v: unknown): v is number[] =>
    Array.isArray(v) && v.every((n) => typeof n === "number");
  if (isVector(value?.embedding)) return [value.embedding];
  const list =
    value?.embeddings &&
    !Array.isArray(value.embeddings) &&
    typeof value.embeddings === "object"
      ? (value.embeddings as { float?: unknown }).float
      : (value?.embeddings ?? value?.data);
  if (!Array.isArray(list)) return [];
  return list
    .map((item) =>
      isVector(item)
        ? item
        : isVector((item as { embedding?: unknown })?.embedding)
          ? (item as { embedding: number[] }).embedding
          : null,
    )
    .filter((v): v is number[] => v !== null);
}

/** The texts a native body embeds, for the log. Images are left out. */
function nativeInputs(body: Record<string, unknown>): string[] {
  if (typeof body.inputText === "string") return [body.inputText];
  if (Array.isArray(body.texts)) {
    return body.texts.filter((t): t is string => typeof t === "string");
  }
  const nova = (
    body.singleEmbeddingParams as { text?: { value?: unknown } } | undefined
  )?.text?.value;
  if (typeof nova === "string") return [nova];
  if (Array.isArray(body.inputs)) {
    return body.inputs.flatMap((input) =>
      Array.isArray((input as { content?: unknown })?.content)
        ? (input as { content: { text?: unknown }[] }).content
            .map((part) => part.text)
            .filter((t): t is string => typeof t === "string")
        : [],
    );
  }
  return [];
}

function numberAt(body: unknown, key: string): number | null {
  const value = (body as Record<string, unknown> | null)?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ===== Native adapters =====

class NativeRequestAdapter
  extends OpenAIEmbeddingRequestAdapter
  implements LLMRequestAdapter<EmbeddingRequest, OpenAiMessages>
{
  constructor(private readonly native: NativeEmbeddingRequest) {
    super(native, "bedrock");
  }

  override getOriginalRequest(): NativeEmbeddingRequest {
    return this.native;
  }

  override toProviderRequest(): NativeEmbeddingRequest {
    return { ...this.native, model: this.getModel() };
  }
}

class NativeResponseAdapter
  extends OpenAIEmbeddingResponseAdapter
  implements LLMResponseAdapter<EmbeddingResponse>
{
  private readonly logged: EmbeddingResponse;

  constructor(private readonly native: NativeEmbeddingResponse) {
    const { _native: _, ...logged } = native;
    super(logged, "bedrock");
    this.logged = logged;
  }

  /** The client gets Bedrock's own response, as InvokeModel returns it. */
  override getOriginalResponse(): NativeEmbeddingResponse {
    return this.native._native as NativeEmbeddingResponse;
  }

  override toRefusalResponse(): NativeEmbeddingResponse {
    return this.getOriginalResponse();
  }

  getLoggedResponse(): NativeEmbeddingResponse {
    return this.logged as NativeEmbeddingResponse;
  }
}
