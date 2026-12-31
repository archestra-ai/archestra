import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { geminiUsageTokens } from "@/observability/metrics/llm-usage";
import { ApiError } from "@/types/api";
import type { UsageView } from "@/types/llm-provider";
import type { ProxyProviderBatch } from "@/types/proxy-provider-batch";
import {
  admitAndCreateBatch,
  assertUpstreamOk,
  type BatchContext,
  type BatchResultItem,
  type BatchSettlementAdapter,
  type BatchUpstream,
  batchContext,
  batchHandle,
  ownedBatch,
  unlessGone,
} from "./batch-core";

/** Batches created through the Gemini API (AI Studio). */
const GEMINI_API = "gemini-api-batches";
/**
 * A state no batch leaves. Google's reference names states `BATCH_STATE_*`
 * and its guide `JOB_STATE_*`; either spelling is read.
 */
const FINISHED_STATE = /_STATE_(?:SUCCEEDED|FAILED|CANCELLED|EXPIRED)$/;

const InlinedRequestSchema = z.looseObject({
  request: z.looseObject({}),
  metadata: z.looseObject({ key: z.string().optional() }).optional(),
});

/**
 * A `batchGenerateContent` body. Google's JSON accepts a field in snake case
 * or camel case; both spellings of the fields read here are taken.
 */
export const GeminiBatchCreateSchema = z.looseObject({
  batch: z.looseObject({
    inputConfig: z.looseObject({}).optional(),
    input_config: z.looseObject({}).optional(),
  }),
});

export const GeminiBatchListQuerySchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  // The id of the last batch of the previous page.
  pageToken: z.uuid().optional(),
  key: z.string().optional(),
});

/** Gemini's batch operation; fields the proxy does not rewrite pass through. */
export const GeminiBatchSchema = z.looseObject({
  name: z.string(),
  metadata: z.looseObject({ state: z.string().optional() }).optional(),
  done: z.boolean().optional(),
  response: z.looseObject({}).optional(),
  error: z.unknown().optional(),
});
export type GeminiBatch = z.infer<typeof GeminiBatchSchema>;

/** The requests of an inline batch, as the Gemini API takes them. */
type GeminiInlinedRequest = z.infer<typeof InlinedRequestSchema>;

/**
 * The inline requests of a create body. A batch whose input is an uploaded
 * file is refused: the proxy cannot read the file to check and count it.
 *
 * @throws ApiError 400 for a batch with no inline requests
 */
function inlinedRequests(body: unknown): GeminiInlinedRequest[] {
  const { batch } = GeminiBatchCreateSchema.parse(body);
  const input = (batch.inputConfig ?? batch.input_config ?? {}) as Record<
    string,
    unknown
  >;
  if (input.fileName || input.file_name)
    throw new ApiError(
      400,
      "Batches that read their requests from an uploaded file are not supported through the proxy. Send the requests inline.",
    );
  const parsed = z
    .looseObject({ requests: z.array(InlinedRequestSchema).min(1) })
    .safeParse(input.requests);
  if (!parsed.success)
    throw new ApiError(
      400,
      "A batch needs inline requests in batch.input_config.requests.requests.",
    );
  return parsed.data.requests;
}

/** The key a result is matched to its request by: the caller's, else its position. */
function requestKey(
  item: { metadata?: { key?: string } },
  index: number,
): string {
  return item.metadata?.key ?? `request-${index}`;
}

export const geminiBatchAdapter: BatchSettlementAdapter = {
  provider: "gemini",
  api: GEMINI_API,
  interactionType: "gemini:batch",
  async status({ upstream, batch }) {
    const response = await geminiFetch({
      upstream,
      path: `/v1beta/${batch.upstreamBatchId}`,
    });
    if (response.status === 404) return "gone";
    const body = GeminiBatchSchema.parse(
      await (await assertUpstreamOk(response)).json(),
    );
    return isFinished(body) ? "finished" : "running";
  },
  async *results({ upstream, batch }) {
    const body = GeminiBatchSchema.parse(
      await (
        await assertUpstreamOk(
          await geminiFetch({
            upstream,
            path: `/v1beta/${batch.upstreamBatchId}`,
          }),
        )
      ).json(),
    );
    const model = Object.keys(batch.requestsByModel)[0] ?? "";
    const entries = inlinedResponses(body);
    // A batch that succeeded processed its requests; billing none of them
    // would be silent, so settlement fails and is retried instead.
    if (!entries.length && /_STATE_SUCCEEDED$/.test(body.metadata?.state ?? ""))
      throw new Error(
        `Gemini batch ${batch.upstreamBatchId} succeeded but carries no results`,
      );
    yield* geminiResultItems(entries, model);
  },
  async cancel({ upstream, upstreamBatchId }) {
    await assertUpstreamOk(
      await geminiFetch({
        upstream,
        path: `/v1beta/${upstreamBatchId}:cancel`,
        method: "POST",
      }),
    );
  },
};

