import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { ApiError } from "@/types/api";
import type { ProxyProviderBatch } from "@/types/proxy-provider-batch";
import { normalizeAnthropicUsage } from "@/utils/billable-usage";
import {
  admitAndCreateBatch,
  assertUpstreamOk,
  type BatchContext,
  BatchHandleSchema,
  type BatchResultItem,
  type BatchSettlementAdapter,
  type BatchUpstream,
  batchContext,
  batchHandle,
  batchRowId,
  ownedBatch,
  unlessGone,
} from "./batch-core";
import { jsonLines } from "./json-lines";

const API = "message-batches";
const BATCHES_PATH = "/v1/messages/batches";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

export const AnthropicBatchCreateSchema = z.looseObject({
  requests: z
    .array(
      z.looseObject({
        custom_id: z.string().min(1),
        params: z.looseObject({ model: z.string().min(1) }),
      }),
    )
    .min(1),
});

export const AnthropicBatchListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after_id: BatchHandleSchema.optional(),
  before_id: BatchHandleSchema.optional(),
});

/** Anthropic's message batch object; fields the proxy does not rewrite pass through. */
export const AnthropicBatchSchema = z.looseObject({
  id: z.string(),
  type: z.literal("message_batch"),
  processing_status: z.enum(["in_progress", "canceling", "ended"]),
  results_url: z.string().nullable(),
});
type AnthropicBatch = z.infer<typeof AnthropicBatchSchema>;

export const anthropicBatchAdapter: BatchSettlementAdapter = {
  provider: "anthropic",
  api: API,
  interactionType: "anthropic:batch",
  async status({ upstream, batch }) {
    const response = await anthropicFetch({
      upstream,
      path: `${BATCHES_PATH}/${batch.upstreamBatchId}`,
    });
    if (response.status === 404) return "gone";
    const body = AnthropicBatchSchema.parse(
      await (await assertUpstreamOk(response)).json(),
    );
    return body.processing_status === "ended" ? "finished" : "running";
  },
  async *results({ upstream, batch }) {
    const response = await assertUpstreamOk(
      await anthropicFetch({
        upstream,
        path: `${BATCHES_PATH}/${batch.upstreamBatchId}/results`,
      }),
    );
    if (!response.body) return;
    // Bill a one-model batch as the caller named the model, which limits and
    // prices are keyed by; the provider answers with the dated name.
    const models = Object.keys(batch.requestsByModel);
    const requestedModel = models.length === 1 ? models[0] : undefined;
    for await (const line of jsonLines(response.body)) {
      const item = resultItem(line, requestedModel);
      if (item) yield item;
    }
  },
  async cancel({ upstream, upstreamBatchId }) {
    await assertUpstreamOk(
      await anthropicFetch({
        upstream,
        path: `${BATCHES_PATH}/${upstreamBatchId}/cancel`,
        method: "POST",
      }),
    );
  },
};

export async function createAnthropicBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const body = AnthropicBatchCreateSchema.parse(request.body);
  const { row, object } = await admitAndCreateBatch({
    context,
    adapter: anthropicBatchAdapter,
    items: body.requests.map((item) => ({
      customId: item.custom_id,
      model: item.params.model,
    })),
    create: async () => {
      const created = AnthropicBatchSchema.parse(
        await (
          await assertUpstreamOk(
            await anthropicFetch({
              upstream: context.upstream,
              path: BATCHES_PATH,
              method: "POST",
              body: request.body,
              request,
            }),
          )
        ).json(),
      );
      return { upstreamBatchId: created.id, metadata: {}, object: created };
    },
  });
  return publicBatch(object, row, request);
}

export async function retrieveAnthropicBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const row = await ownedBatch(batchIdParam(request), context, API);
  return publicBatch(await upstreamBatch(context, row, request), row, request);
}

export async function listAnthropicBatches(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const query = AnthropicBatchListQuerySchema.parse(request.query);
  if (query.after_id && query.before_id)
    throw new ApiError(400, "Pass after_id or before_id, not both.");
  // Anthropic lists newest first; `before_id` pages back toward newer batches.
  const cursor = query.after_id ?? query.before_id;
  const rows = await ProxyProviderBatchModel.listOwned(context.scope, {
    limit: query.limit + 1,
    order: query.before_id ? "asc" : "desc",
    after: cursor ? batchRowId(cursor) : undefined,
  });
  const page = rows
    .filter((row) => row.api === API && row.upstreamBatchId)
    .slice(0, query.limit);
  if (query.before_id) page.reverse();
  const data = (
    await Promise.all(
      page.map((row) =>
        unlessGone(async () =>
          publicBatch(
            await upstreamBatch(
              context,
              { ...row, upstreamBatchId: row.upstreamBatchId as string },
              request,
            ),
            row,
            request,
          ),
        ),
      ),
    )
  ).filter((item) => item !== null);
  return {
    data,
    has_more: rows.length > query.limit,
    first_id: data.at(0)?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}

export async function cancelAnthropicBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const row = await ownedBatch(batchIdParam(request), context, API);
  const body = AnthropicBatchSchema.parse(
    await (
      await assertUpstreamOk(
        await anthropicFetch({
          upstream: context.upstream,
          path: `${BATCHES_PATH}/${row.upstreamBatchId}/cancel`,
          method: "POST",
          request,
          signal: context.signal,
        }),
      )
    ).json(),
  );
  return publicBatch(body, row, request);
}

