import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  getVertexAccessToken,
  getVertexProject,
  getVertexRestHost,
} from "@/clients/gemini-client";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { ApiError } from "@/types/api";
import type { ProxyProviderBatch } from "@/types/proxy-provider-batch";
import {
  admitAndCreateBatch,
  assertUpstreamOk,
  type BatchContext,
  type BatchResultItem,
  type BatchSettlementAdapter,
  type BatchUpstream,
  batchContext,
  unlessGone,
  parseStorageUri,
} from "./batch-core";
import { geminiUsage } from "./gemini-batch";
import { jsonLines } from "./json-lines";

/** Vertex AI batch prediction jobs (`batchPredictionJobs`). */
const API = "vertex-batch-prediction-jobs";
const STORAGE = "https://storage.googleapis.com/storage/v1";
/** Records read from a job's input before it is refused as too large to count. */
const MAX_RECORDS = 1_000_000;
const FINISHED = new Set([
  "JOB_STATE_SUCCEEDED",
  "JOB_STATE_FAILED",
  "JOB_STATE_CANCELLED",
  "JOB_STATE_EXPIRED",
  "JOB_STATE_PARTIALLY_SUCCEEDED",
]);
const JOB_NAME =
  /^projects\/[a-z0-9:.-]+\/locations\/[a-z0-9-]+\/batchPredictionJobs\/[\w-]+$/;
const GcsUri = z
  .string()
  .regex(/^gs:\/\/[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]\/.+$/);

export const VertexBatchParamsSchema = z.object({
  apiVersion: z.enum(["v1", "v1beta1"]),
  project: z.string().regex(/^[a-z0-9:.-]+$/),
  location: z.string().regex(/^[a-z0-9-]+$/),
});

/** A `BatchPredictionJob` to create; fields the proxy does not read pass through. */
export const VertexBatchCreateSchema = z.looseObject({
  model: z.string(),
  inputConfig: z.looseObject({
    gcsSource: z
      .looseObject({ uris: z.union([GcsUri, z.array(GcsUri).min(1)]) })
      .optional(),
  }),
  outputConfig: z
    .looseObject({
      gcsDestination: z
        .looseObject({ outputUriPrefix: z.string().regex(/^gs:\/\/[^/]+/) })
        .optional(),
    })
    .optional(),
});

export const VertexBatchListQuerySchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  // The id of the last job of the previous page.
  pageToken: z.uuid().optional(),
});

/** Vertex AI's job; passed through as the provider sent it. */
export const VertexBatchSchema = z.looseObject({
  name: z.string(),
  state: z.string().optional(),
  outputInfo: z
    .looseObject({ gcsOutputDirectory: z.string().optional() })
    .optional(),
});
type VertexBatch = z.infer<typeof VertexBatchSchema>;

export const vertexBatchAdapter: BatchSettlementAdapter = {
  provider: "gemini",
  api: API,
  interactionType: "gemini:batch",
  providerNamed: true,
  async status({ upstream, batch }) {
    const response = await vertexFetch(upstream, jobUrl(batch));
    if (response.status === 404) return "gone";
    const job = VertexBatchSchema.parse(
      await (await assertUpstreamOk(response)).json(),
    );
    return FINISHED.has(job.state ?? "") ? "finished" : "running";
  },
  async *results({ upstream, batch }) {
    const job = VertexBatchSchema.parse(
      await (
        await assertUpstreamOk(await vertexFetch(upstream, jobUrl(batch)))
      ).json(),
    );
    const directory = job.outputInfo?.gcsOutputDirectory;
    const processed =
      job.state === "JOB_STATE_SUCCEEDED" ||
      job.state === "JOB_STATE_PARTIALLY_SUCCEEDED";
    // A job that failed before it ran wrote nothing and processed nothing.
    if (!directory && !processed) return;
    if (!directory)
      throw new Error(`Vertex AI job ${job.name} names no output directory`);
    const model = Object.keys(batch.requestsByModel)[0] ?? "";
    const { bucket, object: prefix } = parseGcsUri(`${directory}/`);
    let files = 0;
    for await (const object of listObjects(upstream, bucket, prefix)) {
      if (!object.endsWith(".jsonl")) continue;
      files++;
      yield* vertexResultItems({
        lines: jsonLines(await readObject(upstream, bucket, object)),
        file: object.slice(prefix.length),
        model,
      });
    }
    // A job that processed requests always writes them; billing nothing for
    // one would be silent, so settlement fails and is retried instead.
    if (!files && processed)
      throw new Error(`Vertex AI job ${job.name} has no output files`);
  },
  async cancel({ upstream, upstreamBatchId }) {
    await assertUpstreamOk(
      await vertexFetch(upstream, `${jobUrl({ upstreamBatchId })}:cancel`, {
        method: "POST",
      }),
    );
  },
};

const OutputLineSchema = z.looseObject({
  status: z.string().optional(),
  response: z
    .looseObject({ usageMetadata: z.looseObject({}).optional() })
    .optional(),
});

/**
 * One {@link BatchResultItem} per line of a Vertex AI output file. Vertex AI
 * gives a record no id, so its file and line number name it.
 */