/**
 * The result entries of a finished inline batch, in request order. Google
 * documents them under `response`, `response.output` and `metadata.output`
 * in different places; the first that holds them is read.
 */
function inlinedResponses(batch: GeminiBatch): unknown[] {
  const response = batch.response as Record<string, unknown> | undefined;
  const metadata = batch.metadata as Record<string, unknown> | undefined;
  for (const holder of [response, response?.output, metadata?.output]) {
    const inlined = field(holder, "inlinedResponses", "inlined_responses");
    const list = field(inlined, "inlinedResponses", "inlined_responses");
    if (Array.isArray(list)) return list;
  }
  return [];
}

function field(holder: unknown, camel: string, snake: string): unknown {
  if (!holder || typeof holder !== "object") return undefined;
  const record = holder as Record<string, unknown>;
  return record[camel] ?? record[snake];
}

const InlinedResponseSchema = z.looseObject({
  response: z
    .looseObject({ usageMetadata: z.looseObject({}).optional() })
    .optional(),
  error: z.looseObject({ message: z.string().optional() }).optional(),
  metadata: z.looseObject({ key: z.string().optional() }).optional(),
});

/** One {@link BatchResultItem} per result entry of a Gemini batch. */
function* geminiResultItems(
  entries: unknown[],
  model: string,
): Generator<BatchResultItem> {
  for (const [index, entry] of entries.entries()) {
    const parsed = InlinedResponseSchema.parse(entry);
    const customId = requestKey(parsed, index);
    if (parsed.response && !parsed.error)
      yield {
        customId,
        outcome: "succeeded",
        model,
        usage: geminiUsage(parsed.response.usageMetadata),
      };
    else
      yield {
        customId,
        outcome: "errored",
        error: parsed.error?.message?.slice(0, 1000) ?? "Request failed",
      };
  }
}

/** Token counts of a Gemini response's `usageMetadata`. */
export function geminiUsage(usageMetadata: unknown): UsageView {
  if (!usageMetadata || typeof usageMetadata !== "object")
    return { inputTokens: 0, outputTokens: 0, usageUnavailable: true };
  const tokens = geminiUsageTokens(
    usageMetadata as Parameters<typeof geminiUsageTokens>[0],
  );
  return {
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    reasoningTokens: tokens.reasoning,
  };
}

function isFinished(batch: GeminiBatch): boolean {
  return (
    batch.done === true || FINISHED_STATE.test(batch.metadata?.state ?? "")
  );
}

export async function createGeminiBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "gemini" });
  const model = modelParam(request);
  assertModel(
    (request.body as { batch?: { model?: unknown } }).batch?.model,
    model,
  );
  const items = inlinedRequests(request.body).map((item, index) => {
    assertModel(item.request.model, model);
    return { customId: requestKey(item, index), model };
  });
  const { row, object } = await admitAndCreateBatch({
    context,
    adapter: geminiBatchAdapter,
    items,
    create: async () => {
      const created = GeminiBatchSchema.parse(
        await (
          await assertUpstreamOk(
            await geminiFetch({
              upstream: context.upstream,
              path: `/v1beta/models/${encodeURIComponent(model)}:batchGenerateContent`,
              method: "POST",
              body: request.body,
            }),
          )
        ).json(),
      );
      if (!/^batches\/[\w-]+$/.test(created.name))
        throw new ApiError(502, "Gemini returned an invalid batch name.");
      return { upstreamBatchId: created.name, metadata: {}, object: created };
    },
  });
  return publicBatch(object, row);
}

