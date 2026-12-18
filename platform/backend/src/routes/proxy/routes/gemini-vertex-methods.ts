import type { FastifyReply, FastifyRequest } from "fastify";
import { GoogleAuth } from "google-auth-library";
import {
  createVertexClientForLocation,
  getVertexGoogleAuthOptions,
  getVertexProject,
  resolveVertexLocation,
  VERTEX_GLOBAL_LOCATION,
} from "@/clients/gemini-client";
import logger from "@/logging";
import { LlmProviderApiKeyModel } from "@/models";
import type { VertexAiSettings } from "@/types";
import { mapWithConcurrency } from "@/utils/concurrency";
import { validateVirtualApiKey } from "../llm-proxy-auth";
import { recordServedPassthrough } from "../passthrough-log";

/**
 * Gemini API methods the pass-through route answers on Vertex AI.
 *
 * With Vertex AI on, the connection holds no Gemini API key, so a forwarded
 * call would reach a Google service the deployment does not use. These
 * methods are served on Vertex AI instead, with the Vertex AI settings of the
 * connection the virtual key maps (else the deployment's), in the Gemini API's
 * wire format:
 *
 * - `countTokens`, through the SDK.
 * - `embedContent` and `batchEmbedContents`, through the SDK, which picks the
 *   Vertex AI method each embedding model serves.
 * - `predict` (Imagen and other prediction models) and `predictLongRunning`
 *   (Veo), whose request and response bodies Vertex AI shares.
 * - Reads of a long-running operation: `GET /v1beta/{operation name}` as the
 *   Gemini SDKs poll it, and `fetchPredictOperation`. The operation name is
 *   Vertex AI's, so a later read finds it; a finished Veo operation also
 *   carries its videos in the Gemini API's `generateVideoResponse` shape.
 */

/** A Gemini API method, by name, that this module serves on Vertex AI. */
export const VERTEX_SERVED_METHODS = [
  "countTokens",
  "embedContent",
  "batchEmbedContents",
  "predict",
  "predictLongRunning",
  "fetchPredictOperation",
] as const;

type VertexServedMethod = (typeof VERTEX_SERVED_METHODS)[number];

export function isVertexServedMethod(
  method: string,
): method is VertexServedMethod {
  return (VERTEX_SERVED_METHODS as readonly string[]).includes(method);
}

/** `projects/P/locations/L/publishers/google/models/M/operations/ID` */
const OPERATION_NAME =
  /^projects\/([^/]+)\/locations\/([a-z0-9-]+)\/publishers\/google\/models\/([\w.@-]+)\/operations\/([\w-]+)$/;

/** Model ids reach a Vertex AI URL path, so only id characters pass. */
const MODEL_ID = /^[\w.@-]+$/;

/** Bytes of a request body read; a larger one is refused. */
const BODY_LIMIT = 20 * 1024 * 1024;

/** Embedding calls in flight at once for one batch request. */
const EMBED_CONCURRENCY = 8;

/** A Vertex AI prediction (Imagen, Veo) can take a while. */
const PREDICT_TIMEOUT_MS = 300_000;

/** Whether a GET path reads a Vertex AI long-running operation. */
export function vertexOperationName(path: string): string | null {
  const match = path.match(/\/v1beta\/(projects\/.+\/operations\/[^/]+)$/);
  return match && OPERATION_NAME.test(match[1]) ? match[1] : null;
}

/** Serves a Gemini API model method on Vertex AI and logs it. */
export async function serveGeminiMethodOnVertex(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  model: string;
  method: VertexServedMethod;
  platformToken: string | null;
}) {
  const { request, reply, model, method } = params;
  try {
    if (!MODEL_ID.test(model)) {
      throw new GeminiRequestError(400, `Unknown model "${model}".`);
    }
    const body = (await readJsonBody(request)) as Record<string, unknown>;
    const settings = await connectionVertexAiSettings(
      params.platformToken,
      model,
    );
    const served = await serve({ method, model, body, settings });
    recordServedPassthrough(request, served);
    return reply.code(served.status).send(served.body);
  } catch (error) {
    return sendError({ request, reply, error, model, method });
  }
}

/** Serves `GET /v1beta/{operation}`: Vertex AI's `fetchPredictOperation`. */
export async function serveVertexOperation(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  operationName: string;
  platformToken: string | null;
}) {
  const { request, reply, operationName } = params;
  const model = operationName.match(OPERATION_NAME)?.[3] ?? "";
  try {
    const settings = await connectionVertexAiSettings(
      params.platformToken,
      model,
    );
    const served = await fetchOperation({ operationName, settings });
    recordServedPassthrough(request, served);
    return reply.code(served.status).send(served.body);
  } catch (error) {
    return sendError({
      request,
      reply,
      error,
      model,
      method: "fetchPredictOperation",
    });
  }
}

interface Served {
  status: number;
  body: unknown;
  usage?: { input?: number; output?: number };
}