async function* vertexResultItems(params: {
  lines: AsyncIterable<unknown>;
  file: string;
  model: string;
}): AsyncGenerator<BatchResultItem> {
  let index = 0;
  for await (const line of params.lines) {
    const record = OutputLineSchema.parse(line);
    const customId = `${params.file}:${index++}`;
    if (record.response?.usageMetadata && !record.status)
      yield {
        customId,
        outcome: "succeeded",
        model: params.model,
        usage: geminiUsage(record.response.usageMetadata),
      };
    else
      yield {
        customId,
        outcome: "errored",
        error: record.status?.slice(0, 1000) || "Request failed",
      };
  }
}

export async function createVertexBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await vertexContext(request, reply);
  const params = VertexBatchParamsSchema.parse(request.params);
  const project = getVertexProject(context.upstream.vertexAiSettings);
  if (params.project !== project)
    throw new ApiError(
      403,
      `This connection creates batch jobs in project ${project}, not ${params.project}.`,
    );
  const body = VertexBatchCreateSchema.parse(request.body);
  const model = body.model.match(
    /^publishers\/google\/models\/([\w.@-]+)$/,
  )?.[1];
  if (!model)
    throw new ApiError(
      400,
      "Batch jobs through the proxy take a Google model, named publishers/google/models/{model}.",
    );
  const uris = body.inputConfig.gcsSource?.uris;
  if (!uris)
    throw new ApiError(
      400,
      "Batch jobs through the proxy read their requests from Cloud Storage (inputConfig.gcsSource). The proxy reads that file to count and check the requests, which it cannot do for a BigQuery table.",
    );
  const output = body.outputConfig?.gcsDestination?.outputUriPrefix;
  if (!output)
    throw new ApiError(
      400,
      "Batch jobs through the proxy write their results to Cloud Storage (outputConfig.gcsDestination). The proxy reads them there to record the job's usage, which it cannot do for a BigQuery table.",
    );
  // Fails now, with the reason, if the results could not be read later.
  const destination = parseStorageUri(output, "gs");
  if (!destination)
    throw new ApiError(400, `Invalid Cloud Storage URI: ${output}`);
  await listObjects(
    context.upstream,
    destination.bucket,
    destination.key,
    1,
  ).next();
  const items = await inputItems({
    upstream: context.upstream,
    uris: [uris].flat(),
    model,
  });
  const { object } = await admitAndCreateBatch({
    context,
    adapter: vertexBatchAdapter,
    items,
    create: async () => {
      const created = VertexBatchSchema.parse(
        await (
          await assertUpstreamOk(
            await vertexFetch(
              context.upstream,
              `${getVertexRestHost(params.location)}/${params.apiVersion}/projects/${project}/locations/${params.location}/batchPredictionJobs`,
              {
                method: "POST",
                body: JSON.stringify(request.body),
              },
            ),
          )
        ).json(),
      );
      if (!JOB_NAME.test(created.name))
        throw new ApiError(502, "Vertex AI returned an invalid job name.");
      return { upstreamBatchId: created.name, metadata: {}, object: created };
    },
  });
  return object;
}

export async function retrieveVertexBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await vertexContext(request, reply);
  return upstreamJob(context, await ownedJob(context, request));
}

export async function listVertexBatches(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await vertexContext(request, reply);
  const parsed = VertexBatchListQuerySchema.safeParse(request.query);
  const unsupported = Object.keys(request.query as object).filter(
    (name) => !["pageSize", "pageToken", "key", "alt"].includes(name),
  );
  if (!parsed.success || unsupported.length)
    throw new ApiError(
      400,
      "The proxy lists the caller's own batch jobs, newest first, and takes only pageSize and pageToken.",
    );
  const query = parsed.data;
  const rows = await ProxyProviderBatchModel.listOwned(context.scope, {
    limit: query.pageSize + 1,
    order: "desc",
    after: query.pageToken,
    api: API,
  });
  const page = rows.slice(0, query.pageSize);
  return {
    batchPredictionJobs: (
      await Promise.all(
        page.map((row) => unlessGone(() => upstreamJob(context, row))),
      )
    ).filter((job) => job !== null),
    ...(rows.length > query.pageSize && { nextPageToken: page.at(-1)?.id }),
  };
}

export async function cancelVertexBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await vertexContext(request, reply);
  const row = await ownedJob(context, request);
  await vertexBatchAdapter.cancel({
    upstream: context.upstream,
    upstreamBatchId: z.string().parse(row.upstreamBatchId),
  });
  return {};
}

export async function deleteVertexBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await vertexContext(request, reply);
  const row = await ownedJob(context, request);
  // Vertex AI deletes only a finished job; the proxy must have read it first.
  if (row.state === "submitted")
    throw new ApiError(
      409,
      "This job's usage is still being recorded. Delete it once that is done, usually within a few minutes of the job ending.",
    );
  const operation = await (
    await assertUpstreamOk(
      await vertexFetch(context.upstream, jobUrl(row), {
        method: "DELETE",
        signal: context.signal,
      }),
    )
  ).json();
  await ProxyProviderBatchModel.delete(row.id);
  return operation;
}