export async function retrieveGeminiBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "gemini" });
  const row = await ownedBatch(batchIdParam(request), context, GEMINI_API);
  return publicBatch(await upstreamBatch(context, row), row);
}

export async function listGeminiBatches(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "gemini" });
  const query = GeminiBatchListQuerySchema.parse(request.query);
  const rows = await ProxyProviderBatchModel.listOwned(context.scope, {
    limit: query.pageSize + 1,
    order: "desc",
    after: query.pageToken,
    api: GEMINI_API,
  });
  const page = rows.slice(0, query.pageSize);
  const operations = (
    await Promise.all(
      page.map((row) =>
        unlessGone(async () =>
          publicBatch(
            await upstreamBatch(context, {
              ...row,
              upstreamBatchId: row.upstreamBatchId as string,
            }),
            row,
          ),
        ),
      ),
    )
  ).filter((operation) => operation !== null);
  return {
    operations,
    ...(rows.length > query.pageSize && { nextPageToken: page.at(-1)?.id }),
  };
}

export async function cancelGeminiBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "gemini" });
  const row = await ownedBatch(batchIdParam(request), context, GEMINI_API);
  await geminiBatchAdapter.cancel({
    upstream: context.upstream,
    upstreamBatchId: row.upstreamBatchId,
  });
  return {};
}

export async function deleteGeminiBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "gemini" });
  const row = await ownedBatch(batchIdParam(request), context, GEMINI_API);
  // Deleting a batch deletes its results, which is where its usage is read from.
  if (row.state === "submitted")
    throw new ApiError(
      409,
      "This batch's usage is still being recorded. Delete it once that is done, usually within a few minutes of the batch ending.",
    );
  await assertUpstreamOk(
    await geminiFetch({
      upstream: context.upstream,
      path: `/v1beta/${row.upstreamBatchId}`,
      method: "DELETE",
      signal: context.signal,
    }),
  );
  await ProxyProviderBatchModel.delete(row.id);
  return {};
}

/** The batch handle of a `batches/{id}` path, with or without a `:cancel` verb. */
function batchIdParam(request: FastifyRequest): unknown {
  return (request.params as { batchId?: unknown }).batchId;
}

/**
 * The model in the path is the one checked and billed, so a model named in
 * the body must be the same one.
 *
 * @throws ApiError 400 when the body names another model
 */
function assertModel(named: unknown, model: string): void {
  if (named === undefined || named === null) return;
  if (named !== model && named !== `models/${model}`)
    throw new ApiError(
      400,
      `The batch is created for ${model}; its body may not name another model.`,
    );
}

function modelParam(request: FastifyRequest): string {
  const { model } = request.params as { model?: string };
  if (!model || !/^[\w.@-]+$/.test(model))
    throw new ApiError(400, "Unknown model.");
  return model;
}

async function upstreamBatch(
  context: BatchContext,
  row: ProxyProviderBatch & { upstreamBatchId: string },
): Promise<GeminiBatch> {
  return GeminiBatchSchema.parse(
    await (
      await assertUpstreamOk(
        await geminiFetch({
          upstream: context.upstream,
          path: `/v1beta/${row.upstreamBatchId}`,
          signal: context.signal,
        }),
      )
    ).json(),
  );
}

/** The batch as the client sees it: named by the proxy's handle. */
function publicBatch(
  batch: GeminiBatch,
  row: Pick<ProxyProviderBatch, "id">,
): GeminiBatch {
  const name = `batches/${batchHandle(row)}`;
  return {
    ...batch,
    name,
    ...(batch.metadata && { metadata: { ...batch.metadata, name } }),
  };
}

async function geminiFetch(params: {
  upstream: BatchUpstream;
  path: string;
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}): Promise<Response> {
  const { upstream } = params;
  if (!upstream.apiKey)
    throw new ApiError(
      400,
      "Gemini on Vertex AI has no Gemini API batches. Create a Vertex AI batch prediction job instead (projects/{project}/locations/{location}/batchPredictionJobs).",
    );
  return fetch(`${upstream.baseUrl}${params.path}`, {
    method: params.method ?? "GET",
    headers: {
      ...upstream.defaultHeaders,
      "x-goog-api-key": upstream.apiKey,
      ...(params.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: params.signal,
  });
}