async function serve(params: {
  method: VertexServedMethod;
  model: string;
  body: Record<string, unknown>;
  settings: VertexAiSettings | null;
}): Promise<Served> {
  const { method, model, body, settings } = params;
  switch (method) {
    case "countTokens":
      return countTokens({ model, body, settings });
    case "embedContent": {
      const [embedding] = await embed({ model, requests: [body], settings });
      return {
        status: 200,
        body: { embedding: { values: embedding.values } },
        usage: { input: embedding.tokens },
      };
    }
    case "batchEmbedContents": {
      const requests = Array.isArray(body.requests)
        ? (body.requests as Record<string, unknown>[])
        : [];
      if (requests.length === 0) {
        throw new GeminiRequestError(400, "requests must not be empty.");
      }
      const embeddings = await embed({ model, requests, settings });
      const tokens = embeddings.every((e) => e.tokens !== undefined)
        ? embeddings.reduce((sum, e) => sum + (e.tokens ?? 0), 0)
        : undefined;
      return {
        status: 200,
        body: { embeddings: embeddings.map(({ values }) => ({ values })) },
        usage: { input: tokens },
      };
    }
    case "predict":
    case "predictLongRunning":
      return postVertex({
        settings,
        location: resolveVertexLocation(model, settings),
        resource: modelResource({ settings, model }),
        method,
        body,
      });
    case "fetchPredictOperation": {
      const operationName = body.operationName;
      if (
        typeof operationName !== "string" ||
        !OPERATION_NAME.test(operationName)
      ) {
        throw new GeminiRequestError(
          400,
          "operationName must name a Vertex AI operation.",
        );
      }
      return fetchOperation({ operationName, settings });
    }
  }
}

/** Counting tokens is free and runs no model. */
async function countTokens(params: {
  model: string;
  body: Record<string, unknown>;
  settings: VertexAiSettings | null;
}): Promise<Served> {
  const { model, settings } = params;
  const body = params.body as {
    contents?: unknown;
    generateContentRequest?: {
      contents?: unknown;
      systemInstruction?: unknown;
      tools?: unknown;
    };
  };
  const generate = body.generateContentRequest;
  const counted = await vertexClient(model, settings).models.countTokens({
    model,
    contents: (body.contents ?? generate?.contents ?? []) as never,
    ...(generate?.systemInstruction || generate?.tools
      ? {
          config: {
            systemInstruction: generate.systemInstruction as never,
            tools: generate.tools as never,
          },
        }
      : {}),
  });
  const { sdkHttpResponse: _http, ...response } = counted as typeof counted & {
    sdkHttpResponse?: unknown;
  };
  return { status: 200, body: response };
}

/**
 * One SDK call per input: `gemini-embedding-001` takes a single input per
 * Vertex AI request.
 */