/** @throws ApiError 400 when Gemini does not run on Vertex AI */
async function vertexContext(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<BatchContext> {
  const context = await batchContext({ request, reply, provider: "gemini" });
  if (context.upstream.keylessIdentity !== "vertex-ai")
    throw new ApiError(
      400,
      "Batch prediction jobs are served when Gemini runs on Vertex AI. With a Gemini API key, create a batch with models/{model}:batchGenerateContent.",
    );
  return context;
}

/** @throws ApiError 404 for a job the caller did not create, as for none */
async function ownedJob(
  context: BatchContext,
  request: FastifyRequest,
): Promise<ProxyProviderBatch> {
  const params = request.params as Record<string, string>;
  const name = `projects/${params.project}/locations/${params.location}/batchPredictionJobs/${params.jobId}`;
  const row = JOB_NAME.test(name)
    ? await ProxyProviderBatchModel.findOwnedByUpstreamId(name, context.scope)
    : null;
  if (!row || row.api !== API) throw new ApiError(404, "Batch job not found.");
  return row;
}

async function upstreamJob(
  context: BatchContext,
  row: ProxyProviderBatch,
): Promise<VertexBatch> {
  return VertexBatchSchema.parse(
    await (
      await assertUpstreamOk(
        await vertexFetch(context.upstream, jobUrl(row), {
          signal: context.signal,
        }),
      )
    ).json(),
  );
}

/** One item per request line of a job's input files. */
async function inputItems(params: {
  upstream: BatchUpstream;
  uris: string[];
  model: string;
}): Promise<{ customId: string; model: string }[]> {
  const items: { customId: string; model: string }[] = [];
  for (const uri of params.uris) {
    if (uri.includes("*"))
      throw new ApiError(
        400,
        "Name each input file: the proxy does not expand wildcards in Cloud Storage URIs.",
      );
    const { bucket, object } = parseGcsUri(uri);
    const lines = jsonLines(await readObject(params.upstream, bucket, object));
    for await (const _ of lines) {
      if (items.length >= MAX_RECORDS)
        throw new ApiError(
          400,
          `A batch job through the proxy takes at most ${MAX_RECORDS} requests.`,
        );
      items.push({ customId: `request-${items.length}`, model: params.model });
    }
  }
  return items;
}

/** The job's URL at the location its name carries. */
function jobUrl(batch: Pick<ProxyProviderBatch, "upstreamBatchId">): string {
  const name = batch.upstreamBatchId ?? "";
  const location = name.match(/\/locations\/([a-z0-9-]+)\//)?.[1];
  if (!location || !JOB_NAME.test(name))
    throw new Error(`Not a Vertex AI batch job name: ${name}`);
  return `${getVertexRestHost(location)}/v1/${name}`;
}

function parseGcsUri(uri: string): { bucket: string; object: string } {
  const parsed = parseStorageUri(uri, "gs");
  if (!parsed?.key)
    throw new ApiError(400, `Invalid Cloud Storage URI: ${uri}`);
  return { bucket: parsed.bucket, object: parsed.key };
}

async function* listObjects(
  upstream: BatchUpstream,
  bucket: string,
  prefix: string,
  maxResults?: number,
): AsyncGenerator<string> {
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({
      ...(maxResults && { maxResults: String(maxResults) }),
      prefix,
      fields: "items(name),nextPageToken",
    });
    if (pageToken) query.set("pageToken", pageToken);
    const page = z
      .object({
        items: z.array(z.object({ name: z.string() })).default([]),
        nextPageToken: z.string().optional(),
      })
      .parse(
        await (
          await storageFetch(
            upstream,
            `${STORAGE}/b/${encodeURIComponent(bucket)}/o?${query}`,
          )
        ).json(),
      );
    for (const item of page.items) yield item.name;
    pageToken = page.nextPageToken;
  } while (pageToken);
}

async function readObject(
  upstream: BatchUpstream,
  bucket: string,
  object: string,
): Promise<ReadableStream<Uint8Array>> {
  const { body } = await storageFetch(
    upstream,
    `${STORAGE}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`,
  );
  if (!body) throw new Error(`Cloud Storage returned no body for ${object}`);
  return body;
}

/** @throws ApiError 400 when the connection's identity cannot read the object */
async function storageFetch(
  upstream: BatchUpstream,
  url: string,
): Promise<Response> {
  const response = await vertexFetch(upstream, url);
  if (response.ok) return response;
  const detail = z
    .object({ error: z.object({ message: z.string() }) })
    .safeParse(await response.json().catch(() => null)).data?.error.message;
  throw new ApiError(
    400,
    `The Vertex AI connection could not read ${url.split("?")[0]} (${response.status}${detail ? `: ${detail}` : ""}). Its Google identity needs storage.objects.get and storage.objects.list on the job's input and output locations.`,
  );
}

async function vertexFetch(
  upstream: BatchUpstream,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await getVertexAccessToken(upstream.vertexAiSettings);
  return fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
}
