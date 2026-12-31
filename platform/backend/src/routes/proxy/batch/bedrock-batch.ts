import { AwsClient } from "aws4fetch";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  decodeBedrockSigV4Marker,
  getBedrockCredentialProvider,
  getBedrockRegion,
} from "@/clients/bedrock-credentials";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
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
  unlessGone,
} from "./batch-core";
import { jsonLines } from "./json-lines";

/** Bedrock batch inference jobs (`model-invocation-job`). */
const API = "model-invocation-jobs";
/** Records read from a job's input before it is refused as too large to count. */
const MAX_RECORDS = 1_000_000;
const FINISHED = new Set([
  "Completed",
  "PartiallyCompleted",
  "Failed",
  "Stopped",
  "Expired",
]);

const S3Uri = z
  .string()
  .regex(/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/.*)?$/);

/** `CreateModelInvocationJob`; fields the proxy does not read pass through. */
export const BedrockBatchCreateSchema = z.looseObject({
  jobName: z.string(),
  modelId: z.string().min(1),
  roleArn: z.string(),
  inputDataConfig: z.looseObject({
    s3InputDataConfig: z.looseObject({ s3Uri: S3Uri }),
  }),
  outputDataConfig: z.looseObject({
    s3OutputDataConfig: z.looseObject({ s3Uri: S3Uri }),
  }),
});

export const BedrockBatchListQuerySchema = z.object({
  maxResults: z.coerce.number().int().min(1).max(100).default(20),
  // The id of the last job of the previous page.
  nextToken: z.uuid().optional(),
});

/** Bedrock's job description; passed through as the provider sent it. */
export const BedrockBatchSchema = z.looseObject({
  jobArn: z.string(),
  status: z.string().optional(),
});
type BedrockBatch = z.infer<typeof BedrockBatchSchema>;

export const bedrockBatchAdapter: BatchSettlementAdapter = {
  provider: "bedrock",
  api: API,
  interactionType: "bedrock:batch",
  providerNamed: true,
  async status({ upstream, batch }) {
    const response = await controlPlane(upstream, jobPath(batch));
    if (response.status === 404) return "gone";
    const job = BedrockBatchSchema.parse(
      await (await assertUpstreamOk(response)).json(),
    );
    return FINISHED.has(job.status ?? "") ? "finished" : "running";
  },
  async *results({ upstream, batch }) {
    const job = BedrockBatchSchema.parse(
      await (
        await assertUpstreamOk(await controlPlane(upstream, jobPath(batch)))
      ).json(),
    );
    const output = z.string().parse(batch.metadata.outputS3Uri);
    const model = Object.keys(batch.requestsByModel)[0] ?? "";
    // Bedrock writes a job's output under a folder named after the job id.
    const jobId = (batch.upstreamBatchId ?? "").split("/").at(-1);
    const { bucket, key } = parseS3Uri(output);
    const prefix = `${key && !key.endsWith("/") ? `${key}/` : key}${jobId}/`;
    const s3 = await s3Client(upstream);
    let files = 0;
    for await (const object of s3.list(bucket, prefix)) {
      if (!object.endsWith(".jsonl.out")) continue;
      files++;
      yield* bedrockResultItems(
        jsonLines(await s3.read(bucket, object)),
        model,
      );
    }
    // A job that processed records always writes them; billing nothing for
    // one would be silent, so settlement fails and is retried instead.
    if (
      !files &&
      (job.status === "Completed" || job.status === "PartiallyCompleted")
    )
      throw new Error(
        `Bedrock job ${jobId} has no output files under s3://${bucket}/${prefix}`,
      );
  },
  async cancel({ upstream, upstreamBatchId }) {
    await assertUpstreamOk(
      await controlPlane(
        upstream,
        `/model-invocation-job/${encodeURIComponent(upstreamBatchId)}/stop`,
        { method: "POST" },
      ),
    );
  },
};

const OutputRecordSchema = z.looseObject({
  recordId: z.string(),
  modelOutput: z.looseObject({}).optional(),
  error: z.looseObject({ errorMessage: z.string().optional() }).optional(),
});

