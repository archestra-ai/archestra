import { createServer, type Server } from "node:http";
import OpenAI, { toFile } from "openai";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, ModelModel, VirtualApiKeyModel } from "@/models";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { settleBatch } from "../batch/batch-settlement";
import azureRoutes from "./azure";
import openAiProxyRoutes from "./openai";

setupTestCacheManager();

type RemoteBatch = {
  id: string;
  status: string;
  input_file_id: string;
  output_file_id?: string;
  error_file_id?: string;
};

const requestLine = (customId: string, model: string, url: string) =>
  JSON.stringify({
    custom_id: customId,
    method: "POST",
    url,
    body: { model, messages: [{ role: "user", content: "hi" }] },
  });

/**
 * The Batch API of OpenAI and of Azure share one implementation. Both run
 * here against a stand-in for the provider's files and batches endpoints,
 * driven by the OpenAI SDK a client would use.
 */
describe.each([
  { provider: "openai" as const, endpoint: "/v1/chat/completions" },
  { provider: "azure" as const, endpoint: "/chat/completions" },
])("$provider batches", ({ provider, endpoint }) => {
  let app: ReturnType<typeof createFastifyInstance>;
  let upstream: Server;
  let files: Map<string, Buffer>;
  let batches: Map<string, RemoteBatch>;
  let batchEnabled: boolean;
  let base: string;
  let upstreamBase: string;

  beforeEach(async () => {
    files = new Map();
    batches = new Map();
    upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const path = (request.url ?? "")
        .split("?")[0]
        .replace(/^\/(?:openai\/)?v1/, "");
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const fileView = (id: string) => ({
        id,
        object: "file",
        filename: `${id}.jsonl`,
        bytes: files.get(id)?.length ?? 0,
        created_at: 1,
        purpose: id.startsWith("file-out") ? "batch_output" : "batch",
        status: "processed",
      });
      if (path === "/files" && request.method === "POST") {
        const form = await new Request("http://upstream.example", {
          method: "POST",
          headers: { "content-type": request.headers["content-type"] ?? "" },
          body: Buffer.concat(chunks),
        }).formData();
        const id = `file-in-${files.size + 1}`;
        files.set(
          id,
          Buffer.from(await (form.get("file") as File).arrayBuffer()),
        );
        return send(200, fileView(id));
      }
      const file = path.match(/^\/files\/([^/]+)(\/content)?$/);
      if (file) {
        const data = files.get(file[1]);
        if (!data) return send(404, { error: { message: "No such file" } });
        if (!file[2]) return send(200, fileView(file[1]));
        response.writeHead(200, { "content-type": "application/octet-stream" });
        return response.end(data);
      }
      if (path === "/batches" && request.method === "POST") {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const batch: RemoteBatch = {
          id: `batch_native_${batches.size + 1}`,
          status: "validating",
          input_file_id: body.input_file_id,
        };
        batches.set(batch.id, batch);
        return send(200, { object: "batch", ...batch });
      }
      const match = path.match(/^\/batches\/([^/]+)(\/cancel)?$/);
      const batch = match ? batches.get(match[1]) : undefined;
      if (!batch) return send(404, { error: { message: "No such batch" } });
      if (match?.[2]) batch.status = "cancelling";
      return send(200, { object: "batch", ...batch });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const address = upstream.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test upstream");
    upstreamBase =
      provider === "azure"
        ? `http://127.0.0.1:${address.port}/openai/v1`
        : `http://127.0.0.1:${address.port}/v1`;
    config.llm.openai.baseUrl = upstreamBase;
    config.llm.azure.entraIdEnabled = false;
    config.llmProxy.plugins = [];
    batchEnabled = config.llmProxy.batchEnabled;
    config.llmProxy.batchEnabled = true;
    app = createFastifyInstance();
    await app.register(provider === "azure" ? azureRoutes : openAiProxyRoutes);
    base = `${await app.listen({ port: 0, host: "127.0.0.1" })}/v1/${provider}`;
    for (const modelId of ["batch-model", "other-model"])
      await ModelModel.create({
        externalId: `${provider}/${modelId}`,
        provider,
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
      secretId: string,
      overrides: { provider: "openai" | "azure"; baseUrl: string },
    ) => Promise<{ id: string }>;
  };

  /** Two callers on one provider account, each with a virtual key of their own. */
  async function callers(fixtures: Fixtures) {
    const agent = await fixtures.makeAgent({
      agentType: "llm_proxy",
      isDefault: true,
    });
    const secret = await fixtures.makeSecret({
      secret: { apiKey: "stored-provider-key" },
    });
    const providerKey = await fixtures.makeLlmProviderApiKey(
      agent.organizationId,
      secret.id,
      { provider, baseUrl: upstreamBase },
    );
    const client = async (name: string) =>
      new OpenAI({
        baseURL: base,
        maxRetries: 0,
        apiKey: (
          await VirtualApiKeyModel.create({
            organizationId: agent.organizationId,
            name,
            providerApiKeys: [{ provider, providerApiKeyId: providerKey.id }],
          })
        ).value,
      });
    return {
      agent,
      owner: await client("batch owner"),
      other: await client("someone else"),
    };
  }

  /**
   * Upload a batch input through the proxy. Azure files get a handle of the
   * proxy's own; OpenAI files go through the pass-through and keep the
   * provider's id.
   */
  async function upload(client: OpenAI, lines: string[]): Promise<string> {
    const file = await client.files.create({
      file: await toFile(Buffer.from(lines.join("\n")), "input.jsonl"),
      purpose: "batch",
    });
    if (provider === "azure") expect(file.id).toMatch(/^file-archestra-/);
    // The provider received the upload byte for byte.
    else expect(files.get(file.id)?.toString()).toBe(lines.join("\n"));
    return file.id;
  }

  const lines = (count: number, model = "batch-model") =>
    Array.from({ length: count }, (_, index) =>
      requestLine(`item-${index}`, model, endpoint),
    );

  test("creates a batch from the input file and serves it only to its owner", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { owner, other } = await callers({
      makeAgent,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const inputFileId = await upload(owner, lines(2));

    const batch = await owner.batches.create({
      input_file_id: inputFileId,
      endpoint: endpoint as "/v1/chat/completions",
      completion_window: "24h",
    });

    expect(batch.id).toMatch(/^batch-archestra-/);
    expect(batch.input_file_id).toBe(inputFileId);
    expect((await owner.batches.retrieve(batch.id)).id).toBe(batch.id);
    expect((await owner.batches.list()).data.map((item) => item.id)).toEqual([
      batch.id,
    ]);
    await expect(other.batches.retrieve(batch.id)).rejects.toMatchObject({
      status: 404,
    });
    expect((await other.batches.list()).data).toEqual([]);
    await expect(owner.batches.retrieve("batch_native_1")).rejects.toThrow();
    expect((await owner.batches.cancel(batch.id)).status).toBe("cancelling");
    expect(
      await ProxyProviderBatchModel.findById(
        batch.id.replace("batch-archestra-", ""),
      ),
    ).toMatchObject({
      state: "submitted",
      requestCount: 2,
      requestsByModel: { "batch-model": 2 },
    });
  });

  test("reads every line of the input before the provider gets the batch", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { owner, agent } = await callers({
      makeAgent,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const create = (inputFileId: string) =>
      owner.batches.create({
        input_file_id: inputFileId,
        endpoint: endpoint as "/v1/chat/completions",
        completion_window: "24h",
      });
    const hidden = await ModelModel.findByProviderAndModelId(
      provider,
      "other-model",
    );
    if (!hidden) throw new Error("Missing model fixture");
    await ModelModel.update(hidden.id, { ignored: true });

    // A hidden model on the last line.
    await expect(
      create(
        await upload(owner, [
          ...lines(2),
          requestLine("last", "other-model", endpoint),
        ]),
      ),
    ).rejects.toMatchObject({ status: 403 });
    // A line aimed at another endpoint than the batch's.
    await expect(
      create(
        await upload(owner, [
          requestLine("a", "batch-model", "/v1/embeddings"),
        ]),
      ),
    ).rejects.toMatchObject({ status: 400 });
    // More requests than the request quota has left.
    await LimitModel.create({
      entityType: "organization",
      entityId: agent.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 2,
    });
    await expect(create(await upload(owner, lines(3)))).rejects.toMatchObject({
      status: 429,
    });

    expect(batches.size).toBe(0);
  });

  test("records the output and error files of an ended batch at the batch price", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { owner, agent } = await callers({
      makeAgent,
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
    const batch = await owner.batches.create({
      input_file_id: await upload(owner, lines(3)),
      endpoint: endpoint as "/v1/chat/completions",
      completion_window: "24h",
    });
    const rowId = batch.id.replace("batch-archestra-", "");
    files.set(
      "file-out-1",
      Buffer.from(
        [
          {
            custom_id: "item-0",
            response: {
              status_code: 200,
              body: {
                // The provider names the dated or backing model here.
                model: "batch-model-2025-01-01",
                usage: {
                  prompt_tokens: 1000,
                  completion_tokens: 200,
                  prompt_tokens_details: { cached_tokens: 400 },
                },
              },
            },
            error: null,
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      ),
    );
    files.set(
      "file-out-2",
      Buffer.from(
        JSON.stringify({
          custom_id: "item-1",
          response: {
            status_code: 400,
            body: { error: { message: "bad request line" } },
          },
          error: null,
        }),
      ),
    );
    Object.assign(batches.get("batch_native_1") as RemoteBatch, {
      status: "completed",
      output_file_id: "file-out-1",
      error_file_id: "file-out-2",
    });

    await settleBatch(rowId, Date.now() + 60_000);
    await settleBatch(rowId, Date.now() + 60_000);

    // An OpenAI input upload goes through the pass-through, logged on its own.
    const rows = (
      await InteractionModel.getAllInteractionsForProfile(agent.id)
    ).filter((row) => row.type === `${provider}:batch`);
    expect(rows).toHaveLength(2);
    const succeeded = rows.find((row) => !row.failed);
    expect(succeeded).toMatchObject({
      type: `${provider}:batch`,
      // Billed as the model the caller named, which limits and prices know.
      model: "batch-model",
      inputTokens: 600,
      outputTokens: 200,
      cacheReadTokens: 400,
      request: { batch_id: batch.id, custom_id: "item-0" },
    });
    expect(Number(succeeded?.cost)).toBeGreaterThan(0);
    // Uncached input and output alone are $0.0032 at full price.
    expect(Number(succeeded?.cost)).toBeLessThan(0.0032);
    expect(rows.find((row) => row.failed)).toMatchObject({
      response: { error: "bad request line" },
      cost: null,
    });
    expect(await ProxyProviderBatchModel.findById(rowId)).toMatchObject({
      state: "settled",
    });
    expect(
      (await LlmThroughputModel.usage([tokens])).get(tokens.id)?.currentUsage,
    ).toBe(800);

    const finished = await owner.batches.retrieve(batch.id);
    if (provider === "azure") {
      // Azure files are reached only through the caller's own handles.
      expect(finished.output_file_id).toMatch(/^file-archestra-/);
      expect(finished.error_file_id).toMatch(/^file-archestra-/);
      const output = await owner.files.content(
        finished.output_file_id as string,
      );
      expect(JSON.parse(await output.text()).custom_id).toBe("item-0");
      expect((await owner.batches.retrieve(batch.id)).output_file_id).toBe(
        finished.output_file_id,
      );
    } else {
      expect(finished.output_file_id).toBe("file-out-1");
    }
  });
});