async function embed(params: {
  model: string;
  requests: Record<string, unknown>[];
  settings: VertexAiSettings | null;
}): Promise<{ values: number[]; tokens: number | undefined }[]> {
  const { model, settings } = params;
  const client = vertexClient(model, settings);
  const settled = await mapWithConcurrency(
    params.requests,
    EMBED_CONCURRENCY,
    async (request) => {
      if (!request.content) {
        throw new GeminiRequestError(400, "content is required.");
      }
      const response = await client.models.embedContent({
        model,
        contents: [request.content as never],
        config: {
          ...(typeof request.taskType === "string"
            ? { taskType: request.taskType }
            : {}),
          ...(typeof request.title === "string"
            ? { title: request.title }
            : {}),
          ...(typeof request.outputDimensionality === "number"
            ? { outputDimensionality: request.outputDimensionality }
            : {}),
        },
      });
      const [embedding] = response.embeddings ?? [];
      return {
        values: embedding?.values ?? [],
        tokens: embedding?.statistics?.tokenCount,
      };
    },
  );
  return settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function fetchOperation(params: {
  operationName: string;
  settings: VertexAiSettings | null;
}): Promise<Served> {
  const { operationName, settings } = params;
  const [, project, location] = operationName.match(OPERATION_NAME) ?? [];
  // The connection's identity reads only its own project's operations.
  if (project !== getVertexProject(settings)) {
    throw new GeminiRequestError(404, "Operation not found.");
  }
  const served = await postVertex({
    settings,
    location,
    resource: operationName.slice(0, operationName.indexOf("/operations/")),
    method: "fetchPredictOperation",
    body: { operationName },
  });
  return { ...served, body: withGeminiVideoResponse(served.body) };
}

/**
 * Vertex AI returns a finished Veo operation's videos as `response.videos`;
 * the Gemini API as `response.generateVideoResponse.generatedSamples`. Both
 * are kept, so either SDK reads the result.
 */
function withGeminiVideoResponse(body: unknown): unknown {
  const operation = body as {
    response?: {
      videos?: {
        gcsUri?: string;
        bytesBase64Encoded?: string;
        mimeType?: string;
      }[];
      raiMediaFilteredCount?: number;
      raiMediaFilteredReasons?: string[];
    };
  };
  const videos = operation?.response?.videos;
  if (!Array.isArray(videos)) return body;
  return {
    ...operation,
    response: {
      ...operation.response,
      generateVideoResponse: {
        generatedSamples: videos.map((video) => ({
          video: {
            ...(video.gcsUri ? { uri: video.gcsUri } : {}),
            ...(video.bytesBase64Encoded
              ? { encodedVideo: video.bytesBase64Encoded }
              : {}),
            ...(video.mimeType ? { encoding: video.mimeType } : {}),
          },
        })),
        ...(operation.response?.raiMediaFilteredCount !== undefined
          ? {
              raiMediaFilteredCount: operation.response.raiMediaFilteredCount,
            }
          : {}),
        ...(operation.response?.raiMediaFilteredReasons
          ? {
              raiMediaFilteredReasons:
                operation.response.raiMediaFilteredReasons,
            }
          : {}),
      },
    },
  };
}

function modelResource(params: {
  settings: VertexAiSettings | null;
  model: string;
}): string {
  const project = getVertexProject(params.settings);
  if (!project) {
    throw new Error("Vertex AI is enabled but no Google Cloud project is set");
  }
  const location = resolveVertexLocation(params.model, params.settings);
  return `projects/${project}/locations/${location}/publishers/google/models/${params.model}`;
}

/** Calls a Vertex AI method on a resource and relays its status and JSON. */
async function postVertex(params: {
  settings: VertexAiSettings | null;
  location: string;
  resource: string;
  method: string;
  body: unknown;
}): Promise<Served> {
  const token = await vertexAccessToken(params.settings);
  const response = await fetch(
    `${vertexHost(params.location)}/v1/${params.resource}:${params.method}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(PREDICT_TIMEOUT_MS),
    },
  );
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {
      error: {
        code: response.status,
        message: text.slice(0, 1000),
        status: "UNKNOWN",
      },
    };
  }
  return { status: response.status, body };
}

/** The Vertex AI host for a location: global, multi-region or regional. */
function vertexHost(location: string): string {
  if (location === VERTEX_GLOBAL_LOCATION) {
    return "https://aiplatform.googleapis.com";
  }
  if (location === "eu" || location === "us") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
}

const VERTEX_AI_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

/** One GoogleAuth per connection's settings, so its token is reused until it expires. */
const auths = new Map<string, GoogleAuth>();

async function vertexAccessToken(
  settings: VertexAiSettings | null,
): Promise<string> {
  const key = JSON.stringify(settings ?? null);
  let auth = auths.get(key);
  if (!auth) {
    auth = new GoogleAuth({
      scopes: [VERTEX_AI_SCOPE],
      ...getVertexGoogleAuthOptions(settings),
    });
    auths.set(key, auth);
  }
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  if (!token) throw new Error("Vertex AI returned no access token");
  return token;
}

function vertexClient(model: string, settings: VertexAiSettings | null) {
  return createVertexClientForLocation(
    resolveVertexLocation(model, settings),
    "[GeminiVertexMethods]",
    model,
    undefined,
    settings,
  );
}

function sendError(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  error: unknown;
  model: string;
  method: string;
}) {
  const { request, reply, error, model, method } = params;
  const status =
    typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : 502;
  const code = status >= 400 && status <= 599 ? status : 502;
  if (!(error instanceof GeminiRequestError)) {
    logger.warn(
      { err: error, model, method },
      "[GeminiVertexMethods] Vertex AI failed",
    );
  }
  const body = {
    error: {
      code,
      message:
        error instanceof GeminiRequestError
          ? error.message
          : `Vertex AI could not serve ${method} for this request.`,
      status:
        error instanceof GeminiRequestError
          ? code === 404
            ? "NOT_FOUND"
            : "INVALID_ARGUMENT"
          : "UNAVAILABLE",
    },
  };
  recordServedPassthrough(request, { status: code, body });
  return reply.code(code).send(body);
}

class GeminiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The pass-through route leaves a body as Fastify's catch-all parser hands it
 * over: a stream, a buffer or a string. These methods are answered here, so
 * read it as JSON.
 */
async function readJsonBody(request: FastifyRequest): Promise<unknown> {
  let body: unknown = request.body;
  if (
    body &&
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  ) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body as AsyncIterable<Buffer | string>) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > BODY_LIMIT) {
        throw new GeminiRequestError(413, "The request body is too large.");
      }
      chunks.push(bytes);
    }
    body = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(body) || typeof body === "string") {
    if (body.length === 0) return {};
    try {
      return JSON.parse(body.toString()) as unknown;
    } catch {
      throw new GeminiRequestError(400, "The request body is not JSON.");
    }
  }
  return body ?? {};
}

/**
 * The Vertex AI settings of the connection a virtual key maps; null for any
 * other credential (an identity provider or OAuth token), whose requests use
 * the deployment's.
 */
async function connectionVertexAiSettings(
  platformToken: string | null,
  model: string,
): Promise<VertexAiSettings | null> {
  if (!platformToken) return null;
  try {
    const { chatApiKeyId } = await validateVirtualApiKey({
      tokenValue: platformToken,
      expectedProvider: "gemini",
      expectedOrganizationId: null,
      requestedModel: model || undefined,
    });
    if (!chatApiKeyId) return null;
    return (
      (await LlmProviderApiKeyModel.findById(chatApiKeyId))?.vertexAiSettings ??
      null
    );
  } catch {
    return null;
  }
}