/** One {@link BatchResultItem} per record of a Bedrock output file. */
async function* bedrockResultItems(
  lines: AsyncIterable<unknown>,
  model: string,
): AsyncGenerator<BatchResultItem> {
  for await (const line of lines) {
    const record = OutputRecordSchema.parse(line);
    if (record.modelOutput && !record.error)
      yield {
        customId: record.recordId,
        outcome: "succeeded",
        model,
        usage: bedrockUsage(record.modelOutput),
      };
    else
      yield {
        customId: record.recordId,
        outcome: "errored",
        error: record.error?.errorMessage?.slice(0, 1000) ?? "Request failed",
      };
  }
}

/**
 * Token counts of a model's own response body. Each model family on Bedrock
 * reports usage in its own shape: Anthropic in snake case, Converse and Nova
 * in camel case, Meta and Amazon Titan in top-level counts.
 */
function bedrockUsage(modelOutput: Record<string, unknown>): UsageView {
  const number = (value: unknown) =>
    typeof value === "number" ? value : undefined;
  const usage = (modelOutput.usage ?? {}) as Record<string, unknown>;
  const titan = (modelOutput.results as { tokenCount?: unknown }[] | undefined)
    ?.map((result) => number(result?.tokenCount) ?? 0)
    .reduce((sum, count) => sum + count, 0);
  const input =
    number(usage.input_tokens) ??
    number(usage.inputTokens) ??
    number(usage.prompt_tokens) ??
    number(modelOutput.prompt_token_count) ??
    number(modelOutput.inputTextTokenCount);
  const output =
    number(usage.output_tokens) ??
    number(usage.outputTokens) ??
    number(usage.completion_tokens) ??
    number(modelOutput.generation_token_count) ??
    (number(modelOutput.inputTextTokenCount) !== undefined ? titan : undefined);
  if (input === undefined && output === undefined)
    return { inputTokens: 0, outputTokens: 0, usageUnavailable: true };
  const cacheRead =
    number(usage.cache_read_input_tokens) ?? number(usage.cacheReadInputTokens);
  const cacheWrite =
    number(usage.cache_creation_input_tokens) ??
    number(usage.cacheWriteInputTokens);
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(cacheRead !== undefined && { cacheReadTokens: cacheRead }),
    ...(cacheWrite !== undefined && { cacheWriteTokens: cacheWrite }),
  };
}

export async function createBedrockBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "bedrock" });
  const body = BedrockBatchCreateSchema.parse(request.body);
  const s3 = await s3Client(context.upstream);
  // Fails now, with the reason, if the results could not be read later.
  const output = parseS3Uri(body.outputDataConfig.s3OutputDataConfig.s3Uri);
  await s3.list(output.bucket, output.key, 1).next();
  const items = await inputItems({
    s3,
    uri: body.inputDataConfig.s3InputDataConfig.s3Uri,
    model: body.modelId,
  });
  const { object } = await admitAndCreateBatch({
    context,
    adapter: bedrockBatchAdapter,
    items,
    create: async () => {
      const created = BedrockBatchSchema.parse(
        await (
          await assertUpstreamOk(
            await controlPlane(context.upstream, "/model-invocation-job", {
              method: "POST",
              body: JSON.stringify(request.body),
            }),
          )
        ).json(),
      );
      return {
        upstreamBatchId: created.jobArn,
        metadata: {
          outputS3Uri: body.outputDataConfig.s3OutputDataConfig.s3Uri,
        },
        object: created,
      };
    },
  });
  return object;
}

export async function retrieveBedrockBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "bedrock" });
  return (await ownedJob(context, request)).job;
}

