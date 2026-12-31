import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import { encodeBedrockSigV4Marker } from "@/clients/bedrock-credentials";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, ModelModel, VirtualApiKeyModel } from "@/models";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import { settleBatch } from "../batch/batch-settlement";
import bedrockProxyRoutes from "./bedrock";
import geminiProxyRoutes from "./gemini";

setupTestCacheManager();
const server = useMswServer();

type Fixtures = {
  makeAgent: (overrides: {
    agentType: "llm_proxy";
    isDefault: boolean;
  }) => Promise<{ id: string; organizationId: string }>;
  makeSecret: (overrides: {
    secret: Record<string, unknown>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string | null,
    overrides: { provider: "gemini" | "bedrock" },
  ) => Promise<{ id: string }>;
};

const jsonl = (lines: unknown[]) =>
  lines.map((line) => JSON.stringify(line)).join("\n");

/**
 * Gemini API, Vertex AI and Bedrock batches against stand-ins for the
 * providers' own hosts: only the network is replaced.
 */
describe("Gemini, Vertex AI and Bedrock batches", () => {
  let app: ReturnType<typeof createFastifyInstance>;
  const original = {
    batchEnabled: config.llmProxy.batchEnabled,
    vertexAi: { ...config.llm.gemini.vertexAi },
    geminiBaseUrl: config.llm.gemini.baseUrl,
    bedrock: { ...config.llm.bedrock },
  };

  beforeEach(() => {
    config.llmProxy.batchEnabled = true;
    config.llmProxy.plugins = [];
  });

  afterEach(async () => {
    config.llmProxy.batchEnabled = original.batchEnabled;
    Object.assign(config.llm.gemini.vertexAi, original.vertexAi);
    config.llm.gemini.baseUrl = original.geminiBaseUrl;
    Object.assign(config.llm.bedrock, original.bedrock);
    vi.restoreAllMocks();
    await app?.close();
  });

  /** Two callers on one provider account, each with a virtual key of their own. */
  async function callers(
    fixtures: Fixtures,
    provider: "gemini" | "bedrock",
    storedKey: string | null,
  ) {
    const agent = await fixtures.makeAgent({
      agentType: "llm_proxy",
      isDefault: true,
    });
    const secret = storedKey
      ? await fixtures.makeSecret({ secret: { apiKey: storedKey } })
      : null;
    const providerKey = await fixtures.makeLlmProviderApiKey(
      agent.organizationId,
      secret?.id ?? null,
      { provider },
    );
    const modelId = "batch-model";
    await ModelModel.create({
      externalId: `${provider}/${modelId}`,
      provider,
      modelId,
      customPricePerMillionInput: "2",
      customPricePerMillionOutput: "10",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    const key = async (name: string) =>
      (
        await VirtualApiKeyModel.create({
          organizationId: agent.organizationId,
          name,
          providerApiKeys: [{ provider, providerApiKeyId: providerKey.id }],
        })
      ).value;
    app = createFastifyInstance();
    await app.register(
      provider === "gemini" ? geminiProxyRoutes : bedrockProxyRoutes,
    );
    const call =
      (token: string) => (method: string, url: string, body?: unknown) =>
        app.inject({
          method: method as "GET",
          url,
          headers: { authorization: `Bearer ${token}` },
          ...(body !== undefined && { payload: body as object }),
        });
    const requests = await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 1000,
    });
    return {
      agent,
      requests,
      owner: call(await key("batch owner")),
      other: call(await key("someone else")),
    };
  }

  const requestsUsed = async (limit: { id: string }) =>
    (await LlmThroughputModel.usage([limit as never])).get(limit.id)
      ?.currentUsage;

  async function onlyBatchRow() {
    const rows = await db.select().from(schema.proxyProviderBatchesTable);
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  test("a Gemini API batch of inline requests is owned, counted and billed at the batch price", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = { makeAgent, makeSecret, makeLlmProviderApiKey };
    const GEMINI = "https://gemini-api.test";
    config.llm.gemini.baseUrl = GEMINI;
    config.llm.gemini.vertexAi.enabled = false;
    const sentKeys: (string | null)[] = [];
    let finished = false;
    const operation = () => ({
      name: "batches/native-1",
      metadata: {
        name: "batches/native-1",
        state: finished ? "BATCH_STATE_SUCCEEDED" : "BATCH_STATE_PENDING",
      },
      done: finished,
      ...(finished && {
        response: {
          inlinedResponses: {
            inlinedResponses: [
              {
                metadata: { key: "first" },
                response: {
                  candidates: [],
                  usageMetadata: {
                    promptTokenCount: 100,
                    candidatesTokenCount: 20,
                    thoughtsTokenCount: 5,
                  },
                },
              },
              { error: { code: 400, message: "bad request" } },
            ],
          },
        },
      }),
    });
    server.use(
      http.post(
        `${GEMINI}/v1beta/models/batch-model:batchGenerateContent`,
        ({ request }) => {
          sentKeys.push(request.headers.get("x-goog-api-key"));
          return HttpResponse.json(operation());
        },
      ),
      http.get(`${GEMINI}/v1beta/batches/native-1`, () =>
        HttpResponse.json(operation()),
      ),
    );
    const { owner, other, agent, requests } = await callers(
      fixtures,
      "gemini",
      "stored-gemini-key",
    );
    const body = (input: unknown) => ({
      batch: { display_name: "test", input_config: input },
    });
    const url = "/v1/gemini/v1beta/models/batch-model:batchGenerateContent";

    const fromFile = await owner("POST", url, body({ file_name: "files/1" }));
    expect(fromFile.statusCode).toBe(400);
    expect(fromFile.json().error.message).toContain("inline");

    // The model in the path is the one checked and billed.
    const otherModel = await owner(
      "POST",
      url,
      body({
        requests: {
          requests: [{ request: { model: "models/pricier", contents: [] } }],
        },
      }),
    );
    expect(otherModel.statusCode).toBe(400);
    // An encoded spelling of a batch path is not forwarded either.
    for (const path of [
      "/v1/gemini/v1beta/models/batch-model%3AbatchGenerateContent",
      "/v1/gemini/v1beta/batches%2Fnative-1",
    ])
      // Refused by a batch route or by the catch-all, never sent on.
      expect([400, 404]).toContain((await owner("POST", path, {})).statusCode);
    expect(sentKeys).toEqual([]);

    const created = await owner(
      "POST",
      url,
      body({
        requests: {
          requests: [
            { request: { contents: [] }, metadata: { key: "first" } },
            { request: { contents: [] } },
          ],
        },
      }),
    );
    expect(created.statusCode).toBe(200);
    const name = created.json().name as string;
    expect(name).toMatch(/^batches\/batch-archestra-/);
    expect(created.json().metadata.name).toBe(name);
    expect(sentKeys).toEqual(["stored-gemini-key"]);
    expect(await requestsUsed(requests)).toBe(2);

    expect((await other("GET", `/v1/gemini/v1beta/${name}`)).statusCode).toBe(
      404,
    );
    expect(
      (await other("GET", "/v1/gemini/v1beta/batches")).json().operations,
    ).toEqual([]);
    expect(
      (await owner("GET", "/v1/gemini/v1beta/batches")).json().operations,
    ).toMatchObject([{ name }]);
    // The provider's own id is not a batch id here, and is never forwarded.
    expect(
      (await owner("GET", "/v1/gemini/v1beta/batches/native-1")).statusCode,
    ).toBe(400);

    finished = true;
    const row = await onlyBatchRow();
    await settleBatch(row.id, Date.now() + 60_000);
    await settleBatch(row.id, Date.now() + 60_000);
    const rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(rows).toHaveLength(2);
    const succeeded = rows.find((item) => !item.failed);
    expect(succeeded).toMatchObject({
      type: "gemini:batch",
      model: "batch-model",
      inputTokens: 100,
      outputTokens: 25,
      request: { custom_id: "first" },
    });
    // Full price is 100 x $2/M + 25 x $10/M = $0.00045.
    expect(Number(succeeded?.cost)).toBeCloseTo(0.000225, 9);
    expect(rows.find((item) => item.failed)).toMatchObject({
      request: { custom_id: "request-1" },
      response: { error: "bad request" },
    });
    expect((await onlyBatchRow()).state).toBe("settled");
  });

  test("a Vertex AI batch prediction job is counted from its Cloud Storage input and billed from its output", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = { makeAgent, makeSecret, makeLlmProviderApiKey };
    Object.assign(config.llm.gemini.vertexAi, {
      enabled: true,
      project: "vertex-test-project",
      location: "us-central1",
      credentialsFile: "",
    });
    const auth = new OAuth2Client();
    auth.setCredentials({ access_token: "synthetic-vertex-token" });
    vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue(auth);
    const VERTEX = "https://us-central1-aiplatform.googleapis.com";
    const STORAGE = "https://storage.googleapis.com/storage/v1/b";
    const jobName =
      "projects/123456/locations/us-central1/batchPredictionJobs/777";
    let state = "JOB_STATE_PENDING";
    const job = () => ({
      name: jobName,
      state,
      model: "publishers/google/models/batch-model",
      ...(state === "JOB_STATE_SUCCEEDED" && {
        outputInfo: { gcsOutputDirectory: "gs://out-bucket/results/run-1" },
      }),
    });
    const tokens: (string | null)[] = [];
    server.use(
      http.get(`${STORAGE}/in-bucket/o/:object`, ({ request, params }) => {
        tokens.push(request.headers.get("authorization"));
        expect(params.object).toBe("jobs/input.jsonl");
        return new HttpResponse(
          jsonl([{ request: {} }, { request: {} }, { request: {} }]),
        );
      }),
      http.post(
        `${VERTEX}/v1/projects/vertex-test-project/locations/us-central1/batchPredictionJobs`,
        () => HttpResponse.json(job()),
      ),
      http.get(`${VERTEX}/v1/${jobName}`, () => HttpResponse.json(job())),
      http.get(`${STORAGE}/out-bucket/o`, ({ request }) => {
        // Read once at create, to prove the results will be readable.
        if (new URL(request.url).searchParams.get("prefix") === "results")
          return HttpResponse.json({});
        expect(new URL(request.url).searchParams.get("prefix")).toBe(
          "results/run-1/",
        );
        return HttpResponse.json({
          items: [
            { name: "results/run-1/predictions.jsonl" },
            { name: "results/run-1/notes.txt" },
          ],
        });
      }),
      http.get(
        `${STORAGE}/out-bucket/o/:object`,
        () =>
          new HttpResponse(
            jsonl([
              {
                status: "",
                response: {
                  usageMetadata: {
                    promptTokenCount: 300,
                    candidatesTokenCount: 40,
                  },
                },
              },
              { status: "Bad Request: nope", response: {} },
            ]),
          ),
      ),
    );
    const { owner, other, agent, requests } = await callers(
      fixtures,
      "gemini",
      null,
    );
    const jobs = (project: string) =>
      `/v1/gemini/v1/projects/${project}/locations/us-central1/batchPredictionJobs`;
    const body = {
      displayName: "test",
      model: "publishers/google/models/batch-model",
      inputConfig: {
        instancesFormat: "jsonl",
        gcsSource: { uris: "gs://in-bucket/jobs/input.jsonl" },
      },
      outputConfig: {
        predictionsFormat: "jsonl",
        gcsDestination: { outputUriPrefix: "gs://out-bucket/results" },
      },
    };

    expect(
      (await owner("POST", jobs("another-project"), body)).statusCode,
    ).toBe(403);
    const created = await owner("POST", jobs("vertex-test-project"), body);
    expect(created.statusCode).toBe(200);
    expect(created.json().name).toBe(jobName);
    expect(tokens).toEqual(["Bearer synthetic-vertex-token"]);
    expect(await requestsUsed(requests)).toBe(3);

    expect((await owner("GET", `/v1/gemini/v1/${jobName}`)).json().state).toBe(
      "JOB_STATE_PENDING",
    );
    expect((await other("GET", `/v1/gemini/v1/${jobName}`)).statusCode).toBe(
      404,
    );
    expect(
      (await owner("GET", jobs("vertex-test-project"))).json()
        .batchPredictionJobs,
    ).toMatchObject([{ name: jobName }]);
    // A Gemini API batch has no meaning on Vertex AI.
    expect(
      (
        await owner(
          "POST",
          "/v1/gemini/v1beta/models/batch-model:batchGenerateContent",
          {
            batch: {
              input_config: { requests: { requests: [{ request: {} }] } },
            },
          },
        )
      ).statusCode,
    ).toBe(400);

    state = "JOB_STATE_SUCCEEDED";
    const row = await onlyBatchRow();
    await settleBatch(row.id, Date.now() + 60_000);
    const rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((item) => !item.failed)).toMatchObject({
      type: "gemini:batch",
      model: "batch-model",
      inputTokens: 300,
      outputTokens: 40,
      // Named as the caller knows the job: by Vertex AI's own name.
      request: { batch_id: jobName, custom_id: "predictions.jsonl:0" },
    });
    expect(rows.find((item) => item.failed)).toMatchObject({
      response: { error: "Bad Request: nope" },
    });
    expect((await onlyBatchRow()).state).toBe("settled");
  });

  test("a Bedrock batch job is counted from its S3 input and billed from its S3 output", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = { makeAgent, makeSecret, makeLlmProviderApiKey };
    Object.assign(config.llm.bedrock, {
      baseUrl: "",
      region: "us-east-1",
      iamAuthEnabled: false,
    });
    const BEDROCK = "https://bedrock.us-east-1.amazonaws.com";
    const s3 = (bucket: string) =>
      `https://${bucket}.s3.us-east-1.amazonaws.com`;
    const jobArn =
      "arn:aws:bedrock:us-east-1:123456789012:model-invocation-job/abc123def456";
    let status = "Submitted";
    const signatures: (string | null)[] = [];
    const listing = (keys: string[]) =>
      new HttpResponse(
        `<ListBucketResult>${keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("")}</ListBucketResult>`,
      );
    server.use(
      http.get(`${s3("in-bucket")}/`, ({ request }) => {
        signatures.push(request.headers.get("authorization"));
        expect(new URL(request.url).searchParams.get("prefix")).toBe("jobs/");
        return listing(["jobs/a.jsonl", "jobs/b.jsonl", "jobs/readme.md"]);
      }),
      http.get(
        `${s3("in-bucket")}/jobs/a.jsonl`,
        () =>
          new HttpResponse(
            jsonl([
              { recordId: "r1", modelInput: {} },
              { recordId: "r2", modelInput: {} },
            ]),
          ),
      ),
      http.get(
        `${s3("in-bucket")}/jobs/b.jsonl`,
        () => new HttpResponse(jsonl([{ recordId: "r3", modelInput: {} }])),
      ),
      http.post(`${BEDROCK}/model-invocation-job`, ({ request }) => {
        signatures.push(request.headers.get("authorization"));
        return HttpResponse.json({ jobArn });
      }),
      http.get(`${BEDROCK}/model-invocation-job/:id`, ({ params }) =>
        [jobArn, "abc123def456"].includes(String(params.id))
          ? HttpResponse.json({ jobArn, status, modelId: "batch-model" })
          : HttpResponse.json({ message: "not found" }, { status: 404 }),
      ),
      http.get(`${s3("out-bucket")}/`, ({ request }) => {
        // Read once at create, to prove the results will be readable.
        if (new URL(request.url).searchParams.get("prefix") === "results/")
          return listing([]);
        expect(new URL(request.url).searchParams.get("prefix")).toBe(
          "results/abc123def456/",
        );
        return listing([
          "results/abc123def456/a.jsonl.out",
          "results/abc123def456/manifest.json.out",
        ]);
      }),
      http.get(
        `${s3("out-bucket")}/results/abc123def456/a.jsonl.out`,
        () =>
          new HttpResponse(
            jsonl([
              {
                recordId: "r1",
                modelOutput: {
                  usage: {
                    input_tokens: 200,
                    output_tokens: 30,
                    cache_read_input_tokens: 50,
                  },
                },
              },
              {
                recordId: "r2",
                error: { errorCode: 400, errorMessage: "bad" },
              },
              // Records added to the input folder after it was counted.
              { recordId: "late-1", modelOutput: {} },
              { recordId: "late-2", modelOutput: {} },
            ]),
          ),
      ),
    );
    const { owner, other, agent, requests } = await callers(
      fixtures,
      "bedrock",
      encodeBedrockSigV4Marker({
        accessKeyId: "AKIATESTTESTTESTTEST",
        secretAccessKey: "test-secret",
      }),
    );
    const body = {
      jobName: "test",
      modelId: "batch-model",
      roleArn: "arn:aws:iam::123456789012:role/batch",
      inputDataConfig: { s3InputDataConfig: { s3Uri: "s3://in-bucket/jobs/" } },
      outputDataConfig: {
        s3OutputDataConfig: { s3Uri: "s3://out-bucket/results/" },
      },
    };

    const created = await owner(
      "POST",
      "/v1/bedrock/model-invocation-job",
      body,
    );
    expect(created.statusCode).toBe(200);
    expect(created.json()).toEqual({ jobArn });
    expect(signatures).toHaveLength(2);

    for (const signature of signatures)
      expect(signature).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATEST/);
    expect(await requestsUsed(requests)).toBe(3);

    const byArn = `/v1/bedrock/model-invocation-job/${encodeURIComponent(jobArn)}`;
    expect((await owner("GET", byArn)).json().status).toBe("Submitted");
    expect(
      (await owner("GET", "/v1/bedrock/model-invocation-job/abc123def456"))
        .statusCode,
    ).toBe(200);
    expect((await other("GET", byArn)).statusCode).toBe(404);
    expect(
      (await owner("GET", "/v1/bedrock/model-invocation-jobs")).json()
        .invocationJobSummaries,
    ).toMatchObject([{ jobArn }]);
    expect(
      (await other("GET", "/v1/bedrock/model-invocation-jobs")).json()
        .invocationJobSummaries,
    ).toEqual([]);

    status = "PartiallyCompleted";
    const row = await onlyBatchRow();
    await settleBatch(row.id, Date.now() + 60_000);
    const rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(rows).toHaveLength(4);
    // The request limit is charged for what ran, not only for what was counted.
    expect(await requestsUsed(requests)).toBe(4);
    expect(rows.find((item) => item.inputTokens === 200)).toMatchObject({
      type: "bedrock:batch",
      model: "batch-model",
      inputTokens: 200,
      outputTokens: 30,
      cacheReadTokens: 50,
      request: { batch_id: jobArn, custom_id: "r1" },
    });
    expect(rows.find((item) => item.failed)).toMatchObject({
      request: { custom_id: "r2" },
      response: { error: "bad" },
    });
    expect((await onlyBatchRow()).state).toBe("settled");
  });

  test("a Bedrock API key cannot create a batch job, because it cannot read S3", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = { makeAgent, makeSecret, makeLlmProviderApiKey };
    Object.assign(config.llm.bedrock, {
      baseUrl: "",
      region: "us-east-1",
      iamAuthEnabled: false,
    });
    const { owner } = await callers(fixtures, "bedrock", "bedrock-api-key");
    const response = await owner("POST", "/v1/bedrock/model-invocation-job", {
      jobName: "test",
      modelId: "batch-model",
      roleArn: "arn:aws:iam::123456789012:role/batch",
      inputDataConfig: { s3InputDataConfig: { s3Uri: "s3://in-bucket/jobs/" } },
      outputDataConfig: {
        s3OutputDataConfig: { s3Uri: "s3://out-bucket/results/" },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("AWS access keys or IAM");
  });
});