export async function deleteAnthropicBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const row = await ownedBatch(batchIdParam(request), context, API);
  // Deleting a batch deletes its results, which is where its usage is read from.
  if (row.state === "submitted")
    throw new ApiError(
      409,
      "This batch's usage is still being recorded. Delete it once that is done, usually within a few minutes of the batch ending.",
    );
  await assertUpstreamOk(
    await anthropicFetch({
      upstream: context.upstream,
      path: `${BATCHES_PATH}/${row.upstreamBatchId}`,
      method: "DELETE",
      request,
      signal: context.signal,
    }),
  );
  await ProxyProviderBatchModel.delete(row.id);
  return { id: batchHandle(row), type: "message_batch_deleted" as const };
}

export async function anthropicBatchResults(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "anthropic" });
  const row = await ownedBatch(batchIdParam(request), context, API);
  const response = await assertUpstreamOk(
    await anthropicFetch({
      upstream: context.upstream,
      path: `${BATCHES_PATH}/${row.upstreamBatchId}/results`,
      request,
      signal: context.signal,
    }),
  );
  reply
    .type(response.headers.get("content-type") ?? "application/x-jsonl")
    .header("cache-control", "no-store");
  return reply.send(
    response.body ? Readable.fromWeb(response.body as never) : "",
  );
}

function batchIdParam(request: FastifyRequest): unknown {
  return (request.params as { batchId?: unknown }).batchId;
}

async function upstreamBatch(
  context: BatchContext,
  row: ProxyProviderBatch & { upstreamBatchId: string },
  request: FastifyRequest,
): Promise<AnthropicBatch> {
  return AnthropicBatchSchema.parse(
    await (
      await assertUpstreamOk(
        await anthropicFetch({
          upstream: context.upstream,
          path: `${BATCHES_PATH}/${row.upstreamBatchId}`,
          request,
          signal: context.signal,
        }),
      )
    ).json(),
  );
}

/**
 * The batch as the client sees it: the proxy's handle for the id, and a
 * results URL on the proxy. Anthropic's SDKs fetch `results_url` as given, so
 * the provider's own URL would send the client around the proxy.
 */
function publicBatch(
  batch: AnthropicBatch,
  row: Pick<ProxyProviderBatch, "id">,
  request: FastifyRequest,
): AnthropicBatch {
  const id = batchHandle(row);
  const base = request.url
    .split("?")[0]
    .replace(new RegExp(`${BATCHES_PATH}(?:/.*)?$`), BATCHES_PATH);
  return {
    ...batch,
    id,
    results_url: batch.results_url
      ? `${request.protocol}://${request.host}${base}/${id}/results`
      : null,
  };
}

const ResultLineSchema = z.object({
  custom_id: z.string(),
  result: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("succeeded"),
      message: z.looseObject({ model: z.string(), usage: z.unknown() }),
    }),
    z.object({
      type: z.literal("errored"),
      error: z.unknown(),
    }),
    z.object({ type: z.literal("canceled") }),
    z.object({ type: z.literal("expired") }),
  ]),
});

function resultItem(
  line: unknown,
  requestedModel: string | undefined,
): BatchResultItem | null {
  const { custom_id, result } = ResultLineSchema.parse(line);
  if (result.type === "succeeded")
    return {
      customId: custom_id,
      model: requestedModel ?? result.message.model,
      outcome: "succeeded",
      usage: normalizeAnthropicUsage(
        result.message.usage,
        result.message.model,
      ),
    };
  if (result.type === "errored")
    return {
      customId: custom_id,
      outcome: "errored",
      error: errorMessage(result.error),
    };
  return null;
}

function errorMessage(error: unknown): string {
  const nested = (error as { error?: { message?: unknown } } | null)?.error
    ?.message;
  const message =
    typeof nested === "string"
      ? nested
      : (error as { message?: unknown } | null)?.message;
  return typeof message === "string"
    ? message.slice(0, 1000)
    : "Request failed";
}

async function anthropicFetch(params: {
  upstream: BatchUpstream;
  path: string;
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  /** The client request, whose API version and beta flags the call keeps. */
  request?: FastifyRequest;
  signal?: AbortSignal;
}): Promise<Response> {
  const { upstream, request } = params;
  const clientHeader = (name: string) => {
    const value = request?.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  const beta = clientHeader("anthropic-beta");
  if (!upstream.apiKey) throw new Error("Anthropic batches need an API key");
  const bearer = upstream.apiKey.startsWith("Bearer:");
  return fetch(`${upstream.baseUrl}${params.path}`, {
    method: params.method ?? "GET",
    headers: {
      ...upstream.defaultHeaders,
      ...(bearer
        ? { authorization: `Bearer ${upstream.apiKey.slice(7)}` }
        : { "x-api-key": upstream.apiKey }),
      "anthropic-version":
        clientHeader("anthropic-version") ?? DEFAULT_ANTHROPIC_VERSION,
      ...(beta ? { "anthropic-beta": beta } : {}),
      ...(params.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: params.signal,
  });
}