export async function listBedrockBatches(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "bedrock" });
  const parsed = BedrockBatchListQuerySchema.safeParse(request.query);
  const unsupported = Object.keys(request.query as object).filter(
    (name) => !["maxResults", "nextToken"].includes(name),
  );
  if (!parsed.success || unsupported.length)
    throw new ApiError(
      400,
      "The proxy lists the caller's own batch jobs, newest first, and takes only maxResults and nextToken.",
    );
  const query = parsed.data;
  const rows = await ProxyProviderBatchModel.listOwned(context.scope, {
    limit: query.maxResults + 1,
    order: "desc",
    after: query.nextToken,
    api: API,
  });
  const page = rows.slice(0, query.maxResults);
  const invocationJobSummaries = (
    await Promise.all(
      page.map((row) =>
        unlessGone(async () =>
          (
            await assertUpstreamOk(
              await controlPlane(context.upstream, jobPath(row), {
                signal: context.signal,
              }),
            )
          ).json(),
        ),
      ),
    )
  ).filter((job) => job !== null);
  return {
    invocationJobSummaries,
    ...(rows.length > query.maxResults && { nextToken: page.at(-1)?.id }),
  };
}

export async function stopBedrockBatch(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const context = await batchContext({ request, reply, provider: "bedrock" });
  const { row } = await ownedJob(context, request);
  await bedrockBatchAdapter.cancel({
    upstream: context.upstream,
    upstreamBatchId: z.string().parse(row.upstreamBatchId),
  });
  return {};
}

/**
 * The job a request names, when the caller created it through the proxy.
 * Bedrock takes a job's ARN or its short id; the provider resolves either to
 * the ARN the ledger holds.
 *
 * @throws ApiError 404 for a job the caller did not create, as for none
 */
async function ownedJob(
  context: BatchContext,
  request: FastifyRequest,
): Promise<{ row: ProxyProviderBatch; job: BedrockBatch }> {
  const { jobIdentifier } = request.params as { jobIdentifier: string };
  if (!/^[\w:/.-]{1,1011}$/.test(jobIdentifier))
    throw new ApiError(404, "Batch job not found.");
  const response = await controlPlane(
    context.upstream,
    `/model-invocation-job/${encodeURIComponent(jobIdentifier)}`,
    { signal: context.signal },
  );
  const job = response.ok
    ? BedrockBatchSchema.safeParse(await response.json()).data
    : undefined;
  const row = job
    ? await ProxyProviderBatchModel.findOwnedByUpstreamId(
        job.jobArn,
        context.scope,
      )
    : null;
  if (!job || !row || row.api !== API)
    throw new ApiError(404, "Batch job not found.");
  return { row, job };
}

/** One item per record of a job's input, which is a JSONL file or a folder of them. */
async function inputItems(params: {
  s3: S3;
  uri: string;
  model: string;
}): Promise<{ customId: string; model: string }[]> {
  const { s3, uri, model } = params;
  const { bucket, key } = parseS3Uri(uri);
  const files: string[] = [];
  if (key.endsWith(".jsonl")) files.push(key);
  else
    for await (const object of s3.list(bucket, key))
      if (object.endsWith(".jsonl")) files.push(object);
  if (!files.length)
    throw new ApiError(400, `No .jsonl input files found at ${uri}.`);
  const items: { customId: string; model: string }[] = [];
  for (const file of files)
    for await (const line of jsonLines(await s3.read(bucket, file))) {
      if (items.length >= MAX_RECORDS)
        throw new ApiError(
          400,
          `A batch job through the proxy takes at most ${MAX_RECORDS} records.`,
        );
      const recordId = (line as { recordId?: unknown } | null)?.recordId;
      // Bedrock names a record that has no id; it cannot collide with these.
      items.push({
        customId:
          typeof recordId === "string" ? recordId : `unnamed-${items.length}`,
        model,
      });
    }
  return items;
}

function jobPath(batch: Pick<ProxyProviderBatch, "upstreamBatchId">): string {
  return `/model-invocation-job/${encodeURIComponent(batch.upstreamBatchId ?? "")}`;
}

function parseS3Uri(uri: string): { bucket: string; key: string } {
  const match = S3Uri.parse(uri).match(/^s3:\/\/([^/]+)\/?(.*)$/);
  if (!match) throw new ApiError(400, `Invalid S3 URI: ${uri}`);
  return { bucket: match[1], key: match[2] };
}

