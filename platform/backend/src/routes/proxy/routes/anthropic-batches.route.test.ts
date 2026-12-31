import { createServer, type Server } from "node:http";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, ModelModel } from "@/models";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { settleBatch } from "../batch/batch-settlement";
import anthropicProxyRoutes from "./anthropic";

type Fixtures = {
  makeSecret: (overrides: {
    secret: Record<string, unknown>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string,
    overrides: { provider: "anthropic" },
  ) => Promise<{ id: string }>;
};

/** A stand-in for Anthropic's Message Batches API holding batches in memory. */
type UpstreamBatch = {
  id: string;
  requests: Array<{ custom_id: string; params: { model: string } }>;
  status: "in_progress" | "canceling" | "ended";
  apiKey: string | undefined;
};

describe("Anthropic message batches", () => {
  let app: ReturnType<typeof createFastifyInstance>;
  let upstream: Server;
  let batches: Map<string, UpstreamBatch>;
  let createStatus: number;
  let resultLines: (batch: UpstreamBatch) => unknown[];
  let batchEnabled: boolean;

  setupTestCacheManager();

  beforeEach(async () => {
    batches = new Map();
    createStatus = 200;
    resultLines = (batch) =>
      batch.requests.map((item) => ({
        custom_id: item.custom_id,
        result: {
          type: "succeeded",
          message: {
            model: item.params.model,
            usage: { input_tokens: 1000, output_tokens: 200 },
          },
        },
      }));
    upstream = createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const send = (status: number, body: unknown) => {
        reply.writeHead(status, { "content-type": "application/json" });
        reply.end(JSON.stringify(body));
      };
      const view = (batch: UpstreamBatch) => ({
        id: batch.id,
        type: "message_batch",
        processing_status: batch.status,
        results_url:
          batch.status === "ended"
            ? `https://api.anthropic.com/v1/messages/batches/${batch.id}/results`
            : null,
        request_counts: { processing: batch.requests.length },
      });
      const path = (request.url ?? "").split("?")[0];
      const match = path.match(
        /^\/v1\/messages\/batches(?:\/([^/]+))?(\/results|\/cancel)?$/,
      );
      if (!match) return send(404, { error: { message: "no such route" } });
      const [, id, action] = match;
      if (!id && request.method === "POST") {
        if (createStatus !== 200)
          return send(createStatus, {
            type: "error",
            error: { type: "invalid_request_error", message: "refused" },
          });
        const batch: UpstreamBatch = {
          id: `msgbatch_${batches.size + 1}`,
          requests: JSON.parse(Buffer.concat(chunks).toString()).requests,
          status: "in_progress",
          apiKey: request.headers["x-api-key"] as string | undefined,
        };
        batches.set(batch.id, batch);
        return send(200, view(batch));
      }
      const batch = id ? batches.get(id) : undefined;
      if (!batch)
        return send(404, {
          type: "error",
          error: { type: "not_found_error", message: "not found" },
        });
      if (action === "/results") {
        reply.writeHead(200, { "content-type": "application/x-jsonl" });
        return reply.end(
          resultLines(batch)
            .map((line) => JSON.stringify(line))
            .join("\n"),
        );
      }
      if (action === "/cancel") batch.status = "canceling";
      if (request.method === "DELETE") {
        batches.delete(batch.id);
        return send(200, { id: batch.id, type: "message_batch_deleted" });
      }
      return send(200, view(batch));
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test upstream");
    config.llm.anthropic.baseUrl = `http://127.0.0.1:${address.port}`;
    batchEnabled = config.llmProxy.batchEnabled;
    config.llmProxy.batchEnabled = true;
    app = createFastifyInstance();
    await app.register(anthropicProxyRoutes);
    await app.ready();
    for (const modelId of ["claude-test", "claude-other"])
      await ModelModel.create({
        externalId: `anthropic/${modelId}`,
        provider: "anthropic",
        modelId,
        customPricePerMillionInput: "2",
        customPricePerMillionOutput: "10",
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
  });

  afterEach(async () => {
    config.llmProxy.batchEnabled = batchEnabled;
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  async function virtualKey(organizationId: string, fixtures: Fixtures) {
    const secret = await fixtures.makeSecret({
      secret: { apiKey: "sk-ant-stored" },
    });
    const providerKey = await fixtures.makeLlmProviderApiKey(
      organizationId,
      secret.id,
      { provider: "anthropic" },
    );
    const key = await VirtualApiKeyModel.create({
      organizationId,
      name: `batch ${crypto.randomUUID().slice(0, 8)}`,
      ...accessGrants("org"),
      providerApiKeys: [
        { provider: "anthropic", providerApiKeyId: providerKey.id },
      ],
    });
    return key.value;
  }

  const requests = (count: number, model = "claude-test") => ({
    requests: Array.from({ length: count }, (_, index) => ({
      custom_id: `item-${index}`,
      params: {
        model,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      },
    })),
  });

  const create = (agentId: string, key: string, body: unknown) =>
    app.inject({
      method: "POST",
      url: `/v1/anthropic/${agentId}/v1/messages/batches`,
      // Anthropic's SDK sends the key in x-api-key.
      headers: { "x-api-key": key },
      payload: body as object,
    });

  test("creates a batch with the stored key and hides the provider's id", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });

    const response = await create(agent.id, key, requests(2));

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.id).toMatch(/^batch-archestra-/);
    expect(body.results_url).toBeNull();
    expect(JSON.stringify(body)).not.toContain("msgbatch_");
    expect([...batches.values()]).toMatchObject([
      { apiKey: "sk-ant-stored", requests: [{}, {}] },
    ]);
    const row = await ProxyProviderBatchModel.findById(
      body.id.replace("batch-archestra-", ""),
    );
    expect(row).toMatchObject({
      state: "submitted",
      upstreamBatchId: "msgbatch_1",
      requestCount: 2,
      requestsByModel: { "claude-test": 2 },
    });
  });

  test("serves a batch only to the caller that created it", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const fixtures = { makeSecret, makeLlmProviderApiKey };
    const owner = await virtualKey(agent.organizationId, fixtures);
    const other = await virtualKey(agent.organizationId, fixtures);
    const { id } = (await create(agent.id, owner, requests(1))).json();
    const get = (key: string, suffix = "") =>
      app.inject({
        method: "GET",
        url: `/v1/anthropic/${agent.id}/v1/messages/batches/${id}${suffix}`,
        headers: { "x-api-key": key },
      });

    expect((await get(owner)).json()).toMatchObject({ id });
    expect((await get(other)).statusCode).toBe(404);
    expect((await get(other, "/results")).statusCode).toBe(404);
    // The provider's own id is not a handle, for the owner either.
    const raw = await app.inject({
      method: "GET",
      url: `/v1/anthropic/${agent.id}/v1/messages/batches/msgbatch_1`,
      headers: { "x-api-key": owner },
    });
    expect(raw.statusCode).toBeGreaterThanOrEqual(400);
    const list = (key: string) =>
      app.inject({
        method: "GET",
        url: `/v1/anthropic/${agent.id}/v1/messages/batches`,
        headers: { "x-api-key": key },
      });
    expect((await list(owner)).json().data).toMatchObject([{ id }]);
    expect((await list(other)).json().data).toEqual([]);
  });

  test("points results_url at the proxy and streams the results through it", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const { id } = (await create(agent.id, key, requests(2))).json();
    for (const batch of batches.values()) batch.status = "ended";

    const retrieved = await app.inject({
      method: "GET",
      url: `/v1/anthropic/${agent.id}/v1/messages/batches/${id}`,
      headers: { "x-api-key": key, host: "proxy.example" },
    });

    expect(retrieved.json().results_url).toBe(
      `http://proxy.example/v1/anthropic/${agent.id}/v1/messages/batches/${id}/results`,
    );
    const results = await app.inject({
      method: "GET",
      url: `/v1/anthropic/${agent.id}/v1/messages/batches/${id}/results`,
      headers: { "x-api-key": key },
    });
    expect(results.statusCode).toBe(200);
    expect(
      results.body.split("\n").map((line) => JSON.parse(line).custom_id),
    ).toEqual(["item-0", "item-1"]);
  });

  test("counts every request of a batch against a request quota before the provider sees it", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 5,
    });
    const used = async () =>
      (await LlmThroughputModel.usage([limit])).get(limit.id)?.currentUsage;

    expect((await create(agent.id, key, requests(3))).statusCode).toBe(200);
    expect(await used()).toBe(3);
    const refused = await create(agent.id, key, requests(3));

    expect(refused.statusCode).toBe(429);
    expect(batches.size).toBe(1);
    expect(await used()).toBe(3);
    expect((await create(agent.id, key, requests(2))).statusCode).toBe(200);
    expect(await used()).toBe(5);
  });

  test("gives the request quota back when the provider refuses the batch", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 5,
    });
    createStatus = 400;

    const response = await create(agent.id, key, requests(3));

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
    expect(
      (await LlmThroughputModel.usage([limit])).get(limit.id)?.currentUsage,
    ).toBe(0);
    expect(await ProxyProviderBatchModel.findDue(10)).toEqual([]);
  });

  test("keeps the request charge when the provider fails without saying the batch was refused", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const limit = await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 5,
    });
    // The provider may have started the batch before it failed.
    createStatus = 503;

    const response = await create(agent.id, key, requests(3));

    expect(response.statusCode).toBe(503);
    expect(
      (await LlmThroughputModel.usage([limit])).get(limit.id)?.currentUsage,
    ).toBe(3);
  });

  test("refuses a batch holding a hidden model, whichever item names it", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const hidden = await ModelModel.findByProviderAndModelId(
      "anthropic",
      "claude-other",
    );
    if (!hidden) throw new Error("Missing model fixture");
    await ModelModel.update(hidden.id, { ignored: true });
    const body = requests(3);
    body.requests[2].params.model = "claude-other";

    const response = await create(agent.id, key, body);

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(batches.size).toBe(0);
  });

  test("refuses a caller whose provider credential travels only with the request", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    // The account the caller's own key belongs to is configured; the batch is
    // still refused, because the key itself is not stored.
    const secret = await makeSecret({ secret: { apiKey: "sk-ant-stored" } });
    await makeLlmProviderApiKey(agent.organizationId, secret.id, {
      provider: "anthropic",
    });
    const passthrough = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: user.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/anthropic/${agent.id}/v1/messages/batches`,
      headers: {
        "x-archestra-virtual-key": passthrough,
        authorization: "Bearer sk-ant-callers-own",
      },
      payload: requests(1),
    });

    expect(response.statusCode).toBe(400);
    expect(batches.size).toBe(0);
  });

  test("records each processed item once at the batch price when the batch ends", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const tokens = await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "tokens",
      cleanupInterval: "calendar_day",
      limitValue: 1_000_000,
    });
    const { id } = (await create(agent.id, key, requests(3))).json();
    const rowId = id.replace("batch-archestra-", "");
    const deadline = () => Date.now() + 60_000;

    // Still running: nothing is recorded yet.
    await settleBatch(rowId, deadline());
    expect(
      await InteractionModel.getAllInteractionsForProfile(agent.id),
    ).toEqual([]);

    for (const batch of batches.values()) batch.status = "ended";
    resultLines = () => [
      {
        custom_id: "item-0",
        result: {
          type: "succeeded",
          message: {
            model: "claude-test",
            usage: { input_tokens: 1000, output_tokens: 200 },
          },
        },
      },
      {
        custom_id: "item-1",
        result: {
          type: "errored",
          error: {
            type: "error",
            error: { type: "invalid_request_error", message: "bad item" },
          },
        },
      },
      { custom_id: "item-2", result: { type: "canceled" } },
    ];
    await settleBatch(rowId, deadline());
    // A second run, as after a crash or a duplicate task, changes nothing.
    await settleBatch(rowId, deadline());

    const rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(rows).toHaveLength(2);
    const succeeded = rows.find((row) => !row.failed);
    expect(succeeded).toMatchObject({
      type: "anthropic:batch",
      model: "claude-test",
      inputTokens: 1000,
      outputTokens: 200,
      request: { batch_id: id, custom_id: "item-0" },
      response: { status: "succeeded" },
    });
    // 1000 input at $2/M and 200 output at $10/M is $0.004; a batch is half.
    expect(Number(succeeded?.cost)).toBeCloseTo(0.002, 10);
    expect(rows.find((row) => row.failed)).toMatchObject({
      request: { custom_id: "item-1" },
      response: { error: "bad item" },
      cost: null,
    });
    expect(await ProxyProviderBatchModel.findById(rowId)).toMatchObject({
      state: "settled",
    });
    expect(
      (await LlmThroughputModel.usage([tokens])).get(tokens.id)?.currentUsage,
    ).toBe(1200);
  });

  test("keeps a batch's results until its usage is recorded", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const { id } = (await create(agent.id, key, requests(1))).json();
    const remove = () =>
      app.inject({
        method: "DELETE",
        url: `/v1/anthropic/${agent.id}/v1/messages/batches/${id}`,
        headers: { "x-api-key": key },
      });
    for (const batch of batches.values()) batch.status = "ended";

    expect((await remove()).statusCode).toBe(409);
    expect(batches.size).toBe(1);
    await settleBatch(id.replace("batch-archestra-", ""), Date.now() + 60_000);
    expect((await remove()).json()).toEqual({
      id,
      type: "message_batch_deleted",
    });
    expect(batches.size).toBe(0);
  });

  test("stops polling when the stored key is gone and says the spend is unrecorded", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent();
    const key = await virtualKey(agent.organizationId, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const { id } = (await create(agent.id, key, requests(1))).json();
    const rowId = id.replace("batch-archestra-", "");
    // The upstream account no longer knows the batch, as after the stored
    // key was pointed at another account.
    batches.clear();

    await settleBatch(rowId, Date.now() + 60_000);

    expect(await ProxyProviderBatchModel.findById(rowId)).toMatchObject({
      state: "settlement_failed",
      failureReason: expect.stringContaining("no such batch"),
    });
  });
});
