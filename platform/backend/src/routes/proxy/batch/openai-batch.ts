import type { FastifyReply, FastifyRequest } from "fastify";
import OpenAI from "openai";
import { z } from "zod";
import { isAzureOpenAiV1BaseUrl } from "@/clients/azure-url";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import ProxyProviderFileModel from "@/models/proxy-provider-file";
import { openAIUsageTokens } from "@/observability/metrics/llm-usage";
import { isOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { ApiError } from "@/types/api";
import type { UsageView } from "@/types/llm-provider";
import type { ProxyProviderBatch } from "@/types/proxy-provider-batch";
import { azureAdapterFactory } from "../adapters/azure";
import {
  fromResponsesUsage,
  type ResponsesWireUsage,
} from "../adapters/responses-usage";
import {
  ProxyFileIdSchema,
  proxyFileHandle,
  proxyFileRowId,
} from "../provider-file-handler";
import { getAzureProxyIngress } from "../utils/azure-ingress";
import {
  admitAndCreateBatch,
  type BatchContext,
  BatchHandleSchema,
  type BatchRequestItem,
  type BatchResultItem,
  type BatchSettlementAdapter,
  type BatchUpstream,
  batchContext,
  batchHandle,
  batchRowId,
  ownedBatch,
  UpstreamBatchError,
  unlessGone,
} from "./batch-core";
import { jsonLines } from "./json-lines";

type OpenAiBatchProvider = "openai" | "azure";

const API = "batches";
/** The most requests either provider takes in one batch file. */
const MAX_BATCH_REQUESTS = 100_000;
const FINISHED = new Set(["completed", "failed", "expired", "cancelled"]);

export const OpenAiBatchCreateSchema = z.looseObject({
  input_file_id: z.string().min(1),
  endpoint: z.string().min(1),
  completion_window: z.string().min(1),
});

export const OpenAiBatchListQuerySchema = z.object({
  "api-version": z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: BatchHandleSchema.optional(),
});

/** The provider's batch object; fields the proxy does not rewrite pass through. */
export const OpenAiBatchSchema = z.looseObject({
  id: z.string(),
  object: z.literal("batch"),
  status: z.string(),
  input_file_id: z.string().nullish(),
  output_file_id: z.string().nullish(),
  error_file_id: z.string().nullish(),
});
type OpenAiBatch = z.infer<typeof OpenAiBatchSchema>;

function settlementAdapter(
  provider: OpenAiBatchProvider,
): BatchSettlementAdapter {
  return {
    provider,
    api: API,
    interactionType: `${provider}:batch`,
    async status({ upstream, batch }) {
      const current = await retrieve(provider, upstream, batch).catch(
        (error) => {
          if (error instanceof UpstreamBatchError && error.status === 404)
            return null;
          throw error;
        },
      );
      if (!current) return "gone";
      return FINISHED.has(current.status) ? "finished" : "running";
    },
    async *results({ upstream, batch }) {
      const current = await retrieve(provider, upstream, batch);
      // One model per batch is the rule at both providers. Bill that model as
      // the caller named it: on Azure the response names the backing model,
      // not the deployment the caller's limits and prices are keyed by.
      const models = Object.keys(batch.requestsByModel);
      const requestedModel = models.length === 1 ? models[0] : undefined;
      for (const fileId of [current.output_file_id, current.error_file_id]) {
        if (!fileId) continue;
        const body = await fileContent(provider, upstream, fileId);
        for await (const line of jsonLines(body))
          yield resultItem(line, requestedModel);
      }
    },
    async cancel({ upstream, upstreamBatchId }) {
      await upstreamCall(() =>
        client(provider, upstream).batches.cancel(upstreamBatchId),
      );
    },
  };
}

export const openAiBatchAdapter = settlementAdapter("openai");
export const azureBatchAdapter = settlementAdapter("azure");

export function openAiBatchHandlers(provider: OpenAiBatchProvider) {
  const adapter = provider === "azure" ? azureBatchAdapter : openAiBatchAdapter;
  const context = async (request: FastifyRequest, reply: FastifyReply) => {
    if (provider === "azure" && getAzureProxyIngress(request)?.deployment)
      throw new ApiError(
        400,
        "Batches are resource-scoped and cannot use a deployment path.",
      );
    const resolved = await batchContext({ request, reply, provider });
    if (
      provider === "azure" &&
      !isAzureOpenAiV1BaseUrl(resolved.upstream.baseUrl)
    )
      throw new ApiError(
        422,
        "Batches require a configured Azure /openai/v1 account endpoint.",
      );
    if (isOpenAiCodexCredential(resolved.upstream.apiKey))
      throw new ApiError(
        400,
        "ChatGPT subscription credentials do not support batches. Use a standard OpenAI API key.",
      );
    return resolved;
  };
  const batchId = (request: FastifyRequest) =>
    (request.params as { batchId?: unknown }).batchId;

  return {
    async create(request: FastifyRequest, reply: FastifyReply) {
      const ctx = await context(request, reply);
      const body = OpenAiBatchCreateSchema.parse(request.body);
      if ("input_blob" in body || "output_folder" in body)
        throw new ApiError(
          400,
          "Batches that read from or write to Azure Blob Storage are not supported. Upload the input with the Files API.",
        );
      const inputFileId = await upstreamInputFileId(
        provider,
        ctx,
        body.input_file_id,
      );
      const items = await inputItems({
        provider,
        ctx,
        fileId: inputFileId,
        endpoint: body.endpoint,
      });
      const { row, object } = await admitAndCreateBatch({
        context: ctx,
        adapter,
        items,
        create: async () => {
          const created = OpenAiBatchSchema.parse(
            await upstreamCall(() =>
              client(provider, ctx.upstream).batches.create({
                ...body,
                input_file_id: inputFileId,
              } as OpenAI.BatchCreateParams),
            ),
          );
          return {
            upstreamBatchId: created.id,
            metadata: { inputFileId: body.input_file_id },
            object: created,
          };
        },
      });
      return publicBatch(provider, ctx, row, object);
    },

    async retrieve(request: FastifyRequest, reply: FastifyReply) {
      const ctx = await context(request, reply);
      const row = await ownedBatch(batchId(request), ctx, API);
      return publicBatch(
        provider,
        ctx,
        row,
        await retrieve(provider, ctx.upstream, row, ctx.signal),
      );
    },

    async list(request: FastifyRequest, reply: FastifyReply) {
      const ctx = await context(request, reply);
      const query = OpenAiBatchListQuerySchema.parse(request.query);
      const rows = (
        await ProxyProviderBatchModel.listOwned(ctx.scope, {
          limit: query.limit + 1,
          order: "desc",
          after: query.after ? batchRowId(query.after) : undefined,
        })
      ).filter((row) => row.api === API);
      const data = (
        await Promise.all(
          rows
            .slice(0, query.limit)
            .map((row) =>
              unlessGone(async () =>
                publicBatch(
                  provider,
                  ctx,
                  row,
                  await retrieve(provider, ctx.upstream, row, ctx.signal),
                ),
              ),
            ),
        )
      ).filter((item) => item !== null);
      return {
        object: "list" as const,
        data,
        first_id: data.at(0)?.id ?? null,
        last_id: data.at(-1)?.id ?? null,
        has_more: rows.length > query.limit,
      };
    },

    async cancel(request: FastifyRequest, reply: FastifyReply) {
      const ctx = await context(request, reply);
      const row = await ownedBatch(batchId(request), ctx, API);
      const cancelled = OpenAiBatchSchema.parse(
        await upstreamCall(() =>
          client(provider, ctx.upstream).batches.cancel(row.upstreamBatchId, {
            signal: ctx.signal,
          }),
        ),
      );
      return publicBatch(provider, ctx, row, cancelled);
    },
  };
}

/**
 * The provider's id of the batch input file. Azure files are reached only
 * through the caller's own file handles; OpenAI files keep the provider's ids.
 */
async function upstreamInputFileId(
  provider: OpenAiBatchProvider,
  ctx: BatchContext,
  inputFileId: string,
): Promise<string> {
  const handle = ProxyFileIdSchema.safeParse(inputFileId);
  if (provider === "openai") {
    if (handle.success) throw new ApiError(404, "Batch input file not found.");
    return inputFileId;
  }
  const row = handle.success
    ? await ProxyProviderFileModel.findOwned(
        proxyFileRowId(handle.data),
        ctx.scope,
      )
    : null;
  if (!row || row.purpose !== "batch")
    throw new ApiError(
      404,
      "Batch input file not found. Upload it through this proxy with purpose=batch.",
    );
  return row.upstreamFileId;
}

const InputLineSchema = z.looseObject({
  custom_id: z.string().min(1),
  url: z.string(),
  body: z.looseObject({ model: z.string().min(1) }),
});

/** Read the batch input file from the provider and name every request's model. */
async function inputItems(params: {
  provider: OpenAiBatchProvider;
  ctx: BatchContext;
  fileId: string;
  endpoint: string;
}): Promise<BatchRequestItem[]> {
  const { provider, ctx, fileId, endpoint } = params;
  const body = await fileContent(provider, ctx.upstream, fileId, ctx.signal);
  const items: BatchRequestItem[] = [];
  let lines: AsyncGenerator<unknown>;
  try {
    lines = jsonLines(body);
    for await (const line of lines) {
      const parsed = InputLineSchema.safeParse(line);
      if (!parsed.success)
        throw new ApiError(
          400,
          `Batch input line ${items.length + 1} needs a custom_id, a url and a body that names a model.`,
        );
      if (parsed.data.url !== endpoint)
        throw new ApiError(
          400,
          `Batch input line ${items.length + 1} targets ${parsed.data.url}, not the batch endpoint ${endpoint}.`,
        );
      if (items.length === MAX_BATCH_REQUESTS)
        throw new ApiError(
          400,
          `A batch holds at most ${MAX_BATCH_REQUESTS.toLocaleString()} requests.`,
        );
      items.push({
        customId: parsed.data.custom_id,
        model: parsed.data.body.model,
      });
    }
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new ApiError(
        400,
        `Batch input line ${items.length + 1} is not valid JSON.`,
      );
    throw error;
  }
  return items;
}

const ResultLineSchema = z.looseObject({
  custom_id: z.string(),
  response: z
    .looseObject({
      status_code: z.number(),
      body: z.unknown(),
    })
    .nullish(),
  error: z.unknown(),
});

function resultItem(
  line: unknown,
  requestedModel: string | undefined,
): BatchResultItem {
  const { custom_id, response, error } = ResultLineSchema.parse(line);
  const body = (response?.body ?? {}) as {
    model?: unknown;
    usage?: unknown;
    error?: unknown;
  };
  if (response && response.status_code < 400 && !error) {
    const model =
      requestedModel ?? (typeof body.model === "string" ? body.model : "");
    return {
      customId: custom_id,
      outcome: "succeeded",
      model,
      usage: usageView(body.usage),
    };
  }
  const message =
    (body.error as { message?: unknown } | undefined)?.message ??
    (error as { message?: unknown } | null | undefined)?.message;
  return {
    customId: custom_id,
    outcome: "errored",
    error:
      typeof message === "string" ? message.slice(0, 1000) : "Request failed",
  };
}

/** Usage of one batch response, in the shape of whichever endpoint served it. */
function usageView(usage: unknown): UsageView {
  if (!usage || typeof usage !== "object")
    return { inputTokens: 0, outputTokens: 0, usageUnavailable: true };
  // The Responses API counts input and output; chat, completions and
  // embeddings count prompt and completion.
  if ("input_tokens" in usage)
    return fromResponsesUsage(usage as ResponsesWireUsage);
  const tokens = openAIUsageTokens(
    usage as Parameters<typeof openAIUsageTokens>[0],
  );
  return {
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    cacheWrite1hTokens: tokens.cacheWrite1h,
    reasoningTokens: tokens.reasoning,
  };
}

/**
 * The batch as the client sees it: the proxy's handle for the id, the input
 * file id as the client sent it, and on Azure a file handle of the caller's
 * own for each result file.
 */
async function publicBatch(
  provider: OpenAiBatchProvider,
  ctx: BatchContext,
  row: ProxyProviderBatch,
  batch: OpenAiBatch,
): Promise<OpenAiBatch> {
  const inputFileId = row.metadata.inputFileId;
  const result: OpenAiBatch = {
    ...batch,
    id: batchHandle(row),
    input_file_id:
      typeof inputFileId === "string" ? inputFileId : batch.input_file_id,
  };
  if (provider === "azure")
    for (const field of ["output_file_id", "error_file_id"] as const) {
      const fileId = batch[field];
      if (fileId) result[field] = await azureResultFileHandle(ctx, fileId);
    }
  return result;
}

/** Register a batch result file for the batch's owner, once, and return its handle. */
async function azureResultFileHandle(
  ctx: BatchContext,
  upstreamFileId: string,
): Promise<string> {
  const existing = await ProxyProviderFileModel.findOwnedByUpstreamId(
    upstreamFileId,
    ctx.scope,
  );
  if (existing) return proxyFileHandle(existing);
  const file = await upstreamCall(() =>
    client("azure", ctx.upstream).files.retrieve(upstreamFileId, {
      signal: ctx.signal,
    }),
  );
  const row = await ProxyProviderFileModel.create({
    ...ctx.scope,
    upstreamFileId,
    filename: file.filename,
    mimeType: "application/jsonl",
    sizeBytes: file.bytes,
    purpose: "batch_output",
    metadata: {
      id: file.id,
      object: "file",
      bytes: file.bytes,
      created_at: file.created_at,
      filename: file.filename,
      purpose: "batch_output",
    },
    expiresAt: file.expires_at ? new Date(file.expires_at * 1000) : null,
  });
  return proxyFileHandle(row);
}

async function retrieve(
  provider: OpenAiBatchProvider,
  upstream: BatchUpstream,
  batch: Pick<ProxyProviderBatch, "upstreamBatchId">,
  signal?: AbortSignal,
): Promise<OpenAiBatch> {
  if (!batch.upstreamBatchId) throw new Error("Batch has no provider id");
  const id = batch.upstreamBatchId;
  return OpenAiBatchSchema.parse(
    await upstreamCall(() =>
      client(provider, upstream).batches.retrieve(id, { signal }),
    ),
  );
}

async function fileContent(
  provider: OpenAiBatchProvider,
  upstream: BatchUpstream,
  fileId: string,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await upstreamCall(() =>
    client(provider, upstream).files.content(fileId, { signal }),
  );
  if (!response.body)
    throw new ApiError(502, "The provider returned an empty batch file.");
  return response.body;
}

function client(
  provider: OpenAiBatchProvider,
  upstream: BatchUpstream,
): OpenAI {
  if (provider === "azure") {
    const azure = azureAdapterFactory.createClient(upstream.apiKey, {
      azureIdentity: upstream.azureIdentity,
      baseUrl: upstream.baseUrl,
      source: "api",
      defaultHeaders: upstream.defaultHeaders,
    }) as { openai: OpenAI };
    return azure.openai.withOptions({ maxRetries: 0, timeout: 120_000 });
  }
  return new OpenAI({
    apiKey: upstream.apiKey,
    baseURL: upstream.baseUrl,
    defaultHeaders: upstream.defaultHeaders,
    maxRetries: 0,
    timeout: 120_000,
  });
}

/** Run a provider call, turning the provider's refusal into the error to relay. */
async function upstreamCall<T>(operation: () => PromiseLike<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof OpenAI.APIError && typeof error.status === "number")
      throw new UpstreamBatchError(
        error.status,
        JSON.stringify({
          error: error.error ?? { message: "Provider batch request failed." },
        }),
        "application/json",
      );
    throw error;
  }
}