/**
 * The AWS credentials a Bedrock account signs requests with.
 *
 * @throws ApiError 400 for an account that holds a Bedrock API key
 */
async function awsClient(upstream: BatchUpstream): Promise<AwsClient> {
  const stored = decodeBedrockSigV4Marker(upstream.apiKey);
  if (!stored && upstream.keylessIdentity !== "bedrock-iam")
    throw new ApiError(
      400,
      "Bedrock batch jobs through the proxy need a connection that signs in with AWS access keys or IAM. The proxy reads the job's input and output in Amazon S3 to count and bill its requests, which a Bedrock API key cannot do.",
    );
  const credentials = stored ?? (await getBedrockCredentialProvider()());
  return new AwsClient({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    region: getBedrockRegion(upstream.baseUrl),
  });
}

/** A call to Bedrock's control plane, where batch jobs live. */
async function controlPlane(
  upstream: BatchUpstream,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const aws = await awsClient(upstream);
  return aws.fetch(`${controlPlaneBaseUrl(upstream.baseUrl)}${path}`, {
    ...init,
    headers: { ...upstream.defaultHeaders, "content-type": "application/json" },
    aws: { service: "bedrock" },
  });
}

/**
 * The control-plane endpoint beside a connection's runtime endpoint:
 * `bedrock-runtime.<region>` becomes `bedrock.<region>`. An endpoint that is
 * not Bedrock's own (a VPC endpoint) falls back to the public one.
 */
function controlPlaneBaseUrl(runtimeBaseUrl: string): string {
  const url = new URL(runtimeBaseUrl);
  if (/^bedrock-runtime(-fips)?\./.test(url.hostname)) {
    url.hostname = url.hostname.replace(/^bedrock-runtime/, "bedrock");
    return url.origin;
  }
  return `https://bedrock.${getBedrockRegion(runtimeBaseUrl)}.amazonaws.com`;
}

type S3 = Awaited<ReturnType<typeof s3Client>>;

/** Reads of the S3 objects a job names, signed as the Bedrock account. */
async function s3Client(upstream: BatchUpstream) {
  const aws = await awsClient(upstream);
  const region = getBedrockRegion(upstream.baseUrl);
  // A dotted bucket name does not match S3's wildcard certificate.
  const objectUrl = (bucket: string, key: string) =>
    bucket.includes(".")
      ? `https://s3.${region}.amazonaws.com/${bucket}/${encodeKey(key)}`
      : `https://${bucket}.s3.${region}.amazonaws.com/${encodeKey(key)}`;
  const get = async (url: string) => {
    const response = await aws.fetch(url, { aws: { service: "s3" } });
    if (response.ok) return response;
    const detail = (await response.text()).match(/<Message>([^<]*)</)?.[1];
    throw new ApiError(
      400,
      `The Bedrock connection could not read ${url.split("?")[0]} (${response.status}${detail ? `: ${detail}` : ""}). Its AWS identity needs s3:GetObject and s3:ListBucket on the job's input and output locations.`,
    );
  };
  return {
    async *list(
      bucket: string,
      prefix: string,
      maxKeys?: number,
    ): AsyncGenerator<string> {
      let token: string | undefined;
      do {
        const query = new URLSearchParams({ "list-type": "2", prefix });
        if (maxKeys) query.set("max-keys", String(maxKeys));
        if (token) query.set("continuation-token", token);
        const xml = await (
          await get(`${objectUrl(bucket, "")}?${query}`)
        ).text();
        for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g))
          yield decodeXml(match[1]);
        token = xml.match(
          /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/,
        )?.[1];
        if (token) token = decodeXml(token);
      } while (token);
    },
    async read(
      bucket: string,
      key: string,
    ): Promise<ReadableStream<Uint8Array>> {
      const { body } = await get(objectUrl(bucket, key));
      if (!body) throw new Error(`S3 returned no body for ${key}`);
      return body;
    },
  };
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
